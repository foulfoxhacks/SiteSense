/** /robots.txt asks crawlers to stay out of the whole app (audit, low-severity item). */
import { describe, expect, it } from "vitest";
import robots from "@/app/robots";

describe("/robots.txt", () => {
  it("disallows everything", () => {
    expect(robots()).toEqual({ rules: { userAgent: "*", disallow: "/" } });
  });
});
