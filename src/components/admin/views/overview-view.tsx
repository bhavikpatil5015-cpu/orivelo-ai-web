"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Cpu,
  Database,
  Plug,
  RefreshCw,
  ShieldAlert,
  Users,
  Wallet,
} from "lucide-react";
import {
  formatCompactNumber,
  formatInr,
  formatRelativeTime,
  type AdminSectionId,
} from "@/lib/admin";
import { api } from "@/lib/cloud";
import { Button } from "@/components/ui/button";
import {
  EmptyState,
  ErrorBanner,
  KpiTile,
  LoadingBlock,
  MigrationNotice,
  MiniBarChart,
  SectionHeader,
  StatusBadge,
} from "../admin-ui";

interface OverviewData {
  generatedAt: string;
  migrationPending: boolean;
  version: {
    version: string;
    shortCommit: string;
    branch: string;
    environment: string;
    builtAt: string;
  };
  users: {
    total: number | null;
    active24h: number;
    active7d: number | null;
    new24h: number | null;
    new7d: number | null;
  };
  metrics: {
    requests: {
      day: number | null;
      week: number | null;
      month: number | null;
      done: number | null;
      failed: number | null;
      cancelled: number | null;
      running: number | null;
    };
    tokens: {
      inputTotal: number | null;
      outputTotal: number | null;
      total: number;
      last24h: number | null;
    };
    spendInr: {
      dayConfirmed: number;
      weekConfirmed: number;
      monthConfirmed: number;
      reserved: number;
      monthEstimated: number;
    };
    incidents: { open: number; critical: number };
    securityAlerts24h: number;
    integrations: { mcpTotal: number; mcpUnhealthy: number; pluginsTotal: number };
    budgetConfig: { paid_inference_enabled?: boolean; emergency_kill_switch?: boolean } | null;
    platformSettings: { maintenance_mode?: boolean } | null;
    dailySeries: Array<{ day: string; requests: number; done: number; failed: number }>;
  } | null;
  health: {
    database: { status: string; latencyMs: number; migrationPending: boolean };
    ai: {
      configured: boolean;
      defaultModel: string;
      exhausted: boolean;
      quotaVerified: boolean;
      usedNeurons: number;
      maxDailyNeurons: number;
      remainingNeurons: number;
      requestCount: number;
      maxDailyRequests: number;
    };
    search: Record<string, unknown>;
    browserResearch: boolean;
    runtime: { engine: string; enabled: boolean; circuitOpen: boolean };
  };
  recentIncidents: Array<{
    id: string;
    title: string;
    severity: string;
    category: string;
    status: string;
    occurrences: number;
    last_seen_at: string;
  }>;
  recentSecurityAlerts: Array<{
    id: string;
    event_type: string;
    severity: string;
    source_ip: string | null;
    detail: string;
    created_at: string;
  }>;
}

export function OverviewView({
  userId,
  onNavigate,
}: {
  userId: string;
  onNavigate: (id: AdminSectionId) => void;
}) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, "admin/overview")) as OverviewData;
      setData(res);
    } catch (err) {
      setError((err as Error).message || "Unable to load overview telemetry.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    let live = true;
    api(userId, "admin/overview")
      .then((res) => {
        if (live) {
          setData(res as OverviewData);
          setError("");
        }
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load overview telemetry.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId]);

  const m = data?.metrics;
  const chartData = (m?.dailySeries ?? []).map((d) => ({
    label: d.day,
    value: d.requests,
  }));
  const neuronPct = data?.health.ai.maxDailyNeurons
    ? Math.min(100, Math.round((data.health.ai.usedNeurons / data.health.ai.maxDailyNeurons) * 100))
    : 0;

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Live Production Telemetry"
        title="Platform Overview"
        description="Real-time metrics aggregated directly from Supabase, Auth Admin, and Cloudflare Workers AI. No synthetic data."
        actions={
          <Button type="button" variant="outline" size="sm" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={13} className={loading ? "adm-spin" : ""} /> Refresh
          </Button>
        }
      />

      {error && <ErrorBanner message={error} onRetry={() => void load()} />}
      <MigrationNotice show={data?.migrationPending} />

      {!data && loading && <LoadingBlock />}

      {data && (
        <>
          {(m?.platformSettings?.maintenance_mode || m?.budgetConfig?.emergency_kill_switch) && (
            <div className="adm-banner adm-banner-danger" role="status">
              <AlertTriangle size={15} />
              <div>
                {m?.platformSettings?.maintenance_mode && (
                  <span>Maintenance mode is ACTIVE for public users. </span>
                )}
                {m?.budgetConfig?.emergency_kill_switch && (
                  <span>Emergency paid-inference kill switch is ACTIVE.</span>
                )}
              </div>
            </div>
          )}

          <div className="adm-kpi-grid">
            <KpiTile
              label="Total users"
              value={data.users.total !== null ? data.users.total.toLocaleString("en-IN") : "Unavailable"}
              meta={`Active 24h: ${data.users.active24h} · New 7d: ${data.users.new7d ?? "—"}`}
              icon={<Users size={15} />}
            />
            <KpiTile
              label="Requests (24h / 7d / 30d)"
              value={formatCompactNumber(m?.requests.day ?? 0)}
              meta={`7d: ${formatCompactNumber(m?.requests.week ?? 0)} · 30d: ${formatCompactNumber(m?.requests.month ?? 0)}`}
              icon={<Activity size={15} />}
            />
            <KpiTile
              label="Reliability (30d)"
              value={`${formatCompactNumber(m?.requests.done ?? 0)} ok`}
              meta={`Failed: ${m?.requests.failed ?? 0} · Interrupted: ${m?.requests.cancelled ?? 0}`}
              icon={<Database size={15} />}
              tone={(m?.requests.failed ?? 0) > 0 ? "warn" : "success"}
            />
            <KpiTile
              label="Confirmed spend (MTD)"
              value={formatInr(m?.spendInr.monthConfirmed ?? 0)}
              meta={`Reserved: ${formatInr(m?.spendInr.reserved ?? 0)} · Free tier active`}
              icon={<Wallet size={15} />}
            />
            <KpiTile
              label="Token consumption"
              value={formatCompactNumber(m?.tokens.total ?? 0)}
              meta={`Last 24h: ${formatCompactNumber(m?.tokens.last24h ?? 0)}`}
              icon={<Cpu size={15} />}
            />
            <KpiTile
              label="Open incidents"
              value={m?.incidents.open ?? 0}
              meta={`Critical: ${m?.incidents.critical ?? 0} · Sec alerts (24h): ${m?.securityAlerts24h ?? 0}`}
              icon={<ShieldAlert size={15} />}
              tone={(m?.incidents.critical ?? 0) > 0 ? "danger" : (m?.incidents.open ?? 0) > 0 ? "warn" : "default"}
            />
          </div>

          <div className="adm-two-col">
            <section className="adm-card">
              <div className="adm-card-head">
                <div>
                  <h3>14-day request volume</h3>
                  <p className="adm-muted">Recorded in <code>agent_tasks</code> (UTC daily)</p>
                </div>
                <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate("billing")}>
                  Usage & Billing
                </Button>
              </div>
              <MiniBarChart data={chartData} height={156} />
            </section>

            <section className="adm-card">
              <div className="adm-card-head">
                <div>
                  <h3>Infrastructure & AI health</h3>
                  <p className="adm-muted">Updated {formatRelativeTime(data.generatedAt)}</p>
                </div>
                <StatusBadge tone={data.health.database.status === "connected" ? "success" : "danger"}>
                  {data.health.database.status}
                </StatusBadge>
              </div>

              <div className="adm-list">
                <div className="adm-list-row">
                  <div>
                    <strong>Supabase Postgres</strong>
                    <span>Round-trip query latency</span>
                  </div>
                  <span className="adm-mono">{data.health.database.latencyMs} ms</span>
                </div>
                <div className="adm-list-row">
                  <div>
                    <strong>Cloudflare Workers AI</strong>
                    <span>{data.health.ai.defaultModel}</span>
                  </div>
                  <StatusBadge
                    tone={
                      !data.health.ai.configured
                        ? "danger"
                        : data.health.ai.exhausted
                          ? "warn"
                          : "success"
                    }
                  >
                    {!data.health.ai.configured
                      ? "Unconfigured"
                      : data.health.ai.exhausted
                        ? "Quota capped"
                        : "Bound"}
                  </StatusBadge>
                </div>
                <div className="adm-list-row" style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5 }}>
                    <span className="adm-muted">Free daily neuron ceiling ({data.health.ai.quotaVerified ? "Supabase verified" : "isolate guard"})</span>
                    <strong className="adm-mono">
                      {data.health.ai.usedNeurons.toLocaleString("en-IN")} / {data.health.ai.maxDailyNeurons.toLocaleString("en-IN")} ({neuronPct}%)
                    </strong>
                  </div>
                  <div className="adm-meter">
                    <div
                      className={`adm-meter-fill ${neuronPct >= 85 ? "is-warn" : ""}`}
                      style={{ width: `${neuronPct}%` }}
                    />
                  </div>
                </div>
                <div className="adm-list-row">
                  <div>
                    <strong>MCP & Plugins</strong>
                    <span>{m?.integrations.mcpTotal ?? 0} MCP · {m?.integrations.pluginsTotal ?? 0} plugins</span>
                  </div>
                  <StatusBadge tone={(m?.integrations.mcpUnhealthy ?? 0) > 0 ? "warn" : "neutral"}>
                    {(m?.integrations.mcpUnhealthy ?? 0) > 0
                      ? `${m?.integrations.mcpUnhealthy} unhealthy`
                      : "Healthy"}
                  </StatusBadge>
                </div>
                <div className="adm-list-row">
                  <div>
                    <strong>Production release</strong>
                    <span>{data.version.branch} · {data.version.environment}</span>
                  </div>
                  <span className="adm-mono">v{data.version.version} ({data.version.shortCommit})</span>
                </div>
              </div>
            </section>
          </div>

          <div className="adm-two-col">
            <section className="adm-card">
              <div className="adm-card-head">
                <h3>Recent incidents</h3>
                <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate("incidents")}>
                  View all
                </Button>
              </div>
              {data.recentIncidents.length === 0 ? (
                <EmptyState
                  icon={<AlertTriangle size={18} />}
                  title="No active incidents"
                  description="Captured backend, AI, database, and frontend errors will appear here automatically."
                />
              ) : (
                <div className="adm-list">
                  {data.recentIncidents.map((inc) => (
                    <div className="adm-list-row" key={inc.id}>
                      <div style={{ minWidth: 0 }}>
                        <strong className="adm-truncate">{inc.title}</strong>
                        <span>
                          {inc.category} · {inc.occurrences}× · {formatRelativeTime(inc.last_seen_at)}
                        </span>
                      </div>
                      <StatusBadge
                        tone={
                          inc.severity === "critical"
                            ? "danger"
                            : inc.severity === "high"
                              ? "warn"
                              : "neutral"
                        }
                      >
                        {inc.status}
                      </StatusBadge>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="adm-card">
              <div className="adm-card-head">
                <h3>Recent security alerts</h3>
                <Button type="button" variant="ghost" size="sm" onClick={() => onNavigate("security")}>
                  Security Ops
                </Button>
              </div>
              {data.recentSecurityAlerts.length === 0 ? (
                <EmptyState
                  icon={<Plug size={18} />}
                  title="No recent security alerts"
                  description="Authentication failures, rate limits, and privilege denials are recorded here."
                />
              ) : (
                <div className="adm-list">
                  {data.recentSecurityAlerts.map((ev) => (
                    <div className="adm-list-row" key={ev.id}>
                      <div style={{ minWidth: 0 }}>
                        <strong className="adm-truncate">{ev.event_type}</strong>
                        <span>
                          {ev.detail} · {formatRelativeTime(ev.created_at)}
                        </span>
                      </div>
                      <StatusBadge
                        tone={
                          ev.severity === "critical"
                            ? "danger"
                            : ev.severity === "high"
                              ? "warn"
                              : "neutral"
                        }
                      >
                        {ev.severity}
                      </StatusBadge>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </>
      )}
    </div>
  );
}
