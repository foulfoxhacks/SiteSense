/**
 * Configuration loading (audit H3): no silent fallback to the embedded database in production, and the
 * CLI's env files parsed like dotenv (quotes, `export `, `&` in Neon URLs).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseConfigError, defaultDatabaseUrl } from "@sitesense/database";
import { appendToEnvFile, envFilePath, loadEnvFileInto, parseEnvText, writeEnvFile } from "../packages/cli/src/env-file";
import { removeDir } from "./fixtures/projects";

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ss-env-")); });
afterAll(async () => { await removeDir(dir); });

describe("defaultDatabaseUrl", () => {
  it("refuses a missing DATABASE_URL in production unless the embedded database is chosen explicitly", () => {
    expect(() => defaultDatabaseUrl({ NODE_ENV: "production" })).toThrow(DatabaseConfigError);
    expect(() => defaultDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "  " })).toThrow(/SITESENSE_EMBEDDED_DB=1/);
    expect(defaultDatabaseUrl({ NODE_ENV: "production", SITESENSE_EMBEDDED_DB: "1", SITESENSE_DATA_DIR: "/var/lib/x" })).toBe(`pglite://${resolve("/var/lib/x", "db")}`);
    expect(defaultDatabaseUrl({ NODE_ENV: "production", DATABASE_URL: "postgres://u:p@h/db" })).toBe("postgres://u:p@h/db");
  });
  it("keeps the embedded default outside production (development, tests, the CLI)", () => {
    expect(defaultDatabaseUrl({ SITESENSE_DATA_DIR: "/tmp/d" })).toBe(`pglite://${resolve("/tmp/d", "db")}`);
    expect(defaultDatabaseUrl({ NODE_ENV: "development" })).toMatch(/^pglite:\/\//);
  });
});

describe("CLI env files", () => {
  const NEON = "postgres://u:p@ep-x.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require";

  it("parses quotes, export, comments and & in URLs like dotenv", () => {
    const vars = parseEnvText([
      "# comment",
      `DATABASE_URL=${NEON}`,
      "export SITESENSE_PUBLIC_URL=https://sitesense.example.com",
      "SINGLE='a b&c'",
      'DOUBLE="x#y"',
      "  export   SPACED = value  ",
      "EMPTY=",
    ].join("\n"));
    expect(vars).toEqual({ DATABASE_URL: NEON, SITESENSE_PUBLIC_URL: "https://sitesense.example.com", SINGLE: "a b&c", DOUBLE: "x#y", SPACED: "value", EMPTY: "" });
  });

  it("chooses --env-file, then SITESENSE_ENV_FILE, then ./.env", () => {
    expect(envFilePath("/etc/sitesense/sitesense.env", { SITESENSE_ENV_FILE: "/other" }, dir)).toEqual({ path: resolve("/etc/sitesense/sitesense.env"), explicit: true });
    expect(envFilePath(undefined, { SITESENSE_ENV_FILE: "conf.env" }, dir)).toEqual({ path: resolve(dir, "conf.env"), explicit: true });
    expect(envFilePath(undefined, {}, dir)).toEqual({ path: resolve(dir, ".env"), explicit: false });
    expect(() => envFilePath(true, {}, dir)).toThrow(/needs a path/);
  });

  it("loads without overriding variables already set; a missing explicit file is an error", () => {
    const f = join(dir, "sitesense.env");
    writeFileSync(f, `DATABASE_URL=${NEON}\nSITESENSE_SECRET_KEY=from-file\n`);
    const env: NodeJS.ProcessEnv = { SITESENSE_SECRET_KEY: "already-set" };
    expect(loadEnvFileInto({ path: f, explicit: true }, env)).toEqual(["DATABASE_URL"]);
    expect(env).toEqual({ DATABASE_URL: NEON, SITESENSE_SECRET_KEY: "already-set" });
    expect(() => loadEnvFileInto({ path: join(dir, "missing.env"), explicit: true }, {})).toThrow(/does not exist/);
    expect(loadEnvFileInto({ path: join(dir, "missing.env"), explicit: false }, {})).toEqual([]);
  });
});

describe("env files with secrets are owner-only (audit M6)", () => {
  function fakeFs(exists: boolean) {
    const calls: Array<[string, ...unknown[]]> = [];
    const fs = {
      existsSync: () => exists,
      chmodSync: (...a: unknown[]) => { calls.push(["chmod", ...a]); },
      appendFileSync: (...a: unknown[]) => { calls.push(["append", ...a]); },
      writeFileSync: (...a: unknown[]) => { calls.push(["write", ...a]); },
    };
    return { fs: fs as unknown as Parameters<typeof appendToEnvFile>[2], calls };
  }

  it("creates a new env file with mode 0600, and sets an existing one to 0600 before appending", () => {
    const fresh = fakeFs(false);
    appendToEnvFile("/x/.env", "SITESENSE_SECRET_KEY=k\n", fresh.fs);
    expect(fresh.calls).toEqual([["write", "/x/.env", "SITESENSE_SECRET_KEY=k\n", { mode: 0o600 }]]);
    const existing = fakeFs(true);
    appendToEnvFile("/x/.env", "SITESENSE_SECRET_KEY=k\n", existing.fs);
    expect(existing.calls).toEqual([["chmod", "/x/.env", 0o600], ["append", "/x/.env", "\nSITESENSE_SECRET_KEY=k\n"]]);
    const rewrite = fakeFs(true);
    writeEnvFile("/x/.env", "A=1\n", rewrite.fs);
    expect(rewrite.calls[0]).toEqual(["chmod", "/x/.env", 0o600]);
  });

  it.runIf(process.platform !== "win32")("leaves a real env file at mode 0600 (POSIX)", () => {
    const f = join(dir, "perm.env");
    writeFileSync(f, "A=1\n", { mode: 0o644 });
    appendToEnvFile(f, "SITESENSE_SECRET_KEY=k\n");
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readFileSync(f, "utf8")).toBe("A=1\n\nSITESENSE_SECRET_KEY=k\n");
    const g = join(dir, "new.env");
    appendToEnvFile(g, "SITESENSE_SECRET_KEY=k\n");
    expect(statSync(g).mode & 0o777).toBe(0o600);
  });

  it("init and secrets rotate write env files only through these helpers", () => {
    const src = readFileSync(new URL("../packages/cli/src/bin.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/appendFileSync\(/);
    expect(src).toMatch(/appendToEnvFile\(envFile, `SITESENSE_SECRET_KEY=/);
    expect(src).toMatch(/writeEnvFile\(f, /);
  });
});
