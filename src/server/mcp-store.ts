/**
 * Orivelo AI — Per-User MCP Server Store & Tool Registry Adapter
 *
 * Persists MCP server configurations in Supabase (`public.mcp_servers`) with
 * AES-256-GCM encrypted credentials, durable OAuth token bundles with automatic
 * refresh/rotation/singleflight locking, zero N+1 registration queries, and
 * strict zero-fallback persistence in production.
 */

import {
  sanitizeMcpToolName,
  type McpDiscoveredPrompt,
  type McpDiscoveredResource,
  type McpDiscoveredTool,
  type McpServerPublic,
  type McpTransport,
  type McpAuthType,
} from "../lib/mcp.ts";
import type { ToolPermissionPolicy } from "../lib/tools.ts";
import {
  discoverMcpCapabilities,
  getCachedMcpSession,
  invalidateMcpSession,
  invokeMcpTool,
  setCachedMcpSession,
  validateMcpEndpointUrl,
  type McpAuthCredentials,
} from "./mcp-client.ts";
import {
  decryptOAuthTokenBundle,
  encryptOAuthTokenBundle,
  isOAuthTokenExpiringSoon,
  refreshOAuthAccessToken,
  type OAuthTokenBundle,
} from "./oauth-store.ts";
import {
  durableStorageError,
  isDurableStorageRequired,
  isSupabaseConfigured,
} from "./persistence.ts";
import { isIntegrationBlockedByAdmin } from "./admin/platform.ts";
import { Problem } from "./security.ts";
import type { RegisteredTool, UniversalToolEngine } from "./tool-engine.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./vault.ts";

interface InternalMcpServer {
  id: string;
  userId: string;
  name: string;
  url: string;
  transport: McpTransport;
  authType: McpAuthType;
  authHeaderName?: string;
  encryptedAuth?: string;
  encryptedOAuthTokens?: string;
  oauthConfig: Record<string, unknown>;
  oauthExpiresAt?: string | null;
  oauthScopes: string[];
  oauthTokenVersion: number;
  defaultPermission: ToolPermissionPolicy;
  toolPermissions: Record<string, ToolPermissionPolicy>;
  enabled: boolean;
  description?: string;
  healthStatus: McpServerPublic["healthStatus"];
  protocolVersion?: string;
  lastCheckedAt?: string;
  lastError?: string;
  tools: McpDiscoveredTool[];
  resources: McpDiscoveredResource[];
  prompts: McpDiscoveredPrompt[];
  createdAt: string;
  updatedAt: string;
}

const MEM_SERVERS = new Map<string, InternalMcpServer>();
const REFRESH_INFLIGHT = new Map<string, Promise<string>>();

export function resetMcpStoreForTests(): void {
  MEM_SERVERS.clear();
  REFRESH_INFLIGHT.clear();
}

function memKey(userId: string, id: string): string {
  return `${userId}:${id}`;
}

function shouldUseSupabase(): boolean {
  return isSupabaseConfigured();
}

function requireTestMemoryFallback(resource: string): void {
  if (isDurableStorageRequired()) {
    throw durableStorageError(resource);
  }
}

async function getDb() {
  const { database } = await import("./database.ts");
  return database();
}

function toInternal(row: Record<string, unknown>): InternalMcpServer {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    url: String(row.url),
    transport: (row.transport as McpTransport) ?? "remote-http",
    authType: (row.auth_type as McpAuthType) ?? "none",
    authHeaderName: typeof row.auth_header_name === "string" ? row.auth_header_name : undefined,
    encryptedAuth: typeof row.encrypted_auth === "string" ? row.encrypted_auth : undefined,
    encryptedOAuthTokens:
      typeof row.encrypted_oauth_tokens === "string" ? row.encrypted_oauth_tokens : undefined,
    oauthConfig:
      row.oauth_config_json && typeof row.oauth_config_json === "object"
        ? (row.oauth_config_json as Record<string, unknown>)
        : {},
    oauthExpiresAt: typeof row.oauth_expires_at === "string" ? row.oauth_expires_at : null,
    oauthScopes: Array.isArray(row.oauth_scopes) ? row.oauth_scopes.map(String) : [],
    oauthTokenVersion: Number(row.oauth_token_version ?? 0),
    defaultPermission: (row.default_permission as ToolPermissionPolicy) ?? "ask",
    toolPermissions:
      row.tool_permissions_json && typeof row.tool_permissions_json === "object"
        ? (row.tool_permissions_json as Record<string, ToolPermissionPolicy>)
        : {},
    enabled: Boolean(row.enabled),
    description: typeof row.description === "string" ? row.description : undefined,
    healthStatus: (row.health_status as McpServerPublic["healthStatus"]) ?? "unknown",
    protocolVersion: typeof row.protocol_version === "string" ? row.protocol_version : undefined,
    lastCheckedAt: typeof row.last_checked_at === "string" ? row.last_checked_at : undefined,
    lastError: typeof row.last_error === "string" ? row.last_error : undefined,
    tools: Array.isArray(row.tools_json) ? (row.tools_json as McpDiscoveredTool[]) : [],
    resources: Array.isArray(row.resources_json) ? (row.resources_json as McpDiscoveredResource[]) : [],
    prompts: Array.isArray(row.prompts_json) ? (row.prompts_json as McpDiscoveredPrompt[]) : [],
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? new Date().toISOString()),
  };
}

function toPublic(s: InternalMcpServer): McpServerPublic {
  const hasSecret = Boolean(s.encryptedAuth || s.encryptedOAuthTokens);
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    transport: s.transport,
    authType: s.authType,
    authHeaderName: s.authHeaderName,
    hasSecret,
    secretPreview: hasSecret ? "••••" : null,
    oauthConfigured: s.authType === "oauth" && Boolean(s.oauthConfig.clientId),
    oauthConnected: s.authType === "oauth" && hasSecret,
    oauthExpiresAt: s.oauthExpiresAt ?? null,
    oauthScopes: s.oauthScopes,
    defaultPermission: s.defaultPermission,
    toolPermissions: s.toolPermissions,
    enabled: s.enabled,
    description: s.description,
    healthStatus: s.healthStatus,
    lastCheckedAt: s.lastCheckedAt,
    lastError: s.lastError,
    protocolVersion: s.protocolVersion,
    tools: s.tools,
    resources: s.resources,
    prompts: s.prompts,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function listInternalServers(userId: string): Promise<InternalMcpServer[]> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db
      .from("mcp_servers")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (error) throw durableStorageError("MCP servers", error);
    return Array.isArray(data) ? data.map((r) => toInternal(r as Record<string, unknown>)) : [];
  }
  requireTestMemoryFallback("MCP servers");
  const out: InternalMcpServer[] = [];
  for (const s of MEM_SERVERS.values()) {
    if (s.userId === userId) out.push(s);
  }
  return out;
}

export async function listMcpServers(userId: string): Promise<McpServerPublic[]> {
  const internals = await listInternalServers(userId);
  return internals.map(toPublic);
}

async function getInternalServer(userId: string, id: string): Promise<InternalMcpServer | null> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db
      .from("mcp_servers")
      .select("*")
      .eq("user_id", userId)
      .eq("id", id)
      .maybeSingle();
    if (error) throw durableStorageError("MCP server", error);
    return data ? toInternal(data as Record<string, unknown>) : null;
  }
  requireTestMemoryFallback("MCP server");
  return MEM_SERVERS.get(memKey(userId, id)) ?? null;
}

async function persistServer(s: InternalMcpServer): Promise<void> {
  s.updatedAt = new Date().toISOString();
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { error } = await db.from("mcp_servers").upsert(
      {
        id: s.id,
        user_id: s.userId,
        name: s.name,
        url: s.url,
        transport: s.transport,
        auth_type: s.authType,
        auth_header_name: s.authHeaderName ?? null,
        encrypted_auth: s.encryptedAuth ?? null,
        encrypted_oauth_tokens: s.encryptedOAuthTokens ?? null,
        oauth_config_json: s.oauthConfig,
        oauth_expires_at: s.oauthExpiresAt ?? null,
        oauth_scopes: s.oauthScopes,
        oauth_token_version: s.oauthTokenVersion,
        default_permission: s.defaultPermission,
        tool_permissions_json: s.toolPermissions,
        enabled: s.enabled,
        description: s.description ?? null,
        health_status: s.healthStatus,
        protocol_version: s.protocolVersion ?? null,
        last_checked_at: s.lastCheckedAt ?? null,
        last_error: s.lastError ?? null,
        tools_json: s.tools,
        resources_json: s.resources,
        prompts_json: s.prompts,
        updated_at: s.updatedAt,
      },
      { onConflict: "user_id,id" },
    );
    if (error) throw durableStorageError("MCP server", error);
    return;
  }
  requireTestMemoryFallback("MCP server");
  MEM_SERVERS.set(memKey(s.userId, s.id), s);
}

async function refreshServerOAuthSingleflight(
  s: InternalMcpServer,
  bundle: OAuthTokenBundle,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const lockKey = `${s.userId}:mcp:${s.id}`;
  const inflight = REFRESH_INFLIGHT.get(lockKey);
  if (inflight) return inflight;

  const task = (async () => {
    const tokenUrl = bundle.tokenUrl ?? (typeof s.oauthConfig.tokenUrl === "string" ? s.oauthConfig.tokenUrl : undefined);
    const clientId = bundle.clientId ?? (typeof s.oauthConfig.clientId === "string" ? s.oauthConfig.clientId : undefined);
    if (!bundle.refreshToken || !tokenUrl || !clientId) {
      s.healthStatus = "auth_required";
      s.lastError = "OAuth token expired and no refresh token is available. Reconnect the server.";
      await persistServer(s).catch(() => {});
      throw new Problem(401, s.lastError, { code: "mcp_auth_required" });
    }

    // Best-effort cross-isolate lease lock in Supabase
    if (shouldUseSupabase()) {
      const db = await getDb();
      const leaseUntil = new Date(Date.now() + 20_000).toISOString();
      await db
        .from("mcp_servers")
        .update({ oauth_refresh_lock_until: leaseUntil })
        .eq("user_id", s.userId)
        .eq("id", s.id)
        .eq("oauth_token_version", s.oauthTokenVersion);
    }

    try {
      const refreshed = await refreshOAuthAccessToken({
        tokenUrl,
        clientId,
        clientSecret: bundle.clientSecret,
        refreshToken: bundle.refreshToken,
        previousScopes: bundle.scopes ?? s.oauthScopes,
        fetchImpl,
      });
      const encryptedOAuthTokens = await encryptOAuthTokenBundle(
        s.userId,
        `mcp:${s.id}`,
        refreshed,
      );
      s.encryptedOAuthTokens = encryptedOAuthTokens;
      s.encryptedAuth = undefined;
      s.oauthExpiresAt = refreshed.expiresAt;
      s.oauthScopes = refreshed.scopes ?? s.oauthScopes;
      s.oauthTokenVersion += 1;
      s.healthStatus = s.healthStatus === "auth_required" ? "unknown" : s.healthStatus;
      s.lastError = undefined;
      await persistServer(s);
      if (shouldUseSupabase()) {
        const db = await getDb();
        await db
          .from("mcp_servers")
          .update({ oauth_refresh_lock_until: null })
          .eq("user_id", s.userId)
          .eq("id", s.id);
      }
      return refreshed.accessToken;
    } catch (err) {
      s.healthStatus = "auth_required";
      s.lastError = err instanceof Problem ? err.message.slice(0, 260) : "OAuth refresh failed. Reconnect.";
      await persistServer(s).catch(() => {});
      if (shouldUseSupabase()) {
        const db = await getDb();
        await db
          .from("mcp_servers")
          .update({ oauth_refresh_lock_until: null })
          .eq("user_id", s.userId)
          .eq("id", s.id);
      }
      throw err;
    }
  })().finally(() => {
    REFRESH_INFLIGHT.delete(lockKey);
  });

  REFRESH_INFLIGHT.set(lockKey, task);
  return task;
}

async function resolveCredentials(
  s: InternalMcpServer,
  options: { forceRefresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<McpAuthCredentials> {
  if (s.authType === "none") return { type: "none" };
  if (s.authType === "oauth" && s.encryptedOAuthTokens) {
    const bundle = await decryptOAuthTokenBundle(s.userId, `mcp:${s.id}`, s.encryptedOAuthTokens);
    const shouldRefresh =
      options.forceRefresh || isOAuthTokenExpiringSoon(bundle.expiresAt ?? s.oauthExpiresAt);
    if (shouldRefresh && bundle.refreshToken) {
      const freshAccessToken = await refreshServerOAuthSingleflight(s, bundle, options.fetchImpl);
      return { type: "oauth", token: freshAccessToken };
    }
    return { type: "oauth", token: bundle.accessToken };
  }
  if (!s.encryptedAuth) {
    return { type: s.authType, headerName: s.authHeaderName };
  }
  const token = await decryptSecret(s.encryptedAuth, {
    userId: s.userId,
    purpose: "mcp_auth",
    recordId: s.id,
  });
  return { type: s.authType, headerName: s.authHeaderName, token };
}

export async function saveMcpOAuthTokens(
  userId: string,
  id: string,
  tokens: OAuthTokenBundle,
): Promise<McpServerPublic> {
  const existing = await getInternalServer(userId, id);
  if (!existing) throw new Problem(404, "MCP server not found.");
  existing.authType = "oauth";
  existing.encryptedOAuthTokens = await encryptOAuthTokenBundle(userId, `mcp:${id}`, tokens);
  existing.encryptedAuth = undefined;
  existing.oauthExpiresAt = tokens.expiresAt;
  existing.oauthScopes = tokens.scopes ?? existing.oauthScopes;
  existing.oauthTokenVersion += 1;
  existing.oauthConfig = {
    ...existing.oauthConfig,
    ...(tokens.clientId ? { clientId: tokens.clientId } : {}),
    ...(tokens.tokenUrl ? { tokenUrl: tokens.tokenUrl } : {}),
    ...(tokens.scopes?.length ? { scopes: tokens.scopes } : {}),
  };
  existing.healthStatus = "unknown";
  existing.lastError = undefined;
  invalidateMcpSession(userId, id);
  await persistServer(existing);
  return toPublic(existing);
}

export async function createMcpServer(
  userId: string,
  input: {
    id?: string;
    name: string;
    url: string;
    transport: McpTransport;
    authType: McpAuthType;
    authHeaderName?: string;
    authToken?: string;
    oauthClientId?: string;
    oauthAuthorizeUrl?: string;
    oauthTokenUrl?: string;
    oauthScopes?: string[];
    defaultPermission: ToolPermissionPolicy;
    toolPermissions: Record<string, ToolPermissionPolicy>;
    enabled: boolean;
    description?: string;
  },
): Promise<{ server: McpServerPublic; secretPreview: string | null }> {
  const safeUrl = validateMcpEndpointUrl(input.url);
  if (input.oauthAuthorizeUrl) validateMcpEndpointUrl(input.oauthAuthorizeUrl);
  if (input.oauthTokenUrl) validateMcpEndpointUrl(input.oauthTokenUrl);

  const id =
    input.id ??
    `${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "mcp"}-${crypto.randomUUID().slice(0, 6)}`;

  let encryptedAuth: string | undefined;
  let secretPreview: string | null = null;
  if (input.authToken && input.authToken.trim()) {
    encryptedAuth = await encryptSecret(input.authToken.trim(), {
      userId,
      purpose: "mcp_auth",
      recordId: id,
    });
    secretPreview = maskSecret(input.authToken);
  }

  const now = new Date().toISOString();
  const record: InternalMcpServer = {
    id,
    userId,
    name: input.name,
    url: safeUrl,
    transport: input.transport,
    authType: input.authType,
    authHeaderName: input.authHeaderName,
    encryptedAuth,
    oauthConfig:
      input.authType === "oauth"
        ? {
            clientId: input.oauthClientId,
            authorizeUrl: input.oauthAuthorizeUrl,
            tokenUrl: input.oauthTokenUrl,
            scopes: input.oauthScopes ?? [],
          }
        : {},
    oauthScopes: input.oauthScopes ?? [],
    oauthTokenVersion: 0,
    defaultPermission: input.defaultPermission,
    toolPermissions: input.toolPermissions,
    enabled: input.enabled,
    description: input.description,
    healthStatus: "unknown",
    tools: [],
    resources: [],
    prompts: [],
    createdAt: now,
    updatedAt: now,
  };
  await persistServer(record);
  return { server: toPublic(record), secretPreview };
}

export async function updateMcpServer(
  userId: string,
  patch: {
    id: string;
    name?: string;
    url?: string;
    transport?: McpTransport;
    authType?: McpAuthType;
    authHeaderName?: string;
    authToken?: string;
    clearAuth?: boolean;
    defaultPermission?: ToolPermissionPolicy;
    toolPermissions?: Record<string, ToolPermissionPolicy>;
    enabled?: boolean;
    description?: string;
  },
): Promise<McpServerPublic> {
  const existing = await getInternalServer(userId, patch.id);
  if (!existing) throw new Problem(404, "MCP server not found.");
  let originChanged = false;
  if (patch.url) {
    const validatedUrl = validateMcpEndpointUrl(patch.url);
    try {
      originChanged = new URL(validatedUrl).origin !== new URL(existing.url).origin;
    } catch {
      originChanged = true;
    }
    existing.url = validatedUrl;
  }
  if (patch.name !== undefined) existing.name = patch.name;
  if (patch.transport !== undefined) existing.transport = patch.transport;
  if (patch.authType !== undefined) existing.authType = patch.authType;
  if (patch.authHeaderName !== undefined) existing.authHeaderName = patch.authHeaderName;
  if (patch.defaultPermission !== undefined) existing.defaultPermission = patch.defaultPermission;
  if (patch.toolPermissions !== undefined) {
    existing.toolPermissions = { ...existing.toolPermissions, ...patch.toolPermissions };
  }
  if (patch.enabled !== undefined) existing.enabled = patch.enabled;
  if (patch.description !== undefined) existing.description = patch.description;
  // Never leak stored Bearer/OAuth credentials to a new origin after URL change.
  if (patch.clearAuth || (originChanged && !(patch.authToken && patch.authToken.trim()))) {
    existing.encryptedAuth = undefined;
    existing.encryptedOAuthTokens = undefined;
    existing.oauthExpiresAt = null;
    existing.oauthScopes = [];
    existing.healthStatus = "auth_required";
  } else if (patch.authToken && patch.authToken.trim()) {
    existing.encryptedAuth = await encryptSecret(patch.authToken.trim(), {
      userId,
      purpose: "mcp_auth",
      recordId: existing.id,
    });
    existing.encryptedOAuthTokens = undefined;
    existing.oauthExpiresAt = null;
  }
  invalidateMcpSession(userId, existing.id);
  await persistServer(existing);
  return toPublic(existing);
}

export async function deleteMcpServer(userId: string, id: string): Promise<boolean> {
  invalidateMcpSession(userId, id);
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { error, count } = await db
      .from("mcp_servers")
      .delete({ count: "exact" })
      .eq("user_id", userId)
      .eq("id", id);
    if (error) throw durableStorageError("MCP server", error);
    MEM_SERVERS.delete(memKey(userId, id));
    return (count ?? 0) > 0;
  }
  requireTestMemoryFallback("MCP server");
  return MEM_SERVERS.delete(memKey(userId, id));
}

export async function refreshMcpServerHealth(
  userId: string,
  id: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ server: McpServerPublic; latencyMs: number | null }> {
  const s = await getInternalServer(userId, id);
  if (!s) throw new Problem(404, "MCP server not found.");
  let testHost: string | null = null;
  try { testHost = new URL(s.url).hostname; } catch { testHost = null; }
  if (await isIntegrationBlockedByAdmin("mcp", s.id, testHost)) {
    throw new Problem(403, "This MCP integration is currently blocked by administrator policy.", {
      code: "integration_blocked",
    });
  }
  try {
    let auth = await resolveCredentials(s, { fetchImpl: options.fetchImpl });
    let discovery;
    try {
      discovery = await discoverMcpCapabilities(
        { url: s.url, transport: s.transport, auth, fetchImpl: options.fetchImpl, signal: options.signal },
        s.defaultPermission,
        s.toolPermissions,
      );
    } catch (err) {
      if (
        err instanceof Problem &&
        err.code === "mcp_auth_required" &&
        s.authType === "oauth" &&
        s.encryptedOAuthTokens
      ) {
        auth = await resolveCredentials(s, { forceRefresh: true, fetchImpl: options.fetchImpl });
        discovery = await discoverMcpCapabilities(
          { url: s.url, transport: s.transport, auth, fetchImpl: options.fetchImpl, signal: options.signal },
          s.defaultPermission,
          s.toolPermissions,
        );
      } else {
        throw err;
      }
    }
    setCachedMcpSession(userId, id, s.url, discovery.sessionId);
    s.tools = discovery.tools;
    s.resources = discovery.resources;
    s.prompts = discovery.prompts;
    s.protocolVersion = discovery.protocolVersion;
    s.healthStatus = "healthy";
    s.lastError = undefined;
    s.lastCheckedAt = new Date().toISOString();
    await persistServer(s);
    return { server: toPublic(s), latencyMs: discovery.latencyMs };
  } catch (err) {
    invalidateMcpSession(userId, id);
    const code = err instanceof Problem ? err.code : undefined;
    s.healthStatus = code === "mcp_auth_required" ? "auth_required" : "offline";
    s.lastError = err instanceof Error ? err.message.slice(0, 260) : "Connection failed.";
    s.lastCheckedAt = new Date().toISOString();
    await persistServer(s);
    return { server: toPublic(s), latencyMs: null };
  }
}

export async function getOwnedMcpServer(userId: string, id: string): Promise<McpServerPublic | null> {
  const s = await getInternalServer(userId, id);
  return s ? toPublic(s) : null;
}

/**
 * Registers all enabled MCP tools belonging to `userId` into a UniversalToolEngine instance.
 * Uses a SINGLE database query (eliminates the previous N+1 pattern).
 */
export async function registerUserMcpTools(
  userId: string,
  engine: UniversalToolEngine,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ serverCount: number; toolCount: number; permissions: Record<string, ToolPermissionPolicy> }> {
  const internals = await listInternalServers(userId);
  let serverCount = 0;
  let toolCount = 0;
  const permissions: Record<string, ToolPermissionPolicy> = {};

  const enabledInternals = internals.filter((internal) => internal.enabled);
  const blockFlags = await Promise.all(
    enabledInternals.map(async (internal) => {
      let host: string | null = null;
      try { host = new URL(internal.url).hostname; } catch { host = null; }
      return isIntegrationBlockedByAdmin("mcp", internal.id, host);
    }),
  );
  const usedToolNames = new Set<string>();
  const shortHash = async (value: string): Promise<string> => {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    return [...new Uint8Array(buf)].slice(0, 4).map((b) => b.toString(16).padStart(2, "0")).join("");
  };

  for (let idx = 0; idx < enabledInternals.length; idx++) {
    const internal = enabledInternals[idx]!;
    if (blockFlags[idx]) continue;
    serverCount += 1;
    for (const tool of internal.tools) {
      let fullName = sanitizeMcpToolName(internal.id, tool.name);
      if (usedToolNames.has(fullName)) {
        const suffix = await shortHash(`${internal.id}\0${tool.name}`);
        fullName = `${fullName.slice(0, Math.max(1, 95 - suffix.length - 1))}_${suffix}`;
      }
      usedToolNames.add(fullName);
      const perm = internal.toolPermissions[tool.name] ?? internal.defaultPermission;
      permissions[fullName] = perm;
      const registered: RegisteredTool = {
        descriptor: {
          name: fullName,
          title: `${internal.name}: ${tool.name}`,
          description: tool.description,
          source: "mcp",
          sourceId: internal.id,
          capabilities: ["external", "network"],
          riskLevel: perm === "allow" ? "medium" : "high",
          defaultPermission: perm,
          inputSchema: tool.inputSchema,
          idempotent: false,
          timeoutMs: 15_000,
          maxRetries: 1,
          available: internal.healthStatus !== "offline" && internal.healthStatus !== "auth_required",
          unavailableReason:
            internal.healthStatus === "offline"
              ? "MCP server is offline. Test connection in Settings → Integrations."
              : internal.healthStatus === "auth_required"
                ? "MCP server requires authentication. Reconnect in Settings → Integrations."
                : undefined,
          executesCode: false,
        },
        handler: async (args, ctx) => {
          // Re-verify administrator blocklist at actual execution time (not just discovery/registration).
          let execHost: string | null = null;
          try { execHost = new URL(internal.url).hostname; } catch { execHost = null; }
          if (await isIntegrationBlockedByAdmin("mcp", internal.id, execHost)) {
            throw new Problem(403, "This MCP integration is currently blocked by administrator policy.", {
              code: "integration_blocked",
            });
          }
          let auth = await resolveCredentials(internal, { fetchImpl: options.fetchImpl });
          const cachedSessionId = getCachedMcpSession(userId, internal.id, internal.url);
          let out;
          try {
            out = await invokeMcpTool(
              {
                url: internal.url,
                transport: internal.transport,
                auth,
                sessionId: cachedSessionId,
                signal: ctx.signal,
                fetchImpl: options.fetchImpl,
              },
              tool.name,
              args,
            );
          } catch (err) {
            if (
              err instanceof Problem &&
              err.code === "mcp_auth_required" &&
              internal.authType === "oauth" &&
              internal.encryptedOAuthTokens
            ) {
              auth = await resolveCredentials(internal, {
                forceRefresh: true,
                fetchImpl: options.fetchImpl,
              });
              out = await invokeMcpTool(
                {
                  url: internal.url,
                  transport: internal.transport,
                  auth,
                  signal: ctx.signal,
                  fetchImpl: options.fetchImpl,
                },
                tool.name,
                args,
              );
            } else {
              throw err;
            }
          }
          setCachedMcpSession(userId, internal.id, internal.url, out.sessionId);
          if (out.isError) {
            throw new Problem(502, `MCP tool "${tool.name}" reported an error.`);
          }
          return {
            data: out.data,
            fencedText: out.fencedText,
            summary: `Executed MCP tool ${tool.name} on ${internal.name}.`,
            verified: true,
          };
        },
      };
      engine.register(registered);
      toolCount += 1;
    }
  }
  return { serverCount, toolCount, permissions };
}
