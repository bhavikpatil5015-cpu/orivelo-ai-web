"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Flag, RefreshCw, Rocket } from "lucide-react";
import { formatRelativeTime, type AdminPermission } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  EmptyState,
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface DeploymentsPayload {
  migrationPending: boolean;
  current: {
    version: string;
    commit: string;
    shortCommit: string;
    branch: string;
    dirty: boolean;
    environment: string;
    builtAt: string;
    status: string;
  };
  maintenanceMode: boolean;
  maintenanceMessage: string;
  featureFlags: Record<string, boolean>;
  history: Array<{
    id: string;
    version: string;
    commit_sha: string;
    branch: string;
    environment: string;
    status: string;
    notes: string | null;
    created_at: string;
  }>;
  incidentsByVersion: Record<string, { total: number; open: number; critical: number }>;
  governanceNote: string;
}

export function DeploymentsView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<DeploymentsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const [maintMsg, setMaintMsg] = useState("");
  const [confirmMaint, setConfirmMaint] = useState(false);
  const [flagKey, setFlagKey] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, "admin/deployments")) as DeploymentsPayload;
      setData(res);
      setMaintMsg(res.maintenanceMessage);
    } catch (err) {
      setError((err as Error).message || "Unable to load deployment state.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    let live = true;
    api(userId, "admin/deployments")
      .then((raw) => {
        if (!live) return;
        const res = raw as DeploymentsPayload;
        setData(res);
        setMaintMsg(res.maintenanceMessage);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load deployment state.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId]);

  async function toggleMaintenance() {
    if (!data) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/deployments", "PATCH", {
        action: "set_maintenance",
        enabled: !data.maintenanceMode,
        message: maintMsg.trim() || undefined,
        confirm: "MAINTENANCE",
      });
      setNotice(`Maintenance mode ${!data.maintenanceMode ? "enabled" : "disabled"}.`);
      setConfirmMaint(false);
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to update maintenance mode.");
      setConfirmMaint(false);
    } finally {
      setBusy(false);
    }
  }

  async function setFlag(key: string, enabled: boolean) {
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/deployments", "PATCH", {
        action: "set_feature_flag",
        key,
        enabled,
      });
      setFlagKey("");
      setNotice(`Feature flag "${key}" set to ${enabled ? "ON" : "OFF"}.`);
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to update feature flag.");
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Release Governance"
        title="Deployments & Feature Flags"
        description="Inspect current build metadata, incident correlation by version, controlled feature flags, and maintenance mode."
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} /> Refresh
          </Button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      {notice && <div className="adm-banner adm-banner-success" role="status">{notice}</div>}
      <MigrationNotice show={data?.migrationPending} />

      {!data && loading && <LoadingBlock />}

      {data && (
        <>
          <div className="adm-banner adm-banner-neutral">
            <AlertTriangle size={14} />
            <span>{data.governanceNote}</span>
          </div>

          <section className="adm-card">
            <div className="adm-card-head">
              <h3>Current production build</h3>
              <StatusBadge tone="success">{data.current.status}</StatusBadge>
            </div>
            <div className="adm-meta-grid">
              <div>
                <span>Version</span>
                <strong className="adm-mono">v{data.current.version}</strong>
              </div>
              <div>
                <span>Commit</span>
                <strong className="adm-mono">{data.current.shortCommit}</strong>
              </div>
              <div>
                <span>Branch</span>
                <strong>{data.current.branch}</strong>
              </div>
              <div>
                <span>Environment</span>
                <strong>{data.current.environment}</strong>
              </div>
              <div>
                <span>Built</span>
                <strong>{formatRelativeTime(data.current.builtAt)}</strong>
              </div>
              <div>
                <span>Open incidents (this version)</span>
                <strong>{data.incidentsByVersion[data.current.version]?.open ?? 0}</strong>
              </div>
            </div>
          </section>

          <div className="adm-two-col">
            <section className="adm-card">
              <div className="adm-card-head">
                <h3>Maintenance mode</h3>
                <StatusBadge tone={data.maintenanceMode ? "danger" : "success"}>
                  {data.maintenanceMode ? "ACTIVE" : "Operational"}
                </StatusBadge>
              </div>
              <p className="adm-muted" style={{ fontSize: 12.5, marginTop: 0 }}>
                When active, public AI inference returns HTTP 503 with your message. Authenticated admins can still inspect the platform.
              </p>
              <label style={{ display: "grid", gap: 6, fontSize: 12.5, marginBottom: 12 }}>
                <span>Maintenance message</span>
                <textarea
                  className="field"
                  rows={2}
                  disabled={!can("deployments:write")}
                  value={maintMsg}
                  onChange={(e) => setMaintMsg(e.target.value)}
                />
              </label>
              {can("deployments:write") && (
                <Button
                  type="button"
                  variant={data.maintenanceMode ? "outline" : "danger"}
                  size="sm"
                  onClick={() => setConfirmMaint(true)}
                >
                  {data.maintenanceMode ? "Disable maintenance mode" : "Enable maintenance mode"}
                </Button>
              )}
            </section>

            <section className="adm-card">
              <h3>Feature flags</h3>
              {can("deployments:write") && (
                <form
                  style={{ display: "flex", gap: 8, marginBottom: 12 }}
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (flagKey.trim()) void setFlag(flagKey.trim().toLowerCase(), true);
                  }}
                >
                  <input
                    className="field"
                    pattern="[a-z][a-z0-9_]{1,48}"
                    placeholder="flag_name (snake_case)"
                    value={flagKey}
                    onChange={(e) => setFlagKey(e.target.value)}
                  />
                  <Button type="submit" variant="outline" size="sm">
                    <Flag size={13} /> Add
                  </Button>
                </form>
              )}
              {Object.keys(data.featureFlags).length === 0 ? (
                <EmptyState
                  title="No feature flags defined"
                  description="Add controlled boolean flags here for progressive rollouts."
                />
              ) : (
                <div className="adm-list">
                  {Object.entries(data.featureFlags).map(([k, enabled]) => (
                    <div className="adm-list-row" key={k}>
                      <span className="adm-mono">{k}</span>
                      <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        <StatusBadge tone={enabled ? "success" : "neutral"}>
                          {enabled ? "ON" : "OFF"}
                        </StatusBadge>
                        {can("deployments:write") && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => void setFlag(k, !enabled)}
                          >
                            Toggle
                          </Button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          <section className="adm-card">
            <h3>Deployment history</h3>
            {data.history.length === 0 ? (
              <EmptyState
                icon={<Rocket size={18} />}
                title="No historical deployment records yet"
                description="Authorized CI/manual releases recorded in admin_deployments will display here alongside incident correlation."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Version</th>
                      <th>Commit</th>
                      <th>Env</th>
                      <th>Status</th>
                      <th>Incidents</th>
                      <th>When</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.history.map((d) => (
                      <tr key={d.id}>
                        <td className="adm-mono">v{d.version}</td>
                        <td className="adm-mono">{d.commit_sha.slice(0, 7)}</td>
                        <td>{d.environment}</td>
                        <td><StatusBadge tone={d.status === "deployed" ? "success" : "warn"}>{d.status}</StatusBadge></td>
                        <td className="adm-mono">{data.incidentsByVersion[d.version]?.total ?? 0}</td>
                        <td className="adm-muted">{formatRelativeTime(d.created_at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      <ConfirmDialog
        open={confirmMaint}
        title={data?.maintenanceMode ? "Disable maintenance mode?" : "Enable maintenance mode?"}
        description={
          data?.maintenanceMode
            ? "Public AI requests will resume immediately."
            : "Public AI requests will be blocked with HTTP 503 until disabled."
        }
        destructive={!data?.maintenanceMode}
        requiredText="MAINTENANCE"
        busy={busy}
        onCancel={() => setConfirmMaint(false)}
        onConfirm={() => toggleMaintenance()}
      />
    </div>
  );
}
