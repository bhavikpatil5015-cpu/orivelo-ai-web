/**
 * Orivelo AI — Plugin Store (Per-User Private & Public Plugin Registry)
 *
 * Stores user-installed plugin manifests and AES-256-GCM encrypted credentials
 * in Supabase (`public.user_plugins`) with:
 * - Zero credential column exposure for non-owned public plugins
 * - Durable OAuth token bundles with automatic refresh, rotation & singleflight lock
 * - Zero N+1 registration queries
 * - Zero silent isolate-memory fallback in production
 */

import {
  inferActionDefaultPermission,
  validatePluginManifest,
  type OriveloPluginManifest,
  type PluginPublicRecord,
} from "../lib/plugins.ts";
import type { ToolPermissionPolicy } from "../lib/tools.ts";
import { validateBrowserUrl } from "./browser-security.ts";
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
import { catalogConnectionMatches, getCatalogEntry } from "../lib/integration-catalog.ts";
import { buildPluginRegisteredTools, executePluginAction } from "./plugin-engine.ts";
import { Problem } from "./security.ts";
import type { UniversalToolEngine } from "./tool-engine.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./vault.ts";

interface InternalPluginRecord {
  id: string;
  userId: string;
  visibility: "private" | "public";
  manifest: OriveloPluginManifest;
  encryptedCredential?: string;
  encryptedOAuthTokens?: string;
  oauthExpiresAt?: string | null;
  oauthScopes: string[];
  oauthTokenVersion: number;
  actionPermissions: Record<string, ToolPermissionPolicy>;
  enabled: boolean;
  usageCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

const PUBLIC_PLUGIN_COLUMNS =
  "id,user_id,visibility,manifest_json,oauth_expires_at,oauth_scopes,action_permissions_json,enabled,usage_count,last_used_at,created_at,updated_at";

const MEM_PLUGINS = new Map<string, InternalPluginRecord>();
const REFRESH_INFLIGHT = new Map<string, Promise<string>>();

export function resetPluginStoreForTests(): void {
  MEM_PLUGINS.clear();
  REFRESH_INFLIGHT.clear();
}

function key(userId: string, id: string): string {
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

function toInternal(row: Record<string, unknown>): InternalPluginRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    visibility: row.visibility === "public" ? "public" : "private",
    manifest: row.manifest_json as OriveloPluginManifest,
    encryptedCredential: typeof row.encrypted_credential === "string" ? row.encrypted_credential : undefined,
    encryptedOAuthTokens:
      typeof row.encrypted_oauth_tokens === "string" ? row.encrypted_oauth_tokens : undefined,
    oauthExpiresAt: typeof row.oauth_expires_at === "string" ? row.oauth_expires_at : null,
    oauthScopes: Array.isArray(row.oauth_scopes) ? row.oauth_scopes.map(String) : [],
    oauthTokenVersion: Number(row.oauth_token_version ?? 0),
    actionPermissions:
      row.action_permissions_json && typeof row.action_permissions_json === "object"
        ? (row.action_permissions_json as Record<string, ToolPermissionPolicy>)
        : {},
    enabled: Boolean(row.enabled),
    usageCount: Number(row.usage_count ?? 0),
    lastUsedAt: typeof row.last_used_at === "string" ? row.last_used_at : undefined,
    createdAt: String(row.created_at ?? new Date().toISOString()),
    updatedAt: String(row.updated_at ?? new Date().toISOString()),
  };
}

function toPublic(rec: InternalPluginRecord, viewerId: string): PluginPublicRecord {
  const isOwner = rec.userId === viewerId;
  const hasSecret = Boolean(rec.encryptedCredential || rec.encryptedOAuthTokens);
  return {
    id: rec.id,
    manifest: rec.manifest,
    enabled: rec.enabled,
    visibility: rec.visibility,
    ownerId: rec.userId,
    isOwner,
    hasCredential: isOwner && hasSecret,
    credentialPreview: isOwner && hasSecret ? "••••" : null,
    oauthExpiresAt: isOwner ? (rec.oauthExpiresAt ?? null) : null,
    oauthScopes: isOwner ? rec.oauthScopes : [],
    oauthConnected: isOwner && rec.manifest.auth.type === "oauth2" && hasSecret,
    actionPermissions: isOwner ? rec.actionPermissions : {},
    usageCount: rec.usageCount,
    lastUsedAt: rec.lastUsedAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

async function persistPlugin(rec: InternalPluginRecord, createOnly = false): Promise<void> {
  rec.updatedAt = new Date().toISOString();
  if (shouldUseSupabase()) {
    const db = await getDb();
    const row = {
        id: rec.id,
        user_id: rec.userId,
        visibility: rec.visibility,
        manifest_json: rec.manifest,
        encrypted_credential: rec.encryptedCredential ?? null,
        encrypted_oauth_tokens: rec.encryptedOAuthTokens ?? null,
        oauth_expires_at: rec.oauthExpiresAt ?? null,
        oauth_scopes: rec.oauthScopes,
        oauth_token_version: rec.oauthTokenVersion,
        action_permissions_json: rec.actionPermissions,
        enabled: rec.enabled,
        usage_count: rec.usageCount,
        last_used_at: rec.lastUsedAt ?? null,
        updated_at: rec.updatedAt,
      };
    const { error } = createOnly ? await db.from("user_plugins").insert(row) : await db.from("user_plugins").upsert(row, { onConflict: "user_id,id" });
    if (error?.code === "23505" && createOnly) throw new Problem(409, "Plugin already installed. Manage its existing credentials in Settings.");
    if (error) throw durableStorageError("plugins", error);
    return;
  }
  requireTestMemoryFallback("plugins");
  if (createOnly && MEM_PLUGINS.has(key(rec.userId, rec.id))) throw new Problem(409, "Plugin already installed.");
  MEM_PLUGINS.set(key(rec.userId, rec.id), rec);
}

async function listOwnedInternal(userId: string): Promise<InternalPluginRecord[]> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db
      .from("user_plugins")
      .select("*")
      .eq("user_id", userId)
      .order("updated_at", { ascending: false });
    if (error) throw durableStorageError("plugins", error);
    return Array.isArray(data) ? data.map((r) => toInternal(r as Record<string, unknown>)) : [];
  }
  requireTestMemoryFallback("plugins");
  const out: InternalPluginRecord[] = [];
  for (const rec of MEM_PLUGINS.values()) {
    if (rec.userId === userId) out.push(rec);
  }
  return out;
}

export async function listUserPlugins(
  userId: string,
  options: { includePublic?: boolean } = {},
): Promise<PluginPublicRecord[]> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    if (!options.includePublic) {
      const owned = await listOwnedInternal(userId);
      return owned.map((r) => toPublic(r, userId));
    }
    // Fetch owned rows (credential presence flags only via server) and public rows
    // WITHOUT selecting any encrypted credential columns for other users' plugins.
    const [ownedRes, publicRes] = await Promise.all([
      db
        .from("user_plugins")
        .select("*")
        .eq("user_id", userId)
        .order("updated_at", { ascending: false }),
      db
        .from("user_plugins")
        .select(PUBLIC_PLUGIN_COLUMNS)
        .eq("visibility", "public")
        .eq("enabled", true)
        .neq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(50),
    ]);
    if (ownedRes.error) throw durableStorageError("plugins", ownedRes.error);
    if (publicRes.error) throw durableStorageError("public plugins", publicRes.error);
    const owned = Array.isArray(ownedRes.data)
      ? ownedRes.data.map((r) => toPublic(toInternal(r as Record<string, unknown>), userId))
      : [];
    const pub = Array.isArray(publicRes.data)
      ? publicRes.data.map((r) => toPublic(toInternal(r as Record<string, unknown>), userId))
      : [];
    return [...owned, ...pub];
  }
  requireTestMemoryFallback("plugins");
  const out: PluginPublicRecord[] = [];
  for (const rec of MEM_PLUGINS.values()) {
    if (rec.userId === userId || (options.includePublic && rec.visibility === "public" && rec.enabled)) {
      out.push(toPublic(rec, userId));
    }
  }
  return out;
}

async function getOwnedInternal(userId: string, id: string): Promise<InternalPluginRecord | null> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db
      .from("user_plugins")
      .select("*")
      .eq("user_id", userId)
      .eq("id", id)
      .maybeSingle();
    if (error) throw durableStorageError("plugin", error);
    return data ? toInternal(data as Record<string, unknown>) : null;
  }
  requireTestMemoryFallback("plugin");
  return MEM_PLUGINS.get(key(userId, id)) ?? null;
}

export async function getOwnedPlugin(userId: string, id: string): Promise<PluginPublicRecord | null> {
  const rec = await getOwnedInternal(userId, id);
  return rec ? toPublic(rec, userId) : null;
}

async function refreshPluginOAuthSingleflight(
  rec: InternalPluginRecord,
  bundle: OAuthTokenBundle,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const lockKey = `${rec.userId}:plugin:${rec.id}`;
  const inflight = REFRESH_INFLIGHT.get(lockKey);
  if (inflight) return inflight;

  const task = (async () => {
    const authMeta = rec.manifest.auth.type === "oauth2" ? rec.manifest.auth : null;
    const tokenUrl = bundle.tokenUrl ?? authMeta?.tokenUrl;
    const clientId = bundle.clientId ?? authMeta?.clientId;
    if (!bundle.refreshToken || !tokenUrl || !clientId) {
      throw new Problem(401, `Plugin "${rec.manifest.name}" OAuth token expired. Reconnect in Settings → Integrations.`, {
        code: "oauth_refresh_failed",
      });
    }
    if (shouldUseSupabase()) {
      const db = await getDb();
      await db
        .from("user_plugins")
        .update({ oauth_refresh_lock_until: new Date(Date.now() + 20_000).toISOString() })
        .eq("user_id", rec.userId)
        .eq("id", rec.id)
        .eq("oauth_token_version", rec.oauthTokenVersion);
    }
    try {
      const refreshed = await refreshOAuthAccessToken({
        tokenUrl,
        clientId,
        clientSecret: bundle.clientSecret,
        refreshToken: bundle.refreshToken,
        previousScopes: bundle.scopes ?? rec.oauthScopes,
        fetchImpl,
      });
      rec.encryptedOAuthTokens = await encryptOAuthTokenBundle(
        rec.userId,
        `plugin:${rec.id}`,
        refreshed,
      );
      rec.encryptedCredential = undefined;
      rec.oauthExpiresAt = refreshed.expiresAt;
      rec.oauthScopes = refreshed.scopes ?? rec.oauthScopes;
      rec.oauthTokenVersion += 1;
      await persistPlugin(rec);
      if (shouldUseSupabase()) {
        const db = await getDb();
        await db
          .from("user_plugins")
          .update({ oauth_refresh_lock_until: null })
          .eq("user_id", rec.userId)
          .eq("id", rec.id);
      }
      return refreshed.accessToken;
    } catch (err) {
      if (shouldUseSupabase()) {
        const db = await getDb();
        await db
          .from("user_plugins")
          .update({ oauth_refresh_lock_until: null })
          .eq("user_id", rec.userId)
          .eq("id", rec.id);
      }
      throw err;
    }
  })().finally(() => {
    REFRESH_INFLIGHT.delete(lockKey);
  });

  REFRESH_INFLIGHT.set(lockKey, task);
  return task;
}

async function resolvePluginCredential(
  rec: InternalPluginRecord,
  options: { forceRefresh?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<string | undefined> {
  if (rec.manifest.auth.type === "oauth2" && rec.encryptedOAuthTokens) {
    const bundle = await decryptOAuthTokenBundle(
      rec.userId,
      `plugin:${rec.id}`,
      rec.encryptedOAuthTokens,
    );
    const shouldRefresh =
      options.forceRefresh || isOAuthTokenExpiringSoon(bundle.expiresAt ?? rec.oauthExpiresAt);
    if (shouldRefresh && bundle.refreshToken) {
      return refreshPluginOAuthSingleflight(rec, bundle, options.fetchImpl);
    }
    return bundle.accessToken;
  }
  if (!rec.encryptedCredential) return undefined;
  return decryptSecret(rec.encryptedCredential, {
    userId: rec.userId,
    purpose: "plugin_auth",
    recordId: rec.id,
  });
}

export async function savePluginOAuthTokens(
  userId: string,
  id: string,
  tokens: OAuthTokenBundle,
): Promise<PluginPublicRecord> {
  const rec = await getOwnedInternal(userId, id);
  if (!rec) throw new Problem(404, "Plugin not found.");
  rec.encryptedOAuthTokens = await encryptOAuthTokenBundle(userId, `plugin:${id}`, tokens);
  rec.encryptedCredential = undefined;
  rec.oauthExpiresAt = tokens.expiresAt;
  rec.oauthScopes = tokens.scopes ?? rec.oauthScopes;
  rec.oauthTokenVersion += 1;
  await persistPlugin(rec);
  return toPublic(rec, userId);
}

export async function installPlugin(
  userId: string,
  rawManifest: unknown,
  options: {
    credential?: string;
    oauthExpiresAt?: string | null;
    actionPermissions?: Record<string, ToolPermissionPolicy>;
    enabled?: boolean;
  } = {},
): Promise<{ plugin: PluginPublicRecord; credentialPreview: string | null }> {
  const valid = validatePluginManifest(rawManifest);
  if (!valid.ok) {
    throw new Problem(400, `Invalid plugin manifest: ${valid.errors.join(" ")}`);
  }
  const manifest = valid.manifest;
  const baseCheck = validateBrowserUrl(manifest.baseUrl);
  if (!baseCheck.ok) {
    throw new Problem(403, `Blocked plugin baseUrl: ${baseCheck.reason}`);
  }
  if (manifest.auth.type === "oauth2") {
    const authCheck = validateBrowserUrl(manifest.auth.authorizationUrl);
    const tokenCheck = validateBrowserUrl(manifest.auth.tokenUrl);
    if (!authCheck.ok || !tokenCheck.ok) {
      throw new Problem(403, "Plugin OAuth endpoints must be public HTTPS URLs.");
    }
  }

  let encryptedCredential: string | undefined;
  let credentialPreview: string | null = null;
  if (options.credential && options.credential.trim()) {
    encryptedCredential = await encryptSecret(options.credential.trim(), {
      userId,
      purpose: "plugin_auth",
      recordId: manifest.id,
    });
    credentialPreview = maskSecret(options.credential);
  }

  const actionPermissions: Record<string, ToolPermissionPolicy> = {};
  for (const action of manifest.actions) {
    actionPermissions[action.id] =
      options.actionPermissions?.[action.id] ?? inferActionDefaultPermission(action);
  }

  const now = new Date().toISOString();
  const rec: InternalPluginRecord = {
    id: manifest.id,
    userId,
    visibility: manifest.visibility,
    manifest,
    encryptedCredential,
    oauthExpiresAt: options.oauthExpiresAt ?? null,
    oauthScopes: manifest.auth.type === "oauth2" ? manifest.auth.scopes : [],
    oauthTokenVersion: 0,
    actionPermissions,
    enabled: options.enabled ?? true,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  await persistPlugin(rec, true);
  return { plugin: toPublic(rec, userId), credentialPreview };
}

export async function updatePlugin(
  userId: string,
  patch: {
    id: string;
    enabled?: boolean;
    visibility?: "private" | "public";
    credential?: string;
    revokeCredential?: boolean;
    actionPermissions?: Record<string, ToolPermissionPolicy>;
  },
): Promise<PluginPublicRecord> {
  const rec = await getOwnedInternal(userId, patch.id);
  if (!rec) throw new Problem(404, "Plugin not found.");
  if (patch.enabled !== undefined) rec.enabled = patch.enabled;
  if (patch.visibility !== undefined) {
    rec.visibility = patch.visibility;
    rec.manifest = { ...rec.manifest, visibility: patch.visibility };
  }
  if (patch.actionPermissions) {
    rec.actionPermissions = { ...rec.actionPermissions, ...patch.actionPermissions };
  }
  if (patch.revokeCredential) {
    rec.encryptedCredential = undefined;
    rec.encryptedOAuthTokens = undefined;
    rec.oauthExpiresAt = null;
    rec.oauthScopes = [];
  } else if (patch.credential && patch.credential.trim()) {
    rec.encryptedCredential = await encryptSecret(patch.credential.trim(), {
      userId,
      purpose: "plugin_auth",
      recordId: rec.id,
    });
    rec.encryptedOAuthTokens = undefined;
    rec.oauthExpiresAt = null;
  }
  await persistPlugin(rec);
  return toPublic(rec, userId);
}

export async function deletePlugin(userId: string, id: string): Promise<boolean> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { error, count } = await db
      .from("user_plugins")
      .delete({ count: "exact" })
      .eq("user_id", userId)
      .eq("id", id);
    if (error) throw durableStorageError("plugin", error);
    MEM_PLUGINS.delete(key(userId, id));
    return (count ?? 0) > 0;
  }
  requireTestMemoryFallback("plugin");
  return MEM_PLUGINS.delete(key(userId, id));
}

/**
 * Registers all enabled plugin tools belonging to `userId` into a UniversalToolEngine.
 * Uses a SINGLE database query (eliminates the previous N+1 pattern).
 */
export async function registerUserPluginTools(
  userId: string,
  engine: UniversalToolEngine,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ pluginCount: number; toolCount: number; permissions: Record<string, ToolPermissionPolicy> }> {
  const internals = await listOwnedInternal(userId);
  let pluginCount = 0;
  let toolCount = 0;
  const permissions: Record<string, ToolPermissionPolicy> = {};

  for (const internal of internals) {
    if (!internal.enabled) continue;
    if (internal.manifest.auth.type !== "none" && !internal.encryptedCredential && !internal.encryptedOAuthTokens) continue;
    let host: string | null = null;
    try { host = new URL(internal.manifest.baseUrl).hostname; } catch { host = null; }
    if (await isIntegrationBlockedByAdmin("plugin", internal.id, host)) continue;
    pluginCount += 1;
    const built = buildPluginRegisteredTools({
      manifest: internal.manifest,
      actionPermissions: internal.actionPermissions,
      resolveCredential: async (opts) => {
        // Re-verify administrator blocklist at actual execution time (not just discovery/registration).
        let execHost: string | null = null;
        try { execHost = new URL(internal.manifest.baseUrl).hostname; } catch { execHost = null; }
        if (await isIntegrationBlockedByAdmin("plugin", internal.id, execHost)) {
          throw new Problem(403, "This plugin is currently blocked by administrator policy.", {
            code: "integration_blocked",
          });
        }
        const current = await getOwnedInternal(userId, internal.id);
        if (!current?.enabled) throw new Problem(403, "Plugin is no longer enabled.");
        return resolvePluginCredential(current, {
          forceRefresh: opts?.forceRefresh,
          fetchImpl: options.fetchImpl,
        });
      },
      onUsed: async () => {
        const now = new Date().toISOString();
        if (shouldUseSupabase()) {
          const db = await getDb();
          // Compare-and-swap on count only; never re-persist credentials or permissions from execution snapshots.
          for (let attempt = 0; attempt < 3; attempt++) {
            const prior = await db.from("user_plugins").select("usage_count").eq("user_id", userId).eq("id", internal.id).maybeSingle();
            if (prior.error || !prior.data) return;
            const count = Number(prior.data.usage_count);
            const updated = await db.from("user_plugins").update({ usage_count: count + 1, last_used_at: now }).eq("user_id", userId).eq("id", internal.id).eq("usage_count", count).select("id");
            if (updated.error || updated.data?.length) return;
          }
        } else {
          const current = MEM_PLUGINS.get(key(userId, internal.id));
          if (current) { current.usageCount++; current.lastUsedAt = now; }
        }
      },
      fetchImpl: options.fetchImpl,
    });
    for (const tool of built.tools) {
      engine.register(tool);
      toolCount += 1;
    }
    Object.assign(permissions, built.permissions);
  }
  return { pluginCount, toolCount, permissions };
}


/** Explicit owner-requested provider connection test; no model invocation, write tools or data payload returned. */
export async function testCatalogPlugin(userId: string, id: string, signal: AbortSignal, fetchImpl?: typeof fetch) {
  const rec = await getOwnedInternal(userId, id);
  const entry = getCatalogEntry(id);
  if (!rec || !entry || !catalogConnectionMatches(rec.manifest, entry)) throw new Problem(404, "Catalog connection not found.");
  if (await isIntegrationBlockedByAdmin("plugin", id, new URL(entry.manifest.baseUrl).hostname)) throw new Problem(403, "Integration blocked by administrator.");
  const credential = await resolvePluginCredential(rec, { fetchImpl });
  if (!credential) throw new Problem(422, "Save a restricted access token before testing.", { code: "plugin_credential_missing" });
  const action = entry.manifest.actions.find(a => a.id === entry.testActionId)!;
  const started = Date.now();
  try {
    const result = await executePluginAction({ manifest: entry.manifest, action, args: {}, credential, signal, fetchImpl });
    if (!Array.isArray(result.data)) throw new Problem(502, "Provider returned an unexpected response.");
    return { ok: true, latencyMs: Date.now() - started, status: result.status };
  } catch (err) {
    if (err instanceof Problem && (err.status === 401 || err.status === 403)) throw new Problem(422, "Provider rejected this credential or its permissions.", { code: "plugin_provider_auth_rejected" });
    throw new Problem(502, "Connection test failed. Verify provider status and token scope.");
  }
}
