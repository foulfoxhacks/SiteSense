/**
 * `sitesense plugins` as a child process: keygen, sign, verify, hash and list, end to end with the
 * example plugin and a policy file. The private key is never printed.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { hashPluginFiles, treeHash } from "@sitesense/plugins";
import { removeDir } from "./fixtures/projects";

const ROOT = resolve(import.meta.dirname, "..");
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "ss-plugins-cli-")); });
afterAll(async () => { await removeDir(dir); });

function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string }> {
  const tsx = pathToFileURL(join(ROOT, "node_modules/tsx/dist/loader.mjs")).href;
  const base: Record<string, string> = { PATH: process.env.PATH ?? "" };
  for (const k of ["SYSTEMROOT", "ESBUILD_BINARY_PATH", "TEMP", "TMP"]) if (process.env[k]) base[k] = process.env[k]!;
  const child = spawn(process.execPath, ["--import", tsx, join(ROOT, "packages/cli/src/bin.ts"), "plugins", ...args], { cwd: dir, env: { ...base, ...env }, windowsHide: true });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  return new Promise((res) => child.on("exit", (code) => res({ code, out, err })));
}

describe("sitesense plugins", () => {
  it("keygen, sign, verify, hash and list a plugin under a policy that trusts the key", async () => {
    const keyFile = join(dir, "publisher.pem");
    const k = await cli(["keygen", "--out", keyFile]);
    expect(k.code, k.err).toBe(0);
    const pem = readFileSync(keyFile, "utf8");
    expect(pem).toMatch(/^-----BEGIN PRIVATE KEY-----/);
    expect(k.out).not.toContain(pem.split("\n")[1]!);
    if (process.platform !== "win32") expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    const publicKey = /Public key \(add to trustedKeys in the plugin policy\): (\S+)/.exec(k.out)![1]!;
    expect((await cli(["keygen", "--out", keyFile])).code).toBe(1);

    const plugins = join(dir, "plugins");
    const p = join(plugins, "placeholder-text");
    cpSync(join(ROOT, "examples/plugins/placeholder-text"), p, { recursive: true });
    const s = await cli(["sign", p, "--key", keyFile]);
    expect(s.code, s.err).toBe(0);
    expect(existsSync(join(p, "sitesense-plugin.sig.json"))).toBe(true);
    const hash = treeHash(await hashPluginFiles(p));
    expect(s.out).toContain(`tree hash ${hash}`);
    expect((await cli(["hash", p])).out.trim()).toBe(hash);

    const policy = join(dir, "policy.json");
    writeFileSync(policy, JSON.stringify({ trustedKeys: [publicKey], allowWeakNetworkIsolation: true }));
    const v = await cli(["verify", p], { SITESENSE_PLUGIN_POLICY: policy });
    expect(v.code, v.out + v.err).toBe(0);
    expect(v.out).toMatch(/^signed: Signed with trusted key [0-9a-f]{16}\./);

    const l = await cli(["list"], { SITESENSE_PLUGIN_DIR: plugins, SITESENSE_PLUGIN_POLICY: policy });
    expect(l.code, l.err).toBe(0);
    expect(l.out).toMatch(/placeholder-text 1\.0\.0: isolated \(own process, permission model/);
    expect(l.out).toContain("integrity: signed");
    expect(l.out).toContain("checks: plugin.placeholder-text.title");

    // A changed file: verify fails and list refuses the plugin.
    writeFileSync(join(p, "plugin.mjs"), readFileSync(join(p, "plugin.mjs"), "utf8") + "\n// changed\n");
    const v2 = await cli(["verify", p], { SITESENSE_PLUGIN_POLICY: policy });
    expect(v2.code).toBe(1);
    expect(v2.out).toMatch(/^tampered: Files differ from the signed list: plugin\.mjs/);
    const l2 = await cli(["list"], { SITESENSE_PLUGIN_DIR: plugins, SITESENSE_PLUGIN_POLICY: policy });
    expect(l2.out).toMatch(/placeholder-text \?: refused: Integrity check failed: Files differ from the signed list: plugin\.mjs/);
  }, 120_000);

  it("refuses an invalid policy instead of loading plugins with defaults", async () => {
    const policy = join(dir, "bad-policy.json");
    writeFileSync(policy, JSON.stringify({ plugins: { x: { capabilities: ["root"] } } }));
    const l = await cli(["list"], { SITESENSE_PLUGIN_DIR: dir, SITESENSE_PLUGIN_POLICY: policy });
    expect(l.code).toBe(1);
    expect(l.err).toMatch(/plugin policy: plugins\.x\.capabilities must list known capabilities/);
  }, 60_000);
});
