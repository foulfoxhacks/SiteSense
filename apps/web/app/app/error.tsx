"use client";
export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div role="alert" className="rounded-md border border-critical/40 bg-critical/10 p-5">
      <h1 className="font-semibold text-critical">This page couldn't load</h1>
      <p className="mt-1 text-[13px]">{error.message || "An unexpected error occurred."}{error.digest && <span className="text-muted"> Reference {error.digest}.</span>}</p>
      <button type="button" onClick={reset} className="mt-3 h-8 rounded border border-line-strong px-3 text-[13px] hover:bg-raised">Try again</button>
    </div>
  );
}
