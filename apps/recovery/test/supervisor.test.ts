import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Supervisor, type Incident } from "../src/supervisor";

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
});
