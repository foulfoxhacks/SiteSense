import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { EventEmitter } from "node:events";
import type { spawn } from "node:child_process";
import { Supervisor, type Incident } from "../src/supervisor";
import { startupGraceMs, webModeFor } from "../src/web-mode";

const tmp = () => mkdtempSync(join(tmpdir(), "ss-rec-"));
const incidents = (dir: string): Incident[] => (existsSync(join(dir, "incidents.jsonl")) ? readFileSync(join(dir, "incidents.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quiet = () => undefined;

describe("recovery supervisor", () => {
  it("restarts a crashing process with backoff, then opens the circuit", async () => {
    const dir = tmp();
    const sup = new Supervisor({ stateDir: dir, log: quiet, processes: [{ name: "crasher", command: process.execPath, args: ["-e", "process.exit(3)"] }], backoffBaseMs: 20, maxRestarts: 3, circuitCooldownMs: 60_000, probeIntervalMs: 50 });
    sup.start();
    // Wait for the circuit rather than a fixed time: spawning four Node processes can take more than
    // a second on a loaded Windows machine (the full suite runs in parallel).
    for (const until = Date.now() + 15_000; Date.now() < until && sup.status().processes[0]!.circuit !== "open";) await sleep(50);
    await sleep(200); // a further restart after the circuit opened would show up here
    const s = sup.status();
    await sup.stop();
    expect(s.processes[0]!.circuit).toBe("open");
    expect(s.processes[0]!.restartsInWindow).toBe(3);
    const last = incidents(dir).at(-1)!;
    expect(last.severity).toBe("critical");
    expect(last.evidence.some((e) => e.detail.includes("exited with code 3"))).toBe(true);
    expect(last.recoveryActions.some((a) => a.action.startsWith("circuit opened"))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, "status.json"), "utf8")).openIncidents.length).toBe(1);
  });

  it("detects a failing health endpoint, restarts, and resolves only after a passing probe", async () => {
    let healthy = false;
    const srv = createServer((_, res) => res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ ok: healthy })));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    const dir = tmp();
    const sup = new Supervisor({ stateDir: dir, log: quiet, startupGraceMs: 0, failureThreshold: 2, probeIntervalMs: 40, backoffBaseMs: 20,
      processes: [{ name: "web", command: process.execPath, args: ["-e", "setInterval(()=>{}, 1000)"], healthUrl: url }] });
    sup.start();
    await sleep(400);
    const restarted = incidents(dir).some((i) => i.recoveryActions.some((a) => a.action.startsWith("restart scheduled")));
    expect(restarted).toBe(true);
    healthy = true;
    await sleep(300);
    await sup.stop();
    srv.close();
    const final = incidents(dir).at(-1)!;
    expect(final.status).toBe("resolved");
    expect(final.summary).toMatch(/Recovered: health probe passed/);
    expect(sup.status().openIncidents).toEqual([]);
  });

  it("waits for the old process to exit (SIGKILL after the grace period) before relaunching (audit M5)", async () => {
    // Fake children: they ignore SIGTERM and exit only on SIGKILL, like a server stuck in shutdown.
    const timeline: string[] = [];
    const children: Array<EventEmitter & { signals: string[] }> = [];
    const spawnImpl = (() => {
      const n = children.length + 1;
      const c = Object.assign(new EventEmitter(), {
        pid: 1000 + n, exitCode: null as number | null, signalCode: null as string | null, signals: [] as string[],
        kill(sig: string) {
          this.signals.push(sig);
          if (sig === "SIGKILL") setTimeout(() => { c.signalCode = "SIGKILL"; timeline.push(`exit ${n}`); c.emit("exit", null, "SIGKILL"); }, 5);
          return true;
        },
      });
      children.push(c);
      timeline.push(`spawn ${n}`);
      return c;
    }) as unknown as typeof spawn;
    const fetchImpl = (async () => new Response(JSON.stringify({ ok: false }), { status: 503 })) as typeof fetch;
    const dir = tmp();
    const sup = new Supervisor({ stateDir: dir, log: quiet, spawnImpl, fetchImpl, startupGraceMs: 0, failureThreshold: 1, probeIntervalMs: 20, backoffBaseMs: 10, stopGraceMs: 150, maxRestarts: 10,
      processes: [{ name: "web", command: "x", args: [], healthUrl: "http://127.0.0.1:1/api/health" }] });
    sup.start();
    for (const until = Date.now() + 10_000; Date.now() < until && children.length < 2;) await sleep(10);
    await sup.stop();
    expect(children.length).toBeGreaterThanOrEqual(2);
    expect(children[0]!.signals.slice(0, 2)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(timeline.indexOf("exit 1")).toBeGreaterThanOrEqual(0);
    expect(timeline.indexOf("exit 1")).toBeLessThan(timeline.indexOf("spawn 2"));
  });

  it("hands over to the service manager when the circuit opens (audit M5)", async () => {
    const dir = tmp();
    const opened: string[] = [];
    const sup = new Supervisor({ stateDir: dir, log: quiet, processes: [{ name: "crasher", command: process.execPath, args: ["-e", "process.exit(3)"] }], backoffBaseMs: 20, maxRestarts: 2, circuitCooldownMs: 50, probeIntervalMs: 50, onCircuitOpen: (n) => opened.push(n) });
    sup.start();
    for (const until = Date.now() + 15_000; Date.now() < until && !opened.length;) await sleep(50);
    await sleep(300); // with the hand-over there is no half-open trial restart after the 50 ms cooldown
    const s = sup.status();
    await sup.stop();
    expect(opened).toEqual(["crasher"]);
    expect(s.processes[0]!.circuit).toBe("open");
    expect(incidents(dir).at(-1)!.recoveryActions.some((a) => a.action.includes("handing over to the service manager"))).toBe(true);
    expect(incidents(dir).at(-1)!.recoveryActions.some((a) => a.action.includes("half-open"))).toBe(false);
  });

  it("bounds incident growth: trims long incidents and rotates incidents.jsonl (audit M5)", async () => {
    let healthy = false;
    const srv = createServer((_, res) => res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ ok: healthy })));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    const dir = tmp();
    // A degraded process that never reaches the failure threshold: one observation per probe.
    const sup = new Supervisor({ stateDir: dir, log: quiet, startupGraceMs: 0, failureThreshold: 1_000_000, probeIntervalMs: 5, incidentLogMaxBytes: 4_000, maxIncidentEntries: 5,
      processes: [{ name: "web", command: process.execPath, args: ["-e", "setInterval(()=>{}, 1000)"], healthUrl: url }] });
    sup.start();
    for (const until = Date.now() + 15_000; Date.now() < until && !existsSync(join(dir, "incidents.jsonl.1"));) await sleep(20);
    healthy = true;
    await sleep(100);
    await sup.stop();
    srv.close();
    expect(existsSync(join(dir, "incidents.jsonl.1"))).toBe(true);
    const lines = [...readFileSync(join(dir, "incidents.jsonl.1"), "utf8").trim().split("\n"), ...readFileSync(join(dir, "incidents.jsonl"), "utf8").trim().split("\n")].map((l) => JSON.parse(l) as Incident);
    expect(Math.max(...lines.map((i) => i.evidence.length))).toBeLessThanOrEqual(5);
    expect(readFileSync(join(dir, "incidents.jsonl.1")).length).toBeLessThan(4_000 + 2_000);
  });

  it("refuses SITESENSE_WEB_MODE=start without a production build instead of running next dev (audit M5)", () => {
    expect(webModeFor("start", false)).toMatchObject({ error: expect.stringMatching(/no production build/) });
    expect(webModeFor("start", true)).toEqual({ mode: "start" });
    expect(webModeFor("dev", false)).toEqual({ mode: "dev" });
    expect(webModeFor(undefined, false)).toEqual({ mode: "dev" });
    expect(webModeFor(undefined, true)).toEqual({ mode: "start" });
    expect(webModeFor("prod", true)).toMatchObject({ error: expect.any(String) });
  });
  it("does not restart a slow starter during the startup grace, and ends the grace at the first passing probe", async () => {
    let healthy = false;
    const srv = createServer((_, res) => res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ ok: healthy })));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
    const dir = tmp();
    const restartsScheduled = () => incidents(dir).flatMap((i) => i.recoveryActions).filter((a) => a.action.startsWith("restart scheduled")).length;
    const sup = new Supervisor({ stateDir: dir, log: quiet, startupGraceMs: 60_000, failureThreshold: 2, probeIntervalMs: 30, backoffBaseMs: 20,
      processes: [{ name: "web", command: process.execPath, args: ["-e", "setInterval(()=>{}, 1000)"], healthUrl: url }] });
    sup.start();
    await sleep(400); // ~13 failing probes, far past the threshold, but still starting up
    expect(restartsScheduled()).toBe(0);
    healthy = true;
    await sleep(150);
    healthy = false; // it was healthy once: failures count now, although the 60 s limit has not passed
    await sleep(400);
    await sup.stop();
    srv.close();
    expect(restartsScheduled()).toBeGreaterThan(0);
  });

  it("reads the startup grace limit from SITESENSE_STARTUP_GRACE_MS within bounds", () => {
    expect(startupGraceMs(undefined, "start")).toBe(120_000);
    expect(startupGraceMs(undefined, "dev")).toBe(180_000);
    expect(startupGraceMs("90000", "start")).toBe(90_000);
    expect(startupGraceMs("", "start")).toBe(120_000);
    expect(startupGraceMs("abc", "start")).toBe(120_000);
    expect(startupGraceMs("100", "start")).toBe(120_000); // below 5 s
    expect(startupGraceMs(String(60 * 60_000), "start")).toBe(120_000); // above 15 min
  });
});
