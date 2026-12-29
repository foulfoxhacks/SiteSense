import type { Metadata } from "next";

export async function generateMetadata(): Promise<Metadata> {
  return {
    title: "Welcome",
    description: "Static values returned by generateMetadata",
  };
}

export default function Page() {
  return <main>Home</main>;
}
