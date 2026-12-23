/**
 * Plugin integrity: a SHA-256 of every file in a plugin folder, and ed25519 signatures over that list
 * made with a publisher key and checked against the public keys an administrator trusts.
 *
 * The signature file (`sitesense-plugin.sig.json`) holds the signed document (plugin name, version and
 * the hash of every other file) and the signature over its canonical JSON. Verification recomputes
 * every hash from disk and requires the exact same set of files: an added, removed or changed file
 * fails it. Symbolic links anywhere in the folder are refused.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

export const SIGNATURE_FILE = "sitesense-plugin.sig.json";
export const SIGNATURE_FORMAT = "sitesense-plugin-signature/1";
const MAX_FILES = 5000;
const MAX_BYTES = 100 * 1024 * 1024;

export interface SignedDocument {
  name: string;
  version: string;
  /** Relative path (forward slashes) → SHA-256 hex. */
  files: Record<string, string>;
}
export interface SignatureFile {
  format: typeof SIGNATURE_FORMAT;
  keyId: string;
  signed: SignedDocument;
  /** base64 ed25519 signature over canonicalJson(signed). */
  signature: string;
}

/** JSON with object keys sorted at every level, so the signed bytes do not depend on key order. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/** Hashes every regular file under `dir` except the signature file. Refuses links and oversized trees. */
export async function hashPluginFiles(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  let count = 0, bytes = 0;
  const walk = async (d: string) => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(d, e.name);
      const st = await lstat(p);
      if (st.isSymbolicLink()) throw new Error(`The plugin folder contains a link (${relative(dir, p)}); links are not allowed.`);
      if (st.isDirectory()) { await walk(p); continue; }
      if (!st.isFile()) throw new Error(`The plugin folder contains a special file (${relative(dir, p)}).`);
      const rel = relative(dir, p).split(sep).join("/");
      if (rel === SIGNATURE_FILE) continue;
      if (++count > MAX_FILES) throw new Error(`The plugin folder has more than ${MAX_FILES} files.`);
      bytes += st.size;
      if (bytes > MAX_BYTES) throw new Error("The plugin folder is larger than 100 MB.");
      files[rel] = createHash("sha256").update(await readFile(p)).digest("hex");
    }
  };
  await walk(dir);
  return files;
}

/** One hash for the whole folder (what administrators pin in the policy). */
export const treeHash = (files: Record<string, string>) => createHash("sha256").update(canonicalJson(files)).digest("hex");

const RAW_PREFIX = Buffer.from("302a300506032b6570032100", "hex"); // SPKI header of an ed25519 public key

/** Accepts a PEM public key or the 32-byte raw key in base64. */
export function parsePublicKey(text: string): KeyObject {
  const t = text.trim();
  const key = t.startsWith("-----BEGIN") ? createPublicKey(t) : (() => {
    const raw = Buffer.from(t, "base64");
    if (raw.length !== 32) throw new Error("A raw ed25519 public key is 32 bytes in base64.");
    return createPublicKey({ key: Buffer.concat([RAW_PREFIX, raw]), format: "der", type: "spki" });
  })();
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Plugin signing keys must be ed25519.");
  return key;
}

/** The raw public key in base64 (what goes into the policy). */
export const rawPublicKey = (k: KeyObject) => (k.export({ format: "der", type: "spki" }) as Buffer).subarray(RAW_PREFIX.length).toString("base64");
/** A short stable id for a public key: the first 16 hex digits of SHA-256 over the raw key. */
export const keyIdOf = (k: KeyObject) => createHash("sha256").update(Buffer.from(rawPublicKey(k), "base64")).digest("hex").slice(0, 16);

export function generateSigningKey(): { privateKeyPem: string; publicKey: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }) as string, publicKey: rawPublicKey(publicKey), keyId: keyIdOf(publicKey) };
}

/** Signs the folder's current files. Returns the signature file's content (write it into the folder). */
export async function signPlugin(dir: string, meta: { name: string; version: string }, privateKeyPem: string): Promise<SignatureFile> {
  const priv = createPrivateKey(privateKeyPem);
  if (priv.asymmetricKeyType !== "ed25519") throw new Error("Plugin signing keys must be ed25519.");
  const pub = createPublicKey(priv);
  const signed: SignedDocument = { name: meta.name, version: meta.version, files: await hashPluginFiles(dir) };
  return { format: SIGNATURE_FORMAT, keyId: keyIdOf(pub), signed, signature: sign(null, Buffer.from(canonicalJson(signed)), priv).toString("base64") };
}

export type IntegrityStatus =
  /** Valid signature by a key the administrator trusts, and every file matches. */
  | "signed"
  /** No signature file. */
  | "unsigned"
  /** Valid signature, but by a key that is not in the policy. */
  | "unknown-key"
  /** Signature file present but the signature or a file hash does not match: refused always. */
  | "tampered";

export interface IntegrityResult {
  status: IntegrityStatus;
  /** Hash of the current files (whatever the status). Null when the folder could not be read. */
  treeHash: string | null;
  keyId: string | null;
  reason: string;
  files: Record<string, string>;
}

/** Checks the folder against its signature file and the trusted keys. Never throws for plugin content. */
export async function verifyPlugin(dir: string, trustedKeys: KeyObject[], expect?: { name?: string }): Promise<IntegrityResult> {
  let files: Record<string, string>;
  try { files = await hashPluginFiles(dir); } catch (e) { return { status: "tampered", treeHash: null, keyId: null, reason: (e as Error).message, files: {} }; }
  const th = treeHash(files);
  const text = await readFile(join(dir, SIGNATURE_FILE), "utf8").catch(() => null);
  if (text === null) return { status: "unsigned", treeHash: th, keyId: null, reason: "No signature file.", files };
  let sig: SignatureFile;
  try { sig = JSON.parse(text) as SignatureFile; } catch { return { status: "tampered", treeHash: th, keyId: null, reason: "The signature file is not valid JSON.", files }; }
  if (sig?.format !== SIGNATURE_FORMAT || typeof sig.signature !== "string" || typeof sig.keyId !== "string" || !sig.signed || typeof sig.signed !== "object" || !sig.signed.files || typeof sig.signed.files !== "object") {
    return { status: "tampered", treeHash: th, keyId: null, reason: "The signature file is malformed.", files };
  }
  const keyId = sig.keyId.slice(0, 32);
  const signedFiles = sig.signed.files;
  const names = new Set([...Object.keys(signedFiles), ...Object.keys(files)]);
  const diff = [...names].filter((n) => signedFiles[n] !== files[n]).sort();
  if (diff.length) return { status: "tampered", treeHash: th, keyId, reason: `Files differ from the signed list: ${diff.slice(0, 5).join(", ")}${diff.length > 5 ? ` and ${diff.length - 5} more` : ""}.`, files };
  if (expect?.name !== undefined && sig.signed.name !== expect.name) return { status: "tampered", treeHash: th, keyId, reason: `Signed for plugin "${String(sig.signed.name).slice(0, 60)}", not "${expect.name}".`, files };
  const key = trustedKeys.find((k) => keyIdOf(k) === keyId);
  const data = Buffer.from(canonicalJson(sig.signed));
  const sigBytes = Buffer.from(sig.signature, "base64");
  if (!key) {
    // Not one of ours. A signature that does not even verify under its own claimed key cannot be checked
    // without that key, so this is "unknown key" either way; it never counts as signed.
    return { status: "unknown-key", treeHash: th, keyId, reason: `Signed with key ${keyId}, which is not in the plugin policy's trusted keys.`, files };
  }
  let ok = false;
  try { ok = verify(null, data, key, sigBytes); } catch { ok = false; }
  if (!ok) return { status: "tampered", treeHash: th, keyId, reason: "The signature does not verify with the trusted key it names.", files };
  return { status: "signed", treeHash: th, keyId, reason: `Signed with trusted key ${keyId}.`, files };
}
