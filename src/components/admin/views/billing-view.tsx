"use client";

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, ShieldAlert, Wallet } from "lucide-react";
import {
  formatCompactNumber,
  formatInr,
  formatRelativeTime,
  type AdminPermission,
} from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  EmptyState,
  ErrorBanner,
  KpiTile,
  LoadingBlock,
  MigrationNotice,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface BillingPayload {
  migrationPending: boolean;
  config: {
    paidInferenceEnabled: boolean;
    emergencyKillSwitch: boolean;
    inrExchangeRate: number;
    dailyLimitInr: number;
    weeklyLimitInr: number;
    monthlyLimitInr: number;
    alertThresholdPct: number;
  };
  spendInr: {
    dayConfirmed: number;
    weekConfirmed: number;
    monthConfirmed: number;
    reserved: number;
    monthEstimated: number;
  };
  alerts: Array<{ level: "warn" | "critical"; message: string }>;
  breakdown: {
    windowDays: number;
    byProvider: Array<{ provider: string; calls: number; inputTokens: number; outputTokens: number }>;
    byModel: Array<{ model: string; provider: string; calls: number; inputTokens: number; outputTokens: number }>;
    byUser: Array<{ userId: string; calls: number; inputTokens: number; outputTokens: number }>;
    ledger: { confirmedInr?: number; reservedInr?: number; estimatedInr?: number; releasedInr?: number };
  };
  recentLedger: Array<{
    id: string;
    user_id: string | null;
    provider_id: string;
    model_id: string;
    state: string;
    amount_inr: number;
    source: string;
    created_at: string;
  }>;
  note: string;
}

export function BillingView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<BillingPayload | null>(null);
  const [days, setDays] = useState(30);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  const [rate, setRate] = useState("84.5");
  const [daily, setDaily] = useState("0");
  const [weekly, setWeekly] = useState("0");
  const [monthly, setMonthly] = useState("0");
  const [threshold, setThreshold] = useState("80");

  const [reason, setReason] = useState("");
  const [pendingAction, setPendingAction] = useState<
    | null
    | { type: "kill_switch"; enabled: boolean }
    | { type: "paid_inference"; enabled: boolean }
  >(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, `admin/billing?days=${days}`)) as BillingPayload;
      setData(res);
      setRate(String(res.config.inrExchangeRate));
      setDaily(String(res.config.dailyLimitInr));
      setWeekly(String(res.config.weeklyLimitInr));
      setMonthly(String(res.config.monthlyLimitInr));
      setThreshold(String(res.config.alertThresholdPct));
    } catch (err) {
      setError((err as Error).message || "Unable to load billing telemetry.");
    } finally {
      setLoading(false);
    }
  }, [userId, days]);

  useEffect(() => {
    let live = true;
    api(userId, `admin/billing?days=${days}`)
      .then((raw) => {
        if (!live) return;
        const res = raw as BillingPayload;
        setData(res);
        setRate(String(res.config.inrExchangeRate));
        setDaily(String(res.config.dailyLimitInr));
        setWeekly(String(res.config.weeklyLimitInr));
        setMonthly(String(res.config.monthlyLimitInr));
        setThreshold(String(res.config.alertThresholdPct));
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load billing telemetry.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId, days]);

  async function saveLimits(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/billing", "PUT", {
        inrExchangeRate: Number(rate),
        dailyLimitInr: Number(daily),
        weeklyLimitInr: Number(weekly),
        monthlyLimitInr: Number(monthly),
        alertThresholdPct: Number(threshold),
      });
      setNotice("INR budget limits saved.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to save limits.");
    } finally {
      setSaving(false);
    }
  }

  async function runConfirmed() {
    if (!pendingAction) return;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const safeReason = reason.trim().length >= 8 ? reason.trim() : "Authorized via Orivelo Admin Console";
      if (pendingAction.type === "kill_switch") {
        await api(userId, "admin/billing", "POST", {
          action: "set_kill_switch",
          enabled: pendingAction.enabled,
          reason: safeReason,
          confirm: "KILL_SWITCH",
        });
        setNotice(
          pendingAction.enabled
            ? "Emergency paid-inference kill switch ACTIVATED."
            : "Emergency kill switch cleared.",
        );
      } else {
        await api(userId, "admin/billing", "POST", {
          action: "set_paid_inference",
          enabled: pendingAction.enabled,
          reason: safeReason,
          confirm: pendingAction.enabled ? "ENABLE_PAID" : "DISABLE_PAID",
        });
        setNotice(
          pendingAction.enabled
            ? "Paid inference authorized."
            : "Paid inference disabled (free-only restored).",
        );
      }
      setPendingAction(null);
      setReason("");
      await load();
    } catch (err) {
      setError((err as Error).message || "Action failed.");
      setPendingAction(null);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Financial Governance (INR)"
        title="Usage & Billing"
        description="Atomic INR budget enforcement separating estimated, reserved, and confirmed spend. Free tier remains active; paid inference stays locked until explicitly authorized."
        actions={
          <div style={{ display: "flex", gap: 8 }}>
            <select
              className="field"
              style={{ width: 120 }}
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              <option value={1}>Last 24h</option>
              <option value={7}>Last 7d</option>
              <option value={30}>Last 30d</option>
              <option value={90}>Last 90d</option>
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
          {data.alerts.map((a, i) => (
            <div
              key={i}
              className={`adm-banner ${a.level === "critical" ? "adm-banner-danger" : "adm-banner-warn"}`}
              role="status"
            >
              <AlertTriangle size={15} />
              <span>{a.message}</span>
            </div>
          ))}

          <div className="adm-kpi-grid">
            <KpiTile
              label="Confirmed spend (Day)"
              value={formatInr(data.spendInr.dayConfirmed)}
              meta={`Limit: ${data.config.dailyLimitInr > 0 ? formatInr(data.config.dailyLimitInr) : "₹0 (locked)"}`}
              icon={<Wallet size={15} />}
            />
            <KpiTile
              label="Confirmed spend (Week)"
              value={formatInr(data.spendInr.weekConfirmed)}
              meta={`Limit: ${data.config.weeklyLimitInr > 0 ? formatInr(data.config.weeklyLimitInr) : "₹0 (locked)"}`}
            />
            <KpiTile
              label="Confirmed spend (Month)"
              value={formatInr(data.spendInr.monthConfirmed)}
              meta={`Limit: ${data.config.monthlyLimitInr > 0 ? formatInr(data.config.monthlyLimitInr) : "₹0 (locked)"}`}
            />
            <KpiTile
              label="Reserved / Estimated"
              value={formatInr(data.spendInr.reserved)}
              meta={`Est. MTD: ${formatInr(data.spendInr.monthEstimated)}`}
            />
          </div>

          <div className="adm-two-col">
            <section className="adm-card">
              <h3>INR spending limits</h3>
              <p className="adm-muted" style={{ marginTop: 0, fontSize: 12.5 }}>{data.note}</p>
              <form className="adm-form-stack" onSubmit={saveLimits}>
                <div className="adm-form-row">
                  <label>
                    <span>Daily cap (INR)</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      step="0.01"
                      disabled={!can("billing:write")}
                      value={daily}
                      onChange={(e) => setDaily(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Weekly cap (INR)</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      step="0.01"
                      disabled={!can("billing:write")}
                      value={weekly}
                      onChange={(e) => setWeekly(e.target.value)}
                    />
                  </label>
                </div>
                <div className="adm-form-row">
                  <label>
                    <span>Monthly cap (INR)</span>
                    <input
                      className="field"
                      type="number"
                      min={0}
                      step="0.01"
                      disabled={!can("billing:write")}
                      value={monthly}
                      onChange={(e) => setMonthly(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>USD→INR rate</span>
                    <input
                      className="field"
                      type="number"
                      min={1}
                      step="0.01"
                      disabled={!can("billing:write")}
                      value={rate}
                      onChange={(e) => setRate(e.target.value)}
                    />
                  </label>
                  <label>
                    <span>Alert threshold %</span>
                    <input
                      className="field"
                      type="number"
                      min={10}
                      max={100}
                      disabled={!can("billing:write")}
                      value={threshold}
                      onChange={(e) => setThreshold(e.target.value)}
                    />
                  </label>
                </div>
                {can("billing:write") && (
                  <Button type="submit" variant="accent" size="sm" disabled={saving}>
                    Save INR budget limits
                  </Button>
                )}
              </form>
            </section>

            <section className="adm-card">
              <h3>Emergency controls &amp; paid inference</h3>
              <div className="adm-list" style={{ marginBottom: 12 }}>
                <div className="adm-list-row">
                  <div>
                    <strong>Paid inference</strong>
                    <span>Requires explicit Super Admin authorization &amp; monthly cap &gt; ₹0</span>
                  </div>
                  <StatusBadge tone={data.config.paidInferenceEnabled ? "warn" : "success"}>
                    {data.config.paidInferenceEnabled ? "Enabled" : "Disabled"}
                  </StatusBadge>
                </div>
                <div className="adm-list-row">
                  <div>
                    <strong>Emergency kill switch</strong>
                    <span>Immediately stops all paid inference calls platform-wide</span>
                  </div>
                  <StatusBadge tone={data.config.emergencyKillSwitch ? "danger" : "neutral"}>
                    {data.config.emergencyKillSwitch ? "ACTIVE" : "Standby"}
                  </StatusBadge>
                </div>
              </div>

              {(can("kill_switch:toggle") || can("paid_inference:manage")) && (
                <div className="adm-form-stack">
                  <input
                    className="field"
                    placeholder="Reason for audit log (min 8 chars)…"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                  <div className="adm-btn-group">
                    {can("kill_switch:toggle") && (
                      <Button
                        type="button"
                        variant={data.config.emergencyKillSwitch ? "outline" : "danger"}
                        size="sm"
                        onClick={() =>
                          setPendingAction({
                            type: "kill_switch",
                            enabled: !data.config.emergencyKillSwitch,
                          })
                        }
                      >
                        <ShieldAlert size={13} />
                        {data.config.emergencyKillSwitch
                          ? "Clear kill switch"
                          : "Activate kill switch"}
                      </Button>
                    )}
                    {can("paid_inference:manage") && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() =>
                          setPendingAction({
                            type: "paid_inference",
                            enabled: !data.config.paidInferenceEnabled,
                          })
                        }
                      >
                        {data.config.paidInferenceEnabled
                          ? "Disable paid inference"
                          : "Authorize paid inference"}
                      </Button>
                    )}
                  </div>
                </div>
              )}
            </section>
          </div>

          <div className="adm-two-col">
            <section className="adm-card">
              <h3>Usage by provider ({days}d)</h3>
              {data.breakdown.byProvider.length === 0 ? (
                <EmptyState title="No usage records" description="No inference calls found in this window." />
              ) : (
                <div className="adm-table-wrap">
                  <table className="adm-table">
                    <thead>
                      <tr>
                        <th>Provider</th>
                        <th>Calls</th>
                        <th>Input</th>
                        <th>Output</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.breakdown.byProvider.map((p) => (
                        <tr key={p.provider}>
                          <td className="adm-mono">{p.provider}</td>
                          <td className="adm-mono">{p.calls}</td>
                          <td className="adm-mono">{formatCompactNumber(p.inputTokens)}</td>
                          <td className="adm-mono">{formatCompactNumber(p.outputTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            <section className="adm-card">
              <h3>Usage by model ({days}d)</h3>
              {data.breakdown.byModel.length === 0 ? (
                <EmptyState title="No model breakdown" description="No calls recorded in this window." />
              ) : (
                <div className="adm-table-wrap">
                  <table className="adm-table">
                    <thead>
                      <tr>
                        <th>Model</th>
                        <th>Calls</th>
                        <th>Total tokens</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.breakdown.byModel.map((m) => (
                        <tr key={`${m.provider}-${m.model}`}>
                          <td className="adm-mono">{m.model}</td>
                          <td className="adm-mono">{m.calls}</td>
                          <td className="adm-mono">{formatCompactNumber(m.inputTokens + m.outputTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </div>

          <section className="adm-card">
            <h3>Atomic INR spend ledger</h3>
            {data.recentLedger.length === 0 ? (
              <EmptyState
                title="No spend ledger entries"
                description="Free Workers AI inference incurs ₹0. Entries appear here if paid inference is ever authorized and reserved."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Provider / Model</th>
                      <th>State</th>
                      <th>Amount</th>
                      <th>Source</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.recentLedger.map((entry) => (
                      <tr key={entry.id}>
                        <td className="adm-muted">{formatRelativeTime(entry.created_at)}</td>
                        <td className="adm-mono">{entry.provider_id} / {entry.model_id}</td>
                        <td>
                          <StatusBadge tone={entry.state === "confirmed" ? "success" : entry.state === "reserved" ? "warn" : "neutral"}>
                            {entry.state}
                          </StatusBadge>
                        </td>
                        <td className="adm-mono">{formatInr(Number(entry.amount_inr), 4)}</td>
                        <td>{entry.source}</td>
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
        open={Boolean(pendingAction)}
        title={
          pendingAction?.type === "kill_switch"
            ? pendingAction.enabled
              ? "Activate emergency kill switch?"
              : "Clear emergency kill switch?"
            : pendingAction?.enabled
              ? "Authorize paid inference?"
              : "Disable paid inference?"
        }
        description={
          pendingAction?.type === "kill_switch"
            ? "This immediately blocks all paid inference across every Worker isolate while leaving free tier unaffected."
            : pendingAction?.enabled
              ? "Enabling paid inference permits atomic INR-budgeted calls up to your configured limits. No auto-recharge occurs."
              : "Disables paid inference and returns the entire platform to strict free-only mode."
        }
        destructive={pendingAction?.type === "kill_switch" ? pendingAction.enabled : pendingAction?.enabled === true}
        requiredText={
          pendingAction?.type === "kill_switch"
            ? "KILL_SWITCH"
            : pendingAction?.enabled
              ? "ENABLE_PAID"
              : "DISABLE_PAID"
        }
        busy={saving}
        onCancel={() => setPendingAction(null)}
        onConfirm={() => runConfirmed()}
      />
    </div>
  );
}
