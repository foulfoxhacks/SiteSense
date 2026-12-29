import type { Metadata } from "next";

export async function generateMetadata(): Promise<Metadata> {
  const res = await fetch("https://cms.invalid/news");
  if (!res.ok) return { title: "News" };
  const data = (await res.json()) as { title: string };
  return { title: data.title };
}

export default function News() {
  return <main>News</main>;
}
