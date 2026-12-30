import type { MetadataRoute } from "next";

/** SiteSense is a private application: ask crawlers not to index any of it (served at /robots.txt). */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
