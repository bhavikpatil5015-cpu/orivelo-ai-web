"use client";

import type { ReactNode } from "react";
import { AlertTriangle, ChevronLeft, ChevronRight, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";

export function SectionHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  actions?: ReactNode;
}) {
  return (
    <header className="adm-section-head">
      <div className="adm-section-head-text">
        {eyebrow && <span className="adm-eyebrow">{eyebrow}</span>}
        <h2>{title}</h2>
        <p>{description}</p>
      </div>
      {actions && <div className="adm-section-actions">{actions}</div>}
    </header>
  );
}

export function KpiTile({
  label,
  value,
  meta,
  icon,
  tone = "default",
}: {
  label: string;
  value: string | number;
  meta?: string;
  icon?: ReactNode;
  tone?: "default" | "success" | "warn" | "danger";
}) {
  return (
    <div className={`adm-kpi adm-kpi-${tone}`}>
      <div className="adm-kpi-top">
        <span className="adm-kpi-label">{label}</span>
        {icon && <span className="adm-kpi-icon">{icon}</span>}
      </div>
      <div className="adm-kpi-value">{value}</div>
      {meta && <div className="adm-kpi-meta">{meta}</div>}
    </div>
  );
}

export function StatusBadge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "success" | "warn" | "danger" | "accent";
  children: ReactNode;
}) {
  return <span className={`adm-badge adm-badge-${tone}`}>{children}</span>;
}

export function MigrationNotice({ show }: { show?: boolean }) {
  if (!show) return null;
  return (
    <div className="adm-banner adm-banner-warn" role="status">
      <AlertTriangle size={15} />
      <div>
        <strong>Admin migration pending.</strong> Core live telemetry from existing
        tables is active. Apply{" "}
        <code>supabase/migrations/20270101000000_admin_platform.sql</code> to
        enable persistent RBAC roles, audit chaining, INR ledger, incidents, and
        policy controls.
      </div>
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
}: {
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className="adm-banner adm-banner-danger" role="alert">
      <AlertTriangle size={15} />
      <span style={{ flex: 1 }}>{message}</span>
      {onRetry && (
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          <RefreshCw size={13} /> Retry
        </Button>
      )}
    </div>
  );
}

export function LoadingBlock({ label = "Loading live telemetry…" }: { label?: string }) {
  return (
    <div className="adm-loading" role="status">
      <div className="adm-skeleton-grid">
        <div className="adm-skeleton" />
        <div className="adm-skeleton" />
        <div className="adm-skeleton" />
        <div className="adm-skeleton" />
      </div>
      <p className="adm-muted" style={{ marginTop: 12, fontSize: 13 }}>
        {label}
      </p>
    </div>
  );
}

export function EmptyState({
  title,
  description,
  icon,
}: {
  title: string;
  description: string;
  icon?: ReactNode;
}) {
  return (
    <div className="adm-empty">
      {icon && <div className="adm-empty-icon">{icon}</div>}
      <strong>{title}</strong>
      <p>{description}</p>
    </div>
  );
}

export function Pagination({
  page,
  perPage,
  total,
  onChange,
}: {
  page: number;
  perPage: number;
  total: number;
  onChange: (nextPage: number) => void;
}) {
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  if (total <= perPage && page === 1) return null;
  return (
    <div className="adm-pagination">
      <span className="adm-muted">
        Page {page} of {totalPages} · {total.toLocaleString("en-IN")} total
      </span>
      <div className="adm-pagination-btns">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page <= 1}
          onClick={() => onChange(page - 1)}
        >
          <ChevronLeft size={14} /> Prev
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={page >= totalPages}
          onClick={() => onChange(page + 1)}
        >
          Next <ChevronRight size={14} />
        </Button>
      </div>
    </div>
  );
}

export function MiniBarChart({
  data,
  valueKey = "value",
  labelKey = "label",
  height = 140,
}: {
  data: Array<Record<string, unknown>>;
  valueKey?: string;
  labelKey?: string;
  height?: number;
}) {
  if (!data.length) {
    return (
      <p className="adm-muted" style={{ fontSize: 13, margin: 0 }}>
        No recorded activity in this window.
      </p>
    );
  }
  const max = Math.max(1, ...data.map((d) => Number(d[valueKey] ?? 0)));
  return (
    <div className="adm-barchart" style={{ height }} role="img" aria-label="Activity trend chart">
      {data.map((d, i) => {
        const val = Number(d[valueKey] ?? 0);
        const label = String(d[labelKey] ?? "");
        const pct = val > 0 ? Math.max(4, Math.round((val / max) * 100)) : 2;
        return (
          <div className="adm-barchart-col" key={`${label}-${i}`} title={`${label}: ${val}`}>
            <div className="adm-barchart-track">
              <div
                className={`adm-barchart-fill ${val === 0 ? "is-zero" : ""}`}
                style={{ height: `${pct}%` }}
              />
            </div>
            <span className="adm-barchart-label">{label.slice(-5)}</span>
          </div>
        );
      })}
    </div>
  );
}

export function DetailModal({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!open) return null;
  return (
    <div className="adm-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        className="adm-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="adm-modal-head">
          <div>
            <h3>{title}</h3>
            {subtitle && <p className="adm-muted">{subtitle}</p>}
          </div>
          <button
            type="button"
            className="iconbtn"
            aria-label="Close detail dialog"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
        <div className="adm-modal-body">{children}</div>
      </div>
    </div>
  );
}
