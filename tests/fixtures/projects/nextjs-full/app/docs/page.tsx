import type { Metadata } from "next";

export const metadata: Metadata = {
  title: { absolute: "Documentation" },
  robots: "index, follow",
};

export default function Docs() {
  return <main>Docs</main>;
}
