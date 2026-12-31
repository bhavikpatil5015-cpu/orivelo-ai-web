"use client";

import { useCallback, useEffect, useState } from "react";
import { Plug, Puzzle, RefreshCw, ShieldCheck, Trash2, Power, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/cloud";
import type { McpServerPublic } from "@/lib/mcp";
import type { PluginPublicRecord } from "@/lib/plugins";
import type { ToolExecutionEvidence, ToolPermissionPolicy } from "@/lib/tools";

const SAMPLE_PLUGIN_MANIFEST = JSON.stringify(
  {
    sdkVersion: "1.0.0",
    id: "example-api",
    name: "Example REST API",
    version: "1.0.0",
    description: "Template HTTPS integration manifest.",
    visibility: "private",
    baseUrl: "https://api.example.com",
    auth: { type: "bearer" },
    actions: [
      {
        id: "get_status",
        title: "Get Status",
        description: "Read public service status.",
        method: "GET",
        path: "/status",
        bodyMode: "none",
        defaultPermission: "allow",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  },
  null,
  2,
);

export function IntegrationsSection({ user }: { user: string }) {
  const [mcpServers, setMcpServers] = useState<McpServerPublic[]>([]);
  const [plugins, setPlugins] = useState<PluginPublicRecord[]>([]);
  const [audit, setAudit] = useState<ToolExecutionEvidence[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(() => {
    if (typeof window === "undefined") return null;
    const oauth = new URLSearchParams(window.location.search).get("oauth");
    if (!oauth) return null;
    const map: Record<string, { kind: "ok" | "error"; text: string }> = {
      connected: { kind: "ok", text: "OAuth authorization connected and encrypted securely." },
      denied: { kind: "error", text: "OAuth authorization was denied by the provider." },
      invalid: { kind: "error", text: "Invalid or missing OAuth callback parameters." },
      expired: { kind: "error", text: "OAuth authorization session expired. Please try again." },
      replayed: { kind: "error", text: "OAuth callback state was already consumed." },
      mismatch: { kind: "error", text: "OAuth session did not belong to the signed-in account." },
      unauthenticated: { kind: "error", text: "Sign in again to complete OAuth connection." },
      unavailable: { kind: "error", text: "Durable OAuth storage is temporarily unavailable." },
      failed: { kind: "error", text: "OAuth token exchange failed. Check client credentials and retry." },
    };
    return map[oauth] ?? null;
  });

  // Add MCP form state
  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"remote-http" | "remote-bridge">("remote-http");
  const [mcpAuthType, setMcpAuthType] = useState<"none" | "bearer" | "header">("none");
  const [mcpAuthToken, setMcpAuthToken] = useState("");
  const [mcpDefaultPerm, setMcpDefaultPerm] = useState<ToolPermissionPolicy>("ask");

  // Add Plugin form state
  const [showAddPlugin, setShowAddPlugin] = useState(false);
  const [pluginJson, setPluginJson] = useState(SAMPLE_PLUGIN_MANIFEST);
  const [pluginCred, setPluginCred] = useState("");

  const loadAll = useCallback(async () => {
    try {
      const [mcpRes, pluginRes] = await Promise.all([
        api(user, "mcp?audit=1", "GET"),
        api(user, "plugins?marketplace=1&audit=1", "GET"),
      ]);
      setMcpServers(Array.isArray(mcpRes?.servers) ? mcpRes.servers : []);
      setPlugins(Array.isArray(pluginRes?.plugins) ? pluginRes.plugins : []);
      const combined = [
        ...(Array.isArray(mcpRes?.audit) ? mcpRes.audit : []),
        ...(Array.isArray(pluginRes?.audit) ? pluginRes.audit : []),
      ].sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
      setAudit(combined.slice(0, 12));
    } catch {
      setStatus({ kind: "error", text: "Unable to load integrations right now." });
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    let active = true;
    Promise.all([
      api(user, "mcp?audit=1", "GET"),
      api(user, "plugins?marketplace=1&audit=1", "GET"),
    ])
      .then(([mcpRes, pluginRes]) => {
        if (!active) return;
        setMcpServers(Array.isArray(mcpRes?.servers) ? mcpRes.servers : []);
        setPlugins(Array.isArray(pluginRes?.plugins) ? pluginRes.plugins : []);
        const combined = [
          ...(Array.isArray(mcpRes?.audit) ? mcpRes.audit : []),
          ...(Array.isArray(pluginRes?.audit) ? pluginRes.audit : []),
        ].sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
        setAudit(combined.slice(0, 12));
      })
      .catch(() => {
        if (active) {
          setStatus({ kind: "error", text: "Unable to load integrations right now." });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  async function addMcpServer() {
    if (!mcpName.trim() || !mcpUrl.trim()) {
      setStatus({ kind: "error", text: "Enter both server name and HTTPS endpoint URL." });
      return;
    }
    setBusyId("mcp:create");
    setStatus(null);
    try {
      const res = await api(user, "mcp", "POST", {
        name: mcpName.trim(),
        url: mcpUrl.trim(),
        transport: mcpTransport,
        authType: mcpAuthType,
        ...(mcpAuthToken.trim() ? { authToken: mcpAuthToken.trim() } : {}),
        defaultPermission: mcpDefaultPerm,
        enabled: true,
      });
      setMcpName("");
      setMcpUrl("");
      setMcpAuthToken("");
      setShowAddMcp(false);
      setStatus({
        kind: "ok",
        text: `Added "${res.server.name}". Click Test to verify connectivity and discover tools.`,
      });
      await loadAll();
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to add MCP server.",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function testMcp(id: string) {
    setBusyId(`mcp:test:${id}`);
    setStatus(null);
    try {
      const res = await api(user, "mcp", "POST", { action: "test", id });
      setStatus({
        kind: res.ok ? "ok" : "error",
        text: res.ok
          ? `Connected (${res.latencyMs ?? 0}ms) · ${res.server.tools.length} tool(s), ${res.server.resources.length} resource(s).`
          : res.server.lastError || "Connection test failed.",
      });
      await loadAll();
    } catch (err) {
      setStatus({ kind: "error", text: err instanceof Error ? err.message : "Test failed." });
    } finally {
      setBusyId(null);
    }
  }

  async function installPluginManifest() {
    let parsed: unknown;
    try {
      parsed = JSON.parse(pluginJson);
    } catch {
      setStatus({ kind: "error", text: "Plugin manifest must be valid JSON." });
      return;
    }
    setBusyId("plugin:install");
    setStatus(null);
    try {
      const res = await api(user, "plugins", "POST", {
        action: "install",
        manifest: parsed,
        ...(pluginCred.trim() ? { credential: pluginCred.trim() } : {}),
      });
      setPluginCred("");
      setShowAddPlugin(false);
      setStatus({ kind: "ok", text: `Installed plugin "${res.plugin.manifest.name}".` });
      await loadAll();
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Plugin install failed.",
      });
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="settings-section" style={{ gap: 16 }}>
      <div>
        <h3>Integrations &amp; Tools</h3>
        <p className="muted">
          Connect remote MCP servers and custom HTTPS API plugins. Credentials are encrypted per
          user, and local servers are never exposed automatically.
        </p>
      </div>

      {status && (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          className={`auth-status ${status.kind === "error" ? "is-error" : ""}`}
          style={{ margin: 0 }}
        >
          {status.text}
        </p>
      )}

      {/* MCP Servers */}
      <div className="card task-panel" style={{ display: "grid", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div className="settings-row-info">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Plug size={14} aria-hidden="true" /> Remote MCP Servers ({mcpServers.length})
            </strong>
            <span>Streamable HTTP (2025-03-26) or authenticated HTTPS remote bridge.</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => setShowAddMcp((v) => !v)}>
            <Plus size={13} /> {showAddMcp ? "Close" : "Add server"}
          </Button>
        </div>

        {showAddMcp && (
          <div style={{ display: "grid", gap: 8, paddingTop: 8, borderTop: "1px solid var(--color-rule)" }}>
            <input
              className="field"
              placeholder="Server name (e.g. Docs Search MCP)"
              value={mcpName}
              onChange={(e) => setMcpName(e.target.value)}
            />
            <input
              className="field"
              placeholder="https://mcp.example.com/mcp"
              value={mcpUrl}
              onChange={(e) => setMcpUrl(e.target.value)}
            />
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
              <select
                className="field"
                style={{ flex: 1, minWidth: 140 }}
                aria-label="MCP transport"
                value={mcpTransport}
                onChange={(e) =>
                  setMcpTransport(e.target.value === "remote-bridge" ? "remote-bridge" : "remote-http")
                }
              >
                <option value="remote-http">Remote HTTPS (Streamable HTTP)</option>
                <option value="remote-bridge">Remote HTTPS Bridge (for local servers)</option>
              </select>
              <select
                className="field"
                style={{ flex: 1, minWidth: 130 }}
                aria-label="MCP authentication"
                value={mcpAuthType}
                onChange={(e) =>
                  setMcpAuthType(e.target.value as "none" | "bearer" | "header")
                }
              >
                <option value="none">No auth</option>
                <option value="bearer">Bearer token</option>
                <option value="header">API key header</option>
              </select>
              <select
                className="field"
                style={{ flex: 1, minWidth: 130 }}
                aria-label="Default tool permission"
                value={mcpDefaultPerm}
                onChange={(e) => setMcpDefaultPerm(e.target.value as ToolPermissionPolicy)}
              >
                <option value="ask">Ask before running</option>
                <option value="allow">Allow automatically</option>
                <option value="deny">Deny by default</option>
              </select>
            </div>
            {mcpAuthType !== "none" && (
              <input
                className="field"
                type="password"
                placeholder="Secret token or API key (encrypted at rest)"
                value={mcpAuthToken}
                onChange={(e) => setMcpAuthToken(e.target.value)}
              />
            )}
            <div style={{ display: "flex", gap: 8 }}>
              <Button size="sm" disabled={busyId === "mcp:create"} onClick={() => void addMcpServer()}>
                {busyId === "mcp:create" ? "Saving…" : "Save MCP Server"}
              </Button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>Loading MCP servers…</p>
        ) : mcpServers.length === 0 ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            No remote MCP servers configured yet.
          </p>
        ) : (
          <div className="file-list">
            {mcpServers.map((s) => (
              <div className="file-row" key={s.id} style={{ flexWrap: "wrap", gap: 8 }}>
                <div className="file-row-meta" style={{ minWidth: 180 }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="file-row-name">
                      {s.name}{" "}
                      <span className="pill" style={{ marginLeft: 6 }}>
                        {s.enabled ? s.healthStatus : "disabled"}
                      </span>
                    </div>
                    <div className="file-row-size">
                      {s.url} · {s.tools.length} tool(s) · default: {s.defaultPermission}
                      {s.oauthScopes?.length ? ` · scopes: ${s.oauthScopes.join(", ")}` : ""}
                      {s.oauthExpiresAt ? ` · token expires: ${new Date(s.oauthExpiresAt).toLocaleString()}` : ""}
                    </div>
                  </div>
                </div>
                <div className="file-row-actions">
                  <button
                    type="button"
                    className="iconbtn"
                    title="Test & discover capabilities"
                    aria-label={`Test ${s.name}`}
                    disabled={busyId === `mcp:test:${s.id}`}
                    onClick={() => void testMcp(s.id)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  <button
                    type="button"
                    className="iconbtn"
                    title={s.enabled ? "Disable" : "Enable"}
                    aria-label={`${s.enabled ? "Disable" : "Enable"} ${s.name}`}
                    onClick={async () => {
                      await api(user, "mcp", "PATCH", { id: s.id, enabled: !s.enabled });
                      await loadAll();
                    }}
                  >
                    <Power size={14} />
                  </button>
                  <button
                    type="button"
                    className="iconbtn"
                    title="Disconnect & delete"
                    aria-label={`Delete ${s.name}`}
                    onClick={async () => {
                      await api(user, "mcp", "DELETE", { id: s.id });
                      await loadAll();
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Plugins & Custom API Integrations */}
      <div className="card task-panel" style={{ display: "grid", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div className="settings-row-info">
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <Puzzle size={14} aria-hidden="true" /> Plugins &amp; Custom APIs ({plugins.length})
            </strong>
            <span>Manifest-driven HTTPS integrations with granular action permissions.</span>
          </div>
          <Button variant="outline" size="sm" onClick={() => setShowAddPlugin((v) => !v)}>
            <Plus size={13} /> {showAddPlugin ? "Close" : "Install JSON"}
          </Button>
        </div>

        {showAddPlugin && (
          <div style={{ display: "grid", gap: 8, paddingTop: 8, borderTop: "1px solid var(--color-rule)" }}>
            <textarea
              className="field"
              rows={9}
              style={{ fontFamily: "monospace", fontSize: 12 }}
              aria-label="Plugin manifest JSON"
              value={pluginJson}
              onChange={(e) => setPluginJson(e.target.value)}
            />
            <input
              className="field"
              type="password"
              placeholder="Optional API key / Bearer token (encrypted at rest)"
              value={pluginCred}
              onChange={(e) => setPluginCred(e.target.value)}
            />
            <Button size="sm" disabled={busyId === "plugin:install"} onClick={() => void installPluginManifest()}>
              {busyId === "plugin:install" ? "Validating…" : "Validate & Install Plugin"}
            </Button>
          </div>
        )}

        {plugins.length === 0 ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            No plugins installed yet. Paste a manifest JSON matching <code>docs/plugin-sdk.md</code>.
          </p>
        ) : (
          <div className="file-list">
            {plugins.map((p) => (
              <div className="file-row" key={`${p.ownerId}-${p.id}`} style={{ flexWrap: "wrap", gap: 8 }}>
                <div className="file-row-meta" style={{ minWidth: 180 }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="file-row-name">
                      {p.manifest.name}{" "}
                      <span className="pill" style={{ marginLeft: 6 }}>
                        v{p.manifest.version} · {p.visibility}
                      </span>
                    </div>
                    <div className="file-row-size">
                      {p.manifest.actions.length} action(s) · {p.usageCount} call(s)
                      {p.hasCredential ? " · secret saved" : ""}
                      {p.oauthScopes?.length ? ` · scopes: ${p.oauthScopes.join(", ")}` : ""}
                      {p.oauthExpiresAt ? ` · expires: ${new Date(p.oauthExpiresAt).toLocaleString()}` : ""}
                    </div>
                  </div>
                </div>
                {p.isOwner && (
                  <div className="file-row-actions">
                    <button
                      type="button"
                      className="iconbtn"
                      title={p.enabled ? "Disable" : "Enable"}
                      aria-label={`${p.enabled ? "Disable" : "Enable"} ${p.manifest.name}`}
                      onClick={async () => {
                        await api(user, "plugins", "PATCH", { id: p.id, enabled: !p.enabled });
                        await loadAll();
                      }}
                    >
                      <Power size={14} />
                    </button>
                    {p.hasCredential && (
                      <button
                        type="button"
                        className="iconbtn"
                        title="Revoke credential"
                        aria-label={`Revoke credential for ${p.manifest.name}`}
                        onClick={async () => {
                          await api(user, "plugins", "PATCH", { id: p.id, revokeCredential: true });
                          await loadAll();
                        }}
                      >
                        <ShieldCheck size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="iconbtn"
                      title="Uninstall"
                      aria-label={`Uninstall ${p.manifest.name}`}
                      onClick={async () => {
                        await api(user, "plugins", "DELETE", { id: p.id });
                        await loadAll();
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Recent Sanitized Tool Audit Trail */}
      {audit.length > 0 && (
        <div className="card task-panel" style={{ display: "grid", gap: 8 }}>
          <strong>Recent Integration Activity</strong>
          <div className="file-list">
            {audit.map((a) => (
              <div className="file-row" key={`${a.callId}-${a.timestamp}`}>
                <div className="file-row-meta">
                  <div>
                    <div className="file-row-name">{a.toolName}</div>
                    <div className="file-row-size">
                      {a.status} · {a.durationMs}ms · {a.summary}
                    </div>
                  </div>
                </div>
                <span className="pill">{a.source}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
