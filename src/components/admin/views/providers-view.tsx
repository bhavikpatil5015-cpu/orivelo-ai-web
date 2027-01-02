"use client";

import { useCallback, useEffect, useState } from "react";
import { Cpu, Plus, RefreshCw } from "lucide-react";
import { formatCompactNumber, type AdminPermission } from "@/lib/admin";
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

interface ProvidersPayload {
  migrationPending: boolean;
  paidInferenceAllowed: boolean;
  emergencyKillSwitch: boolean;
  routing: {
    autoRoutingEnabled: boolean;
    defaultModelId: string;
    fallbackPolicy: "free_only" | "strict_primary" | "disabled";
  };
  builtInProviders: Array<{
    id: string;
    label: string;
    configured: boolean;
    contextLimit?: number;
    freeOnly: boolean;
    note: string;
    quota?: {
      usedNeurons: number;
      maxDailyNeurons: number;
      exhausted: boolean;
    };
  }>;
  builtInModels: Array<{
    id: string;
    label: string;
    provider: string;
    free: boolean;
    contextLimit: number;
    status: string;
    capabilities: { coding: boolean; reasoning: boolean; vision: boolean; tools: boolean };
  }>;
  customProviders: Array<{
    id: string;
    label: string;
    provider_type: string;
    base_url: string | null;
    enabled: boolean;
    is_free: boolean;
    paid_enabled: boolean;
    default_model: string | null;
    routing_policy: string;
    fallback_order: number;
    credential_env_key: string | null;
    masked_secret: string | null;
    health_status: string;
  }>;
  customModels: Array<{
    id: string;
    provider_id: string;
    label: string;
    enabled: boolean;
    is_free: boolean;
    context_limit: number;
    status: string;
  }>;
  routeMetrics: Array<{
    model_id: string;
    task_category: string;
    attempts: number;
    successes: number;
    errors: number;
    rate_limits: number;
    fallbacks: number;
    ema_latency_ms: number | null;
  }>;
  routeDiagnostics?: {
    engine: string;
    version: string;
    freeOnly: boolean;
    cachedModels: number;
    cacheSource: string;
    trackedEntries: Array<{
      modelId: string;
      category: string;
      attempts: number;
      successes: number;
      errors: number;
      rateLimits: number;
      fallbacks: number;
      emaLatencyMs: number | null;
      consecutiveFailures: number;
      cooldownUntil: number;
      circuitOpenUntil: number;
    }>;
  };
  usageByModel: Array<{
    model: string;
    provider: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
  }>;
}

export function ProvidersView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<ProvidersPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);

  const [autoRouting, setAutoRouting] = useState(true);
  const [defaultModel, setDefaultModel] = useState("");
  const [fallbackPolicy, setFallbackPolicy] = useState<"free_only" | "strict_primary" | "disabled">("free_only");

  const [newId, setNewId] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newType, setNewType] = useState<"openai-compatible" | "anthropic" | "google" | "custom">("openai-compatible");
  const [newBaseUrl, setNewBaseUrl] = useState("");
  const [newEnvKey, setNewEnvKey] = useState("");
  const [newSecret, setNewSecret] = useState("");
  const [newIsFree, setNewIsFree] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, "admin/providers")) as ProvidersPayload;
      setData(res);
      setAutoRouting(res.routing.autoRoutingEnabled);
      setDefaultModel(res.routing.defaultModelId);
      setFallbackPolicy(res.routing.fallbackPolicy);
    } catch (err) {
      setError((err as Error).message || "Unable to load providers.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    let live = true;
    api(userId, "admin/providers")
      .then((raw) => {
        if (!live) return;
        const res = raw as ProvidersPayload;
        setData(res);
        setAutoRouting(res.routing.autoRoutingEnabled);
        setDefaultModel(res.routing.defaultModelId);
        setFallbackPolicy(res.routing.fallbackPolicy);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load providers.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId]);

  async function saveRouting(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setNotice("");
    setError("");
    try {
      await api(userId, "admin/providers", "PATCH", {
        action: "update_routing",
        autoRoutingEnabled: autoRouting,
        defaultModelId: defaultModel.trim() || null,
        fallbackPolicy,
      });
      setNotice("Routing policy updated.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to update routing policy.");
    } finally {
      setSaving(false);
    }
  }

  async function addProvider(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setNotice("");
    setError("");
    try {
      await api(userId, "admin/providers", "POST", {
        id: newId.trim().toLowerCase(),
        label: newLabel.trim(),
        providerType: newType,
        baseUrl: newBaseUrl.trim() || null,
        credentialEnvKey: newEnvKey.trim() || null,
        secret: newSecret.trim() || undefined,
        isFree: newIsFree,
        enabled: false,
        routingPolicy: "free_only",
      });
      setNewId("");
      setNewLabel("");
      setNewBaseUrl("");
      setNewEnvKey("");
      setNewSecret("");
      setNotice("Provider saved securely (credential encrypted & masked). Paid inference stays disabled.");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to save provider.");
    } finally {
      setSaving(false);
    }
  }

  async function toggleProvider(id: string, enabled: boolean) {
    setError("");
    try {
      await api(userId, "admin/providers", "PATCH", {
        action: "toggle_provider",
        id,
        enabled,
      });
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to toggle provider.");
    }
  }

  async function toggleModel(id: string, enabled: boolean) {
    setError("");
    try {
      await api(userId, "admin/providers", "PATCH", {
        action: "toggle_model",
        id,
        enabled,
      });
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to toggle model.");
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="Model-Agnostic Control Plane"
        title="AI Models & Providers"
        description="Manage universal providers, routing, fallback policies, and encrypted credentials. Existing free Workers AI inference stays active; paid inference remains disabled until explicitly authorized."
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
            <Cpu size={14} />
            <span>
              Paid inference is currently{" "}
              <strong>{data.paidInferenceAllowed ? "AUTHORIZED" : "DISABLED (free-only mode)"}</strong>
              {data.emergencyKillSwitch ? " · Emergency kill switch ACTIVE." : "."}
            </span>
          </div>

          <section className="adm-card">
            <h3>Active runtime provider</h3>
            <div className="adm-list">
              {data.builtInProviders.map((p) => (
                <div className="adm-list-row" key={p.id}>
                  <div>
                    <strong>{p.label}</strong>
                    <span>{p.note}</span>
                  </div>
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <StatusBadge tone="accent">Free Tier</StatusBadge>
                    <StatusBadge tone={p.configured ? "success" : "danger"}>
                      {p.configured ? "Bound" : "Unconfigured"}
                    </StatusBadge>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <div className="adm-two-col">
            <section className="adm-card">
              <h3>Routing &amp; fallback policy</h3>
              <form className="adm-form-stack" onSubmit={saveRouting}>
                <label className="adm-check">
                  <input
                    type="checkbox"
                    checked={autoRouting}
                    disabled={!can("providers:write")}
                    onChange={(e) => setAutoRouting(e.target.checked)}
                  />
                  <span>Enable Auto model routing</span>
                </label>
                <label>
                  <span>Default model ID</span>
                  <input
                    className="field"
                    value={defaultModel}
                    disabled={!can("providers:write")}
                    onChange={(e) => setDefaultModel(e.target.value)}
                  />
                </label>
                <label>
                  <span>Fallback policy</span>
                  <select
                    className="field"
                    value={fallbackPolicy}
                    disabled={!can("providers:write")}
                    onChange={(e) =>
                      setFallbackPolicy(
                        e.target.value as "free_only" | "strict_primary" | "disabled",
                      )
                    }
                  >
                    <option value="free_only">Free-only fallback (recommended)</option>
                    <option value="strict_primary">Strict primary only</option>
                    <option value="disabled">No automatic fallback</option>
                  </select>
                </label>
                {can("providers:write") && (
                  <Button type="submit" variant="accent" size="sm" disabled={saving}>
                    Save routing policy
                  </Button>
                )}
              </form>
            </section>

            {can("providers:write") && (
              <section className="adm-card">
                <h3>Register custom provider</h3>
                <p className="adm-muted" style={{ marginTop: 0, fontSize: 12.5 }}>
                  Credentials are AES-256-GCM encrypted server-side and masked. New providers start disabled.
                </p>
                <form className="adm-form-stack" onSubmit={addProvider}>
                  <div className="adm-form-row">
                    <label>
                      <span>Provider ID</span>
                      <input
                        className="field"
                        required
                        pattern="[a-z0-9][a-z0-9_-]{1,63}"
                        placeholder="custom-llm"
                        value={newId}
                        onChange={(e) => setNewId(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>Label</span>
                      <input
                        className="field"
                        required
                        placeholder="Display name"
                        value={newLabel}
                        onChange={(e) => setNewLabel(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="adm-form-row">
                    <label>
                      <span>Type</span>
                      <select
                        className="field"
                        value={newType}
                        onChange={(e) =>
                          setNewType(
                            e.target.value as
                              | "openai-compatible"
                              | "anthropic"
                              | "google"
                              | "custom",
                          )
                        }
                      >
                        <option value="openai-compatible">OpenAI-compatible</option>
                        <option value="anthropic">Anthropic</option>
                        <option value="google">Google</option>
                        <option value="custom">Custom</option>
                      </select>
                    </label>
                    <label>
                      <span>Base URL (HTTPS)</span>
                      <input
                        className="field"
                        placeholder="https://api.example.com/v1"
                        value={newBaseUrl}
                        onChange={(e) => setNewBaseUrl(e.target.value)}
                      />
                    </label>
                  </div>
                  <div className="adm-form-row">
                    <label>
                      <span>Env key name (optional)</span>
                      <input
                        className="field"
                        placeholder="MY_PROVIDER_API_KEY"
                        value={newEnvKey}
                        onChange={(e) => setNewEnvKey(e.target.value)}
                      />
                    </label>
                    <label>
                      <span>Secret (masked &amp; encrypted)</span>
                      <input
                        className="field"
                        type="password"
                        autoComplete="off"
                        placeholder="Never returned in API"
                        value={newSecret}
                        onChange={(e) => setNewSecret(e.target.value)}
                      />
                    </label>
                  </div>
                  <label className="adm-check">
                    <input
                      type="checkbox"
                      checked={newIsFree}
                      onChange={(e) => setNewIsFree(e.target.checked)}
                    />
                    <span>Free-tier provider</span>
                  </label>
                  <Button type="submit" variant="outline" size="sm" disabled={saving}>
                    <Plus size={13} /> Add provider
                  </Button>
                </form>
              </section>
            )}
          </div>

          <section className="adm-card">
            <h3>Registered custom providers &amp; models</h3>
            {data.customProviders.length === 0 ? (
              <EmptyState
                title="No custom providers registered"
                description="Only the verified Cloudflare Workers AI free binding is active. Register additional providers above when needed."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Provider</th>
                      <th>Type</th>
                      <th>Credential</th>
                      <th>Tier</th>
                      <th>Status</th>
                      <th>Control</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.customProviders.map((p) => (
                      <tr key={p.id}>
                        <td>
                          <div className="adm-cell-primary">{p.label}</div>
                          <div className="adm-cell-sub adm-mono">{p.id}</div>
                        </td>
                        <td>{p.provider_type}</td>
                        <td className="adm-mono">
                          {p.masked_secret || p.credential_env_key || "None"}
                        </td>
                        <td>
                          <StatusBadge tone={p.is_free ? "success" : "warn"}>
                            {p.is_free ? "Free" : p.paid_enabled ? "Paid" : "Paid (Locked)"}
                          </StatusBadge>
                        </td>
                        <td>
                          <StatusBadge tone={p.enabled ? "success" : "neutral"}>
                            {p.enabled ? "Enabled" : "Disabled"}
                          </StatusBadge>
                        </td>
                        <td>
                          {can("providers:write") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void toggleProvider(p.id, !p.enabled)}
                            >
                              {p.enabled ? "Disable" : "Enable"}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {data.customModels.length > 0 && (
              <div className="adm-table-wrap" style={{ marginTop: 14 }}>
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Provider</th>
                      <th>Context</th>
                      <th>Status</th>
                      <th>Control</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.customModels.map((m) => (
                      <tr key={m.id}>
                        <td className="adm-mono">{m.id}</td>
                        <td>{m.provider_id}</td>
                        <td>{m.context_limit ? formatCompactNumber(m.context_limit) : "—"}</td>
                        <td>
                          <StatusBadge tone={m.enabled ? "success" : "neutral"}>{m.status}</StatusBadge>
                        </td>
                        <td>
                          {can("providers:write") && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => void toggleModel(m.id, !m.enabled)}
                            >
                              {m.enabled ? "Disable" : "Enable"}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="adm-card">
            <div className="adm-card-head">
              <div>
                <h3>Live isolate route telemetry &amp; circuit breakers</h3>
                <p className="adm-muted">
                  In-memory routing snapshot for this worker isolate (zero prompts or secrets).
                </p>
              </div>
              {data.routeDiagnostics && (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <StatusBadge tone={data.routeDiagnostics.freeOnly ? "success" : "warn"}>
                    {data.routeDiagnostics.freeOnly ? "Free-only guard" : "Unrestricted"}
                  </StatusBadge>
                  <StatusBadge tone="neutral">
                    {data.routeDiagnostics.cachedModels} cached ({data.routeDiagnostics.cacheSource})
                  </StatusBadge>
                </div>
              )}
            </div>
            {!data.routeDiagnostics || data.routeDiagnostics.trackedEntries.length === 0 ? (
              <EmptyState
                title="No isolate route entries yet"
                description="Live cooldowns, circuit breakers, and fallback counts populate after requests run on this isolate."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Category</th>
                      <th>Health</th>
                      <th>OK / Total</th>
                      <th>429 / Fallbacks</th>
                      <th>EMA latency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.routeDiagnostics.trackedEntries.map((e) => {
                      const circuitOpen = e.circuitOpenUntil > 0 && e.circuitOpenUntil > e.cooldownUntil;
                      const cooling = e.cooldownUntil > 0;
                      const status = circuitOpen ? "Circuit open" : cooling ? "Cooldown" : e.consecutiveFailures > 0 ? "Degraded" : "Healthy";
                      const tone = circuitOpen ? "danger" : cooling || e.consecutiveFailures > 0 ? "warn" : "success";
                      return (
                        <tr key={`${e.modelId}-${e.category}`}>
                          <td className="adm-mono">{e.modelId}</td>
                          <td>{e.category}</td>
                          <td><StatusBadge tone={tone}>{status}</StatusBadge></td>
                          <td className="adm-mono">{e.successes} / {e.attempts}</td>
                          <td className="adm-mono">{e.rateLimits} / {e.fallbacks}</td>
                          <td className="adm-mono">
                            {e.emaLatencyMs !== null ? `${Math.round(e.emaLatencyMs)} ms` : "—"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className="adm-card">
            <h3>Model reliability &amp; latency (real route metrics)</h3>
            {data.routeMetrics.length === 0 ? (
              <EmptyState
                title="No route metrics recorded yet"
                description="Aggregate EMA latency, successes, errors, and fallbacks appear automatically from orivelo_route_metrics."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Model</th>
                      <th>Category</th>
                      <th>Attempts</th>
                      <th>Success rate</th>
                      <th>Errors / 429</th>
                      <th>EMA latency</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.routeMetrics.map((r) => {
                      const pct = r.attempts > 0 ? Math.round((r.successes / r.attempts) * 100) : 0;
                      return (
                        <tr key={`${r.model_id}-${r.task_category}`}>
                          <td className="adm-mono">{r.model_id}</td>
                          <td>{r.task_category}</td>
                          <td className="adm-mono">{Math.round(r.attempts)}</td>
                          <td className="adm-mono">{pct}%</td>
                          <td className="adm-mono">
                            {Math.round(r.errors)} / {Math.round(r.rate_limits)}
                          </td>
                          <td className="adm-mono">
                            {r.ema_latency_ms !== null ? `${Math.round(r.ema_latency_ms)} ms` : "—"}
                          </td>
                        </tr>
                      );
                    })}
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
