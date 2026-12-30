/**
 * Orivelo AI — Per-User MCP Server Store & Tool Registry Adapter
 *
 * Persists MCP server configurations in Supabase (`public.mcp_servers`) with
 * AES-256-GCM encrypted auth credentials and strict `user_id` scoping.
 * Uses isolate-memory fallback strictly when Supabase is unconfigured or the
 * additive migration is not yet applied.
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
  invokeMcpTool,
  validateMcpEndpointUrl,
  type McpAuthCredentials,
} from "./mcp-client.ts";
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
  oauthConfig: Record<string, unknown>;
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
let dbCooldownUntil = 0;

export function resetMcpStoreForTests(): void {
  MEM_SERVERS.clear();
  dbCooldownUntil = 0;
}

function memKey(userId: string, id: string): string {
  return `${userId}:${id}`;
}

function canUseSupabase(): boolean {
  return Boolean(process.env.SUPABASE_SECRET_KEY) && Date.now() >= dbCooldownUntil;
}

async function getDb() {
  const { database } = await import("./database.ts");
  return database();
}

function handleMissingTable(err: unknown): boolean {
  const obj = err && typeof err === "object" ? (err as { code?: string; message?: string }) : {};
  const missing =
    obj.code === "PGRST205" ||
    obj.code === "42P01" ||
    /relation .* does not exist|could not find the table/i.test(obj.message ?? "");
  if (missing) dbCooldownUntil = Date.now() + 5 * 60_000;
  return missing;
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
    oauthConfig:
      row.oauth_config_json && typeof row.oauth_config_json === "object"
        ? (row.oauth_config_json as Record<string, unknown>)
        : {},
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
  return {
    id: s.id,
    name: s.name,
    url: s.url,
    transport: s.transport,
    authType: s.authType,
    authHeaderName: s.authHeaderName,
    hasSecret: Boolean(s.encryptedAuth),
    secretPreview: s.encryptedAuth ? "••••" : null,
    oauthConfigured: s.authType === "oauth" && Boolean(s.oauthConfig.clientId),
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

async function resolveCredentials(s: InternalMcpServer): Promise<McpAuthCredentials> {
  if (s.authType === "none" || !s.encryptedAuth) {
    return { type: s.authType, headerName: s.authHeaderName };
  }
  const token = await decryptSecret(s.encryptedAuth, {
    userId: s.userId,
    purpose: "mcp_auth",
    recordId: s.id,
  });
  return { type: s.authType, headerName: s.authHeaderName, token };
}

export async function listMcpServers(userId: string): Promise<McpServerPublic[]> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("mcp_servers")
        .select("*")
        .eq("user_id", userId)
        .order("created_at", { ascending: false });
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to load MCP servers.");
      } else if (Array.isArray(data)) {
        return data.map((r) => toPublic(toInternal(r as Record<string, unknown>)));
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const out: McpServerPublic[] = [];
  for (const s of MEM_SERVERS.values()) {
    if (s.userId === userId) out.push(toPublic(s));
  }
  return out;
}

async function getInternalServer(userId: string, id: string): Promise<InternalMcpServer | null> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("mcp_servers")
        .select("*")
        .eq("user_id", userId)
        .eq("id", id)
        .maybeSingle();
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to load MCP server.");
      } else if (data) {
        return toInternal(data as Record<string, unknown>);
      } else {
        return null;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const hit = MEM_SERVERS.get(memKey(userId, id));
  return hit ?? null;
}

async function persistServer(s: InternalMcpServer): Promise<void> {
  s.updatedAt = new Date().toISOString();
  if (canUseSupabase()) {
    try {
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
          oauth_config_json: s.oauthConfig,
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
      if (!error) return;
      if (!handleMissingTable(error)) throw new Problem(503, "Failed to save MCP server.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  MEM_SERVERS.set(memKey(s.userId, s.id), s);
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
  if (patch.url) existing.url = validateMcpEndpointUrl(patch.url);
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
  if (patch.clearAuth) {
    existing.encryptedAuth = undefined;
  } else if (patch.authToken && patch.authToken.trim()) {
    existing.encryptedAuth = await encryptSecret(patch.authToken.trim(), {
      userId,
      purpose: "mcp_auth",
      recordId: existing.id,
    });
  }
  await persistServer(existing);
  return toPublic(existing);
}

export async function deleteMcpServer(userId: string, id: string): Promise<boolean> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { error } = await db
        .from("mcp_servers")
        .delete()
        .eq("user_id", userId)
        .eq("id", id);
      if (!error) {
        MEM_SERVERS.delete(memKey(userId, id));
        return true;
      }
      if (!handleMissingTable(error)) throw new Problem(503, "Failed to delete MCP server.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  return MEM_SERVERS.delete(memKey(userId, id));
}

export async function refreshMcpServerHealth(
  userId: string,
  id: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ server: McpServerPublic; latencyMs: number | null }> {
  const s = await getInternalServer(userId, id);
  if (!s) throw new Problem(404, "MCP server not found.");
  try {
    const auth = await resolveCredentials(s);
    const discovery = await discoverMcpCapabilities(
      { url: s.url, transport: s.transport, auth, fetchImpl: options.fetchImpl, signal: options.signal },
      s.defaultPermission,
      s.toolPermissions,
    );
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
    const code = err instanceof Problem ? err.code : undefined;
    s.healthStatus = code === "mcp_auth_required" ? "auth_required" : "offline";
    s.lastError = err instanceof Error ? err.message.slice(0, 260) : "Connection failed.";
    s.lastCheckedAt = new Date().toISOString();
    await persistServer(s);
    return { server: toPublic(s), latencyMs: null };
  }
}

/**
 * Registers all enabled MCP tools belonging to `userId` into a UniversalToolEngine instance.
 */
export async function registerUserMcpTools(
  userId: string,
  engine: UniversalToolEngine,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ serverCount: number; toolCount: number; permissions: Record<string, ToolPermissionPolicy> }> {
  const servers = await listMcpServers(userId);
  let serverCount = 0;
  let toolCount = 0;
  const permissions: Record<string, ToolPermissionPolicy> = {};

  for (const pub of servers) {
    if (!pub.enabled) continue;
    serverCount += 1;
    const internal = await getInternalServer(userId, pub.id);
    if (!internal) continue;
    for (const tool of internal.tools) {
      const fullName = sanitizeMcpToolName(internal.id, tool.name);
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
              ? "MCP server is offline."
              : internal.healthStatus === "auth_required"
                ? "MCP server requires authentication."
                : undefined,
          executesCode: false,
        },
        handler: async (args, ctx) => {
          const auth = await resolveCredentials(internal);
          const out = await invokeMcpTool(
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
