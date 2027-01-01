"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, RefreshCw, ShieldAlert, Trash2 } from "lucide-react";
import { formatRelativeTime, type AdminPermission } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface SecurityPayload {
  migrationPending: boolean;
  events: Array<{
    id: string;
    event_type: string;
    severity: string;
    source_ip: string | null;
    path: string | null;
    detail: string;
    created_at: string;
  }>;
  countsByType: Record<string, number>;
  ipRules: Array<{
    id: string;
    ip_pattern: string;
    action: "block" | "throttle";
    reason: string;
    expires_at: string | null;
    created_at: string;
  }>;
  activeRateBuckets: Array<{ window_start: string; hits: number; expires_at: string }>;
  privilegedAccounts: Array<{ user_id: string; role: string; mfa_required: boolean; updated_at: string }>;
  protections: Record<string, boolean>;
}

export function SecurityView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<SecurityPayload | null>(null);
  const [severity, setSeverity] = useState("all");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const [ipPattern, setIpPattern] = useState("");
  const [action, setAction] = useState<"block" | "throttle">("block");
  const [reason, setReason] = useState("");
  const [expiresHours, setExpiresHours] = useState("24");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, `admin/security?severity=${severity}`)) as SecurityPayload;
      setData(res);
    } catch (err) {
      setError((err as Error).message || "Unable to load security telemetry.");
    } finally {
      setLoading(false);
    }
  }, [userId, severity]);

  useEffect(() => {
    let live = true;
    api(userId, `admin/security?severity=${severity}`)
      .then((raw) => {
        if (!live) return;
        setData(raw as SecurityPayload);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load security telemetry.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId, severity]);

  async function addRule(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/security", "POST", {
        ipPattern: ipPattern.trim(),
        action,
        reason: reason.trim(),
        expiresHours: expiresHours.trim() ? Number(expiresHours) : null,
      });
      setIpPattern("");
      setReason("");
      setNotice("Access restriction rule added.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to add rule.");
    } finally {
      setSaving(false);
    }
  }

  async function removeRule(id: string) {
    setError("");
    try {
      await api(userId, "admin/security", "DELETE", { id });
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to remove rule.");
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Security Operations Center"
        title="Security & Access Controls"
        description="Monitor authentication failures, rate-limit violations, unauthorized probes, privilege changes, and manage application-level IP restrictions."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <select
              className="field"
              style={{ width: 130 }}
              value={severity}
              onChange={(e) => setSeverity(e.target.value)}
            >
              <option value="all">Severity: All</option>
              <option value="critical">Critical</option>
              <option value="high">High</option>
              <option value="medium">Medium</option>
              <option value="low">Low</option>
            </select>
            <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={13} /> Refresh
            </Button>
          </div>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {notice && <div className="adm-banner adm-banner-success" role="status">{notice}</div>}
      <MigrationNotice show={data?.migrationPending} />

      {!data && loading && <LoadingBlock />}

      {data && (
        <>
          <section className="adm-card">
            <h3>Active platform defenses</h3>
            <div className="adm-meta-grid">
              {Object.entries(data.protections).map(([key, enabled]) => (
                <div key={key}>
                  <span>{key.replace(/([A-Z])/g, " $1")}</span>
                  <StatusBadge tone={enabled ? "success" : "danger"}>
                    {enabled ? "Active" : "Off"}
                  </StatusBadge>
                </div>
              ))}
            </div>
          </section>

          <div className="adm-two-col">
            <section className="adm-card">
              <h3>IP access restrictions</h3>
              {can("security:write") && (
                <form className="adm-form-stack" style={{ marginBottom: 14 }} onSubmit={addRule}>
                  <div className="adm-form-row">
                    <label>
                      <span>IP or prefix (*)</span>
                      <input
                        className="field"
                        required
                        placeholder="203.0.113.*"
                        value={ipPattern}
                        onChange={(e) => setIpPattern(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>Action</span>
                      <select
                        className="field"
                        value={action}
                        onChange={(e) => setAction(e.target.value === "throttle" ? "throttle" : "block")}
                      >
                        <option value="block">Block</option>
                        <option value="throttle">Throttle</option>
                      </select>
                    </label>
                    <label>
                      <span>TTL (hours)</span>
                      <input
                        className="field"
                        type="number"
                        min={1}
                        max={8760}
                        value={expiresHours}
                        onChange={(e) => setExpiresHours(e.target.value)}
                      />
                    </label>
                  </div>
                  <input
                    className="field"
                    required
                    minLength={5}
                    placeholder="Reason for restriction (recorded in audit log)…"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <Button type="submit" variant="accent" size="sm" disabled={saving}>
                    <Plus size={13} /> Add restriction
                  </Button>
                </form>
              )}

              {data.ipRules.length === 0 ? (
                <EmptyState
                  title="No active IP rules"
                  description="Add a temporary block or throttle rule to mitigate detected abuse."
                />
              ) : (
                <div className="adm-list">
                  {data.ipRules.map((r) => (
                    <div className="adm-list-row" key={r.id}>
                      <div>
                        <strong className="adm-mono">{r.ip_pattern}</strong>
                        <span>{r.reason} · expires {r.expires_at ? formatRelativeTime(r.expires_at) : "never"}</span>
                      </div>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <StatusBadge tone={r.action === "block" ? "danger" : "warn"}>{r.action}</StatusBadge>
                        {can("security:write") && (
                          <button
                            type="button"
                            className="iconbtn"
                            aria-label={`Remove rule ${r.ip_pattern}`}
                            onClick={() => void removeRule(r.id)}
                          >
                            <Trash2 size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="adm-card">
              <h3>Privileged accounts (DB RBAC)</h3>
              {data.privilegedAccounts.length === 0 ? (
                <EmptyState
                  title="Env-allowlist bootstrap active"
                  description="No database admin_roles overrides are stored yet; ORIVELO_ADMIN_IDS controls Super Admin bootstrap."
                />
              ) : (
                <div className="adm-list">
                  {data.privilegedAccounts.map((a) => (
                    <div className="adm-list-row" key={a.user_id}>
                      <span className="adm-mono">{a.user_id.slice(0, 13)}…</span>
                      <div style={{ display: "flex", gap: 6 }}>
                        <StatusBadge tone="accent">{a.role}</StatusBadge>
                        <StatusBadge tone={a.mfa_required ? "success" : "warn"}>
                          {a.mfa_required ? "MFA req" : "MFA opt"}
                        </StatusBadge>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="adm-card">
            <h3>Security event stream</h3>
            {data.events.length === 0 ? (
              <EmptyState
                icon={<ShieldAlert size={18} />}
                title="No security events recorded"
                description="Authentication failures, rate-limit hits, unauthorized admin attempts, and role changes appear here."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Event</th>
                      <th>Severity</th>
                      <th>IP</th>
                      <th>Path</th>
                      <th>Detail</th>
                      <th>Time</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.events.map((ev) => (
                      <tr key={ev.id}>
                        <td className="adm-mono">{ev.event_type}</td>
                        <td>
                          <StatusBadge tone={ev.severity === "critical" ? "danger" : ev.severity === "high" ? "warn" : "neutral"}>
                            {ev.severity}
                          </StatusBadge>
                        </td>
                        <td className="adm-mono">{ev.source_ip || "—"}</td>
                        <td className="adm-mono">{ev.path || "—"}</td>
                        <td>{ev.detail}</td>
                        <td className="adm-muted">{formatRelativeTime(ev.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
