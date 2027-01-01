"use client";

import { useCallback, useEffect, useState } from "react";
import { Plug, RefreshCw, ShieldBan } from "lucide-react";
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

interface IntegrationsPayload {
  migrationPending: boolean;
  mcpServers: Array<{
    id: string;
    user_id: string;
    name: string;
    url: string;
    transport: string;
    auth_type: string;
    default_permission: string;
    enabled: boolean;
    health_status: string;
    last_checked_at: string | null;
    last_error: string | null;
  }>;
  plugins: Array<{
    id: string;
    user_id: string;
    visibility: string;
    enabled: boolean;
    usage_count: number;
    last_used_at: string | null;
  }>;
  policies: Array<{
    id: string;
    target_type: "mcp" | "plugin";
    target_key: string;
    blocked: boolean;
    reason: string | null;
    updated_at: string;
  }>;
  approvals: Array<{
    approval_id: string;
    tool_name: string;
    source: string;
    risk_level: string;
    status: string;
    created_at: string;
  }>;
  toolErrors: Array<{
    id: string;
    tool_name: string;
    source: string;
    status: string;
    error_code: string | null;
    summary: string;
    created_at: string;
  }>;
}

export function IntegrationsView({
  userId,
  can,
}: {
  userId: string;
  can: (perm: AdminPermission) => boolean;
}) {
  const [data, setData] = useState<IntegrationsPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reason, setReason] = useState("");
  const [target, setTarget] = useState<{
    type: "mcp" | "plugin";
    key: string;
    block: boolean;
  } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const res = (await api(userId, "admin/integrations")) as IntegrationsPayload;
      setData(res);
    } catch (err) {
      setError((err as Error).message || "Unable to load integrations.");
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    let live = true;
    api(userId, "admin/integrations")
      .then((raw) => {
        if (!live) return;
        setData(raw as IntegrationsPayload);
        setError("");
      })
      .catch((err: Error) => {
        if (live) setError(err.message || "Unable to load integrations.");
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [userId]);

  const isBlocked = (type: "mcp" | "plugin", key: string) =>
    Boolean(
      data?.policies.some(
        (p) =>
          p.target_type === type &&
          p.target_key.toLowerCase() === key.toLowerCase() &&
          p.blocked,
      ),
    );

  async function applyPolicy() {
    if (!target) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api(userId, "admin/integrations", "PATCH", {
        targetType: target.type,
        targetKey: target.key,
        blocked: target.block,
        reason: reason.trim() || "Security policy update from Admin Console",
      });
      setNotice(
        `${target.type.toUpperCase()} "${target.key}" ${target.block ? "blocked globally" : "unblocked"}.`,
      );
      setTarget(null);
      setReason("");
      await load();
    } catch (err) {
      setError((err as Error).message || "Unable to update integration policy.");
      setTarget(null);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="adm-stack">
      <SectionHeader
        eyebrow="MCP & Plugin Governance"
        title="MCP & Plugins"
        description="Metadata-only monitoring for registered MCP servers and user-installed plugins. Encrypted credentials and OAuth tokens are never fetched or displayed. Disable compromised integrations without erasing user configs."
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
          <section className="adm-card">
            <h3>Registered MCP servers ({data.mcpServers.length})</h3>
            {data.mcpServers.length === 0 ? (
              <EmptyState
                icon={<Plug size={18} />}
                title="No MCP servers registered"
                description="User-configured remote MCP servers appear here once registered."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Server</th>
                      <th>Auth</th>
                      <th>Health</th>
                      <th>Policy</th>
                      <th>Control</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.mcpServers.map((s) => {
                      const blocked = isBlocked("mcp", s.id);
                      return (
                        <tr key={`${s.user_id}-${s.id}`}>
                          <td>
                            <div className="adm-cell-primary">{s.name}</div>
                            <div className="adm-cell-sub adm-mono">{s.id} · {s.url}</div>
                          </td>
                          <td>{s.auth_type}</td>
                          <td>
                            <StatusBadge
                              tone={
                                s.health_status === "healthy"
                                  ? "success"
                                  : s.health_status === "auth_required" || s.health_status === "offline"
                                    ? "danger"
                                    : "neutral"
                              }
                            >
                              {s.health_status}
                            </StatusBadge>
                          </td>
                          <td>
                            <StatusBadge tone={blocked ? "danger" : "neutral"}>
                              {blocked ? "Blocked" : s.enabled ? "Allowed" : "User disabled"}
                            </StatusBadge>
                          </td>
                          <td>
                            {can("integrations:write") && (
                              <Button
                                type="button"
                                variant={blocked ? "outline" : "danger"}
                                size="sm"
                                onClick={() =>
                                  setTarget({ type: "mcp", key: s.id, block: !blocked })
                                }
                              >
                                <ShieldBan size={13} /> {blocked ? "Unblock" : "Block"}
                              </Button>
                            )}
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
            <h3>Installed plugins ({data.plugins.length})</h3>
            {data.plugins.length === 0 ? (
              <EmptyState
                title="No plugins installed"
                description="User-installed custom API plugins appear here with usage counts and policy status."
              />
            ) : (
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>Plugin ID</th>
                      <th>Visibility</th>
                      <th>Uses</th>
                      <th>Policy</th>
                      <th>Control</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.plugins.map((p) => {
                      const blocked = isBlocked("plugin", p.id);
                      return (
                        <tr key={`${p.user_id}-${p.id}`}>
                          <td className="adm-mono">{p.id}</td>
                          <td>{p.visibility}</td>
                          <td className="adm-mono">{p.usage_count}</td>
                          <td>
                            <StatusBadge tone={blocked ? "danger" : p.enabled ? "success" : "neutral"}>
                              {blocked ? "Blocked" : p.enabled ? "Enabled" : "Disabled"}
                            </StatusBadge>
                          </td>
                          <td>
                            {can("integrations:write") && (
                              <Button
                                type="button"
                                variant={blocked ? "outline" : "danger"}
                                size="sm"
                                onClick={() =>
                                  setTarget({ type: "plugin", key: p.id, block: !blocked })
                                }
                              >
                                <ShieldBan size={13} /> {blocked ? "Unblock" : "Block"}
                              </Button>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="adm-two-col">
            <section className="adm-card">
              <h3>Recent approval records</h3>
              {data.approvals.length === 0 ? (
                <EmptyState title="No approvals logged" description="Human-in-the-loop tool approvals appear here." />
              ) : (
                <div className="adm-list">
                  {data.approvals.slice(0, 12).map((a) => (
                    <div className="adm-list-row" key={a.approval_id}>
                      <div>
                        <strong className="adm-mono">{a.tool_name}</strong>
                        <span>{a.source} · risk: {a.risk_level} · {formatRelativeTime(a.created_at)}</span>
                      </div>
                      <StatusBadge tone={a.status === "denied" ? "danger" : a.status === "consumed" ? "success" : "neutral"}>
                        {a.status}
                      </StatusBadge>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="adm-card">
              <h3>Recent tool execution errors</h3>
              {data.toolErrors.length === 0 ? (
                <EmptyState title="No tool errors" description="Failed MCP or plugin tool calls appear here." />
              ) : (
                <div className="adm-list">
                  {data.toolErrors.slice(0, 12).map((e) => (
                    <div className="adm-list-row" key={e.id}>
                      <div>
                        <strong className="adm-mono">{e.tool_name}</strong>
                        <span>{e.summary} · {formatRelativeTime(e.created_at)}</span>
                      </div>
                      <StatusBadge tone="danger">{e.error_code || e.status}</StatusBadge>
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>
        </>
      )}

      <ConfirmDialog
        open={Boolean(target)}
        title={target?.block ? `Block ${target.type} "${target.key}"?` : `Unblock ${target?.type} "${target?.key}"?`}
        description="Blocked integrations are prevented from executing tools globally while preserving user configuration data."
        destructive={Boolean(target?.block)}
        busy={busy}
        onCancel={() => setTarget(null)}
        onConfirm={() => applyPolicy()}
      />
    </div>
  );
}
