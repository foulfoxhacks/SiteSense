/**
 * A minimal SMTP client (RFC 5321) over node:net / node:tls, enough to deliver plain-text
 * notifications through a relay: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA, QUIT.
 *
 * Safety rules:
 * - The host goes through the same SSRF check as webhooks (resolvePublicHost) unless the caller
 *   opts into private networks, and the client connects to the address that was checked.
 * - Credentials are only ever sent over TLS (implicit TLS or a completed STARTTLS). There is no
 *   downgrade: in "starttls" mode a server that does not offer STARTTLS is an error.
 * - Header values are checked for CR/LF so a notification title cannot inject headers.
 */
import { randomBytes } from "node:crypto";
import { hostname as osHostname } from "node:os";
import { connect as netConnect, isIP, type Socket } from "node:net";
import { connect as tlsConnect, type ConnectionOptions, type TLSSocket } from "node:tls";
import { resolvePublicHost } from "./url";

export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpOptions {
  host: string;
  port: number;
  /** "tls": TLS from the first byte (usually port 465). "starttls": upgrade after EHLO (usually 587). "none": plain text, no sign-in. */
  security: SmtpSecurity;
  username?: string;
  password?: string;
  /** Allow a private address; takes effect only when the instance allows it (see instanceAllowsPrivateNetwork) or operatorConfigured. */
  allowPrivateNetwork?: boolean;
  /** The server comes from the operator's environment (the sign-in email sender), not from a workspace. */
  operatorConfigured?: boolean;
  /** Per network step. Default 15 s. */
  timeoutMs?: number;
  /** Extra TLS settings, for example a private CA. Certificates are always verified unless this says otherwise. */
  tls?: Pick<ConnectionOptions, "ca" | "rejectUnauthorized">;
  /** Injectable resolver (tests). */
  resolve?: (host: string) => Promise<string[]>;
  signal?: AbortSignal;
  /** Name sent in EHLO. Default: this machine's name if it is fully qualified, else [127.0.0.1]. */
  clientName?: string;
}

export interface SmtpMessage {
  from: string;
  /** Display name for the From header. */
  fromName?: string;
  to: string[];
  subject: string;
  text: string;
  /** Extra headers, for example X-SiteSense-Event. Names must be plain tokens. */
  headers?: Record<string, string>;
}

export interface SmtpSendResult {
  accepted: string[];
  rejected: Array<{ address: string; reply: string }>;
  messageId: string;
  reply: string;
}

export interface SmtpVerifyResult {
  tls: boolean;
  authenticated: boolean;
  extensions: string[];
}

export type SmtpStage = "connect" | "greeting" | "ehlo" | "starttls" | "auth" | "mail" | "rcpt" | "data" | "quit";

export class SmtpError extends Error {
  /** Permanent failures (5xx, refused sign-in, policy errors) will not succeed on retry. */
  readonly permanent: boolean;
  constructor(message: string, readonly stage: SmtpStage, readonly code?: number, permanent?: boolean) {
    super(message);
    this.name = "SmtpError";
    this.permanent = permanent ?? (code !== undefined && code >= 500);
  }
}

const ADDRESS_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/** A plain addr-spec (no display name, no comments), at most 254 characters. */
export function isEmailAddress(s: string): boolean {
  return s.length <= 254 && ADDRESS_RE.test(s);
}

interface Reply { code: number; lines: string[] }
const replyText = (r: Reply) => `${r.code} ${r.lines.join(" ")}`.slice(0, 500);

/** Reads SMTP replies (possibly multi-line) from a socket that can be swapped for a TLS socket. */
class Session {
  private buf = "";
  private partial: string[] = [];
  private replies: Reply[] = [];
  private waiter: { resolve: (r: Reply) => void; reject: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private sock!: Socket | TLSSocket;
  private readonly onData = (d: Buffer) => { this.buf += d.toString("utf8"); this.parse(); };
  private readonly onError = (e: Error) => this.fail(new SmtpError(`Connection error: ${e.message}`, this.stage));
  private readonly onClose = () => this.fail(new SmtpError("The server closed the connection", this.stage));
  private readonly onTimeout = () => { this.fail(new SmtpError(`No answer from the server within ${this.timeoutMs / 1000} s`, this.stage)); this.sock.destroy(); };
  stage: SmtpStage = "greeting";

  constructor(sock: Socket | TLSSocket, private readonly timeoutMs: number) {
    this.attach(sock);
  }

  get socket() { return this.sock; }

  attach(sock: Socket | TLSSocket) {
    this.sock = sock;
    sock.on("data", this.onData);
    sock.on("error", this.onError);
    sock.on("close", this.onClose);
    sock.on("timeout", this.onTimeout);
    sock.setTimeout(this.timeoutMs);
  }

  detach() {
    this.sock.off("data", this.onData);
    this.sock.off("error", this.onError);
    this.sock.off("close", this.onClose);
    this.sock.off("timeout", this.onTimeout);
    this.sock.setTimeout(0);
    this.buf = "";
  }

  fail(e: Error) {
    if (!this.failure) this.failure = e;
    const w = this.waiter;
    this.waiter = null;
    w?.reject(this.failure);
  }

  private parse() {
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
      if (!m) { this.fail(new SmtpError(`Unexpected reply from the server: ${line.slice(0, 120)}`, this.stage)); return; }
      this.partial.push(m[3]!);
      if (m[2] !== "-") {
        const r = { code: Number(m[1]), lines: this.partial };
        this.partial = [];
        if (this.waiter) { const w = this.waiter; this.waiter = null; w.resolve(r); } else this.replies.push(r);
      }
    }
    if (this.buf.length > 64 * 1024) this.fail(new SmtpError("Reply line too long", this.stage));
  }

  read(): Promise<Reply> {
    const r = this.replies.shift();
    if (r) return Promise.resolve(r);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => { this.waiter = { resolve, reject }; });
  }

  async command(line: string | null, stage: SmtpStage, ok: number[], describe?: string): Promise<Reply> {
    this.stage = stage;
    if (line !== null) this.sock.write(`${line}\r\n`);
    const r = await this.read();
    if (!ok.includes(r.code)) throw new SmtpError(`${describe ?? `The server refused ${stage.toUpperCase()}`}: ${replyText(r)}`, stage, r.code);
    return r;
  }

  close() {
    this.detach();
    this.sock.destroy();
  }
}

function defaultClientName() {
  const h = osHostname();
  return /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(h) ? h : "[127.0.0.1]";
}

function once<T>(sock: Socket, event: string, timeoutMs: number, stage: SmtpStage): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { cleanup(); sock.destroy(); reject(new SmtpError(`Could not connect within ${timeoutMs / 1000} s`, stage)); }, timeoutMs);
    const onOk = (v: T) => { cleanup(); resolve(v); };
    const onErr = (e: Error) => { cleanup(); reject(new SmtpError(`Could not connect: ${e.message}`, stage)); };
    const cleanup = () => { clearTimeout(t); sock.off(event, onOk); sock.off("error", onErr); };
    sock.once(event, onOk);
    sock.once("error", onErr);
  });
}

/** Opens a session, reads the greeting, says EHLO and (when configured) secures and authenticates it. */
async function open(o: SmtpOptions): Promise<{ s: Session; extensions: string[]; secure: boolean; authenticated: boolean }> {
  const timeoutMs = o.timeoutMs ?? 15_000;
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new SmtpError("Port must be between 1 and 65535", "connect", undefined, true);
  if (o.username && o.security === "none") throw new SmtpError("Refusing to send a password without TLS. Use STARTTLS or TLS.", "auth", undefined, true);
  const host = o.host.replace(/^\[|\]$/g, "");
  let addresses: string[];
  try {
    addresses = await resolvePublicHost(host, { allowPrivateNetwork: o.allowPrivateNetwork, operatorConfigured: o.operatorConfigured, resolve: o.resolve }, host);
  } catch (e) {
    // A host that resolves to a private address stays refused until the settings change.
    const msg = (e as Error).message;
    throw new SmtpError(msg, "connect", undefined, /non-public address|local name/.test(msg));
  }
  const servername = isIP(host) ? undefined : host;
  const tlsOpts = { servername, ...o.tls };

  let sock: Socket | TLSSocket | null = null;
  let lastErr: Error = new SmtpError(`No addresses for ${host}`, "connect");
  for (const address of addresses) {
    try {
      if (o.security === "tls") {
        const t = tlsConnect({ host: address, port: o.port, ...tlsOpts });
        await once(t, "secureConnect", timeoutMs, "connect");
        sock = t;
      } else {
        const n = netConnect({ host: address, port: o.port });
        await once(n, "connect", timeoutMs, "connect");
        sock = n;
      }
      break;
    } catch (e) {
      lastErr = e as Error;
    }
  }
  if (!sock) throw lastErr;

  const s = new Session(sock, timeoutMs);
  const abort = () => s.fail(new SmtpError("Cancelled", s.stage));
  o.signal?.addEventListener("abort", abort, { once: true });
  try {
    await s.command(null, "greeting", [220], "The server did not greet");
    const name = o.clientName ?? defaultClientName();
    let ehlo = await s.command(`EHLO ${name}`, "ehlo", [250], "The server refused EHLO");
    let secure = o.security === "tls";
    if (o.security === "starttls") {
      if (!ehlo.lines.slice(1).some((l) => /^STARTTLS\b/i.test(l))) throw new SmtpError("The server does not offer STARTTLS. Choose TLS, or plain only for a relay on your own network.", "starttls", undefined, true);
      await s.command("STARTTLS", "starttls", [220], "The server refused STARTTLS");
      const plain = s.socket;
      s.detach();
      const t = tlsConnect({ socket: plain, ...tlsOpts });
      await once(t, "secureConnect", timeoutMs, "starttls");
      s.attach(t);
      secure = true;
      ehlo = await s.command(`EHLO ${name}`, "ehlo", [250], "The server refused EHLO after STARTTLS");
    }
    const extensions = ehlo.lines.slice(1).map((l) => l.trim()).filter(Boolean);
    let authenticated = false;
    if (o.username) {
      if (!secure) throw new SmtpError("Refusing to send a password without TLS", "auth", undefined, true);
      const authLine = extensions.find((l) => /^AUTH[ =]/i.test(l));
      const mechs = authLine ? authLine.slice(5).toUpperCase().split(/\s+/) : [];
      const b64 = (v: string) => Buffer.from(v, "utf8").toString("base64");
      if (mechs.includes("PLAIN")) {
        await s.command(`AUTH PLAIN ${b64(`\0${o.username}\0${o.password ?? ""}`)}`, "auth", [235], "Sign-in refused");
      } else if (mechs.includes("LOGIN")) {
        await s.command("AUTH LOGIN", "auth", [334], "Sign-in refused");
        await s.command(b64(o.username), "auth", [334], "Sign-in refused");
        await s.command(b64(o.password ?? ""), "auth", [235], "Sign-in refused");
      } else {
        throw new SmtpError(authLine ? `The server offers no supported sign-in method (it offers ${mechs.join(", ")}; SiteSense supports PLAIN and LOGIN)` : "The server does not offer sign-in (AUTH). Remove the username, or check the port.", "auth", undefined, true);
      }
      authenticated = true;
    }
    o.signal?.removeEventListener("abort", abort);
    return { s, extensions, secure, authenticated };
  } catch (e) {
    o.signal?.removeEventListener("abort", abort);
    s.close();
    throw e;
  }
}

async function quit(s: Session) {
  try {
    await Promise.race([s.command("QUIT", "quit", [221]), new Promise((r) => setTimeout(r, 2000))]);
  } catch { /* the message is already accepted; a failed QUIT does not matter */ }
  s.close();
}

/** Connects, secures, authenticates and disconnects. Proves the relay accepts these settings. */
export async function smtpVerify(o: SmtpOptions): Promise<SmtpVerifyResult> {
  const { s, extensions, secure, authenticated } = await open(o);
  await quit(s);
  return { tls: secure, authenticated, extensions };
}

const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

function headerValue(v: string, what: string) {
  if (/[\r\n]/.test(v)) throw new SmtpError(`${what} must not contain line breaks`, "data");
  return v;
}

/** RFC 2047 encoded-words for non-ASCII text, split so no line gets too long. */
export function encodeHeaderText(text: string): string {
  const clean = text.replace(/[\r\n\t]+/g, " ");
  if (/^[\x20-\x7e]*$/.test(clean) && clean.length <= 900) return clean;
  const chars = [...clean];
  const words: string[] = [];
  for (let i = 0; i < chars.length; i += 12) words.push(`=?UTF-8?B?${Buffer.from(chars.slice(i, i + 12).join(""), "utf8").toString("base64")}?=`);
  return words.join("\r\n ");
}

/** Builds the RFC 5322 message: plain text, UTF-8, base64 body. */
export function buildMessage(m: SmtpMessage, messageId: string, date = new Date()): string {
  for (const a of [m.from, ...m.to]) if (!isEmailAddress(a)) throw new SmtpError(`Not a valid email address: ${a.slice(0, 80)}`, "data", undefined, true);
  const lines = [
    `Date: ${date.toUTCString()}`,
    `From: ${m.fromName ? `${encodeHeaderText(m.fromName.replace(/["\\]/g, ""))} <${m.from}>` : m.from}`,
    `To: ${m.to.join(", ")}`,
    `Subject: ${encodeHeaderText(m.subject)}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "Auto-Submitted: auto-generated",
  ];
  for (const [k, v] of Object.entries(m.headers ?? {})) {
    if (!HEADER_NAME_RE.test(k)) throw new SmtpError(`Invalid header name ${k.slice(0, 40)}`, "data");
    lines.push(`${k}: ${headerValue(v, `Header ${k}`)}`);
  }
  const body = Buffer.from(m.text.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").replace(/.{1,76}/g, "$&\r\n");
  return `${lines.join("\r\n")}\r\n\r\n${body}`;
}

/** Sends one message. Throws SmtpError when nothing was accepted; partial rejections are reported. */
export async function smtpSend(o: SmtpOptions, m: SmtpMessage): Promise<SmtpSendResult> {
  if (!m.to.length) throw new SmtpError("No recipients", "rcpt");
  const domain = m.from.split("@")[1] ?? "sitesense.invalid";
  const messageId = `<${Date.now().toString(36)}.${randomBytes(9).toString("base64url")}@${domain}>`;
  const data = buildMessage(m, messageId);
  const { s } = await open(o);
  try {
    await s.command(`MAIL FROM:<${m.from}>`, "mail", [250], "The server refused the sender");
    const accepted: string[] = [];
    const rejected: SmtpSendResult["rejected"] = [];
    let lastTemp: Reply | null = null;
    for (const to of m.to) {
      s.stage = "rcpt";
      s.socket.write(`RCPT TO:<${to}>\r\n`);
      const r = await s.read();
      if (r.code === 250 || r.code === 251) accepted.push(to);
      else {
        rejected.push({ address: to, reply: replyText(r) });
        if (r.code < 500) lastTemp = r;
      }
    }
    if (!accepted.length) {
      const r = lastTemp ?? { code: 550, lines: [rejected[0]?.reply ?? "all recipients refused"] };
      throw new SmtpError(`The server refused every recipient: ${rejected.map((x) => `${x.address} (${x.reply})`).join("; ").slice(0, 600)}`, "rcpt", lastTemp ? r.code : 550);
    }
    await s.command("DATA", "data", [354], "The server refused DATA");
    // Dot-stuffing (RFC 5321 4.5.2), then the terminator.
    s.socket.write(`${data.replace(/^\./gm, "..")}\r\n.\r\n`);
    const done = await s.command(null, "data", [250], "The server refused the message");
    await quit(s);
    return { accepted, rejected, messageId, reply: replyText(done) };
  } catch (e) {
    s.close();
    throw e;
  }
}
