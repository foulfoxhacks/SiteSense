import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const web = (p: string) => fileURLToPath(new URL(`./apps/web/${p}`, import.meta.url));

export default defineConfig({
  // tsconfig keeps JSX for Next.js ("preserve"); tests that render web components need it compiled.
  oxc: { jsx: { runtime: "automatic" } },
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
    // beforeAll hooks start an embedded PGlite database and migrate it; with many test files starting
    // at once on a loaded machine that alone can exceed the 10 s default.
    hookTimeout: 60000,
    pool: "forks",
    // The suite's fixture servers listen on 127.0.0.1: run as a development instance that allows the
    // per-object private-network opt-in. Tests of the switch itself turn it off (packages/core/test/url.test.ts).
    env: { SITESENSE_ALLOW_PRIVATE_NETWORK: "1" }
  }
});
