import type { Metadata } from "next";

export const metadata: Metadata = {
  title: { default: "Fixture Full", template: "%s | Fixture Full" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
