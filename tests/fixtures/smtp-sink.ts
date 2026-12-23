/**
 * A tiny SMTP server for tests. It accepts mail on 127.0.0.1 and keeps it in memory; nothing is
 * relayed anywhere. Supports EHLO, STARTTLS or implicit TLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA,
 * RSET, NOOP and QUIT, with hooks to make it refuse recipients or messages.
 */
import { createServer as createNetServer, type AddressInfo, type Server, type Socket } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./test-tls";

export interface SinkMessage { from: string; to: string[]; raw: string; user: string | null; tls: boolean }

export interface SinkOptions {
  /** "starttls": offers STARTTLS. "implicit": TLS from the first byte. "none": plain only. */
  tls?: "starttls" | "implicit" | "none";
  /** When set, AUTH is offered and these credentials are accepted. */
  auth?: { user: string; pass: string; mechs?: Array<"PLAIN" | "LOGIN"> };
}

export interface SmtpSink {
  port: number;
  messages: SinkMessage[];
  /** Commands as received, with AUTH payloads included (tests check what was sent). */
  commands: string[];
  /** Return an SMTP reply line to refuse a recipient, or null to accept. */
  rcptReply: (address: string) => string | null;
  /** Return an SMTP reply line to refuse the message after DATA, or null to accept. */
  dataReply: () => string | null;
  reset(): void;
  close(): Promise<void>;
}

export async function startSmtpSink(o: SinkOptions = {}): Promise<SmtpSink> {
  const mode = o.tls ?? "none";
  const sink: SmtpSink = {
    port: 0, messages: [], commands: [],
    rcptReply: () => null, dataReply: () => null,
    reset() { this.messages.length = 0; this.commands.length = 0; this.rcptReply = () => null; this.dataReply = () => null; },
    close: async () => undefined,
  };
  const sockets = new Set<Socket>();

  const handle = (initial: Socket, startsSecure: boolean) => {
    let sock: Socket = initial;
    let secure = startsSecure;
    let buf = "";
    let user: string | null = null;
    let from: string | null = null;
    let to: string[] = [];
    let mode2: "cmd" | "data" | "login-user" | "login-pass" = "cmd";
    let loginUser = "";
    let data: string[] = [];
    sockets.add(initial);
    const send = (line: string) => sock.write(`${line}\r\n`);

    const ehloLines = () => {
      const ext = ["8BITMIME", "SIZE 10485760"];
      if (mode === "starttls" && !secure) ext.push("STARTTLS");
      if (o.auth && (secure || mode === "none")) ext.push(`AUTH ${(o.auth.mechs ?? ["PLAIN", "LOGIN"]).join(" ")}`);
      return ["sink.test greets you", ...ext];
    };

    const onLine = (line: string) => {
      if (mode2 === "data") {
        if (line === ".") {
          mode2 = "cmd";
          const refuse = sink.dataReply();
          if (refuse) { send(refuse); return; }
          sink.messages.push({ from: from!, to, raw: data.join("\r\n"), user, tls: secure });
          from = null; to = []; data = [];
          send("250 2.0.0 queued");
        } else data.push(line.startsWith(".") ? line.slice(1) : line);
        return;
      }
      sink.commands.push(line);
      if (mode2 === "login-user") { loginUser = Buffer.from(line, "base64").toString(); mode2 = "login-pass"; send(`334 ${Buffer.from("Password:").toString("base64")}`); return; }
      if (mode2 === "login-pass") {
        mode2 = "cmd";
        const pass = Buffer.from(line, "base64").toString();
        if (o.auth && loginUser === o.auth.user && pass === o.auth.pass) { user = loginUser; send("235 2.7.0 Authentication successful"); }
        else send("535 5.7.8 Authentication credentials invalid");
        return;
      }
      const [verb = "", ...rest] = line.split(" ");
      const arg = rest.join(" ");
      switch (verb.toUpperCase()) {
        case "EHLO": { const l = ehloLines(); l.forEach((x, i) => send(`250${i === l.length - 1 ? " " : "-"}${x}`)); return; }
        case "HELO": send("250 sink.test"); return;
        case "STARTTLS": {
          if (mode !== "starttls" || secure) { send("503 5.5.1 Not available"); return; }
          send("220 2.0.0 Ready to start TLS");
          sock.removeAllListeners("data");
          const t = new TLSSocket(sock, { isServer: true, key: TEST_TLS_KEY, cert: TEST_TLS_CERT });
          sock = t; secure = true; buf = "";
          t.on("data", onData);
          t.on("error", () => undefined);
          return;
        }
        case "AUTH": {
          if (!o.auth) { send("502 5.5.1 AUTH not offered"); return; }
          const [mech = "", initialResp] = arg.split(" ");
          if (mech.toUpperCase() === "PLAIN") {
            const [, u, p] = Buffer.from(initialResp ?? "", "base64").toString().split("\0");
            if (u === o.auth.user && p === o.auth.pass) { user = u!; send("235 2.7.0 Authentication successful"); }
            else send("535 5.7.8 Authentication credentials invalid");
          } else if (mech.toUpperCase() === "LOGIN") { mode2 = "login-user"; send(`334 ${Buffer.from("Username:").toString("base64")}`); }
          else send("504 5.5.4 Unrecognized authentication type");
          return;
        }
        case "MAIL": {
          if (o.auth && !user) { send("530 5.7.0 Authentication required"); return; }
          from = /<(.*)>/.exec(arg)?.[1] ?? ""; to = []; send("250 2.1.0 OK"); return;
        }
        case "RCPT": {
          const addr = /<(.*)>/.exec(arg)?.[1] ?? "";
          const refuse = sink.rcptReply(addr);
          if (refuse) { send(refuse); return; }
          to.push(addr); send("250 2.1.5 OK"); return;
        }
        case "DATA": if (!from || !to.length) { send("503 5.5.1 Need MAIL and RCPT"); return; } mode2 = "data"; send("354 End data with <CR><LF>.<CR><LF>"); return;
        case "RSET": from = null; to = []; send("250 OK"); return;
        case "NOOP": send("250 OK"); return;
        case "QUIT": send("221 2.0.0 Bye"); sock.end(); return;
        default: send("500 5.5.2 Unknown command");
      }
    };
    const onData = (d: Buffer) => {
      buf += d.toString("utf8");
      let i: number;
      while ((i = buf.indexOf("\r\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 2); onLine(line); }
    };
    initial.on("data", onData);
    initial.on("error", () => undefined);
    initial.on("close", () => sockets.delete(initial));
    send("220 sink.test ESMTP test sink");
  };

  const server: Server = mode === "implicit"
    ? createTlsServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (s) => handle(s, true))
    : createNetServer((s) => handle(s, false));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  sink.port = (server.address() as AddressInfo).port;
  sink.close = () => new Promise<void>((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); });
  return sink;
}

/** Decodes the base64 body of a message built by buildMessage. */
export function sinkBody(raw: string): string {
  const [, body = ""] = raw.split("\r\n\r\n");
  return Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8");
}

export function sinkHeader(raw: string, name: string): string | undefined {
  const head = raw.split("\r\n\r\n")[0]!.replace(/\r\n[ \t]+/g, " ");
  return head.split("\r\n").find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`))?.slice(name.length + 1).trim();
}
