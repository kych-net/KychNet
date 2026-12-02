import type { ReactNode } from "react";

export function Card({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`k-card ${className}`.trim()}>{children}</section>;
}

export function Section({ title, extra, children }: { title: ReactNode; extra?: ReactNode; children: ReactNode }) {
  return (
    <section className="k-section">
      <header className="k-section-head">
        <h2>{title}</h2>
        {extra}
      </header>
      {children}
    </section>
  );
}

export function Badge({ tone = "neutral", children }: { tone?: "neutral" | "ok" | "warn" | "danger" | "accent"; children: ReactNode }) {
  return <span className={`k-badge k-badge-${tone}`}>{children}</span>;
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="k-skeleton" role="status" aria-label="加载中">
      {Array.from({ length: rows }, (_, i) => (
        <span key={i} className="k-skeleton-row" />
      ))}
    </div>
  );
}

export function EmptyState({ title, hint, action }: { title: ReactNode; hint?: ReactNode; action?: ReactNode }) {
  return (
    <div className="k-empty">
      <strong>{title}</strong>
      {hint && <p className="k-muted k-small">{hint}</p>}
      {action}
    </div>
  );
}