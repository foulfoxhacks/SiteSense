import type { MetadataRoute } from "next";

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: "https://fixture.example/", lastModified: new Date(), priority: 1 },
    { url: "https://fixture.example/docs" },
  ];
}
