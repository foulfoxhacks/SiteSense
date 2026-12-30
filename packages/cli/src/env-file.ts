/**
 * Environment files for the CLI: `--env-file <path>`, else SITESENSE_ENV_FILE, else ./.env when it
 * exists. Parsed with Node's dotenv parser (util.parseEnv), so values may be single- or double-quoted
 * and contain `&`, `#`, `=` or spaces (a Neon URL with `?sslmode=require&channel_binding=require` works
 * unquoted), and lines may start with `export `. Variables already set in the environment win.
 */
import * as nodeFs from "node:fs";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseEnv } from "node:util";

/** Parses dotenv text. `export KEY=value` lines are accepted (shell-style env files). */
export function parseEnvText(text: string): Record<string, string> {
  const stripped = text.replace(/^\uFEFF/, "").replace(/^[ \t]*export[ \t]+(?=[A-Za-z_][A-Za-z0-9_]*[ \t]*=)/gm, "");
  return { ...parseEnv(stripped) } as Record<string, string>;
}

/**
 * Which env file to read: the --env-file flag, else SITESENSE_ENV_FILE, else ./.env. `explicit` is true
 * for the first two: a missing explicit file is an error, a missing ./.env is not.
 */
export function envFilePath(flag: string | boolean | undefined, env: NodeJS.ProcessEnv, cwd = process.cwd()): { path: string; explicit: boolean } {
  if (typeof flag === "string" && flag) return { path: resolve(cwd, flag), explicit: true };
  if (flag === true) throw new Error("--env-file needs a path");
  const fromEnv = env.SITESENSE_ENV_FILE?.trim();
  if (fromEnv) return { path: resolve(cwd, fromEnv), explicit: true };
  return { path: resolve(cwd, ".env"), explicit: false };
}

/** Reads the env file into `env` without overriding variables that are already set. Returns the keys it set. */
export function loadEnvFileInto(file: { path: string; explicit: boolean }, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!existsSync(file.path)) {
    if (file.explicit) throw new Error(`Environment file ${file.path} does not exist`);
    return [];
  }
  const set: string[] = [];
  for (const [k, v] of Object.entries(parseEnvText(readFileSync(file.path, "utf8")))) {
    if (env[k] === undefined) {
      env[k] = v;
      set.push(k);
    }
  }
  return set;
}

type EnvFileFs = Pick<typeof nodeFs, "existsSync" | "appendFileSync" | "writeFileSync" | "chmodSync">;

/**
 * Env files hold SITESENSE_SECRET_KEY and other secrets: owner read/write only (0600). A new file is
 * created with that mode; an existing one is set to it before anything is added. (On Windows only the
 * read-only bit exists, so the mode has no effect there.)
 */
export function appendToEnvFile(path: string, text: string, fs: EnvFileFs = nodeFs): void {
  if (fs.existsSync(path)) {
    fs.chmodSync(path, 0o600);
    fs.appendFileSync(path, `\n${text}`);
  } else {
    fs.writeFileSync(path, text, { mode: 0o600 });
  }
}

/** Replaces an env file's content, keeping it owner-only (0600) even when it already existed. */
export function writeEnvFile(path: string, text: string, fs: EnvFileFs = nodeFs): void {
  if (fs.existsSync(path)) fs.chmodSync(path, 0o600);
  fs.writeFileSync(path, text, { mode: 0o600 });
}
