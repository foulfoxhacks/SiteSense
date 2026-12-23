import Link from "next/link";
export default function NotFound() {
  return (
    <main className="flex min-h-dvh items-center justify-center px-4 text-center">
      <div><h1 className="text-[18px] font-semibold">Page not found</h1><p className="mt-1 text-[13px] text-muted">It may have been removed, or it belongs to another workspace.</p><Link href="/app" className="mt-4 inline-block text-accent hover:underline">Go to the dashboard</Link></div>
    </main>
  );
}
