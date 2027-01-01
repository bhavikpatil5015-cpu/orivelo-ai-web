"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import type { AdminPermission, AdminSessionInfo } from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  ErrorBanner,
  LoadingBlock,
  MigrationNotice,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface SettingsPayload {
  migrationPending: boolean;
  settings: {
    adminSubdomain: string | null;
    mfaEnforced: boolean;
    auditRetentionDays: number;
    incidentRetentionDays: number;
  };
  envAdminHost: string | null;
  envMfaOverride: string | null;
  globalLimits: { daily: number; concurrent: number };
  envStatus: {
    adminIdsConfigured: boolean;
    vaultKeyConfigured: boolean;
    supabaseSecretConfigured: boolean;
    tavilyConfigured: boolean;
    browserFreeEnabled: boolean;
  };
}

export function SettingsView({
  userId,
  session,
  can,
}: {
  userId: string;
  session: AdminSessionInfo;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<SettingsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [confirmPrune, setConfirmPrune] = useState(false);

  const [subdomain, setSubdomain] = useState("");
  const [mfaEnforced, setMfaEnforced] = useState(true);
  const [auditDays, setAuditDays] = useState("90");
  const [incidentDays, setIncidentDays] = useState("90");
  const [dailyLimit, setDailyLimit] = useState("200");
  const [concurrentLimit, setConcurrentLimit] = useState("2");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, "admin/settings")) as SettingsPayload;
      setData(res);
      setSubdomain(res.settings.adminSubdomain ?? "");
      setMfaEnforced(res.settings.mfaEnforced);
      setAuditDays(String(res.settings.auditRetentionDays));
      setIncidentDays(String(res.settings.incidentRetentionDays));
      setDailyLimit(String(res.globalLimits.daily));
      setConcurrentLimit(String(res.globalLimits.concurrent));
    } catch (err) {
      setError((err as Error).message || "Unable to load admin settings.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    let live = true;
    api(userId, "admin/settings")
      .then((raw) => {
        if (!live) return;
        const res = raw as SettingsPayload;
        setData(res);
        setSubdomain(res.settings.adminSubdomain ?? "");
        setMfaEnforced(res.settings.mfaEnforced);
        setAuditDays(String(res.settings.auditRetentionDays));
        setIncidentDays(String(res.settings.incidentRetentionDays));
        setDailyLimit(String(res.globalLimits.daily));
        setConcurrentLimit(String(res.globalLimits.concurrent));
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load admin settings.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/settings", "PUT", {
        adminSubdomain: subdomain.trim() || null,
        mfaEnforced,
        auditRetentionDays: Number(auditDays),
        incidentRetentionDays: Number(incidentDays),
        globalDailyLimit: Number(dailyLimit),
        globalConcurrentLimit: Number(concurrentLimit),
      });
      setNotice("Platform settings saved.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to save settings.");
    } finally {
      setSaving(false);
    }
  }

  async function runPrune() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const res = (await api(userId, "admin/settings", "POST", {
        action: "prune_logs",
      })) as { result?: { deletedResolvedIncidents?: number; deletedSecurityEvents?: number } };
      setNotice(
        `Pruned ${res.result?.deletedResolvedIncidents ?? 0} resolved incidents and ${res.result?.deletedSecurityEvents ?? 0} expired security events. Audit logs remain immutable.`,
      );
      setConfirmPrune(false);
    } catch (err) {
      setError((err as Error).message || "Unable to prune operational logs.");
      setConfirmPrune(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Console Configuration"
        title="Admin Settings"
        description="Configure global request limits, MFA enforcement, retention windows, subdomain routing, and verify environment security readiness."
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
        <div className="adm-two-col">
          <section className="adm-card">
            <h3>Platform governance</h3>
            <form className="adm-form-stack" onSubmit={save}>
              <label>
                <span>Dedicated admin subdomain (metadata)</span>
                <input
                  className="field"
                  placeholder="admin.orivelo.in"
                  disabled={!can("settings:write")}
                  value={subdomain}
                  onChange={(e) => setSubdomain(e.target.value)}
                />
                <small className="adm-muted">
                  Active routing env <code>ORIVELO_ADMIN_HOST</code>:{" "}
                  <code>{data.envAdminHost || "not set"}</code>
                </small>
              </label>

              <label className="adm-check">
                <input
                  type="checkbox"
                  checked={mfaEnforced}
                  disabled={!can("settings:write")}
                  onChange={(e) => setMfaEnforced(e.target.checked)}
                />
                <span>Enforce MFA (TOTP AAL2) for Super Admin &amp; Admin roles</span>
              </label>

              <div className="adm-form-row">
                <label>
                  <span>Global daily runs/user</span>
                  <input
                    className="field"
                    type="number"
                    min={1}
                    max={500}
                    disabled={!can("settings:write")}
                    value={dailyLimit}
                    onChange={(e) => setDailyLimit(e.target.value)}
                  />
                </label>
                <label>
                  <span>Concurrent runs/user</span>
                  <input
                    className="field"
                    type="number"
                    min={1}
                    max={4}
                    disabled={!can("settings:write")}
                    value={concurrentLimit}
                    onChange={(e) => setConcurrentLimit(e.target.value)}
                  />
                </label>
              </div>

              <div className="adm-form-row">
                <label>
                  <span>Security log retention (days)</span>
                  <input
                    className="field"
                    type="number"
                    min={7}
                    max={3650}
                    disabled={!can("settings:write")}
                    value={auditDays}
                    onChange={(e) => setAuditDays(e.target.value)}
                  />
                </label>
                <label>
                  <span>Resolved incident retention (days)</span>
                  <input
                    className="field"
                    type="number"
                    min={7}
                    max={3650}
                    disabled={!can("settings:write")}
                    value={incidentDays}
                    onChange={(e) => setIncidentDays(e.target.value)}
                  />
                </label>
              </div>

              {can("settings:write") && (
                <div className="adm-btn-group">
                  <Button type="submit" variant="accent" size="sm" disabled={saving}>
                    Save settings
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={saving}
                    onClick={() => setConfirmPrune(true)}
                  >
                    <Trash2 size={13} /> Prune expired logs
                  </Button>
                </div>
              )}
            </form>
          </section>

          <section className="adm-card">
            <h3>Environment &amp; session readiness</h3>
            <div className="adm-list">
              <div className="adm-list-row">
                <div>
                  <strong>Current session MFA</strong>
                  <span>Level: {session.mfa.currentLevel ?? "unknown"}</span>
                </div>
                <StatusBadge tone={session.mfa.hasVerifiedFactor ? "success" : "warn"}>
                  {session.mfa.hasVerifiedFactor ? "Enrolled" : "Not enrolled"}
                </StatusBadge>
              </div>
              {Object.entries(data.envStatus).map(([k, ok]) => (
                <div className="adm-list-row" key={k}>
                  <span className="adm-mono">{k}</span>
                  <StatusBadge tone={ok ? "success" : "neutral"}>
                    {ok ? "Configured" : "Unset"}
                  </StatusBadge>
                </div>
              ))}
            </div>
          </section>
        </div>
      )}

      <ConfirmDialog
        open={confirmPrune}
        title="Prune expired operational logs?"
        description="Removes resolved incidents and security events older than your retention windows. Append-only audit logs are never deleted."
        destructive
        busy={saving}
        onCancel={() => setConfirmPrune(false)}
        onConfirm={() => runPrune()}
      />
    </div>
  );
}
