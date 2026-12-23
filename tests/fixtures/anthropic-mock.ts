/**
 * A local stand-in for the Anthropic Messages and Models APIs, for tests and local development only.
 * It follows the documented shapes (checked 2026-12-23):
 *  - https://platform.claude.com/docs/en/api/messages            (request and Message response)
 *  - https://platform.claude.com/docs/en/api/errors              (error body, request-id, x-should-retry, retry-after)
 *  - https://platform.claude.com/docs/en/api/migration-2026-10-21 (sampling parameters rejected)
 * It is strict where SiteSense could get things wrong: the key header, anthropic-version, the
 * content type, required fields, and no temperature/top_p/top_k under 2026-10-21.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";

export type ScriptedReply =
  | { kind: "ok"; text?: string; stopReason?: string; usage?: Partial<{ input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }>; model?: string }
  | { kind: "error"; status: number; type: string; message?: string; headers?: Record<string, string>; errorCode?: string }
  | { kind: "hang" }
  | { kind: "garbage" };

export interface AnthropicMock {
  origin: string;
  /** Keys the mock accepts. */
  keys: Set<string>;
  /** Models the keys can use. */
  models: Map<string, string>;
  /** Replies for the next Messages requests, in order; when empty, a normal reply. */
  script: ScriptedReply[];
  log: Array<{ path: string; method: string; headers: Record<string, string | string[] | undefined>; body: any; at: number }>;
  close(): Promise<void>;
}

const reqId = () => `req_${randomBytes(12).toString("hex")}`;

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const id = reqId();
  res.writeHead(status, { "content-type": "application/json", "request-id": id, ...headers });
  const b = body && typeof body === "object" && (body as any).type === "error" ? { ...(body as object), request_id: id } : body;
  res.end(JSON.stringify(b));
}
const error = (res: ServerResponse, status: number, type: string, message: string, headers: Record<string, string> = {}, errorCode?: string) =>
  send(res, status, { type: "error", error: { type, message, ...(errorCode ? { details: { error_code: errorCode } } : {}) } }, headers);

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

export async function startAnthropicMock(opts: { key?: string } = {}): Promise<AnthropicMock> {
  const mock: Omit<AnthropicMock, "origin" | "close"> = {
    keys: new Set([opts.key ?? "sk-ant-test-0000000000000000000000"]),
    models: new Map([["claude-opus-5-6", "Claude Opus 5.6"], ["claude-sonnet-5-6", "Claude Sonnet 5.6"], ["claude-haiku-5-5", "Claude Haiku 5.5"]]),
    script: [],
    log: [],
  };
  const hanging = new Set<ServerResponse>();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const raw = req.method === "POST" ? await readBody(req) : "";
    let body: any = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* checked below */ }
    mock.log.push({ path: url.pathname, method: req.method ?? "", headers: req.headers, body, at: Date.now() });

    const key = (req.headers["x-api-key"] as string | undefined) ?? (req.headers.authorization?.startsWith("Bearer ") ? req.headers.authorization.slice(7) : undefined);
    if (!req.headers["anthropic-version"]) return error(res, 400, "invalid_request_error", "anthropic-version: header is required");
    if (!key || !mock.keys.has(key)) return error(res, 401, "authentication_error", "invalid x-api-key");

    const m = url.pathname.match(/^\/v1\/models\/([^/]+)$/);
    if (req.method === "GET" && m) {
      const id = decodeURIComponent(m[1]!);
      const name = mock.models.get(id);
      if (!name) return error(res, 404, "not_found_error", `model: ${id}`);
      return send(res, 200, { type: "model", id, display_name: name, created_at: "2026-11-01T00:00:00Z", max_input_tokens: 1_000_000, max_tokens: 128_000 });
    }
    if (req.method !== "POST" || url.pathname !== "/v1/messages") return error(res, 404, "not_found_error", "Not found");
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return error(res, 400, "invalid_request_error", "content-type must be application/json");
    if (!body || typeof body !== "object") return error(res, 400, "invalid_request_error", "Invalid JSON body");
    if (req.headers["anthropic-version"] === "2026-10-21") {
      for (const p of ["temperature", "top_p", "top_k"]) if (p in body) return error(res, 400, "invalid_request_error", `${p}: Extra inputs are not permitted`);
    }
    if (typeof body.model !== "string" || !Number.isInteger(body.max_tokens) || body.max_tokens < 1 || !Array.isArray(body.messages) || !body.messages.length) {
      return error(res, 400, "invalid_request_error", "model, max_tokens and messages are required");
    }
    if (!mock.models.has(body.model)) return error(res, 404, "not_found_error", `model: ${body.model}`);

    const next = mock.script.shift() ?? { kind: "ok" as const };
    if (next.kind === "hang") { hanging.add(res); res.on("close", () => hanging.delete(res)); return; }
    if (next.kind === "garbage") { res.writeHead(200, { "content-type": "text/html" }); return res.end("<html>proxy page</html>"); }
    if (next.kind === "error") return error(res, next.status, next.type, next.message ?? next.type, next.headers, next.errorCode);
    const text = next.text ?? "Mock answer.";
    const inputTokens = Math.ceil(JSON.stringify(body.messages).length / 4) + (body.system ? Math.ceil(String(body.system).length / 4) : 0);
    return send(res, 200, {
      id: `msg_${randomBytes(12).toString("hex")}`, type: "message", role: "assistant", model: next.model ?? body.model,
      content: [{ type: "text", text }], stop_reason: next.stopReason ?? "end_turn", stop_sequence: null,
      usage: { input_tokens: inputTokens, output_tokens: Math.min(body.max_tokens, Math.ceil(text.length / 4)), cache_creation_input_tokens: 0, cache_read_input_tokens: 0, ...(next.usage ?? {}) },
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    ...mock, origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { for (const h of hanging) h.destroy(); server.closeAllConnections(); server.close(() => r()); }),
  };
}
