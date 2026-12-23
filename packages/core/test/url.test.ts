import { describe, expect, it } from "vitest";
import { assertPublicUrl, decryptSecret, encryptSecret, hashPassword, isPrivateAddress, normalizeUrl, redact, safeFetch, sameSite, UnsafeUrlError, verifyPassword } from "../src";

describe("normalizeUrl", () => {
  it("canonicalizes case, ports, fragments, tracking params and query order", () => {
    expect(normalizeUrl("HTTPS://Example.COM:443/a//b?b=2&utm_source=x&a=1#frag")).toBe("https://example.com/a/b?a=1&b=2");
    expect(normalizeUrl("../c", "https://example.com/a/b/")).toBe("https://example.com/a/c");
  });
  it("rejects non-http schemes", () => {
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("mailto:a@b.c")).toBeNull();
  });
});

describe("SSRF protection", () => {
  it("classifies private and public addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:127.0.0.1", "0.0.0.0"]) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("blocks loopback, metadata endpoints, local names and DNS rebinding to private IPs", async () => {
    await expect(assertPublicUrl("http://127.0.0.1/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl("http://169.254.169.254/latest/meta-data")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl("http://localhost:3000/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl("file:///etc/passwd")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl("http://user:pw@example.com/")).rejects.toBeInstanceOf(UnsafeUrlError);
    await expect(assertPublicUrl("http://evil.example/", { resolve: async () => ["93.184.216.34", "10.0.0.5"] })).rejects.toThrow(/non-public/);
    await expect(assertPublicUrl("http://ok.example/", { resolve: async () => ["93.184.216.34"] })).resolves.toBeUndefined();
  });
  it("re-validates every redirect hop", async () => {
    const fakeFetch = (async (url: string) =>
      url.startsWith("http://public.example") ? new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } }) : new Response("secret")) as typeof fetch;
    await expect(safeFetch("http://public.example/", { fetchImpl: fakeFetch, resolve: async () => ["93.184.216.34"] })).rejects.toThrow(UnsafeUrlError);
  });
});

describe("secrets", () => {
  const key = "k".repeat(40);
  it("round-trips encrypted credentials and detects tampering", () => {
    const env = encryptSecret("token-value", key);
    expect(env).not.toContain("token-value");
    expect(decryptSecret(env, key)).toBe("token-value");
    const parts = env.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptSecret(parts.join("."), key)).toThrow();
    expect(() => decryptSecret(env, "x".repeat(40))).toThrow();
  });
  it("treats hosts on different ports as different sites", () => {
    expect(sameSite("http://www.example.com/a", "https://example.com/b")).toBe(true);
    expect(sameSite("http://127.0.0.1:8080/", "http://127.0.0.1:8081/")).toBe(false);
    expect(sameSite("https://example.com:443/", "https://example.com/")).toBe(true);
  });
  it("hashes and verifies passwords", () => {
    const h = hashPassword("correct horse battery");
    expect(verifyPassword("correct horse battery", h)).toBe(true);
    expect(verifyPassword("wrong password!!", h)).toBe(false);
  });
  it("redacts secrets in log lines", () => {
    expect(redact('{"apiKey":"abc123","x":1}')).not.toContain("abc123");
    expect(redact("Authorization: Bearer-xyz")).not.toContain("Bearer-xyz");
    expect(redact("key ss_ABCDEFGHIJKLMNOPQRSTUV")).not.toContain("ABCDEFGHIJKLMNOP");
  });
});
