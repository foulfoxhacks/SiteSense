/**
 * Fixture projects for adapter, remediation and preview tests. Tests never write into
 * tests/fixtures/projects: they copy a project into a new temporary folder first.
 */
import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECTS_DIR = fileURLToPath(new URL("./projects/", import.meta.url));

/** Copies a fixture project into a new temporary folder (optionally under `parent`) and returns its path. */
export type FixtureProject = "static-site" | "nextjs-app" | "nextjs-full" | "astro-site" | "nuxt-app" | "sveltekit-app" | "express-app" | "cloudflare-pages" | "cloudflare-worker";

export async function copyProject(name: FixtureProject, parent?: string): Promise<string> {
  const dir = await mkdtemp(join(parent ?? tmpdir(), `ss-${name}-`));
  await cp(join(PROJECTS_DIR, name), dir, { recursive: true });
  return dir;
}

export const removeDir = (dir: string) => rm(dir, { recursive: true, force: true });

/** A hash of every file name and content under `dir`: equal hashes mean byte-identical trees. */
export async function hashTree(dir: string): Promise<string> {
  const h = createHash("sha256");
  const walk = async (d: string, rel: string) => {
    for (const e of (await readdir(d, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), r);
      else { h.update(`${r}\0`); h.update(await readFile(join(d, e.name))); h.update("\0"); }
    }
  };
  await walk(dir, "");
  return h.digest("hex");
}
