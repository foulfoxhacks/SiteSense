/**
 * A local stand-in for one Mastodon instance, following docs.joinmastodon.org: verify_credentials,
 * /api/v2/instance and POST /api/v1/statuses (form data, Idempotency-Key, 401/422). Nothing here talks
 * to a real instance.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export const MASTODON_TOKEN = "TESTmastodonTOKEN_0123456789abcdef";

export interface MastodonMock {
  origin: string;
  maxCharacters: number;
  script: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>;
  /** Statuses actually created (idempotent replays are not added again). */
  statuses: Array<{ id: string; status: string; visibility: string; language: string | null; idempotencyKey: string | null }>;
  log: Array<{ method: string; path: string; auth: string | null }>;
  close(): Promise<void>;
}

export async function startMastodonMock(): Promise<MastodonMock> {
  const mock = { maxCharacters: 500, script: [] as MastodonMock["script"], statuses: [] as MastodonMock["statuses"], log: [] as MastodonMock["log"] };
  const byKey = new Map<string, MastodonMock["statuses"][number]>();
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, b?: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(b === undefined ? "" : JSON.stringify(b)); };
    mock.log.push({ method: req.method ?? "", path: url.pathname, auth: req.headers.authorization ?? null });
    const next = mock.script.shift();
    if (next) return send(next.status, next.body, next.headers);
    if (url.pathname === "/api/v2/instance" && req.method === "GET") {
      return send(200, { domain: "social.test", configuration: { statuses: { max_characters: mock.maxCharacters, max_media_attachments: 4, characters_reserved_per_url: 23 } } });
    }
    if (req.headers.authorization !== `Bearer ${MASTODON_TOKEN}`) return send(401, { error: "The access token is invalid" });
    if (url.pathname === "/api/v1/accounts/verify_credentials" && req.method === "GET") {
      return send(200, { id: "14715", username: "sitesense", acct: "sitesense", url: "https://social.test/@sitesense", source: {} });
    }
    if (url.pathname === "/api/v1/statuses" && req.method === "POST") {
      const key = (req.headers["idempotency-key"] as string | undefined) ?? null;
      if (key && byKey.has(key)) { const s = byKey.get(key)!; return send(200, { id: s.id, uri: `https://social.test/users/sitesense/statuses/${s.id}`, url: `https://social.test/@sitesense/${s.id}` }); }
      const text = form.get("status") ?? "";
      if (!text) return send(422, { error: "Validation failed: Text can't be blank" });
      if ([...text].length > mock.maxCharacters) return send(422, { error: `Validation failed: Text character limit of ${mock.maxCharacters} exceeded` });
      const s = { id: String(110000000000000000n + BigInt(mock.statuses.length + 1)), status: text, visibility: form.get("visibility") ?? "public", language: form.get("language"), idempotencyKey: key };
      mock.statuses.push(s);
      if (key) byKey.set(key, s);
      return send(200, { id: s.id, created_at: new Date().toISOString(), content: `<p>${text}</p>`, uri: `https://social.test/users/sitesense/statuses/${s.id}`, url: `https://social.test/@sitesense/${s.id}` });
    }
    send(404, { error: "Record not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return Object.assign(mock, {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  });
}
