import type { Metadata } from "next";

export const metadata = {
  title: { default: "Features", template: "%s | Fixture" },
  alternates: { canonical: "https://fixture.example/features" },
} satisfies Metadata;

export default function Features() {
  return <main>Features</main>;
}
