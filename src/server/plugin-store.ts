/**
 * Orivelo AI — Plugin Store (Per-User Private & Public Plugin Registry)
 *
 * Stores user-installed plugin manifests and AES-256-GCM encrypted credentials
 * in Supabase (`public.user_plugins`) with safe isolate-memory fallback.
 */

import {
  inferActionDefaultPermission,
  validatePluginManifest,
  type OriveloPluginManifest,
  type PluginPublicRecord,
} from "../lib/plugins.ts";
import type { ToolPermissionPolicy } from "../lib/tools.ts";
import { validateBrowserUrl } from "./browser-security.ts";
import { buildPluginRegisteredTools } from "./plugin-engine.ts";
import { Problem } from "./security.ts";
import type { UniversalToolEngine } from "./tool-engine.ts";
import { decryptSecret, encryptSecret, maskSecret } from "./vault.ts";

interface InternalPluginRecord {
  id: string;
  userId: string;
  visibility: "private" | "public";
  manifest: OriveloPluginManifest;
  encryptedCredential?: string;
  oauthExpiresAt?: string | null;
  actionPermissions: Record<string, ToolPermissionPolicy>;
  enabled: boolean;
  usageCount: number;
  lastUsedAt?: string;
  createdAt: string;
  updatedAt: string;
}

const MEM_PLUGINS = new Map<string, InternalPluginRecord>();
let dbCooldownUntil = 0;

export function resetPluginStoreForTests(): void {
  MEM_PLUGINS.clear();
  dbCooldownUntil = 0;
}

function key(userId: string, id: string): string {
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

function toInternal(row: Record<string, unknown>): InternalPluginRecord {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    visibility: row.visibility === "public" ? "public" : "private",
    manifest: row.manifest_json as OriveloPluginManifest,
    encryptedCredential: typeof row.encrypted_credential === "string" ? row.encrypted_credential : undefined,
    oauthExpiresAt: typeof row.oauth_expires_at === "string" ? row.oauth_expires_at : null,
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
  return {
    id: rec.id,
    manifest: rec.manifest,
    enabled: rec.enabled,
    visibility: rec.visibility,
    ownerId: rec.userId,
    isOwner,
    hasCredential: isOwner && Boolean(rec.encryptedCredential),
    credentialPreview: isOwner && rec.encryptedCredential ? "••••" : null,
    oauthExpiresAt: isOwner ? (rec.oauthExpiresAt ?? null) : null,
    actionPermissions: isOwner ? rec.actionPermissions : {},
    usageCount: rec.usageCount,
    lastUsedAt: rec.lastUsedAt,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  };
}

async function persistPlugin(rec: InternalPluginRecord): Promise<void> {
  rec.updatedAt = new Date().toISOString();
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { error } = await db.from("user_plugins").upsert(
        {
          id: rec.id,
          user_id: rec.userId,
          visibility: rec.visibility,
          manifest_json: rec.manifest,
          encrypted_credential: rec.encryptedCredential ?? null,
          oauth_expires_at: rec.oauthExpiresAt ?? null,
          action_permissions_json: rec.actionPermissions,
          enabled: rec.enabled,
          usage_count: rec.usageCount,
          last_used_at: rec.lastUsedAt ?? null,
          updated_at: rec.updatedAt,
        },
        { onConflict: "user_id,id" },
      );
      if (!error) return;
      if (!handleMissingTable(error)) throw new Problem(503, "Failed to save plugin.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  MEM_PLUGINS.set(key(rec.userId, rec.id), rec);
}

export async function listUserPlugins(
  userId: string,
  options: { includePublic?: boolean } = {},
): Promise<PluginPublicRecord[]> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const query = options.includePublic
        ? db
            .from("user_plugins")
            .select("*")
            .or(`user_id.eq.${userId},visibility.eq.public`)
            .order("updated_at", { ascending: false })
        : db
            .from("user_plugins")
            .select("*")
            .eq("user_id", userId)
            .order("updated_at", { ascending: false });
      const { data, error } = await query;
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to load plugins.");
      } else if (Array.isArray(data)) {
        return data.map((r) => toPublic(toInternal(r as Record<string, unknown>), userId));
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  const out: PluginPublicRecord[] = [];
  for (const rec of MEM_PLUGINS.values()) {
    if (rec.userId === userId || (options.includePublic && rec.visibility === "public" && rec.enabled)) {
      out.push(toPublic(rec, userId));
    }
  }
  return out;
}

async function getOwnedInternal(userId: string, id: string): Promise<InternalPluginRecord | null> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("user_plugins")
        .select("*")
        .eq("user_id", userId)
        .eq("id", id)
        .maybeSingle();
      if (error) {
        if (!handleMissingTable(error)) throw new Problem(503, "Failed to load plugin.");
      } else if (data) {
        return toInternal(data as Record<string, unknown>);
      } else {
        return null;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  return MEM_PLUGINS.get(key(userId, id)) ?? null;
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
    actionPermissions,
    enabled: options.enabled ?? true,
    usageCount: 0,
    createdAt: now,
    updatedAt: now,
  };
  await persistPlugin(rec);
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
    rec.oauthExpiresAt = null;
  } else if (patch.credential && patch.credential.trim()) {
    rec.encryptedCredential = await encryptSecret(patch.credential.trim(), {
      userId,
      purpose: "plugin_auth",
      recordId: rec.id,
    });
  }
  await persistPlugin(rec);
  return toPublic(rec, userId);
}

export async function deletePlugin(userId: string, id: string): Promise<boolean> {
  if (canUseSupabase()) {
    try {
      const db = await getDb();
      const { error } = await db
        .from("user_plugins")
        .delete()
        .eq("user_id", userId)
        .eq("id", id);
      if (!error) {
        MEM_PLUGINS.delete(key(userId, id));
        return true;
      }
      if (!handleMissingTable(error)) throw new Problem(503, "Failed to uninstall plugin.");
    } catch (err) {
      if (err instanceof Problem) throw err;
    }
  }
  return MEM_PLUGINS.delete(key(userId, id));
}

export async function registerUserPluginTools(
  userId: string,
  engine: UniversalToolEngine,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ pluginCount: number; toolCount: number; permissions: Record<string, ToolPermissionPolicy> }> {
  const list = await listUserPlugins(userId, { includePublic: false });
  let pluginCount = 0;
  let toolCount = 0;
  const permissions: Record<string, ToolPermissionPolicy> = {};

  for (const pub of list) {
    if (!pub.enabled) continue;
    const internal = await getOwnedInternal(userId, pub.id);
    if (!internal) continue;
    pluginCount += 1;
    const built = buildPluginRegisteredTools({
      manifest: internal.manifest,
      actionPermissions: internal.actionPermissions,
      resolveCredential: async () => {
        if (!internal.encryptedCredential) return undefined;
        return decryptSecret(internal.encryptedCredential, {
          userId,
          purpose: "plugin_auth",
          recordId: internal.id,
        });
      },
      onUsed: async () => {
        internal.usageCount += 1;
        internal.lastUsedAt = new Date().toISOString();
        await persistPlugin(internal);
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
