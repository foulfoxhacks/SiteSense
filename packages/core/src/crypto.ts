/** Secret handling: AES-256-GCM envelope for credentials, hashing for tokens. */
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const VERSION = "v1";

function keyFrom(secret: string): Buffer {
  if (!secret || secret.length < 32) throw new Error("SITESENSE_SECRET_KEY must be at least 32 characters");
  return createHash("sha256").update(secret).digest();
}

export function encryptSecret(plaintext: string, secret: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFrom(secret), iv);
  const enc = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64url"), tag.toString("base64url"), enc.toString("base64url")].join(".");
}

export function decryptSecret(envelope: string, secret: string): string {
  const [v, iv, tag, data] = envelope.split(".");
  if (v !== VERSION || !iv || !tag || !data) throw new Error("Unrecognized secret envelope");
  const d = createDecipheriv("aes-256-gcm", keyFrom(secret), Buffer.from(iv, "base64url"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8");
}

export function sha256(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function hashPassword(password: string): string {
  if (password.length < 10) throw new Error("Password must be at least 10 characters");
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [alg, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = scryptSync(password, Buffer.from(salt, "base64url"), expected.length, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(actual, expected);
}

/** Replace anything that looks like a secret before it reaches logs. */
export function redact(text: string): string {
  return text
    .replace(/(authorization|api[-_]?key|token|secret|password)(["'\s:=]+)([^\s"',}]+)/gi, "$1$2[REDACTED]")
    .replace(/\bss_[A-Za-z0-9_-]{16,}\b/g, "ss_[REDACTED]")
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "$1-[REDACTED]");
}
