/**
 * SiteSense Heal — independent recovery supervisor.
 *
 * Deliberately depends on nothing but Node: it must keep working when the web
 * app, the worker or the database is down. It:
 *  - starts and supervises managed processes,
 *  - probes HTTP health endpoints,
 *  - restarts failed processes with exponential backoff (bounded),
 *  - opens a circuit after too many restarts in a window (stops the restart loop,
 *    raises a critical incident, retries once after a cooldown),
 *  - records incidents with evidence and recovery steps to JSON-lines files,
 *  - resolves incidents only after recovery is verified by a passing probe.
 * It never performs destructive data operations.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export interface ManagedProcess {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** HTTP endpoint that must return 2xx with JSON {ok:true}. */
  healthUrl?: string;
  /** Extra headers for the health probe (the web app's probe token, so it answers with details). */
  healthHeaders?: Record<string, string>;
}

export interface SupervisorOptions {
  processes: ManagedProcess[];
  stateDir: string;
  probeIntervalMs?: number;
  probeTimeoutMs?: number;
  /** Consecutive failed probes before the process is considered unhealthy. */
  failureThreshold?: number;
  maxRestarts?: number;
  restartWindowMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  circuitCooldownMs?: number;
  /**
   * Longest time after a (re)start during which failing probes do not count. The grace ends early at the
   * first passing probe, so a process that was healthy and then fails is restarted without waiting.
   */
  startupGraceMs?: number;
  /** How long a process gets to exit after SIGTERM before SIGKILL (restarts and shutdown). Default 10 s. */
  stopGraceMs?: number;
  /**
   * Called when a process's circuit opens (too many restarts in the window). The entry point uses it to
   * stop and exit non-zero, so a service manager (systemd Restart=on-failure) takes over. Without it
   * the supervisor waits circuitCooldownMs and tries once more.
   */
  onCircuitOpen?: (name: string) => void;
  /** incidents.jsonl is rotated to incidents.jsonl.1 when it grows past this. Default 5 MB. */
  incidentLogMaxBytes?: number;
  /** Evidence and recovery actions kept per incident (the first one and the most recent). Default 100. */
  maxIncidentEntries?: number;
  spawnImpl?: typeof spawn;
  fetchImpl?: typeof fetch;
  log?: (line: Record<string, unknown>) => void;
}

export interface Incident {
  id: string;
  component: string;
  severity: "critical" | "high" | "medium";
  status: "open" | "mitigating" | "resolved";
  title: string;
  evidence: Array<{ at: string; detail: string }>;
  recoveryActions: Array<{ at: string; action: string; ok: boolean; detail?: string }>;
  openedAt: string;
  resolvedAt?: string;
  summary?: string;
}

interface ProcState {
  def: ManagedProcess;
  child: ChildProcess | null;
  startedAt: number;
  /** A probe has passed since the last (re)start: the startup grace is over. */
  healthySinceStart: boolean;
  restarts: number[];
  consecutiveFailures: number;
  circuit: "closed" | "open" | "half-open";
  circuitOpenedAt: number;
  restartTimer: NodeJS.Timeout | null;
  lastProbe: { ok: boolean; at: string; detail: string } | null;
  stopping: boolean;
}

export class Supervisor {
  private procs = new Map<string, ProcState>();
  private incidents = new Map<string, Incident>();
  private probeTimer: NodeJS.Timeout | null = null;
  private statusTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  readonly o: Required<Omit<SupervisorOptions, "spawnImpl" | "fetchImpl" | "log" | "onCircuitOpen">> & Pick<SupervisorOptions, "spawnImpl" | "fetchImpl" | "log" | "onCircuitOpen">;

  constructor(opts: SupervisorOptions) {
    this.o = {
      probeIntervalMs: 10_000, probeTimeoutMs: 5_000, failureThreshold: 3, maxRestarts: 5, restartWindowMs: 10 * 60_000,
      backoffBaseMs: 1_000, backoffMaxMs: 60_000, circuitCooldownMs: 10 * 60_000, startupGraceMs: 30_000,
      stopGraceMs: 10_000, incidentLogMaxBytes: 5 * 1024 * 1024, maxIncidentEntries: 100, ...opts,
    };
    mkdirSync(this.o.stateDir, { recursive: true });
  }

  private log(msg: string, fields: Record<string, unknown> = {}) {
    (this.o.log ?? ((l) => process.stderr.write(JSON.stringify(l) + "\n")))({ ts: new Date().toISOString(), component: "recovery", msg, ...fields });
  }

  start() {
    for (const def of this.o.processes) {
      const st: ProcState = { def, child: null, startedAt: 0, healthySinceStart: false, restarts: [], consecutiveFailures: 0, circuit: "closed", circuitOpenedAt: 0, restartTimer: null, lastProbe: null, stopping: false };
      this.procs.set(def.name, st);
      this.launch(st);
    }
    this.probeTimer = setInterval(() => void this.probeAll(), this.o.probeIntervalMs);
    this.statusTimer = setInterval(() => this.writeStatus(), Math.min(this.o.probeIntervalMs, 15_000));
    this.writeStatus();
  }

  async stop() {
    this.stopped = true;
    if (this.probeTimer) clearInterval(this.probeTimer);
    if (this.statusTimer) clearInterval(this.statusTimer);
    await Promise.all([...this.procs.values()].map((st) => {
      st.stopping = true;
      if (st.restartTimer) clearTimeout(st.restartTimer);
      return st.child ? this.terminate(st.child) : Promise.resolve();
    }));
    this.writeStatus();
  }

  /** SIGTERM, then SIGKILL after stopGraceMs; resolves once the process has exited (or 5 s after SIGKILL). */
  private terminate(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise<void>((res) => {
      const hard = setTimeout(() => {
        this.log("process.kill", { pid: child.pid, after: "SIGTERM grace expired" });
        child.kill("SIGKILL");
      }, this.o.stopGraceMs);
      const giveUp = setTimeout(() => {
        this.log("process.exit-unconfirmed", { pid: child.pid });
        res();
      }, this.o.stopGraceMs + 5_000);
      child.once("exit", () => { clearTimeout(hard); clearTimeout(giveUp); res(); });
      child.kill("SIGTERM");
    });
  }

  /**
   * Replaces a process: the old one (if still running) must have exited before the new one starts, so
   * the new one does not fail on a port or lock the old one still holds (EADDRINUSE, db.lock).
   */
  private async relaunch(st: ProcState) {
    const old = st.child;
    if (old) {
      st.stopping = true;
      await this.terminate(old);
    }
    st.restartTimer = null;
    this.launch(st);
  }

  private launch(st: ProcState) {
    if (this.stopped) return;
    const s = this.o.spawnImpl ?? spawn;
    st.startedAt = Date.now();
    st.healthySinceStart = false;
    st.consecutiveFailures = 0;
    st.stopping = false;
    const child = s(st.def.command, st.def.args, { cwd: st.def.cwd, env: { ...process.env, ...st.def.env }, stdio: ["ignore", "inherit", "inherit"] });
    st.child = child;
    this.log("process.start", { name: st.def.name, pid: child.pid });
    child.on("error", (e) => this.onFailure(st, `spawn error: ${e.message}`));
    child.on("exit", (code, signal) => {
      if (st.child !== child) return;
      st.child = null;
      if (st.stopping || this.stopped) return;
      this.onFailure(st, `exited with code ${code}${signal ? ` signal ${signal}` : ""}`);
    });
  }

  private backoff(st: ProcState): number {
    return Math.min(this.o.backoffMaxMs, this.o.backoffBaseMs * 2 ** Math.max(0, st.restarts.length - 1));
  }

  private onFailure(st: ProcState, detail: string) {
    if (this.stopped) return;
    const inc = this.openIncident(st.def.name, `${st.def.name} is unavailable`, detail);
    if (st.restartTimer) return; // a restart is already scheduled
    const now = Date.now();
    st.restarts = st.restarts.filter((t) => now - t < this.o.restartWindowMs);
    if (st.circuit === "half-open" || st.restarts.length >= this.o.maxRestarts) {
      st.circuit = "open";
      st.circuitOpenedAt = now;
      inc.severity = "critical";
      this.addAction(inc, `circuit opened after ${st.restarts.length} restarts in window; automatic restarts paused for ${Math.round(this.o.circuitCooldownMs / 1000)}s`, false);
      this.log("circuit.open", { name: st.def.name });
      if (this.o.onCircuitOpen) {
        this.addAction(inc, "circuit opened: handing over to the service manager (supervisor exits non-zero)", false);
        this.writeStatus();
        this.o.onCircuitOpen(st.def.name);
        return;
      }
      st.restartTimer = setTimeout(() => {
        st.circuit = "half-open";
        this.addAction(inc, "circuit half-open: one trial restart", true);
        st.restarts.push(Date.now());
        void this.relaunch(st);
      }, this.o.circuitCooldownMs);
      return;
    }
    const delay = this.backoff(st);
    st.restarts.push(now);
    this.addAction(inc, `restart scheduled in ${delay}ms (attempt ${st.restarts.length}/${this.o.maxRestarts})`, true);
    // Unhealthy but still running: terminate (and wait for the exit) before relaunching.
    st.restartTimer = setTimeout(() => void this.relaunch(st), delay);
  }

  async probeAll() {
    await Promise.all([...this.procs.values()].map((st) => this.probe(st)));
    this.writeStatus();
  }

  private async probe(st: ProcState) {
    if (!st.def.healthUrl || !st.child || st.restartTimer) return;
    const inGrace = !st.healthySinceStart && Date.now() - st.startedAt < this.o.startupGraceMs;
    let ok = false;
    let detail = "";
    try {
      const res = await (this.o.fetchImpl ?? fetch)(st.def.healthUrl, { headers: st.def.healthHeaders, signal: AbortSignal.timeout(this.o.probeTimeoutMs) });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; checks?: unknown };
      ok = res.ok && body.ok === true;
      detail = `HTTP ${res.status} ${JSON.stringify(body.checks ?? body).slice(0, 300)}`;
    } catch (e) {
      detail = (e as Error).message;
    }
    st.lastProbe = { ok, at: new Date().toISOString(), detail };
    if (ok) {
      st.healthySinceStart = true;
      st.consecutiveFailures = 0;
      if (st.circuit !== "closed") st.circuit = "closed";
      this.resolveIncident(st.def.name, `Recovered: health probe passed (${detail})`);
      return;
    }
    if (inGrace) return;
    st.consecutiveFailures++;
    if (st.consecutiveFailures >= this.o.failureThreshold) this.onFailure(st, `health probe failed ${st.consecutiveFailures}x: ${detail}`);
    else this.openIncident(st.def.name, `${st.def.name} health degraded`, detail, "medium");
  }

  private openIncident(component: string, title: string, detail: string, severity: Incident["severity"] = "high"): Incident {
    let inc = this.incidents.get(component);
    if (!inc) {
      inc = { id: randomUUID(), component, severity, status: "open", title, evidence: [], recoveryActions: [], openedAt: new Date().toISOString() };
      this.incidents.set(component, inc);
      this.log("incident.open", { component, title });
    } else if (severity === "high" && inc.severity === "medium") {
      inc.severity = "high";
      inc.title = title;
    }
    inc.evidence.push({ at: new Date().toISOString(), detail });
    this.trim(inc.evidence);
    this.persistIncident(inc);
    return inc;
  }

  private addAction(inc: Incident, action: string, ok: boolean) {
    inc.status = "mitigating";
    inc.recoveryActions.push({ at: new Date().toISOString(), action, ok });
    this.trim(inc.recoveryActions);
    this.persistIncident(inc);
  }

  private resolveIncident(component: string, detail: string) {
    const inc = this.incidents.get(component);
    if (!inc) return;
    inc.status = "resolved";
    inc.resolvedAt = new Date().toISOString();
    const mins = ((Date.parse(inc.resolvedAt) - Date.parse(inc.openedAt)) / 60000).toFixed(1);
    inc.summary = `${inc.title}. Duration ${mins} min. ${inc.evidence.length} observations, ${inc.recoveryActions.length} recovery actions. First evidence: ${inc.evidence[0]?.detail}. ${detail}`;
    inc.evidence.push({ at: inc.resolvedAt, detail });
    this.trim(inc.evidence);
    this.persistIncident(inc);
    this.incidents.delete(component);
    this.log("incident.resolved", { component });
  }

  /** Keeps the first entry (what started it) and the most recent ones, so a long incident stays small. */
  private trim<T>(list: T[]) {
    const max = Math.max(2, this.o.maxIncidentEntries);
    if (list.length > max) list.splice(1, list.length - max);
  }

  /** Appends the incident's current state; rotates the file to incidents.jsonl.1 past incidentLogMaxBytes. */
  private persistIncident(inc: Incident) {
    const file = join(this.o.stateDir, "incidents.jsonl");
    try {
      if (statSync(file).size > this.o.incidentLogMaxBytes) renameSync(file, `${file}.1`);
    } catch { /* no file yet */ }
    try {
      appendFileSync(file, JSON.stringify(inc) + "\n");
    } catch (e) {
      this.log("incident.write-failed", { error: (e as Error).message });
    }
  }

  status() {
    return {
      updatedAt: new Date().toISOString(),
      supervisorPid: process.pid,
      processes: [...this.procs.values()].map((st) => ({
        name: st.def.name, pid: st.child?.pid ?? null, running: !!st.child && st.child.exitCode === null, circuit: st.circuit,
        restartsInWindow: st.restarts.filter((t) => Date.now() - t < this.o.restartWindowMs).length, lastProbe: st.lastProbe,
        uptimeSec: st.child ? Math.round((Date.now() - st.startedAt) / 1000) : 0,
      })),
      openIncidents: [...this.incidents.values()].map((i) => ({ id: i.id, component: i.component, severity: i.severity, status: i.status, title: i.title })),
    };
  }

  private writeStatus() {
    try {
      writeFileSync(join(this.o.stateDir, "status.json"), JSON.stringify(this.status(), null, 2));
    } catch (e) {
      this.log("status.write-failed", { error: (e as Error).message });
    }
  }
}
