/**
 * Local stand-ins for Discord's webhook API and Telegram's Bot API, following the documented shapes.
 * Discord: GET/POST /webhooks/{id}/{token} (204 on post without ?wait, 429 with retry_after seconds).
 * Telegram: /bot<token>/{getMe,getChat,sendMessage} replying { ok, result } or { ok:false, error_code,
 * description, parameters.retry_after }. Nothing here talks to Discord or Telegram.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";

export const DISCORD_ID = "112233445566778899";
export const DISCORD_TOKEN = "TESTtokenTESTtokenTESTtokenTESTtoken_-0123";
export const TELEGRAM_TOKEN = "123456789:TESTtokenTESTtokenTESTtokenTEST012";
export const TELEGRAM_CHAT = "-1001234567890";

export interface ChatMock {
  origin: string;
  /** Next replies, one per request: { status, body, headers }. */
  script: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>;
  posts: Array<{ service: "discord" | "telegram"; body: any }>;
  log: Array<{ service: string; method: string; path: string }>;
  close(): Promise<void>;
}

export async function startChatMock(): Promise<ChatMock> {
  const mock = { script: [] as ChatMock["script"], posts: [] as ChatMock["posts"], log: [] as ChatMock["log"] };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url ?? "/", "http://x");
    const send = (status: number, b?: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(b === undefined ? "" : JSON.stringify(b)); };
    const d = /^\/discord\/webhooks\/(\d+)\/([^/]+)$/.exec(url.pathname);
    const tg = /^\/telegram\/bot([^/]+)\/(\w+)$/.exec(url.pathname);
    mock.log.push({ service: d ? "discord" : tg ? "telegram" : "?", method: req.method ?? "", path: url.pathname });
    const next = mock.script.shift();
    if (next) return send(next.status, next.body, next.headers);
    if (d) {
      if (d[1] !== DISCORD_ID || d[2] !== DISCORD_TOKEN) return send(401, { message: "Invalid Webhook Token", code: 50027 });
      if (req.method === "GET") return send(200, { id: DISCORD_ID, type: 1, name: "SiteSense alerts", channel_id: "998877665544332211", token: DISCORD_TOKEN });
      if (typeof body.content !== "string" || !body.content || body.content.length > 2000) return send(400, { message: "Invalid Form Body", code: 50035 });
      mock.posts.push({ service: "discord", body });
      return send(204);
    }
    if (tg) {
      if (tg[1] !== TELEGRAM_TOKEN) return send(401, { ok: false, error_code: 401, description: "Unauthorized" });
      if (tg[2] === "getMe") return send(200, { ok: true, result: { id: 123456789, is_bot: true, first_name: "SiteSense", username: "sitesense_test_bot" } });
      if (tg[2] === "getChat") return body.chat_id === TELEGRAM_CHAT ? send(200, { ok: true, result: { id: Number(TELEGRAM_CHAT), type: "supergroup", title: "Alerts" } }) : send(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
      if (tg[2] === "sendMessage") {
        if (body.chat_id !== TELEGRAM_CHAT) return send(400, { ok: false, error_code: 400, description: "Bad Request: chat not found" });
        if (typeof body.text !== "string" || !body.text || body.text.length > 4096) return send(400, { ok: false, error_code: 400, description: "Bad Request: message is too long" });
        mock.posts.push({ service: "telegram", body });
        return send(200, { ok: true, result: { message_id: mock.posts.length, date: 0, chat: { id: Number(TELEGRAM_CHAT), type: "supergroup" }, text: body.text } });
      }
      return send(404, { ok: false, error_code: 404, description: "Not Found" });
    }
    send(404, { message: "Not Found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return Object.assign(mock, { origin, close: () => new Promise<void>((r) => server.close(() => r())) });
}
