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
