/**
 * File access confined to one project root. Every path is relative to the root; absolute paths, ".."
 * segments, NUL, drive letters, alternate data streams and symbolic links (anywhere on the path) are
 * refused, and the real path of the result must still be inside the real root. Writes go to a
 * temporary file in the same folder and are renamed into place, so a reader never sees half a file.
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { AdapterError } from "./contract";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
const win = process.platform === "win32";
const norm = (p: string) => (win ? p.toLowerCase() : p);

export function inside(root: string, full: string) {
  const r = norm(root), f = norm(full);
  return f === r || f.startsWith(r.endsWith(sep) ? r : r + sep);
}

export class ConfinedFs {
  private constructor(readonly root: string) {}

  /** Opens a root folder. It must be an absolute path to an existing directory that is not a link. */
  static async open(root: string): Promise<ConfinedFs> {
    if (!root || !isAbsolute(root) || root.includes("\0")) throw new AdapterError("The project folder must be an absolute path.", "unsafe");
    const st = await lstat(root).catch(() => null);
    if (!st) throw new AdapterError("The project folder does not exist.", "not-found");
    if (st.isSymbolicLink()) throw new AdapterError("The project folder is a symbolic link; give its real path.", "unsafe");
    if (!st.isDirectory()) throw new AdapterError("The project path is not a folder.", "refused");
    return new ConfinedFs(await realpath(root));
  }

  /** Validates a relative path and returns the absolute path inside the root. Does not touch the disk. */
  resolve(rel: string): string {
    if (typeof rel !== "string" || !rel || rel.includes("\0")) throw new AdapterError("Empty or invalid path.", "unsafe");
    const r = rel.replace(/\\/g, "/");
    if (r.startsWith("/") || isAbsolute(rel) || /^[a-zA-Z]:/.test(r) || r.includes(":")) throw new AdapterError(`Path ${rel} is not relative to the project folder.`, "unsafe");
    if (r.split("/").some((s) => s === ".." || s === ".")) throw new AdapterError(`Path ${rel} leaves the project folder.`, "unsafe");
    const full = resolve(this.root, ...r.split("/").filter(Boolean));
    if (!inside(this.root, full) || full === this.root) throw new AdapterError(`Path ${rel} leaves the project folder.`, "unsafe");
    return full;
  }

  /** Refuses symbolic links on every existing component of the path, and checks the real path. */
  private async check(full: string) {
    const parts = relative(this.root, full).split(sep);
    let cur = this.root;
    for (const p of parts) {
      cur = join(cur, p);
      const st = await lstat(cur).catch(() => null);
      if (!st) return;
      if (st.isSymbolicLink()) throw new AdapterError(`${relative(this.root, cur)} is a symbolic link; SiteSense does not follow links out of or inside the project folder.`, "unsafe");
    }
    if (!inside(this.root, await realpath(full))) throw new AdapterError("The path resolves outside the project folder.", "unsafe");
  }

  async read(rel: string): Promise<string | null> {
    const b = await this.readBytes(rel);
    return b === null ? null : b.toString("utf8");
  }

  async readBytes(rel: string): Promise<Buffer | null> {
    const full = this.resolve(rel);
    await this.check(full);
    const st = await lstat(full).catch(() => null);
    if (!st) return null;
    if (!st.isFile()) throw new AdapterError(`${rel} is not a regular file.`, "refused");
    if (st.size > MAX_FILE_BYTES) throw new AdapterError(`${rel} is larger than ${MAX_FILE_BYTES} bytes.`, "refused");
    return readFile(full);
  }

  async exists(rel: string) {
    try { return (await this.read(rel)) !== null; } catch { return false; }
  }

  async isDir(rel: string) {
    const full = this.resolve(rel);
    const st = await lstat(full).catch(() => null);
    return !!st && st.isDirectory() && !st.isSymbolicLink();
  }

  /** Writes content (null deletes). Parent folders are created inside the root. */
  async write(rel: string, content: string | null): Promise<void> {
    const full = this.resolve(rel);
    await this.check(full);
    if (content === null) {
      const st = await lstat(full).catch(() => null);
      if (st?.isFile()) await unlink(full);
      return;
    }
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) throw new AdapterError(`New content for ${rel} is larger than ${MAX_FILE_BYTES} bytes.`, "refused");
    const st = await lstat(full).catch(() => null);
    if (st && !st.isFile()) throw new AdapterError(`${rel} is not a regular file.`, "refused");
    const dir = resolve(full, "..");
    await mkdir(dir, { recursive: true });
    await this.check(dir);
    const tmp = `${full}.sitesense-${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, content, { encoding: "utf8", flag: "wx", mode: st ? (await stat(full)).mode : 0o644 });
      await rename(tmp, full);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new AdapterError(`Could not write ${rel}: ${(e as Error).message}`, "io");
    }
  }

  /** Relative paths (with /) of files under `dir` matching `test`; skips links, dot folders and node_modules. */
  async list(test: (rel: string) => boolean, dir = "", cap = 5000): Promise<string[]> {
    const out: string[] = [];
    const walk = async (relDir: string) => {
      if (out.length >= cap) return;
      const full = relDir ? this.resolve(relDir) : this.root;
      const entries = await readdir(full, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (out.length >= cap) return;
        if (e.isSymbolicLink() || e.name.startsWith(".") || e.name === "node_modules") continue;
        const rel = relDir ? `${relDir}/${e.name}` : e.name;
        if (e.isDirectory()) await walk(rel);
        else if (e.isFile() && test(rel)) out.push(rel);
      }
    };
    await walk(dir);
    return out.sort();
  }
}
