import type { Metadata } from "next";

export async function generateMetadata(): Promise<Metadata> {
  return { title: `Pricing ${new Date().getFullYear()}` };
}

export default function Pricing() {
  return <main>Pricing</main>;
}
