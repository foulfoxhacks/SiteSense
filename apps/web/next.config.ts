import type { NextConfig } from "next";
import { API_CSP } from "./lib/csp";

const securityHeaders = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];
// Pages get a per-request nonce CSP from proxy.ts. Everything else (API, files) gets a CSP that allows nothing.

const config: NextConfig = {
  transpilePackages: ["@sitesense/core", "@sitesense/crawling", "@sitesense/site-audit", "@sitesense/duplicate-sense", "@sitesense/policies", "@sitesense/autopilot", "@sitesense/database", "@sitesense/integrations", "@sitesense/competitor-graph", "@sitesense/keyword-brain", "@sitesense/rank-sense", "@sitesense/renderer", "@sitesense/conversion-pilot", "@sitesense/ai", "@sitesense/content", "@sitesense/adapters", "@sitesense/mcp", "@sitesense/plugins", "@sitesense/auth"],
  serverExternalPackages: ["@electric-sql/pglite", "pg", "playwright-core", "typescript"],
  poweredByHeader: false,
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders },
      { source: "/api/:path*", headers: [{ key: "Content-Security-Policy", value: API_CSP }] },
      { source: "/_next/:path*", headers: [{ key: "Content-Security-Policy", value: API_CSP }] },
    ];
  },
};
export default config;
