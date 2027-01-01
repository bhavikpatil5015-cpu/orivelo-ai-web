"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ScrollText, ShieldCheck } from "lucide-react";
import { formatRelativeTime } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  Pagination,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface AuditLogRow {
  id: string;
  actor_id: string | null;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  severity: "info" | "warn" | "critical";
  reason: string | null;
  entry_hash: string;
  created_at: string;
}

export function AuditView({ userId }: { userId: string }) {
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [actionFilter, setActionFilter] = useState("");
  const [severity, setSeverity] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [migrationPending, setMigrationPending] = useState(false);
  const [integrity, setIntegrity] = useState<{
    intact: boolean;
    checked: number;
    brokenAtId: string | null;
  } | null>(null);

  const load = useCallback(
    async (verify = false) => {
      setLoading(true);
      setError("");
      try {
        const qs = new URLSearchParams({
          page: String(page),
          perPage: "30",
          severity,
          ...(actionFilter.trim() ? { action: actionFilter.trim() } : {}),
          ...(verify ? { verify: "1" } : {}),
        });
        const res = (await api(userId, `admin/audit?${qs.toString()}`)) as {
          logs: AuditLogRow[];
          total: number;
          migrationPending: boolean;
          integrity: { intact: boolean; checked: number; brokenAtId: string | null } | null;
        };
        setLogs(res.logs);
        setTotal(res.total);
        setMigrationPending(res.migrationPending);
        if (verify) setIntegrity(res.integrity);
      } catch (err) {
        setError((err as Error).message || "Unable to load audit logs.");
      } finally {
        setLoading(false);
      }
    },
    [userId, page, severity, actionFilter],
  );

  useEffect(() => {
    let live = true;
    const qs = new URLSearchParams({
      page: String(page),
      perPage: "30",
      severity,
      ...(actionFilter.trim() ? { action: actionFilter.trim() } : {}),
    });
    api(userId, `admin/audit?${qs.toString()}`)
      .then((raw) => {
        if (!live) return;
        const res = raw as {
          logs: AuditLogRow[];
          total: number;
          migrationPending: boolean;
        };
        setLogs(res.logs);
        setTotal(res.total);
        setMigrationPending(res.migrationPending);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load audit logs.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId, page, severity, actionFilter]);

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Tamper-Resistant Ledger"
        title="Audit Logs"
        description="Append-only record of every administrative action with database update/delete blocking and SHA-256 hash chaining."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <Button type="button" variant="outline" size="sm" onClick={() => void load(true)} disabled={loading}>
              <ShieldCheck size={13} /> Verify chain
            </Button>
            <Button type="button" variant="outline" size="sm" onClick={() => void load(false)} disabled={loading}>
              <RefreshCw size={13} /> Refresh
            </Button>
          </div>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load(false)} />}
      <MigrationNotice show={migrationPending} />

      {integrity && (
        <div
          className={`adm-banner ${integrity.intact ? "adm-banner-success" : "adm-banner-danger"}`}
          role="status"
        >
          <ShieldCheck size={15} />
          <span>
            {integrity.intact
              ? `Hash chain intact — verified ${integrity.checked} chronological entries with zero tampering.`
              : `Hash chain verification FAILED at entry ${integrity.brokenAtId}. Investigate immediately.`}
          </span>
        </div>
      )}

      <div className="adm-filter-bar">
        <input
          className="field"
          style={{ maxWidth: 260 }}
          placeholder="Filter by action (e.g. billing, user, rbac)…"
          value={actionFilter}
          onChange={(e) => {
            setPage(1);
            setActionFilter(e.target.value);
          }}
        />
        <select
          className="field"
          value={severity}
          onChange={(e) => {
            setPage(1);
            setSeverity(e.target.value);
          }}
        >
          <option value="all">Severity: All</option>
          <option value="critical">Critical</option>
          <option value="warn">Warn</option>
          <option value="info">Info</option>
        </select>
      </div>

      {loading && logs.length === 0 ? (
        <LoadingBlock label="Loading append-only audit log…" />
      ) : logs.length === 0 ? (
        <EmptyState
          icon={<ScrollText size={18} />}
          title="No audit entries yet"
          description="Every administrative mutation is automatically appended and hash-chained here."
        />
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Action</th>
                <th>Actor Role</th>
                <th>Target</th>
                <th>Severity</th>
                <th>Hash</th>
                <th>Time</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((row) => (
                <tr key={row.id}>
                  <td>
                    <div className="adm-cell-primary adm-mono">{row.action}</div>
                    {row.reason && <div className="adm-cell-sub">{row.reason}</div>}
                  </td>
                  <td>{row.actor_role}</td>
                  <td className="adm-mono">
                    {row.target_type}
                    {row.target_id ? `:${row.target_id.slice(0, 14)}` : ""}
                  </td>
                  <td>
                    <StatusBadge
                      tone={row.severity === "critical" ? "danger" : row.severity === "warn" ? "warn" : "neutral"}
                    >
                      {row.severity}
                    </StatusBadge>
                  </td>
                  <td className="adm-mono adm-muted" title={row.entry_hash}>
                    {row.entry_hash.slice(0, 10)}…
                  </td>
                  <td className="adm-muted">{formatRelativeTime(row.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pagination page={page} perPage={30} total={total} onChange={setPage} />
    </div>
  );
}
