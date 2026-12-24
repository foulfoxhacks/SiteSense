/** Content Security Policy: per-request nonces, no 'unsafe-inline' outside development. */
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { API_CSP, buildCsp } from "@/lib/csp";
import { proxy, config } from "../proxy";
import nextConfig from "../next.config";

const directive = (csp: string, name: string) => csp.split(";").map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) ?? "";

describe("content security policy", () => {
  it("allows no inline script or style without the nonce in production", () => {
    const csp = buildCsp("abc123==", false);
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(directive(csp, "script-src")).toBe("script-src 'self' 'nonce-abc123==' 'strict-dynamic'");
    expect(directive(csp, "style-src")).toBe("style-src 'self' 'nonce-abc123=='");
    expect(directive(csp, "object-src")).toBe("object-src 'none'");
    expect(directive(csp, "frame-ancestors")).toBe("frame-ancestors 'none'");
    // Forms post only to SiteSense, plus the redirect to Google's consent screen when connecting Search Console.
    expect(directive(csp, "form-action")).toBe("form-action 'self' https://accounts.google.com");
  });

  it("proxy sets the same fresh nonce policy on the request (for Next.js) and the response", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const res = proxy(new NextRequest("http://127.0.0.1/app/audit"));
      const csp = res.headers.get("content-security-policy")!;
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(directive(csp, "script-src"))?.[1];
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/); // 16 random bytes
      seen.add(nonce!);
      // NextResponse.next({ request: { headers } }) forwards overridden request headers as x-middleware-request-*.
      expect(res.headers.get("x-middleware-request-content-security-policy")).toBe(csp);
      expect(res.headers.get("x-middleware-request-x-nonce")).toBe(nonce);
      expect(csp).not.toContain("unsafe-inline");
    }
    expect(seen.size).toBe(3);
  });

  it("adds Cloudflare Turnstile's script and frame source only on the sign-in pages, and only when it is configured", () => {
    const off = buildCsp("n1==", false);
    expect(off).not.toContain("challenges.cloudflare.com");
    expect(directive(off, "frame-src")).toBe("");
    const on = buildCsp("n1==", false, { turnstile: true });
    expect(directive(on, "script-src")).toBe("script-src 'self' 'nonce-n1==' 'strict-dynamic' https://challenges.cloudflare.com");
    expect(directive(on, "frame-src")).toBe("frame-src https://challenges.cloudflare.com");
    // Nothing else is widened: no inline code, connections and forms stay on SiteSense.
    expect(on).not.toContain("unsafe-inline");
    expect(directive(on, "connect-src")).toBe("connect-src 'self'");
    expect(directive(on, "style-src")).toBe(directive(off, "style-src"));
    expect(directive(on, "form-action")).toBe(directive(off, "form-action"));

    const before = process.env.TURNSTILE_SITE_KEY;
    try {
      delete process.env.TURNSTILE_SITE_KEY;
      expect(proxy(new NextRequest("http://127.0.0.1/login")).headers.get("content-security-policy")).not.toContain("cloudflare");
      process.env.TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
      expect(directive(proxy(new NextRequest("http://127.0.0.1/login")).headers.get("content-security-policy")!, "frame-src")).toBe("frame-src https://challenges.cloudflare.com");
      expect(directive(proxy(new NextRequest("http://127.0.0.1/forgot-password")).headers.get("content-security-policy")!, "frame-src")).toBe("frame-src https://challenges.cloudflare.com");
      for (const p of ["/app", "/app/account", "/setup", "/reset-password"]) expect(proxy(new NextRequest(`http://127.0.0.1${p}`)).headers.get("content-security-policy"), p).not.toContain("cloudflare");
    } finally {
      if (before === undefined) delete process.env.TURNSTILE_SITE_KEY;
      else process.env.TURNSTILE_SITE_KEY = before;
    }
  });

  it("covers pages but not API routes or build assets", () => {
    const re = new RegExp(`^${config.matcher[0]!.source.replace("/((?!", "/(?!(?:").replace(").*)", ")).*")}$`);
    for (const p of ["/", "/login", "/app", "/app/settings/email"]) expect(re.test(p), p).toBe(true);
    for (const p of ["/api/v1/websites", "/_next/static/chunks/a.js"]) expect(re.test(p), p).toBe(false);
  });

  it("static headers no longer carry the old inline-allowing policy; API routes get one that allows nothing", async () => {
    const rules = await nextConfig.headers!();
    const all = JSON.stringify(rules);
    expect(all).not.toContain("unsafe-inline");
    const api = rules.find((r) => r.source === "/api/:path*")!;
    expect(api.headers).toEqual([{ key: "Content-Security-Policy", value: API_CSP }]);
    expect(API_CSP).toContain("default-src 'none'");
  });
});
