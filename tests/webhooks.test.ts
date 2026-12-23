/** Signed webhook deliveries through the Execution Fabric, against a real local HTTP receiver. */
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import * as repo from "@sitesense/database";
import { eventMatches, signWebhook, verifyWebhookSignature } from "@sitesense/core";
import { runOnce, WEBHOOK_USER_AGENT } from "@sitesense/autopilot";
import { freshDb, seedWorkspace } from "./helpers";

const KEY = "webhook-test-secret-key-0123456789abcdef";
let h: repo.DbHandle;
let server: Server;
let base: string;
let received: Array<{ headers: IncomingHttpHeaders; body: string; path: string }> = [];
let reply = 200;

beforeAll(async () => {
  process.env.SITESENSE_SECRET_KEY = KEY;
  h = await freshDb();
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ headers: req.headers, body, path: req.url ?? "" });
      if (req.url === "/redirect") res.writeHead(302, { location: "/hook" }).end();
      else res.writeHead(reply).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await h.close();
  await new Promise((r) => server.close(r));
});
beforeEach(() => { received = []; reply = 200; });

const drain = async () => { while (await runOnce(h.db, "hook-worker", 60_000)); };
const releaseBackoff = () => h.db.update(repo.schema.jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(repo.schema.jobs.type, repo.WEBHOOK_JOB));

describe("signatures", () => {
  it("verify only the exact body, secret and a fresh timestamp", () => {
    const now = 1_800_000_000;
    const sig = signWebhook("s3cret", now, '{"a":1}');
    expect(verifyWebhookSignature("s3cret", String(now), sig, '{"a":1}', 300, now)).toBe(true);
    expect(verifyWebhookSignature("s3cret", String(now), sig, '{"a":2}', 300, now)).toBe(false);
    expect(verifyWebhookSignature("other", String(now), sig, '{"a":1}', 300, now)).toBe(false);
    expect(verifyWebhookSignature("s3cret", String(now), sig, '{"a":1}', 300, now + 301)).toBe(false);
    expect(verifyWebhookSignature("s3cret", null, sig, '{"a":1}')).toBe(false);
  });
  it("match event patterns", () => {
    expect(eventMatches(["notification.*"], "notification.action")).toBe(true);
    expect(eventMatches(["notification.action"], "notification.crawl")).toBe(false);
    expect(eventMatches(["*"], "anything")).toBe(true);
  });
});

describe("deliveries", () => {
  it("sends a signed POST for subscribed notifications and stores the secret encrypted", async () => {
    const s = await seedWorkspace(h);
    const { webhook, secret } = await repo.createWebhook(h.db, s.workspace.id, { url: `${base}/hook`, events: ["notification.*"], allowPrivateNetwork: true }, KEY);
    const [stored] = await h.db.select().from(repo.schema.webhooks).where(eq(repo.schema.webhooks.id, webhook.id));
    expect(stored!.secretEnvelope).not.toContain(secret);
    expect(JSON.stringify(await repo.listWebhooks(h.db, s.workspace.id))).not.toContain("secretEnvelope");

    await repo.notify(h.db, s.workspace.id, { kind: "action", severity: "info", title: "Crawl succeeded" });
    await drain();
    expect(received).toHaveLength(1);
    const r = received[0]!;
    expect(r.headers["user-agent"]).toBe(WEBHOOK_USER_AGENT);
    expect(r.headers["x-sitesense-event"]).toBe("notification.action");
    expect(verifyWebhookSignature(secret, r.headers["x-sitesense-timestamp"] as string, r.headers["x-sitesense-signature"] as string, r.body)).toBe(true);
    const body = JSON.parse(r.body);
    expect(body).toMatchObject({ event: "notification.action", workspaceId: s.workspace.id, data: { title: "Crawl succeeded", severity: "info" } });
    const [d] = await repo.listDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "succeeded", attempts: 1, responseStatus: 200 });
    expect(body.id).toBe(d!.d.id);
  });

  it("does not deliver unsubscribed events or to other workspaces", async () => {
    const a = await seedWorkspace(h);
    const b = await seedWorkspace(h);
    await repo.createWebhook(h.db, a.workspace.id, { url: `${base}/hook`, events: ["notification.crawl"], allowPrivateNetwork: true }, KEY);
    await repo.notify(h.db, a.workspace.id, { kind: "action", severity: "info", title: "not subscribed" });
    await repo.notify(h.db, b.workspace.id, { kind: "crawl", severity: "info", title: "other workspace" });
    await drain();
    expect(received).toHaveLength(0);
  });

  it("retries failed deliveries with backoff, then marks them failed", async () => {
    const s = await seedWorkspace(h);
    const { webhook } = await repo.createWebhook(h.db, s.workspace.id, { url: `${base}/hook`, events: ["*"], allowPrivateNetwork: true }, KEY);
    reply = 500;
    await repo.emitEvent(h.db, s.workspace.id, "test.ping", { n: 1 });
    for (let i = 0; i < 5; i++) { await drain(); await releaseBackoff(); }
    await drain();
    expect(received).toHaveLength(5);
    const [d] = await repo.listDeliveries(h.db, s.workspace.id);
    expect(d!.d).toMatchObject({ status: "failed", attempts: 5, responseStatus: 500 });
    expect((await repo.listWebhooks(h.db, s.workspace.id)).find((w) => w.id === webhook.id)!.consecutiveFailures).toBe(1);
    // A later success resets the failure count.
    reply = 204;
    await repo.emitEvent(h.db, s.workspace.id, "test.ping", { n: 2 });
    await drain();
    expect((await repo.listWebhooks(h.db, s.workspace.id)).find((w) => w.id === webhook.id)!.consecutiveFailures).toBe(0);
  });

  it("refuses private addresses unless the webhook opted in, and never follows redirects", async () => {
    const s = await seedWorkspace(h);
    await repo.createWebhook(h.db, s.workspace.id, { url: `${base}/hook`, events: ["*"] }, KEY);
    await repo.emitEvent(h.db, s.workspace.id, "test.ping", {});
    await drain();
    expect(received).toHaveLength(0);
    const [blocked] = await repo.listDeliveries(h.db, s.workspace.id);
    expect(blocked!.d.error).toMatch(/non-public address/);

    const t = await seedWorkspace(h);
    await repo.createWebhook(h.db, t.workspace.id, { url: `${base}/redirect`, events: ["*"], allowPrivateNetwork: true }, KEY);
    await repo.emitEvent(h.db, t.workspace.id, "test.ping", {});
    await drain();
    expect(received.map((r) => r.path)).toEqual(["/redirect"]);
    const [redirected] = await repo.listDeliveries(h.db, t.workspace.id);
    expect(redirected!.d.error).toMatch(/do not follow redirects/);
  });

  it("disables a webhook after repeated failed deliveries", async () => {
    const s = await seedWorkspace(h);
    const { webhook } = await repo.createWebhook(h.db, s.workspace.id, { url: `${base}/hook`, events: ["*"], allowPrivateNetwork: true }, KEY);
    await h.db.update(repo.schema.webhooks).set({ consecutiveFailures: repo.WEBHOOK_DISABLE_AFTER - 1 }).where(eq(repo.schema.webhooks.id, webhook.id));
    reply = 500;
    await repo.emitEvent(h.db, s.workspace.id, "test.ping", {});
    for (let i = 0; i < 5; i++) { await drain(); await releaseBackoff(); }
    const w = (await repo.listWebhooks(h.db, s.workspace.id)).find((x) => x.id === webhook.id)!;
    expect(w.enabled).toBe(false);
    received = [];
    await repo.emitEvent(h.db, s.workspace.id, "test.ping", {});
    await drain();
    expect(received).toHaveLength(0);
  });
});
