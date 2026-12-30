/**
 * Digital Twin: a copy of a local project in the data directory, served by the safe static server on
 * 127.0.0.1 for a limited time, so a change can be applied, crawled and audited on the copy before it
 * touches the real site.
 *
 * Copies skip symbolic links, dot files and build or dependency folders, and are capped in files and
 * bytes. Previews are capped in number per process, close themselves after their time limit and
 * delete their copy. Copies left by a stopped process are swept at start.
 *
 * Phase E3: previews are also recorded in the database (packages/autopilot/src/twin.ts), so these
 * primitives support taking a preview over from a dead worker: a folder name chosen before the copy
 * is made (so the database names it before it exists), a content hash of a whole twin, a confined
 * rename, a sweep of folders no active preview names, and re-binding the previous port.
 */
import { lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { join, relative, resolve, sep } from "node:path";
import { AdapterError } from "./contract";
import { inside } from "./fs-safe";
import { startStaticServer, type StaticServer } from "./static-server";

const SKIP_DIRS = new Set(["node_modules", ".next", ".git", "dist", "build", "out", ".cache", ".turbo", ".vercel"]);
export const TWIN_LIMITS = { files: 20_000, bytes: 200 * 1024 * 1024 };

export function twinsDir(env: NodeJS.ProcessEnv = process.env) {
  return resolve(env.SITESENSE_DATA_DIR || ".sitesense-data", "twins");
}

/** A new, unused twin folder path under `base` (not created). */
export function twinPath(base: string, label: string) {
  const dest = join(resolve(base), `${label.replace(/[^a-zA-Z0-9-]/g, "").slice(0, 40) || "twin"}-${randomBytes(6).toString("hex")}`);
  if (!inside(resolve(base), dest)) throw new AdapterError("Unsafe twin location.", "unsafe");
  return dest;
}

/**
 * Copies a project folder into a new folder under `base` (at `dest` when given, which must be a new
 * path inside `base`, see twinPath). Returns the copy's path and what was skipped.
 */
export async function copyToTwin(source: string, base: string, label: string, limits = TWIN_LIMITS, destPath?: string) {
  const st = await lstat(source).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new AdapterError("The project folder is missing or is a link.", "refused");
  await mkdir(base, { recursive: true });
  const dest = destPath ? resolve(destPath) : twinPath(base, label);
  if (!inside(resolve(base), resolve(dest))) throw new AdapterError("Unsafe twin location.", "unsafe");
  let files = 0, bytes = 0, skippedLinks = 0;
  const walk = async (rel: string) => {
    for (const name of await readdir(join(source, rel))) {
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const r = rel ? `${rel}/${name}` : name;
      const s = await lstat(join(source, r));
      if (s.isSymbolicLink()) { skippedLinks++; continue; }
      if (s.isDirectory()) { await mkdir(join(dest, r), { recursive: true }); await walk(r); continue; }
      if (!s.isFile()) continue;
      files++; bytes += s.size;
      if (files > limits.files || bytes > limits.bytes) throw new AdapterError(`The project is larger than the twin limit (${limits.files} files, ${Math.round(limits.bytes / 1048576)} MB).`, "refused");
      await writeFile(join(dest, r), await readFile(join(source, r)), { flag: "wx" });
    }
  };
  await mkdir(dest);
  try { await walk(""); } catch (e) { await removeTwin(base, dest); throw e; }
  return { dir: dest, files, bytes, skippedLinks };
}

/** Deletes a twin folder, only if it is strictly inside `base`. */
export async function removeTwin(base: string, dir: string) {
  const b = resolve(base), d = resolve(dir);
  if (d === b || !inside(b, d)) throw new AdapterError("Refusing to delete a folder outside the twins folder.", "unsafe");
  await rm(d, { recursive: true, force: true });
}

/** Removes twin folders older than `maxAgeMs` (left behind by a stopped process). */
export async function sweepTwins(base: string, maxAgeMs: number, now = Date.now()) {
  const names = await readdir(base).catch(() => [] as string[]);
  let removed = 0;
  for (const n of names) {
    const p = join(base, n);
    const s = await stat(p).catch(() => null);
    if (s?.isDirectory() && now - s.mtimeMs > maxAgeMs && !open.has(p)) { await removeTwin(base, p); removed++; }
  }
  return removed;
}

/**
 * SHA-256 over every file of a twin (sorted relative paths and contents). Two twins with the same
 * hash serve byte-identical sites; used to check a re-created or re-adopted copy.
 */
export async function hashTwin(dir: string) {
  const h = createHash("sha256");
  const walk = async (rel: string) => {
    const names = (await readdir(join(dir, rel))).sort();
    for (const name of names) {
      const r = rel ? `${rel}/${name}` : name;
      const s = await lstat(join(dir, r));
      if (s.isSymbolicLink()) throw new AdapterError("A twin must not contain links.", "unsafe");
      if (s.isDirectory()) { h.update(`d:${r}\0`); await walk(r); }
      else if (s.isFile()) { h.update(`f:${r}\0`); h.update(await readFile(join(dir, r))); h.update("\0"); }
    }
  };
  await walk("");
  return h.digest("hex");
}

/** Moves a twin folder to a new name; both paths must be strictly inside `base`. */
export async function renameTwin(base: string, from: string, to: string) {
  const b = resolve(base), f = resolve(from), t = resolve(to);
  if (f === b || t === b || !inside(b, f) || !inside(b, t)) throw new AdapterError("Refusing to move a folder outside the twins folder.", "unsafe");
  const st = await lstat(f).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new AdapterError("The twin folder is missing.", "not-found");
  await rename(f, t);
  return t;
}

/**
 * Removes every folder directly under `base` that `keep` does not name and that this process does not
 * serve (copies of previews that ended, failed or moved to another worker). Returns how many were removed.
 */
export async function sweepUnreferencedTwins(base: string, keep: Iterable<string>) {
  const kept = new Set([...keep].map((k) => resolve(k)));
  for (const p of open.values()) kept.add(resolve(p.preview.dir));
  let removed = 0;
  for (const n of await readdir(base).catch(() => [] as string[])) {
    const p = resolve(base, n);
    const s = await lstat(p).catch(() => null);
    if (!s?.isDirectory() || kept.has(p)) continue;
    await removeTwin(base, p);
    removed++;
  }
  return removed;
}

// ---- Preview servers ----------------------------------------------------------------

export interface Preview { id: string; dir: string; url: string; port: number; expiresAt: Date; generation?: number }
const open = new Map<string, { preview: Preview; server: StaticServer; timer: NodeJS.Timeout; base: string }>();

export const previewLimits = (env: NodeJS.ProcessEnv = process.env) => ({
  max: Math.max(1, Math.min(20, Number(env.SITESENSE_PREVIEW_MAX) || 3)),
  ttlMs: Math.max(60_000, Math.min(24 * 3600_000, (Number(env.SITESENSE_PREVIEW_TTL_MINUTES) || 30) * 60_000)),
});

/**
 * Serves a twin folder on 127.0.0.1 until `ttlMs` passes, then closes and deletes it. `id` names the
 * preview (default: the folder name); `port` asks for the port it had before (a taken-over preview
 * keeps its address when the port is free), falling back to any free port.
 */
export async function openPreview(base: string, dir: string, opts: { max: number; ttlMs: number; id?: string; port?: number | null; generation?: number }): Promise<Preview> {
  if (!inside(resolve(base), resolve(dir))) throw new AdapterError("Previews serve only twin folders.", "unsafe");
  if (opts.id && open.has(opts.id)) await closePreview(opts.id, { keepFolder: true });
  if (open.size >= opts.max) throw new AdapterError(`${open.size} previews are open, the most allowed (SITESENSE_PREVIEW_MAX). Close one or wait for one to expire.`, "refused");
  let server: StaticServer;
  try { server = await startStaticServer(dir, opts.port ? { port: opts.port } : {}); } catch (e) {
    if (!opts.port) throw e;
    server = await startStaticServer(dir);
  }
  const id = opts.id ?? relative(resolve(base), resolve(dir)).split(sep).join("/");
  const preview: Preview = { id, dir: resolve(dir), url: server.url, port: server.port, expiresAt: new Date(Date.now() + opts.ttlMs), generation: opts.generation };
  const timer = setTimeout(() => { void closePreview(id); }, opts.ttlMs);
  timer.unref();
  open.set(id, { preview, server, timer, base });
  return preview;
}

/** Stops serving a preview and deletes its folder (kept with `keepFolder`, for another worker to take over). */
export async function closePreview(id: string, opts: { keepFolder?: boolean } = {}) {
  const p = open.get(id);
  if (!p) return false;
  open.delete(id);
  clearTimeout(p.timer);
  await p.server.close();
  if (!opts.keepFolder) await removeTwin(p.base, p.preview.dir).catch(() => undefined);
  return true;
}

export const listPreviews = () => [...open.values()].map((p) => p.preview);
export const getPreview = (id: string) => open.get(id)?.preview ?? null;
export async function closeAllPreviews(opts: { keepFolder?: boolean } = {}) { for (const id of [...open.keys()]) await closePreview(id, opts); }

/** A fetch for crawling a preview: requests to any other origin are refused, so a twin crawl never leaves the copy. */
export function confinedFetch(origin: string): typeof fetch {
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).origin !== origin) return Promise.reject(new TypeError(`Not fetched: ${new URL(url).origin} is outside the preview`));
    return fetch(input, init);
  };
}
