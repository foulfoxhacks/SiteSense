import { defineConfig } from "astro/config";

export default defineConfig({
  site: "https://fixture.example",
  redirects: {
    "/old-blog": "/blog",
  },
});
