import type { Metadata } from "next";

const base = { openGraph: { type: "website" } };
export const metadata: Metadata = { ...base, description: "Team" };

export default function Team() {
  return <main>Team</main>;
}
