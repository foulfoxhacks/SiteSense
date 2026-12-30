import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { assertPublicUrl, decryptSecret, encryptSecret, hashPassword, instanceAllowsPrivateNetwork, isPrivateAddress, normalizeUrl, pinnedLookup, redact, resolvePublicHost, safeFetch, smtpVerify, sameSite, UnsafeUrlError, verifyPassword } from "../src";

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

describe("SSRF guard: IPv6 encodings and ports (audit H1)", () => {
  it("rejects IPv4-mapped IPv6 in hex form as the URL parser produces it", async () => {
    expect(new URL("http://[::ffff:127.0.0.1]/").hostname).toBe("[::ffff:7f00:1]");
    for (const ip of ["::ffff:7f00:1", "[::ffff:7f00:1]", "::ffff:a9fe:a9fe", "::ffff:0a00:0001", "::ffff:127.0.0.1"]) expect(isPrivateAddress(ip), ip).toBe(true);
    await expect(assertPublicUrl("http://[::ffff:127.0.0.1]/")).rejects.toThrow(/non-public/);
    await expect(assertPublicUrl("http://[::ffff:169.254.169.254]/latest/meta-data")).rejects.toThrow(/non-public/);
    await expect(assertPublicUrl("http://ok.example/", { resolve: async () => ["::ffff:7f00:1"] })).rejects.toThrow(/non-public/);
  });
  it("rejects IPv4-compatible, SIIT, NAT64, 6to4 and Teredo forms of private addresses", () => {
    for (const ip of [
      "::7f00:1", "::127.0.0.1", "::a00:1", "::", "::1", "0:0:0:0:0:0:0:1",
      "::ffff:0:7f00:1", // SIIT
      "64:ff9b::7f00:1", "64:ff9b::10.0.0.1", "64:ff9b::a9fe:a9fe", "64:ff9b:1::1", // NAT64 (well-known and local-use)
      "2002:7f00:1::", "2002:c0a8:101::1", "2002:a9fe:a9fe::1", // 6to4
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", "2001::1", // Teredo
      "fe80::1", "fe80::1%eth0", "fc00::1", "fec0::1", "ff02::1", "100::1", "2001:db8::1", "3fff::1",
    ]) expect(isPrivateAddress(ip), ip).toBe(true);
  });
  it("rejects 0.0.0.0/8, multicast and broadcast IPv4", () => {
    for (const ip of ["0.0.0.0", "0.1.2.3", "224.0.0.1", "239.255.255.250", "255.255.255.255", "240.0.0.1"]) expect(isPrivateAddress(ip), ip).toBe(true);
  });
  it("still accepts public addresses, including NAT64 / 6to4 / mapped forms of public IPv4", () => {
    for (const ip of ["8.8.8.8", "2606:4700:4700::1111", "[2606:4700:4700::1111]", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "2002:808:808::1", "2a00:1450:4001:80b::200e"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });
  it("treats garbage as unsafe", () => {
    for (const ip of ["", "example.com", "1.2.3", "::ffff:999.1.1.1", "1:2:3:4:5:6:7:8:9"]) expect(isPrivateAddress(ip), ip).toBe(true);
  });
  it("restricts ports for public URLs, but not under the explicit private-network opt-in", async () => {
    const resolve = async () => ["93.184.216.34"];
    for (const ok of ["http://ok.example/", "https://ok.example:443/", "http://ok.example:80/", "http://ok.example:8080/", "https://ok.example:8443/", "http://ok.example:3000/"]) {
      await expect(assertPublicUrl(ok, { resolve }), ok).resolves.toBeUndefined();
    }
    for (const bad of ["http://ok.example:22/", "http://ok.example:25/", "http://ok.example:6379/", "http://ok.example:5432/", "http://ok.example:2375/", "http://ok.example:11211/"]) {
      await expect(assertPublicUrl(bad, { resolve }), bad).rejects.toThrow(/Port/);
    }
    await expect(assertPublicUrl("http://127.0.0.1:6379/", { allowPrivateNetwork: true })).resolves.toBeUndefined();
  });
});

describe("safeFetch connects only to the checked address (audit H2: DNS rebinding)", () => {
  let server: Server;
  let port = 0;
  const seen: Array<{ path: string; host: string | undefined }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      seen.push({ path: req.url ?? "", host: req.headers.host });
      if (req.url === "/hop") { res.writeHead(302, { location: `http://second.invalid:${port}/final` }); return res.end(); }
      res.end(`ok ${req.url}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("pinnedLookup answers with the checked addresses only, in both callback shapes", async () => {
    const lookup = pinnedLookup(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]);
    const all = await new Promise((r) => lookup("rebind.example", { all: true }, (_e, a) => r(a)));
    expect(all).toEqual([{ address: "93.184.216.34", family: 4 }, { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 }]);
    const one = await new Promise((r) => lookup("rebind.example", { family: 6 }, (_e, a, f) => r([a, f])));
    expect(one).toEqual(["2606:2800:220:1:248:1893:25c8:1946", 6]);
    const none = await new Promise((r) => pinnedLookup(["93.184.216.34"])("x", { family: 6 }, (e) => r(e?.code)));
    expect(none).toBe("ENOTFOUND");
  });

  it("resolves once per hop and connects to that answer, not to a later (rebound) one", async () => {
    // A rebinding resolver: the first answer for each name is the one that was checked; every later
    // answer points somewhere else (10.255.255.1, a private address nothing listens on). The names
    // end in .invalid, so the system resolver cannot answer for them either: the request can only
    // reach the server through the checked address.
    const calls: string[] = [];
    const resolve = async (host: string) => {
      calls.push(host);
      return calls.filter((h) => h === host).length === 1 ? ["127.0.0.1"] : ["10.255.255.1"];
    };
    const r = await safeFetch(`http://first.invalid:${port}/hop`, { resolve, allowPrivateNetwork: true, timeoutMs: 5000 });
    expect(await r.response.text()).toBe("ok /final");
    expect(r.hops).toEqual([{ url: `http://first.invalid:${port}/hop`, status: 302, location: `http://second.invalid:${port}/final` }]);
    expect(calls).toEqual(["first.invalid", "second.invalid"]);
    // The Host header is the URL's name, not the pinned address.
    expect(seen.slice(-2)).toEqual([{ path: "/hop", host: `first.invalid:${port}` }, { path: "/final", host: `second.invalid:${port}` }]);
  });

  it("refuses when the checked answer is private even if a later one would be public", async () => {
    let n = 0;
    const resolve = async () => (n++ === 0 ? ["127.0.0.1"] : ["93.184.216.34"]);
    await expect(safeFetch(`http://flip.example/`, { resolve })).rejects.toThrow(/non-public/);
    expect(n).toBe(1);
  });
});

describe("instance switch for private-network opt-ins (audit M4)", () => {
  async function withSwitch(value: string | undefined, fn: () => Promise<void>) {
    const old = process.env.SITESENSE_ALLOW_PRIVATE_NETWORK;
    if (value === undefined) delete process.env.SITESENSE_ALLOW_PRIVATE_NETWORK; else process.env.SITESENSE_ALLOW_PRIVATE_NETWORK = value;
    try { await fn(); } finally {
      if (old === undefined) delete process.env.SITESENSE_ALLOW_PRIVATE_NETWORK; else process.env.SITESENSE_ALLOW_PRIVATE_NETWORK = old;
    }
  }

  it("is off by default, and then a per-object opt-in has no effect anywhere in the guard", async () => {
    await withSwitch(undefined, async () => {
      expect(instanceAllowsPrivateNetwork()).toBe(false);
      await expect(assertPublicUrl("http://127.0.0.1:8080/", { allowPrivateNetwork: true })).rejects.toThrow(/non-public/);
      await expect(assertPublicUrl("http://169.254.169.254/latest/meta-data", { allowPrivateNetwork: true })).rejects.toThrow(/non-public/);
      await expect(assertPublicUrl("http://localhost:3000/", { allowPrivateNetwork: true })).rejects.toThrow(/local name/);
      await expect(resolvePublicHost("10.0.0.5", { allowPrivateNetwork: true })).rejects.toThrow(/non-public/);
      await expect(safeFetch("http://127.0.0.1:9/", { allowPrivateNetwork: true })).rejects.toThrow(/non-public/);
      await expect(smtpVerify({ host: "127.0.0.1", port: 9, security: "none", allowPrivateNetwork: true, timeoutMs: 2000 })).rejects.toThrow(/non-public/);
    });
    await withSwitch("0", async () => {
      await expect(assertPublicUrl("http://127.0.0.1/", { allowPrivateNetwork: true })).rejects.toThrow(/non-public/);
    });
  });

  it("lets the opt-in work when the operator turns the switch on, and always for operator-configured targets", async () => {
    await withSwitch("1", async () => {
      await expect(assertPublicUrl("http://127.0.0.1:8080/", { allowPrivateNetwork: true })).resolves.toBeUndefined();
    });
    await withSwitch(undefined, async () => {
      await expect(assertPublicUrl("http://127.0.0.1:8080/", { allowPrivateNetwork: true, operatorConfigured: true })).resolves.toBeUndefined();
      // Without the opt-in, operator configuration alone allows nothing private.
      await expect(assertPublicUrl("http://127.0.0.1:8080/", { operatorConfigured: true })).rejects.toThrow(/non-public/);
    });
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
