/** ConversionPilot pure functions and the tracking script (run in a VM with a stubbed browser). */
import { describe, expect, it } from "vitest";
import { runInNewContext } from "node:vm";
import {
  assignVariant, computeFunnel, erfc, fnv1a, isBotUserAgent, matchesStep, normalCdf, normalizeOrigin, parseCollectPayload, TRACKING_SCRIPT,
  twoProportionTest, validateStep, type TrackedEvent,
} from "../src/index";

describe("assignment", () => {
  it("uses 32-bit FNV-1a", () => {
    expect(fnv1a("")).toBe(0x811c9dc5);
    expect(fnv1a("a")).toBe(0xe40c292c);
    expect(fnv1a("foobar")).toBe(0xbf9cf968);
  });

  it("is deterministic per visitor and splits visitors about evenly", () => {
    const v = ["control", "b"];
    expect(assignVariant("hero", "visitor-0001", v)).toBe(assignVariant("hero", "visitor-0001", v));
    let b = 0;
    for (let i = 0; i < 10_000; i++) if (assignVariant("hero", `v${i.toString(16).padStart(8, "0")}`, v) === "b") b++;
    expect(b).toBeGreaterThan(4700);
    expect(b).toBeLessThan(5300);
    // A different experiment key reshuffles visitors independently.
    let same = 0;
    for (let i = 0; i < 2000; i++) if (assignVariant("hero", `id${i}xxxxxx`, v) === assignVariant("pricing", `id${i}xxxxxx`, v)) same++;
    expect(same).toBeGreaterThan(850);
    expect(same).toBeLessThan(1150);
  });
});

describe("goals and funnels", () => {
  it("matches paths exactly or by prefix, and events by name", () => {
    expect(matchesStep({ kind: "path", match: "/thanks" }, { type: "pageview", name: null, path: "/thanks" })).toBe(true);
    expect(matchesStep({ kind: "path", match: "/thanks" }, { type: "pageview", name: null, path: "/thanks/more" })).toBe(false);
    expect(matchesStep({ kind: "path", match: "/docs/*" }, { type: "pageview", name: null, path: "/docs/a" })).toBe(true);
    expect(matchesStep({ kind: "path", match: "/docs/*" }, { type: "event", name: "x", path: "/docs/a" })).toBe(false);
    expect(matchesStep({ kind: "event", match: "signup" }, { type: "event", name: "signup", path: "/" })).toBe(true);
    expect(matchesStep({ kind: "event", match: "signup" }, { type: "pageview", name: null, path: "/signup" })).toBe(false);
  });

  it("counts a step only after the previous one, per visitor, and ignores events without a visitor", () => {
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const ev = (visitorId: string | null, path: string, s: number, name: string | null = null): TrackedEvent => ({ type: name ? "event" : "pageview", name, path, visitorId, at: at(s) });
    const events = [
      ev("a", "/", 1), ev("a", "/pricing", 2), ev("a", "/", 3, "signup"),       // all three steps
      ev("b", "/pricing", 1), ev("b", "/", 2),                                    // step 2 before step 1: only step 1
      ev("c", "/", 5), ev("c", "/pricing", 6),                                    // two steps
      ev(null, "/", 1), ev(null, "/pricing", 2), ev(null, "/", 3, "signup"),       // unlinkable
    ];
    const r = computeFunnel(events, [{ kind: "path", match: "/" }, { kind: "path", match: "/pricing" }, { kind: "event", match: "signup" }]);
    expect(r.visitorsConsidered).toBe(3);
    expect(r.steps.map((s) => s.visitors)).toEqual([3, 2, 1]);
    expect(r.steps[1]!.fromPrevious).toBeCloseTo(2 / 3);
    expect(r.steps[2]!.fromFirst).toBeCloseTo(1 / 3);
    expect(r.steps[0]!.fromPrevious).toBeNull();
  });

  it("validates steps the user types", () => {
    expect(validateStep("path", "/docs/*")).toMatchObject({ ok: true });
    expect(validateStep("path", "/a*b")).toMatchObject({ ok: false });
    expect(validateStep("path", "thanks")).toMatchObject({ ok: false });
    expect(validateStep("path", "/x?y=1")).toMatchObject({ ok: false });
    expect(validateStep("event", "signup:done")).toMatchObject({ ok: true });
    expect(validateStep("event", "<script>")).toMatchObject({ ok: false });
  });
});

describe("two-proportion test", () => {
  it("computes the normal tail correctly", () => {
    expect(erfc(1.96 / Math.SQRT2)).toBeCloseTo(0.04999579029644087, 6);
    expect(normalCdf(0)).toBeCloseTo(0.5, 7);
    expect(normalCdf(-1.959963984540054)).toBeCloseTo(0.025, 6);
  });

  it("matches reference values (computed independently with math.erfc)", () => {
    const r = twoProportionTest({ variant: "A", exposures: 1000, conversions: 200 }, { variant: "B", exposures: 1000, conversions: 250 });
    expect(r.state).toBe("significant");
    if (r.state === "not-enough-data") throw new Error("unexpected");
    expect(r.z).toBeCloseTo(2.677397763008329, 9);
    expect(r.pValue).toBeCloseTo(0.007419649261025694, 6);
    expect(r.interval[0]).toBeCloseTo(0.01346362168753984, 9);
    expect(r.interval[1]).toBeCloseTo(0.08653637831246014, 9);
    expect(r.difference).toBeCloseTo(0.05, 12);

    const n = twoProportionTest({ variant: "A", exposures: 500, conversions: 50 }, { variant: "B", exposures: 500, conversions: 55 });
    expect(n.state).toBe("no-significant-difference");
    if (n.state === "not-enough-data") throw new Error("unexpected");
    expect(n.pValue).toBeCloseTo(0.6060086207726982, 6);

    const neg = twoProportionTest({ variant: "A", exposures: 1000, conversions: 120 }, { variant: "B", exposures: 1000, conversions: 100 });
    if (neg.state === "not-enough-data") throw new Error("unexpected");
    expect(neg.z).toBeCloseTo(-1.4293008498232314, 9);
    expect(neg.pValue).toBeCloseTo(0.15291778186394617, 6);
    expect(neg.state).toBe("no-significant-difference");

    // Either side of the 5 % threshold: p = 0.0570 is not significant, p = 0.0488 is.
    const near = twoProportionTest({ variant: "A", exposures: 1000, conversions: 100 }, { variant: "B", exposures: 1000, conversions: 127 });
    if (near.state === "not-enough-data") throw new Error("unexpected");
    expect(near.pValue).toBeCloseTo(0.05699900019865407, 6);
    expect(near.state).toBe("no-significant-difference");
    const over = twoProportionTest({ variant: "A", exposures: 1000, conversions: 100 }, { variant: "B", exposures: 1000, conversions: 128 });
    if (over.state === "not-enough-data") throw new Error("unexpected");
    expect(over.pValue).toBeCloseTo(0.04883446084806069, 6);
    expect(over.state).toBe("significant");
  });

  it("says there is not enough data instead of computing on small samples", () => {
    // 99 exposures: below the minimum even though the rates differ a lot.
    const small = twoProportionTest({ variant: "A", exposures: 99, conversions: 10 }, { variant: "B", exposures: 99, conversions: 60 });
    expect(small.state).toBe("not-enough-data");
    if (small.state !== "not-enough-data") throw new Error("unexpected");
    expect(small.reasons.join(" ")).toMatch(/A has 99 of the 100 visitors/);
    // Enough visitors but too few conversions for the normal approximation.
    expect(twoProportionTest({ variant: "A", exposures: 5000, conversions: 9 }, { variant: "B", exposures: 5000, conversions: 40 }).state).toBe("not-enough-data");
    // Too few non-conversions.
    expect(twoProportionTest({ variant: "A", exposures: 200, conversions: 195 }, { variant: "B", exposures: 200, conversions: 150 }).state).toBe("not-enough-data");
    expect(() => twoProportionTest({ variant: "A", exposures: 10, conversions: 11 }, { variant: "B", exposures: 10, conversions: 1 })).toThrow();
  });
});

describe("collection payload", () => {
  const key = "abcdefghijklmnopqrstuvwx";
  it("accepts what the script sends and refuses anything else", () => {
    expect(parseCollectPayload(JSON.stringify({ k: key, t: "pageview", u: "/a", r: "News.Example", v: "0123456789abcdef" }))).toEqual({ ok: true, payload: { siteKey: key, type: "pageview", path: "/a", referrerHost: "news.example", visitorId: "0123456789abcdef" } });
    expect(parseCollectPayload(JSON.stringify({ k: key, t: "event", u: "/", n: "signup" }))).toMatchObject({ ok: true });
    expect(parseCollectPayload(JSON.stringify({ k: key, t: "exposure", u: "/", x: "hero", n: "b", v: "0123456789abcdef" }))).toMatchObject({ ok: true });
    for (const bad of [
      "not json", "[]", JSON.stringify({ k: "short", t: "pageview", u: "/" }),
      JSON.stringify({ k: key, t: "pageview", u: "https://x.example/a" }), JSON.stringify({ k: key, t: "pageview", u: "/a?email=x@y" }),
      JSON.stringify({ k: key, t: "pageview", u: "/", r: "https://ref.example/path" }), JSON.stringify({ k: key, t: "event", u: "/", n: "<img>" }),
      JSON.stringify({ k: key, t: "pageview", u: "/", v: "x" }), JSON.stringify({ k: key, t: "other", u: "/" }),
    ]) expect(parseCollectPayload(bad).ok, bad).toBe(false);
  });

  it("recognises automated clients and normalises origins", () => {
    for (const ua of ["", "curl/8.0", "Googlebot/2.1", "Mozilla/5.0 HeadlessChrome/120", "python-requests/2", "Mozilla/5.0 (compatible; bingbot/2.0)"]) expect(isBotUserAgent(ua), ua).toBe(true);
    expect(isBotUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36")).toBe(false);
    expect(normalizeOrigin("https://Example.com/")).toBe("https://example.com");
    expect(normalizeOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    for (const bad of ["example.com", "https://example.com/path", "ftp://example.com", "https://u:p@example.com"]) expect(normalizeOrigin(bad), bad).toBeNull();
  });
});

/** Runs the tracking script against a stubbed browser and returns what it sent. */
function runScript(o: { identity?: string; dnt?: boolean; gpc?: boolean; webdriver?: boolean; referrer?: string; key?: string } = {}) {
  const sent: Array<{ url: string; init: { body: string; credentials: string; method: string; headers: Record<string, string> } }> = [];
  const storage = new Map<string, string>();
  const storageCalls: string[] = [];
  const store = (name: string) => ({
    getItem: (k: string) => { storageCalls.push(`${name}.get`); return storage.get(k) ?? null; },
    setItem: (k: string, v: string) => { storageCalls.push(`${name}.set`); storage.set(k, v); },
  });
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const attrs: Record<string, string | undefined> = { "data-site": o.key ?? "abcdefghijklmnopqrstuvwx", "data-identity": o.identity };
  const location = { pathname: "/start", host: "shop.example" };
  const win: Record<string, unknown> = {
    location,
    crypto: { getRandomValues: (a: Uint8Array) => { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255; return a; } },
    sessionStorage: store("session"), localStorage: store("local"),
    fetch: (url: string, init: never) => { sent.push({ url, init }); return Promise.resolve({}); },
    history: { pushState(this: unknown, _s: unknown, _t: unknown, url: string) { location.pathname = url; } },
    addEventListener: (t: string, f: (e: unknown) => void) => { (listeners[t] ??= []).push(f); },
  };
  const document = {
    currentScript: { src: "https://sitesense.example/api/collect/script.js", getAttribute: (k: string) => attrs[k] ?? null },
    referrer: o.referrer ?? "",
    addEventListener: (t: string, f: (e: unknown) => void) => { (listeners[`doc:${t}`] ??= []).push(f); },
  };
  const navigator = { doNotTrack: o.dnt ? "1" : null, globalPrivacyControl: o.gpc === true, webdriver: o.webdriver === true };
  win.window = win;
  runInNewContext(TRACKING_SCRIPT, { window: win, document, navigator, URL, JSON, Date, Math, Uint8Array });
  return { sent, bodies: () => sent.map((s) => JSON.parse(s.init.body) as Record<string, unknown>), storageCalls, win, listeners, location };
}

describe("tracking script", () => {
  it("sends a pageview with the path only, no cookies, and stores nothing by default", () => {
    const r = runScript({ referrer: "https://news.example/story?id=1" });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]!.url).toBe("https://sitesense.example/api/collect");
    expect(r.sent[0]!.init.credentials).toBe("omit");
    expect(r.sent[0]!.init.headers["content-type"]).toBe("text/plain");
    expect(r.bodies()[0]).toEqual({ t: "pageview", r: "news.example", k: "abcdefghijklmnopqrstuvwx", u: "/start" });
    expect(r.storageCalls).toEqual([]);
    // Custom events and SPA navigations.
    const api = r.win.sitesense as { track: (n: string) => void; variant: (k: string, v: string[]) => string };
    api.track("signup");
    (r.win.history as { pushState: (a: unknown, b: unknown, c: string) => void }).pushState(null, "", "/next");
    expect(r.bodies().slice(1)).toEqual([{ t: "event", n: "signup", k: "abcdefghijklmnopqrstuvwx", u: "/start" }, { t: "pageview", k: "abcdefghijklmnopqrstuvwx", u: "/next" }]);
    // Without an identity, experiments show the first variant and report nothing.
    expect(api.variant("hero", ["control", "b"])).toBe("control");
    expect(r.sent).toHaveLength(3);
  });

  it("sends nothing at all under Do Not Track, Global Privacy Control or automation", () => {
    for (const o of [{ dnt: true }, { gpc: true }, { webdriver: true }, { key: "" }]) {
      const r = runScript({ ...o, identity: "local" });
      (r.win.sitesense as { track: (n: string) => void }).track("x");
      expect((r.win.sitesense as { variant: (k: string, v: string[]) => string }).variant("hero", ["control", "b"])).toBe("control");
      expect(r.sent, JSON.stringify(o)).toHaveLength(0);
      expect(r.storageCalls, JSON.stringify(o)).toEqual([]);
    }
  });

  it("assigns the same variant as the server, with a session or local visitor id", () => {
    for (const identity of ["session", "local"]) {
      const r = runScript({ identity });
      const api = r.win.sitesense as { variant: (k: string, v: string[]) => string };
      const pick = api.variant("hero-test", ["control", "b"]);
      const bodies = r.bodies();
      const vid = bodies[0]!.v as string;
      expect(vid).toMatch(/^[0-9a-f]{32}$/);
      expect(pick).toBe(assignVariant("hero-test", vid, ["control", "b"]));
      expect(bodies[1]).toMatchObject({ t: "exposure", x: "hero-test", n: pick, v: vid });
      expect(r.storageCalls[0]).toBe(`${identity}.get`);
      expect(parseCollectPayload(JSON.stringify(bodies[1])).ok).toBe(true);
    }
  });
});
