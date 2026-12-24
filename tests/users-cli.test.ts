/**
 * `sitesense init`, `users` and `secrets` as child processes against an embedded database:
 * the first administrator, adding members (there is no public sign-up), disabling, password reset,
 * and pinning the sign-in secret before a key rotation.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as repo from "@sitesense/database";
import { deriveAuthSecret } from "@sitesense/auth";
import { removeDir } from "./fixtures/projects";

const ROOT = resolve(import.meta.dirname, "..");
const KEY = "cli-test-key-cli-test-key-cli-test-key-0123";
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ss-users-cli-")); });
afterAll(async () => { await removeDir(dir); });

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const base: Record<string, string> = { PATH: process.env.PATH ?? "", DATABASE_URL: `pglite://${join(dir, "db")}`, SITESENSE_DATA_DIR: dir, SITESENSE_SECRET_KEY: KEY };
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP"]) if (process.env[k]) base[k] = process.env[k]!;
  const child = spawn(process.execPath, ["--import", tsx, join(ROOT, "packages/cli/src/bin.ts"), ...args], { cwd: dir, env: { ...base, ...env }, windowsHide: true });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  return new Promise((res) => child.on("exit", (code) => res({ code, out, err })));
}

async function withDb<T>(fn: (h: repo.DbHandle) => Promise<T>): Promise<T> {
  const h = await repo.openDatabase(`pglite://${join(dir, "db")}`);
  try { return await fn(h); } finally { await h.close(); }
}

describe("sitesense users and secrets", () => {
  it("creates the first administrator, adds and disables members, and resets passwords", async () => {
    const init = await cli(["init", "--email", "Owner@Example.test", "--password", "owner password 1", "--name", "Owner"]);
    expect(init.code, init.err + init.out).toBe(0);

    const add = await cli(["users", "add", "viewer@example.test", "--role", "viewer", "--confirmed-email"]);
    expect(add.code, add.err).toBe(0);
    expect(add.out).toMatch(/Created viewer@example\.test as viewer/);
    expect(add.out).toMatch(/No password set/);
    expect((await cli(["users", "add", "viewer@example.test", "--role", "viewer"])).code).toBe(1); // already a member
    expect((await cli(["users", "add", "x@example.test", "--role", "superuser"])).code).toBe(1);
    expect((await cli(["users", "add", "short@example.test", "--role", "editor", "--password", "short"])).code).toBe(1);

    await withDb(async (h) => {
      const owner = await repo.findUserByEmail(h.db, "owner@example.test");
      expect(owner).toBeTruthy();
      expect(await repo.authenticate(h.db, "owner@example.test", "owner password 1")).toMatchObject({ id: owner!.id });
      const viewer = await repo.findUserByEmail(h.db, "viewer@example.test");
      expect(await repo.signInMethodsOf(h.db, viewer!.id)).toEqual({ hasPassword: false, twoFactorEnabled: false, emailVerified: true });
    });

    const reset = await cli(["users", "reset-password", "viewer@example.test", "--password", "viewer password 1"]);
    expect(reset.code, reset.err).toBe(0);
    expect((await cli(["users", "disable", "viewer@example.test"])).out).toMatch(/Disabled/);
    await withDb(async (h) => expect(await repo.authenticate(h.db, "viewer@example.test", "viewer password 1")).toBeNull());
    expect((await cli(["users", "enable", "viewer@example.test"])).code).toBe(0);
    await withDb(async (h) => expect(await repo.authenticate(h.db, "viewer@example.test", "viewer password 1")).not.toBeNull());
    expect((await cli(["users", "disable", "nobody@example.test"])).code).toBe(1);
  }, 120_000);

  it("prints the derived sign-in secret, and rotation with --write-env pins it", async () => {
    const s = await cli(["secrets", "auth-secret"]);
    expect(s.out.trim()).toBe(deriveAuthSecret(KEY));
    writeFileSync(join(dir, ".env"), `SITESENSE_SECRET_KEY=${KEY}\n`);
    const newKey = "new-cli-test-key-new-cli-test-key-01234567";
    const r = await cli(["secrets", "rotate", "--write-env"], { SITESENSE_NEW_SECRET_KEY: newKey });
    expect(r.code, r.err).toBe(0);
    const env = readFileSync(join(dir, ".env"), "utf8");
    expect(env).toContain(`SITESENSE_SECRET_KEY=${newKey}`);
    expect(env).toContain(`BETTER_AUTH_SECRET=${deriveAuthSecret(KEY)}`);
    // With BETTER_AUTH_SECRET already set, nothing is pinned.
    const r2 = await cli(["secrets", "auth-secret"], { BETTER_AUTH_SECRET: "x".repeat(40) });
    expect(r2.out).toMatch(/does not depend/);
  }, 120_000);
});
