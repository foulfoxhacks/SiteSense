import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const web = (p: string) => fileURLToPath(new URL(`./apps/web/${p}`, import.meta.url));

export default defineConfig({
  resolve: {
    // Lets tests import the web app's route handlers directly (apps/web/test).
    alias: [
      { find: /^@\/(.*)$/, replacement: web("$1") },
      { find: /^server-only$/, replacement: web("test/server-only-stub.ts") },
      { find: /^next\/server$/, replacement: web("node_modules/next/server.js") },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts", "apps/*/test/**/*.test.ts", "tests/**/*.test.ts"],
    testTimeout: 30000,
    pool: "forks"
  }
});
