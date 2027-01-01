"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Globe,
  KeyRound,
  Lock,
  Plug,
  Plus,
  Power,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/cloud";
import type { McpAuthType, McpServerPublic } from "@/lib/mcp";
import { catalogConnectionMatches, type IntegrationCatalogEntry } from "@/lib/integration-catalog";
import type { OriveloPluginManifest, PluginPublicRecord } from "@/lib/plugins";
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

const OAUTH_STATUS_MAP: Record<string, { kind: "ok" | "error"; text: string }> = {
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

export function IntegrationsSection({ user }: { user: string }) {
  const [mcpServers, setMcpServers] = useState<McpServerPublic[]>([]);
  const [catalog, setCatalog] = useState<IntegrationCatalogEntry[]>([]);
  const [catalogQuery, setCatalogQuery] = useState("");
  const [reviewInstall, setReviewInstall] = useState(false);
  const [tokenTarget, setTokenTarget] = useState<string | null>(null);
  const [tokenValue, setTokenValue] = useState("");
  const [plugins, setPlugins] = useState<PluginPublicRecord[]>([]);
  const [audit, setAudit] = useState<ToolExecutionEvidence[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(() => {
    if (typeof window === "undefined") return null;
    const oauth = new URLSearchParams(window.location.search).get("oauth");
    return oauth ? (OAUTH_STATUS_MAP[oauth] ?? null) : null;
  });

  // Add MCP form state
  const [showAddMcp, setShowAddMcp] = useState(false);
  const [mcpName, setMcpName] = useState("");
  const [mcpUrl, setMcpUrl] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"remote-http" | "remote-bridge">("remote-http");
  const [mcpAuthType, setMcpAuthType] = useState<McpAuthType>("none");
  const [mcpAuthHeaderName, setMcpAuthHeaderName] = useState("X-API-Key");
  const [mcpAuthToken, setMcpAuthToken] = useState("");
  const [mcpOAuthAuthorizeUrl, setMcpOAuthAuthorizeUrl] = useState("");
  const [mcpOAuthTokenUrl, setMcpOAuthTokenUrl] = useState("");
  const [mcpOAuthClientId, setMcpOAuthClientId] = useState("");
  const [mcpOAuthScopes, setMcpOAuthScopes] = useState("");
  const [mcpDefaultPerm, setMcpDefaultPerm] = useState<ToolPermissionPolicy>("ask");

  // Add Plugin form state
  const [showAddPlugin, setShowAddPlugin] = useState(false);
  const [pluginJson, setPluginJson] = useState(SAMPLE_PLUGIN_MANIFEST);
  const [pluginCred, setPluginCred] = useState("");

  // OAuth connect modal/panel state
  const [oauthTarget, setOauthTarget] = useState<{
    targetType: "mcp" | "plugin";
    targetId: string;
    name: string;
    authorizationUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret: string;
    scopes: string;
  } | null>(null);

  const fetchData = useCallback(async () => {
    const [mcpRes, pluginRes] = await Promise.all([
      api(user, "mcp?audit=1", "GET"),
      api(user, "plugins?marketplace=1&audit=1", "GET"),
    ]);
    const combined = [
      ...(Array.isArray(mcpRes?.audit) ? mcpRes.audit : []),
      ...(Array.isArray(pluginRes?.audit) ? pluginRes.audit : []),
    ].sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
    return {
      servers: (Array.isArray(mcpRes?.servers) ? mcpRes.servers : []) as McpServerPublic[],
      catalog: (Array.isArray(pluginRes?.catalog) ? pluginRes.catalog : []) as IntegrationCatalogEntry[],
      plugins: (Array.isArray(pluginRes?.plugins) ? pluginRes.plugins : []) as PluginPublicRecord[],
      audit: combined.slice(0, 12) as ToolExecutionEvidence[],
    };
  }, [user]);

  const loadAll = useCallback(async () => {
    try {
      const next = await fetchData();
      setMcpServers(next.servers);
      setPlugins(next.plugins);
      setCatalog(next.catalog);
      setAudit(next.audit);
    } catch {
      setStatus({ kind: "error", text: "Unable to load integrations right now." });
    } finally {
      setLoading(false);
    }
  }, [fetchData]);

  useEffect(() => {
    let active = true;
    fetchData()
      .then((next) => {
        if (!active) return;
        setMcpServers(next.servers);
        setPlugins(next.plugins);
        setCatalog(next.catalog);
        setAudit(next.audit);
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
  }, [fetchData]);

  async function runAction(
    key: string,
    fn: () => Promise<string | void>,
  ) {
    setBusyId(key);
    setStatus(null);
    try {
      const okMsg = await fn();
      if (okMsg) setStatus({ kind: "ok", text: okMsg });
      await loadAll();
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Action failed.",
      });
    } finally {
      setBusyId(null);
    }
  }

  async function addMcpServer() {
    if (!mcpName.trim() || !mcpUrl.trim()) {
      setStatus({ kind: "error", text: "Enter both server name and HTTPS endpoint URL." });
      return;
    }
    const scopes = mcpOAuthScopes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await runAction("mcp:create", async () => {
      const res = await api(user, "mcp", "POST", {
        name: mcpName.trim(),
        url: mcpUrl.trim(),
        transport: mcpTransport,
        authType: mcpAuthType,
        ...(mcpAuthType === "header" && mcpAuthHeaderName.trim()
          ? { authHeaderName: mcpAuthHeaderName.trim() }
          : {}),
        ...((mcpAuthType === "bearer" || mcpAuthType === "header") && mcpAuthToken.trim()
          ? { authToken: mcpAuthToken.trim() }
          : {}),
        ...(mcpAuthType === "oauth"
          ? {
              ...(mcpOAuthClientId.trim() ? { oauthClientId: mcpOAuthClientId.trim() } : {}),
              ...(mcpOAuthAuthorizeUrl.trim() ? { oauthAuthorizeUrl: mcpOAuthAuthorizeUrl.trim() } : {}),
              ...(mcpOAuthTokenUrl.trim() ? { oauthTokenUrl: mcpOAuthTokenUrl.trim() } : {}),
              ...(scopes.length ? { oauthScopes: scopes } : {}),
            }
          : {}),
        defaultPermission: mcpDefaultPerm,
        enabled: true,
      });
      setMcpName("");
      setMcpUrl("");
      setMcpAuthToken("");
      setMcpOAuthAuthorizeUrl("");
      setMcpOAuthTokenUrl("");
      setMcpOAuthClientId("");
      setMcpOAuthScopes("");
      setShowAddMcp(false);
      return mcpAuthType === "oauth"
        ? `Added "${res.server.name}". Click Connect OAuth to authorize, then Test to discover tools.`
        : `Added "${res.server.name}". Click Test to verify connectivity and discover tools.`;
    });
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
    await runAction("plugin:install", async () => {
      const res = await api(user, "plugins", "POST", {
        action: "install",
        manifest: parsed,
        ...(reviewInstall ? { enabled: false } : {}),
        ...(pluginCred.trim() ? { credential: pluginCred.trim() } : {}),
      });
      setPluginCred("");
      setShowAddPlugin(false);
      setReviewInstall(false);
      return `Installed plugin "${res.plugin.manifest.name}".`;
    });
  }

  function reviewManifest(manifest: OriveloPluginManifest) {
    setPluginJson(JSON.stringify({ ...manifest, visibility: "private",
      actions: manifest.actions.map(a => ({ ...a, defaultPermission: "ask" })) }, null, 2));
    setPluginCred("");
    setReviewInstall(true);
    setShowAddPlugin(true);
  }

  async function startOAuthConnect() {
    if (!oauthTarget) return;
    if (
      !oauthTarget.authorizationUrl.trim() ||
      !oauthTarget.tokenUrl.trim() ||
      !oauthTarget.clientId.trim()
    ) {
      setStatus({
        kind: "error",
        text: "Authorization URL, Token URL, and Client ID are required.",
      });
      return;
    }
    const scopes = oauthTarget.scopes
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setBusyId("oauth:start");
    setStatus(null);
    try {
      const res = await api(user, "oauth/start", "POST", {
        targetType: oauthTarget.targetType,
        targetId: oauthTarget.targetId,
        authorizationUrl: oauthTarget.authorizationUrl.trim(),
        tokenUrl: oauthTarget.tokenUrl.trim(),
        clientId: oauthTarget.clientId.trim(),
        ...(oauthTarget.clientSecret.trim()
          ? { clientSecret: oauthTarget.clientSecret.trim() }
          : {}),
        scopes,
      });
      if (typeof res?.authorizationUrl === "string" && res.authorizationUrl.startsWith("https://")) {
        window.location.assign(res.authorizationUrl);
      } else {
        throw new Error("Invalid OAuth authorization URL returned by server.");
      }
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to start OAuth flow.",
      });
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

      {/* Inline OAuth 2.0 PKCE Connect Form */}
      {oauthTarget && (
        <div className="card task-panel" style={{ display: "grid", gap: 8 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <strong style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
              <KeyRound size={14} aria-hidden="true" />
              Connect OAuth 2.0 (PKCE) · {oauthTarget.name}
            </strong>
            <Button variant="outline" size="sm" onClick={() => setOauthTarget(null)}>
              Close
            </Button>
          </div>
          <input
            className="field"
            placeholder="Authorization URL (https://...)"
            value={oauthTarget.authorizationUrl}
            onChange={(e) =>
              setOauthTarget({ ...oauthTarget, authorizationUrl: e.target.value })
            }
          />
          <input
            className="field"
            placeholder="Token URL (https://...)"
            value={oauthTarget.tokenUrl}
            onChange={(e) => setOauthTarget({ ...oauthTarget, tokenUrl: e.target.value })}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <input
              className="field"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="Client ID"
              value={oauthTarget.clientId}
              onChange={(e) => setOauthTarget({ ...oauthTarget, clientId: e.target.value })}
            />
            <input
              className="field"
              type="password"
              style={{ flex: 1, minWidth: 160 }}
              placeholder="Client Secret (optional for PKCE)"
              value={oauthTarget.clientSecret}
              onChange={(e) => setOauthTarget({ ...oauthTarget, clientSecret: e.target.value })}
            />
          </div>
          <input
            className="field"
            placeholder="Scopes (space or comma separated, e.g. read write)"
            value={oauthTarget.scopes}
            onChange={(e) => setOauthTarget({ ...oauthTarget, scopes: e.target.value })}
          />
          <div>
            <Button
              size="sm"
              disabled={busyId === "oauth:start"}
              onClick={() => void startOAuthConnect()}
            >
              {busyId === "oauth:start" ? "Redirecting…" : "Authorize with Provider"}
            </Button>
          </div>
        </div>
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
                onChange={(e) => setMcpAuthType(e.target.value as McpAuthType)}
              >
                <option value="none">No auth</option>
                <option value="bearer">Bearer token</option>
                <option value="header">API key header</option>
                <option value="oauth">OAuth 2.0 (PKCE)</option>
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
            {mcpAuthType === "header" && (
              <input
                className="field"
                placeholder="Header name (e.g. X-API-Key)"
                value={mcpAuthHeaderName}
                onChange={(e) => setMcpAuthHeaderName(e.target.value)}
              />
            )}
            {(mcpAuthType === "bearer" || mcpAuthType === "header") && (
              <input
                className="field"
                type="password"
                placeholder="Secret token or API key (encrypted at rest)"
                value={mcpAuthToken}
                onChange={(e) => setMcpAuthToken(e.target.value)}
              />
            )}
            {mcpAuthType === "oauth" && (
              <div style={{ display: "grid", gap: 8 }}>
                <input
                  className="field"
                  placeholder="OAuth Authorization URL (optional now)"
                  value={mcpOAuthAuthorizeUrl}
                  onChange={(e) => setMcpOAuthAuthorizeUrl(e.target.value)}
                />
                <input
                  className="field"
                  placeholder="OAuth Token URL (optional now)"
                  value={mcpOAuthTokenUrl}
                  onChange={(e) => setMcpOAuthTokenUrl(e.target.value)}
                />
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <input
                    className="field"
                    style={{ flex: 1, minWidth: 140 }}
                    placeholder="OAuth Client ID"
                    value={mcpOAuthClientId}
                    onChange={(e) => setMcpOAuthClientId(e.target.value)}
                  />
                  <input
                    className="field"
                    style={{ flex: 1, minWidth: 140 }}
                    placeholder="Scopes (space separated)"
                    value={mcpOAuthScopes}
                    onChange={(e) => setMcpOAuthScopes(e.target.value)}
                  />
                </div>
              </div>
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
              <div key={s.id} style={{ display: "grid", gap: 6 }}>
                <div className="file-row" style={{ flexWrap: "wrap", gap: 8 }}>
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
                        {s.authType === "oauth"
                          ? s.oauthConnected
                            ? " · OAuth connected"
                            : " · OAuth not connected"
                          : ""}
                        {s.oauthScopes?.length ? ` · scopes: ${s.oauthScopes.join(", ")}` : ""}
                        {s.oauthExpiresAt
                          ? ` · token expires: ${new Date(s.oauthExpiresAt).toLocaleString()}`
                          : ""}
                      </div>
                      {s.lastError && (
                        <div className="file-row-size" style={{ color: "var(--danger)" }}>
                          Last error: {s.lastError}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="file-row-actions">
                    {s.authType === "oauth" && (
                      <button
                        type="button"
                        className="iconbtn"
                        title="Connect / Reconnect OAuth"
                        aria-label={`Connect OAuth for ${s.name}`}
                        onClick={() =>
                          setOauthTarget({
                            targetType: "mcp",
                            targetId: s.id,
                            name: s.name,
                            authorizationUrl: "",
                            tokenUrl: "",
                            clientId: "",
                            clientSecret: "",
                            scopes: (s.oauthScopes ?? []).join(" "),
                          })
                        }
                      >
                        <KeyRound size={14} />
                      </button>
                    )}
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
                      disabled={busyId === `mcp:toggle:${s.id}`}
                      onClick={() =>
                        void runAction(`mcp:toggle:${s.id}`, async () => {
                          await api(user, "mcp", "PATCH", { id: s.id, enabled: !s.enabled });
                          return `${s.enabled ? "Disabled" : "Enabled"} "${s.name}".`;
                        })
                      }
                    >
                      <Power size={14} />
                    </button>
                    <button
                      type="button"
                      className="iconbtn"
                      title="Disconnect & delete"
                      aria-label={`Delete ${s.name}`}
                      disabled={busyId === `mcp:del:${s.id}`}
                      onClick={() =>
                        void runAction(`mcp:del:${s.id}`, async () => {
                          await api(user, "mcp", "DELETE", { id: s.id });
                          return `Disconnected "${s.name}".`;
                        })
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </div>
                {s.tools.length > 0 && (
                  <details style={{ fontSize: 12, paddingLeft: 8 }}>
                    <summary className="muted" style={{ cursor: "pointer" }}>
                      Manage tool permissions ({s.tools.length})
                    </summary>
                    <div style={{ display: "grid", gap: 6, paddingTop: 6 }}>
                      {s.tools.map((t) => {
                        const perm = s.toolPermissions[t.name] ?? s.defaultPermission;
                        return (
                          <div
                            key={t.name}
                            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                          >
                            <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                              <code>{t.name}</code>
                            </span>
                            <select
                              className="field"
                              style={{ width: 100, padding: "4px 6px", fontSize: 12 }}
                              aria-label={`Permission for ${t.name}`}
                              value={perm}
                              disabled={busyId === `mcp:perm:${s.id}:${t.name}`}
                              onChange={(e) => {
                                const next = e.target.value as ToolPermissionPolicy;
                                void runAction(`mcp:perm:${s.id}:${t.name}`, async () => {
                                  await api(user, "mcp", "PATCH", {
                                    id: s.id,
                                    toolPermissions: { [t.name]: next },
                                  });
                                  return `Updated permission for ${t.name} to ${next}.`;
                                });
                              }}
                            >
                              <option value="ask">Ask</option>
                              <option value="allow">Allow</option>
                              <option value="deny">Deny</option>
                            </select>
                          </div>
                        );
                      })}
                    </div>
                  </details>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card task-panel" style={{ display: "grid", gap: 12 }}>
        <h3>Integration Marketplace</h3>
        <input className="field" aria-label="Search integrations" placeholder="Search integrations" value={catalogQuery} onChange={e => setCatalogQuery(e.target.value)} />
        {catalog.filter(entry => [entry.manifest.name, entry.category, entry.manifest.description].join(" ").toLowerCase().includes(catalogQuery.trim().toLowerCase())).map(entry => {
          const installed = plugins.some(p => p.isOwner && p.id === entry.id);
          return <div key={entry.id} className="file-row" style={{flexWrap:"wrap", gap:8}}>
            <div className="settings-row-info">
              <strong>{entry.manifest.name} · {entry.category}</strong>
              <span>{entry.manifest.description} {entry.credentialHelp}</span>
              <a href={entry.documentationUrl} target="_blank" rel="noreferrer">Provider documentation</a>
            </div>
            <Button variant="outline" size="sm" disabled={installed} onClick={() => reviewManifest(entry.manifest)}>{installed ? "Installed" : "Review & install"}</Button>
          </div>;
        })}
        {catalog.length === 0 && !loading && <p className="muted">Catalog unavailable.</p>}
        <p className="muted">Catalog recipes install disabled with approval required for each action by default. Saving a token does not verify connectivity.</p>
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
          <Button variant="outline" size="sm" onClick={() => { setShowAddPlugin((v) => !v); setReviewInstall(false); setPluginJson(SAMPLE_PLUGIN_MANIFEST); setPluginCred(""); }}>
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
            {plugins.map((p) => {
              const catalogEntry = catalog.find(e => catalogConnectionMatches(p.manifest, e));
              const oauthCfg = p.manifest.auth.type === "oauth2" ? p.manifest.auth : null;
              return (
                <div key={`${p.ownerId}-${p.id}`} style={{ display: "grid", gap: 6 }}>
                  <div className="file-row" style={{ flexWrap: "wrap", gap: 8 }}>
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
                          {p.isOwner ? (p.enabled ? " · enabled" : " · disabled") : " · published recipe"}
                          {p.hasCredential ? " · secret saved (not verified)" : ""}
                          {oauthCfg
                            ? p.oauthConnected
                              ? " · OAuth connected"
                              : " · OAuth not connected"
                            : ""}
                          {p.oauthScopes?.length ? ` · scopes: ${p.oauthScopes.join(", ")}` : ""}
                          {p.oauthExpiresAt
                            ? ` · expires: ${new Date(p.oauthExpiresAt).toLocaleString()}`
                            : ""}
                        </div>
                      </div>
                    </div>
                    {!p.isOwner && <Button size="sm" variant="outline" onClick={() => reviewManifest(p.manifest)}>Review private copy</Button>}
                    {p.isOwner && (
                      <div className="file-row-actions">
                        {catalogEntry && <Button size="sm" variant="outline" disabled={busyId !== null} onClick={() => void runAction(`plugin:test:${p.id}`, async () => {
                          const res = await api(user, "plugins", "POST", {action:"test_catalog", id:p.id});
                          if (res?.ok !== true) throw new Error("Connection not verified.");
                          return `Provider access verified (HTTP ${res.status}, ${res.latencyMs} ms).`;
                        })}>Test connection</Button>}
                        {(p.manifest.auth.type === "bearer" || p.manifest.auth.type === "api_key") && <Button size="sm" variant="outline" onClick={() => {setTokenTarget(p.id); setTokenValue("");}}>Save token</Button>}
                        {oauthCfg && (
                          <button
                            type="button"
                            className="iconbtn"
                            title="Connect / Reconnect OAuth"
                            aria-label={`Connect OAuth for ${p.manifest.name}`}
                            onClick={() =>
                              setOauthTarget({
                                targetType: "plugin",
                                targetId: p.id,
                                name: p.manifest.name,
                                authorizationUrl: oauthCfg.authorizationUrl,
                                tokenUrl: oauthCfg.tokenUrl,
                                clientId: oauthCfg.clientId ?? "",
                                clientSecret: "",
                                scopes: (oauthCfg.scopes ?? []).join(" "),
                              })
                            }
                          >
                            <KeyRound size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="iconbtn"
                          title={p.visibility === "public" ? "Make private" : "Publish publicly"}
                          aria-label={`${p.visibility === "public" ? "Make private" : "Publish"} ${p.manifest.name}`}
                          disabled={busyId === `plugin:vis:${p.id}`}
                          onClick={() =>
                            void runAction(`plugin:vis:${p.id}`, async () => {
                              const next = p.visibility === "public" ? "private" : "public";
                              await api(user, "plugins", "PATCH", { id: p.id, visibility: next });
                              return `"${p.manifest.name}" is now ${next}.`;
                            })
                          }
                        >
                          {p.visibility === "public" ? <Lock size={14} /> : <Globe size={14} />}
                        </button>
                        <button
                          type="button"
                          className="iconbtn"
                          title={p.enabled ? "Disable" : "Enable"}
                          aria-label={`${p.enabled ? "Disable" : "Enable"} ${p.manifest.name}`}
                          disabled={busyId === `plugin:toggle:${p.id}`}
                          onClick={() =>
                            void runAction(`plugin:toggle:${p.id}`, async () => {
                              await api(user, "plugins", "PATCH", { id: p.id, enabled: !p.enabled });
                              return `${p.enabled ? "Disabled" : "Enabled"} "${p.manifest.name}".`;
                            })
                          }
                        >
                          <Power size={14} />
                        </button>
                        {p.hasCredential && (
                          <button
                            type="button"
                            className="iconbtn"
                            title="Revoke credential"
                            aria-label={`Revoke credential for ${p.manifest.name}`}
                            disabled={busyId === `plugin:revoke:${p.id}`}
                            onClick={() =>
                              void runAction(`plugin:revoke:${p.id}`, async () => {
                                await api(user, "plugins", "PATCH", { id: p.id, revokeCredential: true });
                                return `Revoked credentials for "${p.manifest.name}".`;
                              })
                            }
                          >
                            <ShieldCheck size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="iconbtn"
                          title="Uninstall"
                          aria-label={`Uninstall ${p.manifest.name}`}
                          disabled={busyId === `plugin:del:${p.id}`}
                          onClick={() =>
                            void runAction(`plugin:del:${p.id}`, async () => {
                              await api(user, "plugins", "DELETE", { id: p.id });
                              return `Uninstalled "${p.manifest.name}".`;
                            })
                          }
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                  {p.isOwner && tokenTarget === p.id && <div style={{display:"grid",gap:6}}>
                    <input className="field" type="password" autoComplete="off" aria-label="New restricted access token" value={tokenValue} onChange={e => setTokenValue(e.target.value)} />
                    <Button size="sm" disabled={!tokenValue.trim() || busyId !== null} onClick={() => void runAction(`plugin:token:${p.id}`, async () => {
                      await api(user, "plugins", "PATCH", {id:p.id, credential:tokenValue.trim()});
                      setTokenValue(""); setTokenTarget(null); return "Credential saved. Use Test connection to verify catalog access.";
                    })}>Save credential</Button>
                    <Button size="sm" variant="outline" onClick={() => {setTokenTarget(null); setTokenValue("");}}>Cancel</Button>
                  </div>}
                  {p.isOwner && p.manifest.actions.length > 0 && (
                    <details style={{ fontSize: 12, paddingLeft: 8 }}>
                      <summary className="muted" style={{ cursor: "pointer" }}>
                        Manage action permissions ({p.manifest.actions.length})
                      </summary>
                      <div style={{ display: "grid", gap: 6, paddingTop: 6 }}>
                        {p.manifest.actions.map((a) => {
                          const perm =
                            p.actionPermissions[a.id] ??
                            a.defaultPermission ??
                            (a.method === "GET" ? "allow" : "ask");
                          return (
                            <div
                              key={a.id}
                              style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                            >
                              <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                                <code>{a.method}</code> {a.title} (<code>{a.id}</code>)
                              </span>
                              <select
                                className="field"
                                style={{ width: 100, padding: "4px 6px", fontSize: 12 }}
                                aria-label={`Permission for ${a.id}`}
                                value={perm}
                                disabled={busyId === `plugin:perm:${p.id}:${a.id}`}
                                onChange={(e) => {
                                  const next = e.target.value as ToolPermissionPolicy;
                                  void runAction(`plugin:perm:${p.id}:${a.id}`, async () => {
                                    await api(user, "plugins", "PATCH", {
                                      id: p.id,
                                      actionPermissions: { [a.id]: next },
                                    });
                                    return `Updated ${a.id} permission to ${next}.`;
                                  });
                                }}
                              >
                                <option value="ask">Ask</option>
                                <option value="allow">Allow</option>
                                <option value="deny">Deny</option>
                              </select>
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  )}
                </div>
              );
            })}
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

