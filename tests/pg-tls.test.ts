/**
 * Hosted-PostgreSQL readiness (Neon): a connection string with sslmode=require and
 * channel_binding=require works with SiteSense's driver settings. A throwaway local PostgreSQL 17
 * cluster is started with TLS only (the test certificate from fixtures/test-tls.ts), SCRAM password
 * authentication and plain connections rejected, then SiteSense migrates it and signs in through it.
 * Needs the PostgreSQL binaries (SITESENSE_PG_BIN, or the embedded-postgres package on Linux/macOS);
 * skipped otherwise. Runs in CI (Linux).
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, appendFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import * as repo from "@sitesense/database";
import { TEST_TLS_CERT, TEST_TLS_KEY } from "./fixtures/test-tls";

function binDir(): string | null {
  if (process.env.SITESENSE_PG_BIN) return process.env.SITESENSE_PG_BIN;
  // On Windows the bundled binaries usually sit past MAX_PATH and cannot be started (KNOWN_ISSUES 1):
  // there the test needs SITESENSE_PG_BIN pointing to a short-path copy.
  if (process.platform === "win32") return null;
  try {
    const req = createRequire(import.meta.url);
    const main = req.resolve("embedded-postgres");
    const platformPkg = `@embedded-postgres/${process.platform === "win32" ? "windows" : process.platform}-${process.arch}`;
    const dir = join(dirname(createRequire(main).resolve(platformPkg)), "..", "native", "bin");
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

const bin = binDir();
const exe = process.platform === "win32" ? ".exe" : "";
const PASSWORD = "tls-test-password-1";
let server: ChildProcess | undefined;
let dir = "";
let port = 0;

async function freePort() {
  return new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
}

describe.runIf(!!bin)("PostgreSQL over TLS with SCRAM channel binding (Neon-style URL)", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sitesense-pgtls-"));
    const data = join(dir, "data");
    const pw = join(dir, "pw");
    writeFileSync(pw, PASSWORD);
    const init = spawnSync(join(bin!, `initdb${exe}`), ["-D", data, "-U", "sitesense", "--auth=scram-sha-256", `--pwfile=${pw}`, "-E", "UTF8", "--locale=C"], { encoding: "utf8" });
    if (init.status !== 0) throw new Error(`initdb failed: ${init.error?.message ?? init.stderr}`);
    writeFileSync(join(data, "server.crt"), TEST_TLS_CERT);
    writeFileSync(join(data, "server.key"), TEST_TLS_KEY, { mode: 0o600 });
    writeFileSync(join(dir, "ca.crt"), TEST_TLS_CERT);
    // TLS only: plain TCP is rejected, TLS needs a SCRAM password.
    writeFileSync(join(data, "pg_hba.conf"), "hostnossl all all 0.0.0.0/0 reject\nhostssl all all 127.0.0.1/32 scram-sha-256\n");
    appendFileSync(join(data, "postgresql.conf"), "\nssl = on\nssl_cert_file = 'server.crt'\nssl_key_file = 'server.key'\npassword_encryption = 'scram-sha-256'\n");
    port = await freePort();
    server = spawn(join(bin!, `postgres${exe}`), ["-D", data, "-p", String(port), "-c", "listen_addresses=127.0.0.1"], { stdio: "ignore" });
    const until = Date.now() + 30_000;
    for (;;) {
      const c = new pg.Client({ host: "127.0.0.1", port, user: "sitesense", password: PASSWORD, database: "postgres", ssl: { ca: TEST_TLS_CERT } });
      try {
        await c.connect();
        await c.end();
        break;
      } catch (e) {
        await c.end().catch(() => undefined);
        if (Date.now() > until) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
  }, 60_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      server.kill();
      await new Promise((r) => server!.once("exit", r));
    }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const url = (extra: string) => `postgres://sitesense:${PASSWORD}@localhost:${port}/postgres?${extra}`;

  it("connects with sslmode=require&channel_binding=require, verifies the certificate and uses SCRAM-SHA-256-PLUS", async () => {
    const mechanisms: string[] = [];
    const proto = (pg as unknown as { Connection: { prototype: Record<string, (...a: unknown[]) => unknown> } }).Connection.prototype;
    const original = proto.sendSASLInitialResponseMessage!;
    proto.sendSASLInitialResponseMessage = function (this: unknown, mechanism: unknown, ...rest: unknown[]) {
      mechanisms.push(String(mechanism));
      return original.call(this, mechanism, ...rest);
    };
    const h = await repo.openDatabase(url(`sslmode=require&channel_binding=require&sslrootcert=${encodeURIComponent(join(dir, "ca.crt"))}`));
    try {
      await repo.migrate(h.db);
      const r = await h.db.execute<{ ssl: boolean }>((await import("drizzle-orm")).sql`SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`);
      expect(r.rows[0]?.ssl).toBe(true);
      const b = await repo.bootstrap(h.db, { organization: "TLS", workspace: "TLS", email: "tls@example.test", name: "TLS", password: "tls password 123" });
      expect(await repo.authenticate(h.db, "tls@example.test", "tls password 123")).toMatchObject({ id: b.user.id });
    } finally {
      await h.close();
      proto.sendSASLInitialResponseMessage = original;
    }
    expect(mechanisms.length).toBeGreaterThan(0);
    expect(new Set(mechanisms)).toEqual(new Set(["SCRAM-SHA-256-PLUS"]));
  }, 60_000);

  it("refuses a server whose certificate it cannot verify (sslmode=require verifies, as Neon's URLs expect)", async () => {
    const h = await repo.openDatabase(url("sslmode=require&channel_binding=require"));
    try {
      await expect(repo.ping(h.db)).rejects.toThrow();
    } finally {
      await h.close();
    }
  });
});

describe("hosted PostgreSQL URL parameters", () => {
  it("maps the URL parameters as documented", () => {
    const c = repo.pgPoolConfig("postgres://u:p@ep-x-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require", 5);
    expect(c.enableChannelBinding).toBe(true);
    expect(new URL(c.connectionString).searchParams.get("sslmode")).toBe("verify-full");
    expect(new URL(c.connectionString).searchParams.has("channel_binding")).toBe(false);
    expect(repo.pgPoolConfig("postgres://u@h/db?sslmode=require&uselibpqcompat=true").connectionString).toContain("sslmode=require");
    expect(repo.pgPoolConfig("postgres://u@h/db").enableChannelBinding).toBe(false);
  });
});
