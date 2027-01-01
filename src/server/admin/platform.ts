/**
 * Orivelo AI — Fail-Closed Platform Security Policies & Cached Settings
 *
 * Security-critical policy lookups (account suspensions, IP restrictions,
 * integration kill switches) FAIL CLOSED (throw HTTP 503) whenever the backend
 * database is configured (`SUPABASE_SECRET_KEY` set) and a policy lookup fails.
 * Database outages can NEVER bypass suspensions, IP blocks, or integration policies.
 */

import { Problem } from "../security.ts";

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
let blockedIpsCache: {
  until: number;
  rules: Array<{ pattern: string; action: string; expiresAt: string | null }>;
} | null = null;

export function invalidatePlatformCaches(): void {
  settingsCache = null;
  blockedIntegrationsCache = null;
  blockedIpsCache = null;
}

function policyBackendConfigured(): boolean {
  if (process.env.SUPABASE_SECRET_KEY?.trim()) return true;
  if (process.env.NODE_ENV === "production" || process.env.APP_ORIGIN?.startsWith("https://")) {
    throw new Problem(503, "Security policy service unavailable. Please retry.", {
      code: "security_policy_unavailable", retryAfterSeconds: 15,
    });
  }
  return false;
}

export async function getPlatformSettings(force = false): Promise<PlatformSettingsSnapshot> {
  const now = Date.now();
  if (!policyBackendConfigured()) return { ...DEFAULT_PLATFORM_SETTINGS };
  if (!force && settingsCache && settingsCache.until > now) return settingsCache.value;
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database()
      .from("admin_platform_settings")
      .select("*")
      .eq("singleton", true)
      .maybeSingle();
    if (error) {
      throw new Problem(
        503,
        "Security policy service unavailable. Please retry.",
        { code: "security_policy_unavailable", retryAfterSeconds: 15 },
      );
    }
    if (!data) throw new Problem(503, "Security policy settings missing.", { code: "security_policy_unavailable" });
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
      // Mandatory MFA for privileged accounts can never be disabled.
      mfaEnforced: true,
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
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(
      503,
      "Security policy service unavailable. Please retry.",
      { code: "security_policy_unavailable", retryAfterSeconds: 15 },
    );
  }
}

/**
 * Checks whether an MCP server or plugin is blocked by administrator policy.
 * Matches both target identifier and optional hostname. FAILS CLOSED on DB error.
 */
export async function isIntegrationBlockedByAdmin(
  targetType: "mcp" | "plugin",
  targetKey: string,
  targetHost?: string | null,
): Promise<boolean> {
  if (!policyBackendConfigured()) return false;
  const now = Date.now();
  if (!blockedIntegrationsCache || blockedIntegrationsCache.until <= now) {
    try {
      const { database } = await import("../database.ts");
      const { data, error } = await database()
        .from("admin_integration_policies")
        .select("target_type,target_key,blocked")
        .eq("blocked", true);
      if (error) {
        blockedIntegrationsCache = null;
        throw new Problem(
          503,
          "Integration security policy verification unavailable.",
          { code: "integration_policy_unavailable", retryAfterSeconds: 15 },
        );
      }
      const set = new Set<string>();
      for (const row of Array.isArray(data) ? data : []) {
        const r = row as { target_type?: unknown; target_key?: unknown };
        if (typeof r.target_type === "string" && typeof r.target_key === "string") {
          set.add(`${r.target_type}:${r.target_key.toLowerCase()}`);
        }
      }
      blockedIntegrationsCache = { until: now + CACHE_TTL_MS, keys: set };
    } catch (err) {
      blockedIntegrationsCache = null;
      if (err instanceof Problem) throw err;
      throw new Problem(
        503,
        "Integration security policy verification unavailable.",
        { code: "integration_policy_unavailable", retryAfterSeconds: 15 },
      );
    }
  }
  if (blockedIntegrationsCache.keys.has(`${targetType}:${targetKey.toLowerCase()}`)) {
    return true;
  }
  if (targetHost) {
    const cleanHost = targetHost.trim().toLowerCase().replace(/\.+$/, "");
    if (cleanHost && blockedIntegrationsCache.keys.has(`${targetType}:${cleanHost}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether a user account is suspended by an administrator.
 * FAILS CLOSED (throws HTTP 503) on database failures.
 */
export async function isUserSuspendedByAdmin(userId: string): Promise<{
  suspended: boolean;
  reason: string | null;
}> {
  if (!policyBackendConfigured() || !userId) {
    return { suspended: false, reason: null };
  }
  try {
    const { database } = await import("../database.ts");
    const { data, error } = await database()
      .from("admin_user_controls")
      .select("suspended,suspended_reason")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) {
      throw new Problem(
        503,
        "Account authorization verification unavailable. Please retry.",
        { code: "suspension_check_unavailable", retryAfterSeconds: 15 },
      );
    }
    if (!data) return { suspended: false, reason: null };
    const r = data as { suspended?: unknown; suspended_reason?: unknown };
    return {
      suspended: r.suspended === true,
      reason: typeof r.suspended_reason === "string" ? r.suspended_reason : null,
    };
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(
      503,
      "Account authorization verification unavailable. Please retry.",
      { code: "suspension_check_unavailable", retryAfterSeconds: 15 },
    );
  }
}

function matchesIpRule(ip: string, pattern: string): boolean {
  const cleanPattern = pattern.trim().toLowerCase();
  const cleanIp = ip.trim().toLowerCase();
  if (!cleanPattern || cleanPattern === "*") return false;
  if (cleanPattern === cleanIp) return true;
  if (cleanPattern.endsWith("*")) {
    const prefix = cleanPattern.slice(0, -1);
    return prefix.length >= 4 && cleanIp.startsWith(prefix);
  }
  // Support IPv4 CIDR /8 through /32 safely without external deps.
  const cidrMatch = cleanPattern.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
  const ipMatch = cleanIp.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (cidrMatch && ipMatch) {
    const bits = Number(cidrMatch[2]);
    if (bits < 8 || bits > 32) return false;
    const baseParts = cidrMatch[1]!.split(".").map(Number);
    if (baseParts.some((n) => n < 0 || n > 255)) return false;
    const toU32 = (p: number[]) => (((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0);
    const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0;
    const ipNum = toU32([Number(ipMatch[1]), Number(ipMatch[2]), Number(ipMatch[3]), Number(ipMatch[4])]);
    return (ipNum & mask) === (toU32(baseParts) & mask);
  }
  return false;
}

/**
 * Checks whether an IP address is blocked or throttled by administrator rules.
 * FAILS CLOSED (throws HTTP 503) on database failures.
 */
export async function checkIpRestriction(ip: string): Promise<{
  action: "allow" | "block" | "throttle";
  reason?: string;
}> {
  if (!policyBackendConfigured()) return { action: "allow" };
  if (!ip || ip === "unknown") {
    throw new Problem(503, "Network identity unavailable.", { code: "ip_policy_unavailable" });
  }
  const now = Date.now();
  if (!blockedIpsCache || blockedIpsCache.until <= now) {
    try {
      const { database } = await import("../database.ts");
      const { data, error } = await database()
        .from("admin_ip_restrictions")
        .select("ip_pattern,action,expires_at");
      if (error) {
        blockedIpsCache = null;
        throw new Problem(
          503,
          "Network access policy verification unavailable. Please retry.",
          { code: "ip_policy_unavailable", retryAfterSeconds: 15 },
        );
      }
      const rules = (Array.isArray(data) ? data : []).map((row) => {
        const r = row as { ip_pattern?: unknown; action?: unknown; expires_at?: unknown };
        return {
          pattern: String(r.ip_pattern ?? ""),
          action: String(r.action ?? "block"),
          expiresAt: typeof r.expires_at === "string" ? r.expires_at : null,
        };
      });
      blockedIpsCache = { until: now + CACHE_TTL_MS, rules };
    } catch (err) {
      blockedIpsCache = null;
      if (err instanceof Problem) throw err;
      throw new Problem(
        503,
        "Network access policy verification unavailable. Please retry.",
        { code: "ip_policy_unavailable", retryAfterSeconds: 15 },
      );
    }
  }

  for (const rule of blockedIpsCache.rules) {
    if (rule.expiresAt && Date.parse(rule.expiresAt) <= now) continue;
    if (matchesIpRule(ip, rule.pattern)) {
      return {
        action: rule.action === "throttle" ? "throttle" : "block",
        reason: "Access restricted by administrator policy.",
      };
    }
  }
  return { action: "allow" };
}

/**
 * Centralized fail-closed enforcement guard for authenticated user API endpoints.
 * Checks IP restriction, account suspension, and optional maintenance mode.
 */
export async function enforceAccessPolicies(
  ip: string,
  userId?: string,
  options?: { checkMaintenance?: boolean; allowAdminDuringMaintenance?: boolean },
): Promise<PlatformSettingsSnapshot | null> {
  const [ipCheck, suspension, settings] = await Promise.all([
    checkIpRestriction(ip),
    userId ? isUserSuspendedByAdmin(userId) : Promise.resolve({ suspended: false, reason: null }),
    options?.checkMaintenance ? getPlatformSettings() : Promise.resolve(null),
  ]);
  if (ipCheck.action === "block") {
    throw new Problem(403, ipCheck.reason || "Access restricted.", {
      code: "ip_restricted",
    });
  }
  if (suspension.suspended) {
    throw new Problem(
      403,
      suspension.reason
        ? `Account suspended: ${suspension.reason}`
        : "Your account is currently suspended. Contact support.",
      { code: "account_suspended" },
    );
  }
  if (settings?.maintenanceMode) {
    if (options?.allowAdminDuringMaintenance && userId) {
      const { isAnyAdmin } = await import("./rbac.ts");
      if (await isAnyAdmin(userId)) return settings;
    }
    throw new Problem(503, settings.maintenanceMessage, {
      code: "maintenance_mode",
      retryAfterSeconds: 120,
    });
  }
  return settings;
}
