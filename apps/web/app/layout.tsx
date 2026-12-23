import type { Metadata } from "next";
import { cookies } from "next/headers";
import { IBM_Plex_Sans, IBM_Plex_Mono } from "next/font/google";
import "./globals.css";

const sans = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex-sans", display: "swap" });
const mono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500"], variable: "--font-plex-mono", display: "swap" });

export const metadata: Metadata = {
  title: { default: "SiteSense", template: "%s · SiteSense" },
  description: "Self-hosted website crawling, technical audits and bounded automation, by FoulFoxHacks.",
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const theme = (await cookies()).get("ss_theme")?.value === "light" ? "light" : "dark";
  return (
    <html lang="en" className={`${theme} ${sans.variable} ${mono.variable}`}>
      <body className="min-h-dvh bg-canvas font-sans text-[14px] leading-[1.45] text-fg">{children}</body>
    </html>
  );
}
