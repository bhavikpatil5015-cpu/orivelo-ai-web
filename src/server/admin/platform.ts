/**
 * Orivelo AI — Lightweight Cached Platform Flags & Controls
 *
 * Designed for near-zero overhead on public inference and API routes (10s TTL).
 * Fails open gracefully if the optional admin migration has not yet been applied
 * so the existing public application always remains operational.
 */

import { isMissingRelationError } from "../persistence.ts";

export interface PlatformSettingsSnapshot {
  maintenanceMode: boolean;
  maintenanceMessage: string;
  featureFlags: Record<string, boolean>;
  adminSubdomain: string | null;
  mfaEnforced: boolean;
  auditRetentionDays: number;
  incidentRetentionDays: number;
  autoRoutingEnabled: boolean;
  defaultModelId: string | null;
  fallbackPolicy: "free_only" | "strict_primary" | "disabled";
}

export const DEFAULT_PLATFORM_SETTINGS: PlatformSettingsSnapshot = {
  maintenanceMode: false,
  maintenanceMessage:
    "Orivelo AI is undergoing scheduled maintenance. Please check back shortly.",
  featureFlags: {},
  adminSubdomain: null,
  mfaEnforced: true,
  auditRetentionDays: 90,
  incidentRetentionDays: 90,
  autoRoutingEnabled: true,
  defaultModelId: null,
  fallbackPolicy: "free_only",
};

const CACHE_TTL_MS = 10_000;
let settingsCache: { until: number; value: PlatformSettingsSnapshot } | null = null;
let blockedIntegrationsCache: { until: number; keys: Set<string> } | null = null;
let blockedIpsCache: { until: number; rules: Array<{ pattern: string; action: string; expiresAt: string | null }> } | null = null;

export function invalidatePlatformCaches(): void {
  settingsCache = null;
  blockedIntegrationsCache = null;
  blockedIpsCache = null;
}

export async function getPlatformSettings(force = false): Promise<PlatformSettingsSnapshot> {
  const now = Date.now();
  if (!force && settingsCache && settingsCache.until > now) return settingsCache.value;
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) return { ...DEFAULT_PLATFORM_SETTINGS };
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database()
      .from("admin_platform_settings")
      .select("*")
      .eq("singleton", true)
      .maybeSingle();
    if (error) {
      if (isMissingRelationError(error)) {
        settingsCache = { until: now + 60_000, value: { ...DEFAULT_PLATFORM_SETTINGS } };
      }
      return { ...DEFAULT_PLATFORM_SETTINGS };
    }
    if (!data) return { ...DEFAULT_PLATFORM_SETTINGS };
    const r = data as Record<string, unknown>;
    const rawFlags =
      r.feature_flags_json && typeof r.feature_flags_json === "object"
        ? (r.feature_flags_json as Record<string, unknown>)
        : {};
    const featureFlags: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(rawFlags)) {
      if (typeof v === "boolean") featureFlags[k] = v;
    }
    const parsed: PlatformSettingsSnapshot = {
      maintenanceMode: Boolean(r.maintenance_mode),
      maintenanceMessage:
        typeof r.maintenance_message === "string" && r.maintenance_message.trim()
          ? r.maintenance_message
          : DEFAULT_PLATFORM_SETTINGS.maintenanceMessage,
      featureFlags,
      adminSubdomain: typeof r.admin_subdomain === "string" ? r.admin_subdomain : null,
      mfaEnforced: r.mfa_enforced !== false,
      auditRetentionDays: Number(r.audit_retention_days ?? 90),
      incidentRetentionDays: Number(r.incident_retention_days ?? 90),
      autoRoutingEnabled: r.auto_routing_enabled !== false,
      defaultModelId: typeof r.default_model_id === "string" ? r.default_model_id : null,
      fallbackPolicy:
        r.fallback_policy === "strict_primary" || r.fallback_policy === "disabled"
          ? r.fallback_policy
          : "free_only",
    };
    settingsCache = { until: now + CACHE_TTL_MS, value: parsed };
    return parsed;
  } catch {
    return { ...DEFAULT_PLATFORM_SETTINGS };
  }
}

export async function isIntegrationBlockedByAdmin(
  targetType: "mcp" | "plugin",
  targetKey: string,
): Promise<boolean> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) return false;
  const now = Date.now();
  if (!blockedIntegrationsCache || blockedIntegrationsCache.until <= now) {
    try {
      const { database } = await import("../database.ts");
      const { data, error } = await database()
        .from("admin_integration_policies")
        .select("target_type,target_key,blocked")
        .eq("blocked", true);
      if (error) {
        blockedIntegrationsCache = {
          until: now + (isMissingRelationError(error) ? 60_000 : CACHE_TTL_MS),
          keys: new Set(),
        };
      } else {
        const set = new Set<string>();
        for (const row of Array.isArray(data) ? data : []) {
          const r = row as { target_type?: unknown; target_key?: unknown };
          if (typeof r.target_type === "string" && typeof r.target_key === "string") {
            set.add(`${r.target_type}:${r.target_key.toLowerCase()}`);
          }
        }
        blockedIntegrationsCache = { until: now + CACHE_TTL_MS, keys: set };
      }
    } catch {
      blockedIntegrationsCache = { until: now + CACHE_TTL_MS, keys: new Set() };
    }
  }
  return blockedIntegrationsCache.keys.has(`${targetType}:${targetKey.toLowerCase()}`);
}

export async function isUserSuspendedByAdmin(userId: string): Promise<{
  suspended: boolean;
  reason: string | null;
}> {
  if (!userId || !process.env.SUPABASE_SECRET_KEY?.trim()) {
    return { suspended: false, reason: null };
  }
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database()
      .from("admin_user_controls")
      .select("suspended,suspended_reason")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) return { suspended: false, reason: null };
    const r = data as { suspended?: unknown; suspended_reason?: unknown };
    return {
      suspended: r.suspended === true,
      reason: typeof r.suspended_reason === "string" ? r.suspended_reason : null,
    };
  } catch {
    return { suspended: false, reason: null };
  }
}

export async function checkIpRestriction(ip: string): Promise<{
  action: "allow" | "block" | "throttle";
  reason?: string;
}> {
  if (!ip || ip === "unknown" || !process.env.SUPABASE_SECRET_KEY?.trim()) {
    return { action: "allow" };
  }
  const now = Date.now();
  if (!blockedIpsCache || blockedIpsCache.until <= now) {
    try {
      const { database } = await import("../database.ts");
      const { data, error } = await database()
        .from("admin_ip_restrictions")
        .select("ip_pattern,action,expires_at");
      if (error) {
        blockedIpsCache = {
          until: now + (isMissingRelationError(error) ? 60_000 : CACHE_TTL_MS),
          rules: [],
        };
      } else {
        const rules = (Array.isArray(data) ? data : []).map((row) => {
          const r = row as { ip_pattern?: unknown; action?: unknown; expires_at?: unknown };
          return {
            pattern: String(r.ip_pattern ?? ""),
            action: String(r.action ?? "block"),
            expiresAt: typeof r.expires_at === "string" ? r.expires_at : null,
          };
        });
        blockedIpsCache = { until: now + CACHE_TTL_MS, rules };
      }
    } catch {
      blockedIpsCache = { until: now + CACHE_TTL_MS, rules: [] };
    }
  }

  for (const rule of blockedIpsCache.rules) {
    if (rule.expiresAt && Date.parse(rule.expiresAt) <= now) continue;
    if (rule.pattern === ip || (rule.pattern.endsWith("*") && ip.startsWith(rule.pattern.slice(0, -1)))) {
      return {
        action: rule.action === "throttle" ? "throttle" : "block",
        reason: "Access restricted by administrator policy.",
      };
    }
  }
  return { action: "allow" };
}
