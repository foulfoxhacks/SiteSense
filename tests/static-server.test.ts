/** The preview/test static server: 127.0.0.1 only, GET/HEAD only, confined to its folder, no dot files, sandbox CSP. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import http from "node:http";
import { startStaticServer, type StaticServer } from "@sitesense/adapters";
import { copyProject, removeDir } from "./fixtures/projects";

let root: string, outside: string, s: StaticServer;
beforeAll(async () => {
  root = await copyProject("static-site");
  outside = await mkdtemp(join(tmpdir(), "ss-outside-"));
  await writeFile(join(outside, "secret.txt"), "outside secret");
  await mkdir(join(root, ".git"));
  await writeFile(join(root, ".git", "config"), "x");
  await writeFile(join(root, ".env"), "SECRET=1");
  await writeFile(join(root, "img", "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]));
  await symlink(outside, join(root, "escape"), "junction");
  s = await startStaticServer(root);
});
afterAll(async () => { await s.close(); await removeDir(root); await removeDir(outside); });

/** Raw request, so paths like /../ reach the server unnormalized. */
const raw = (method: string, path: string) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port: s.port, method, path }, (res) => {
    const chunks: Buffer[] = [];
    res.on("data", (c) => chunks.push(c));
    res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
  });
  req.on("error", reject);
  req.end();
});

describe("static server", () => {
  it("binds to 127.0.0.1 and serves pages the way the static adapter maps them", async () => {
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const home = await raw("GET", "/");
    expect(home.status).toBe(200);
    expect(home.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(home.body.toString()).toContain("<title>Home</title>");
    expect((await raw("GET", "/about")).body.toString()).toContain("<h1>About</h1>");
    expect((await raw("GET", "/blog/")).status).toBe(200);
    expect(home.headers["content-security-policy"]).toMatch(/^sandbox;.*script-src 'none'/);
    expect(home.headers["x-content-type-options"]).toBe("nosniff");
    expect(home.headers["cache-control"]).toBe("no-store");
  });

  it("serves binary files byte for byte", async () => {
    const r = await raw("GET", "/img/pixel.png");
    expect(r.headers["content-type"]).toBe("image/png");
    expect([...r.body]).toEqual([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
  });

  it("refuses other methods, traversal, dot files, links out of the folder and missing pages", async () => {
    expect((await raw("POST", "/")).status).toBe(405);
    expect((await raw("PUT", "/index.html")).status).toBe(405);
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%2fsecret.txt", "/.env", "/.git/config", "/escape/secret.txt", "/nope", "/%00"]) {
      const r = await raw("GET", p);
      expect(r.status, p).toBeGreaterThanOrEqual(400);
      expect(r.body.toString(), p).not.toContain("secret");
    }
    const head = await raw("HEAD", "/");
    expect(head.status).toBe(200);
    expect(head.body.length).toBe(0);
  });
});
