import Link from "next/link";
import type { ReactNode } from "react";

export type Sev = "critical" | "high" | "medium" | "low" | "info";
const SEV_STYLE: Record<Sev, string> = {
  critical: "text-critical border-critical/40 bg-critical/10",
  high: "text-high border-high/40 bg-high/10",
  medium: "text-medium border-medium/40 bg-medium/10",
  low: "text-low border-low/40 bg-low/10",
  info: "text-info border-info/40 bg-info/10",
};
/** Shape + word + colour, so severity never depends on colour alone. */
const SEV_GLYPH: Record<Sev, string> = { critical: "◆", high: "▲", medium: "■", low: "●", info: "○" };

export function SeverityBadge({ severity }: { severity: Sev }) {
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-px text-[12px] font-medium capitalize ${SEV_STYLE[severity]}`}>
      <span aria-hidden="true" className="text-[9px]">{SEV_GLYPH[severity]}</span>
      {severity}
    </span>
  );
}

const STATUS_TONE: Record<string, string> = {
  succeeded: "text-ok", running: "text-accent", verifying: "text-accent", queued: "text-muted", approved: "text-muted",
  awaiting_approval: "text-medium", failed: "text-critical", cancelled: "text-muted", unsupported: "text-muted",
  rolled_back: "text-high", proposed: "text-muted", discovered: "text-muted", dead: "text-critical",
  healthy: "text-ok", degraded: "text-medium", failing: "text-critical", unknown: "text-muted", active: "text-ok", disabled: "text-muted", revoked: "text-muted", error: "text-critical",
};

export function StatusText({ status }: { status: string }) {
  return <span className={`font-medium ${STATUS_TONE[status] ?? "text-fg"}`}>{status.replace(/_/g, " ")}</span>;
}

export function PageHeader({ title, description, actions, crumbs }: { title: string; description?: ReactNode; actions?: ReactNode; crumbs?: Array<{ href: string; label: string }> }) {
  return (
    <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0">
        {crumbs && (
          <nav aria-label="Breadcrumb" className="mb-1 text-[12px] text-muted">
            {crumbs.map((c, i) => (
              <span key={c.href}>
                {i > 0 && <span aria-hidden="true"> / </span>}
                <Link className="hover:text-fg" href={c.href}>{c.label}</Link>
              </span>
            ))}
          </nav>
        )}
        <h1 className="text-[18px] font-semibold tracking-[-0.01em]">{title}</h1>
        {description && <p className="mt-0.5 max-w-[72ch] text-[13px] text-muted">{description}</p>}
      </div>
      {actions && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

export function Panel({ title, action, children, className = "" }: { title?: string; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`rounded-md border border-line bg-surface ${className}`}>
      {title && (
        <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          {action}
        </div>
      )}
      <div className="p-4">{children}</div>
    </section>
  );
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="rounded-md border border-dashed border-line-strong px-6 py-10 text-center">
      <p className="font-medium">{title}</p>
      {children && <p className="mx-auto mt-1 max-w-[60ch] text-[13px] text-muted">{children}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <p role="alert" className="rounded border border-critical/40 bg-critical/10 px-3 py-2 text-[13px] text-critical">{children}</p>;
}

export function Denied({ permission }: { permission: string }) {
  return <Empty title="You don't have access to this">Your role is missing the <code className="font-mono">{permission}</code> permission. Ask a workspace owner or admin.</Empty>;
}

const btn = "inline-flex h-8 items-center justify-center gap-1.5 rounded px-3 text-[13px] font-medium disabled:opacity-50 disabled:cursor-not-allowed";
export const buttonClass = {
  primary: `${btn} bg-accent text-accent-ink hover:brightness-110`,
  secondary: `${btn} border border-line-strong bg-raised hover:border-muted`,
  danger: `${btn} border border-critical/50 text-critical hover:bg-critical/10`,
  ghost: `${btn} text-muted hover:text-fg hover:bg-raised`,
};

export const inputClass = "h-8 w-full rounded border border-line-strong bg-canvas px-2.5 text-[13px] placeholder:text-muted/70 focus:border-accent focus:outline-none";
export const labelClass = "mb-1 block text-[12px] font-medium text-muted";

export function Stat({ label, value, href, tone }: { label: string; value: number | string; href?: string; tone?: "warn" | "bad" }) {
  const inner = (
    <>
      <div className={`text-[20px] font-semibold tabular-nums ${tone === "bad" ? "text-critical" : tone === "warn" ? "text-medium" : ""}`}>{value}</div>
      <div className="text-[12px] text-muted">{label}</div>
    </>
  );
  return href ? <Link href={href} className="block px-4 py-3 hover:bg-raised">{inner}</Link> : <div className="px-4 py-3">{inner}</div>;
}

export function Pagination({ total, limit, offset, makeHref }: { total: number; limit: number; offset: number; makeHref: (offset: number) => string }) {
  if (total <= limit) return <p className="mt-2 text-[12px] text-muted">{total.toLocaleString()} rows</p>;
  const from = offset + 1, to = Math.min(offset + limit, total);
  return (
    <nav aria-label="Pagination" className="mt-2 flex items-center justify-between text-[12px] text-muted">
      <span>{from.toLocaleString()}–{to.toLocaleString()} of {total.toLocaleString()}</span>
      <span className="flex gap-2">
        {offset > 0 ? <Link className={buttonClass.secondary} href={makeHref(Math.max(0, offset - limit))}>Previous</Link> : <span className={`${buttonClass.secondary} opacity-40`} aria-disabled="true">Previous</span>}
        {to < total ? <Link className={buttonClass.secondary} href={makeHref(offset + limit)}>Next</Link> : <span className={`${buttonClass.secondary} opacity-40`} aria-disabled="true">Next</span>}
      </span>
    </nav>
  );
}

export function Provenance({ source, method, at, certainty }: { source: string; method: string; at: Date | string; certainty: "verified" | "estimated" | "inferred" | "simulated" }) {
  return (
    <p className="text-[11.5px] text-muted">
      <span className={certainty === "verified" ? "text-ok" : "text-medium"}>{certainty}</span>{" "}
      by <span className="font-mono">{source}</span> via {method}, {new Date(at).toLocaleString()}
    </p>
  );
}
