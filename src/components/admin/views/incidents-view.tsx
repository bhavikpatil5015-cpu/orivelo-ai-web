"use client";

import { useCallback, useEffect, useState } from "react";
import { Download, FileSearch, RefreshCw, Search, Sparkles } from "lucide-react";
import { formatRelativeTime, type AdminPermission } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import {
  DetailModal,
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  Pagination,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface IncidentRow {
  id: string;
  fingerprint: string;
  title: string;
  severity: string;
  category: string;
  status: "open" | "investigating" | "resolved" | "reopened";
  error_code: string | null;
  error_message: string;
  stack_trace: string | null;
  component: string | null;
  app_version: string | null;
  commit_sha: string | null;
  request_id: string | null;
  root_cause_analysis: string | null;
  suggested_fix: string | null;
  occurrences: number;
  resolution_note: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

interface ToolFailure {
  call_id: string;
  tool_name: string;
  source: string;
  status: string;
  duration_ms: number;
  error_code: string | null;
  summary: string;
  created_at: string;
}

export function IncidentsView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [rows, setRows] = useState<IncidentRow[]>([]);
  const [toolFailures, setToolFailures] = useState<ToolFailure[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState("all");
  const [severity, setSeverity] = useState("all");
  const [category, setCategory] = useState("all");
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [migrationPending, setMigrationPending] = useState(false);

  const [selected, setSelected] = useState<IncidentRow | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const qs = new URLSearchParams({
        page: String(page),
        perPage: "25",
        status,
        severity,
        category,
        ...(q.trim() ? { q: q.trim() } : {}),
      });
      const res = (await api(userId, `admin/incidents?${qs.toString()}`)) as {
        incidents: IncidentRow[];
        total: number;
        migrationPending: boolean;
        toolFailures: ToolFailure[];
      };
      setRows(res.incidents);
      setTotal(res.total);
      setMigrationPending(res.migrationPending);
      setToolFailures(res.toolFailures ?? []);
    } catch (err) {
      setError((err as Error).message || "Unable to load incidents.");
    } finally {
      setLoading(false);
    }
  }, [userId, page, status, severity, category, q]);

  useEffect(() => {
    let live = true;
    const qs = new URLSearchParams({
      page: String(page),
      perPage: "25",
      status,
      severity,
      category,
      ...(q.trim() ? { q: q.trim() } : {}),
    });
    api(userId, `admin/incidents?${qs.toString()}`)
      .then((raw) => {
        if (!live) return;
        const res = raw as {
          incidents: IncidentRow[];
          total: number;
          migrationPending: boolean;
          toolFailures: ToolFailure[];
        };
        setRows(res.incidents);
        setTotal(res.total);
        setMigrationPending(res.migrationPending);
        setToolFailures(res.toolFailures ?? []);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load incidents.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId, page, status, severity, category, q]);

  async function updateStatus(nextStatus: IncidentRow["status"]) {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      const res = (await api(userId, "admin/incidents", "PATCH", {
        action: "set_status",
        id: selected.id,
        status: nextStatus,
        resolutionNote: note.trim() || undefined,
      })) as { incident: IncidentRow };
      setSelected(res.incident);
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to update incident status.");
    } finally {
      setBusy(false);
    }
  }

  async function runRca() {
    if (!selected) return;
    setBusy(true);
    setError("");
    try {
      const res = (await api(userId, "admin/incidents", "PATCH", {
        action: "analyze",
        id: selected.id,
      })) as { incident: IncidentRow };
      setSelected(res.incident);
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to analyze incident.");
    } finally {
      setBusy(false);
    }
  }

  async function exportSanitized(inc: IncidentRow) {
    try {
      const res = await fetch(`/api/admin/incidents?exportId=${encodeURIComponent(inc.id)}`, {
        headers: { "x-forge-user": userId },
        cache: "no-store",
      });
      if (!res.ok) throw new Error("Export failed.");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `orivelo-incident-${inc.id.slice(0, 8)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      setError((err as Error).message || "Export failed.");
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Centralized Error Tracking"
        title="Errors & Diagnostics"
        description="Fingerprint-grouped incidents across frontend, backend, API, database, AI, MCP, and plugins. All secrets, tokens, emails, and user prompts are stripped."
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </Button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <MigrationNotice show={migrationPending} />

      <div className="adm-filter-bar">
        <div className="adm-search-box">
          <Search size={14} />
          <input
            className="field"
            placeholder="Search message, component, or request ID…"
            value={q}
            onChange={(e) => {
              setPage(1);
              setQ(e.target.value);
            }}
          />
        </div>
        <select className="field" value={status} onChange={(e) => { setPage(1); setStatus(e.target.value); }}>
          <option value="all">Status: All</option>
          <option value="open">Open</option>
          <option value="investigating">Investigating</option>
          <option value="resolved">Resolved</option>
          <option value="reopened">Reopened</option>
        </select>
        <select className="field" value={severity} onChange={(e) => { setPage(1); setSeverity(e.target.value); }}>
          <option value="all">Severity: All</option>
          <option value="critical">Critical</option>
          <option value="high">High</option>
          <option value="medium">Medium</option>
          <option value="low">Low</option>
        </select>
        <select className="field" value={category} onChange={(e) => { setPage(1); setCategory(e.target.value); }}>
          <option value="all">Category: All</option>
          <option value="ai">AI</option>
          <option value="api">API</option>
          <option value="database">Database</option>
          <option value="frontend">Frontend</option>
          <option value="auth">Auth</option>
          <option value="mcp">MCP</option>
          <option value="plugin">Plugin</option>
          <option value="security">Security</option>
        </select>
      </div>

      {loading && rows.length === 0 ? (
        <LoadingBlock label="Loading incident stream…" />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<FileSearch size={18} />}
          title="No incidents found"
          description="Errors matching your filters will automatically group here by fingerprint."
        />
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Incident</th>
                <th>Category</th>
                <th>Severity</th>
                <th>Status</th>
                <th>Count</th>
                <th>Version</th>
                <th>Last seen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((inc) => (
                <tr
                  key={inc.id}
                  style={{ cursor: "pointer" }}
                  onClick={() => {
                    setSelected(inc);
                    setNote(inc.resolution_note ?? "");
                  }}
                >
                  <td>
                    <div className="adm-cell-primary">{inc.title}</div>
                    <div className="adm-cell-sub adm-mono">{inc.component || inc.error_code || inc.request_id || "—"}</div>
                  </td>
                  <td>{inc.category}</td>
                  <td>
                    <StatusBadge
                      tone={inc.severity === "critical" ? "danger" : inc.severity === "high" ? "warn" : "neutral"}
                    >
                      {inc.severity}
                    </StatusBadge>
                  </td>
                  <td>
                    <StatusBadge
                      tone={inc.status === "resolved" ? "success" : inc.status === "reopened" ? "danger" : "accent"}
                    >
                      {inc.status}
                    </StatusBadge>
                  </td>
                  <td className="adm-mono">{inc.occurrences}×</td>
                  <td className="adm-mono">{inc.app_version || "—"}</td>
                  <td className="adm-muted">{formatRelativeTime(inc.last_seen_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Pagination page={page} perPage={25} total={total} onChange={setPage} />

      <section className="adm-card">
        <h3>Agent tool failure diagnostics</h3>
        {toolFailures.length === 0 ? (
          <EmptyState
            title="No recent tool failures"
            description="Failed tool executions recorded in tool_audit_log appear here without exposing arguments or secrets."
          />
        ) : (
          <div className="adm-table-wrap">
            <table className="adm-table">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Source</th>
                  <th>Status</th>
                  <th>Duration</th>
                  <th>Summary</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {toolFailures.map((f) => (
                  <tr key={f.call_id}>
                    <td className="adm-mono">{f.tool_name}</td>
                    <td>{f.source}</td>
                    <td><StatusBadge tone="danger">{f.status}</StatusBadge></td>
                    <td className="adm-mono">{f.duration_ms} ms</td>
                    <td>{f.summary}</td>
                    <td className="adm-muted">{formatRelativeTime(f.created_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <DetailModal
        open={Boolean(selected)}
        title={selected?.title ?? ""}
        subtitle={
          selected
            ? `${selected.category} · ${selected.occurrences}× · req: ${selected.request_id || "—"} · v${selected.app_version || "unknown"}`
            : ""
        }
        onClose={() => setSelected(null)}
      >
        {selected && (
          <div className="adm-stack">
            <div className="adm-subpanel">
              <h4>Sanitized error message</h4>
              <pre className="adm-code">{selected.error_message}</pre>
            </div>
            {selected.stack_trace && (
              <div className="adm-subpanel">
                <h4>Stack trace (scrubbed)</h4>
                <pre className="adm-code">{selected.stack_trace}</pre>
              </div>
            )}
            <div className="adm-subpanel">
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <h4 style={{ margin: 0 }}>Root cause analysis &amp; suggested fix</h4>
                {can("incidents:write") && (
                  <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void runRca()}>
                    <Sparkles size={13} /> Re-analyze
                  </Button>
                )}
              </div>
              <p style={{ margin: "6px 0 4px", fontSize: 13 }}>
                <strong>Analysis:</strong> {selected.root_cause_analysis || "Not yet analyzed."}
              </p>
              <p style={{ margin: 0, fontSize: 13 }}>
                <strong>Suggested fix:</strong> {selected.suggested_fix || "—"}
              </p>
            </div>

            {can("incidents:write") && (
              <div className="adm-subpanel">
                <h4>Update incident status</h4>
                <textarea
                  className="field"
                  rows={2}
                  placeholder="Optional investigation or resolution note…"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
                <div className="adm-btn-group">
                  {(["open", "investigating", "resolved", "reopened"] as const).map((st) => (
                    <Button
                      key={st}
                      type="button"
                      variant={selected.status === st ? "accent" : "outline"}
                      size="sm"
                      disabled={busy}
                      onClick={() => void updateStatus(st)}
                    >
                      {st}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            <div className="adm-btn-group">
              <Button type="button" variant="outline" size="sm" onClick={() => void exportSanitized(selected)}>
                <Download size={13} /> Export sanitized JSON
              </Button>
            </div>
          </div>
        )}
      </DetailModal>
    </div>
  );
}
