import { writeAuditLog } from "@/server/admin/audit";
import { getPlatformSettings, invalidatePlatformCaches } from "@/server/admin/platform";
import { getConfiguredAdminHost, requireAdmin } from "@/server/admin/rbac";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const settingsPutSchema = z.strictObject({
  adminSubdomain: z.string().trim().max(160).nullable().optional(),
  mfaEnforced: z.boolean().optional(),
  auditRetentionDays: z.int().min(7).max(3650).optional(),
  incidentRetentionDays: z.int().min(7).max(3650).optional(),
  globalDailyLimit: z.int().min(1).max(500).optional(),
  globalConcurrentLimit: z.int().min(1).max(4).optional(),
});

const pruneSchema = z.strictObject({
  action: z.literal("prune_logs"),
});

export const GET = route(async (req) => {
  const ctx = await requireAdmin(req, "settings:read");
  const db = database();
  const [settings, limitsRes] = await Promise.all([
    getPlatformSettings(true),
    db.from("usage_limits").select("daily,concurrent").eq("singleton", true).maybeSingle(),
  ]);

  const migrationPending = Boolean(
    limitsRes.error && isMissingRelationError(limitsRes.error),
  );

  return {
    migrationPending,
    settings,
    envAdminHost: getConfiguredAdminHost(),
    envMfaOverride: process.env.ORIVELO_ADMIN_MFA_ENFORCE ?? null,
    globalLimits:
      !limitsRes.error && limitsRes.data
        ? (limitsRes.data as { daily: number; concurrent: number })
        : { daily: 200, concurrent: 2 },
    envStatus: {
      adminIdsConfigured: Boolean(
        process.env.ORIVELO_ADMIN_IDS?.trim() || process.env.FORGE_ADMIN_IDS?.trim(),
      ),
      vaultKeyConfigured: Boolean(
        process.env.ORIVELO_VAULT_KEY?.trim() || process.env.SUPABASE_SECRET_KEY?.trim(),
      ),
      supabaseSecretConfigured: Boolean(process.env.SUPABASE_SECRET_KEY?.trim()),
      tavilyConfigured: Boolean(process.env.TAVILY_API_KEY?.trim()),
      browserFreeEnabled: process.env.ORIVELO_BROWSER_FREE === "1",
    },
    canEdit: ctx.permissions.includes("settings:write"),
  };
});

export const PUT = route(async (req) => {
  const ctx = await requireAdmin(req, "settings:write");
  const payload = await body(req, settingsPutSchema, 2048);
  const db = database();
  const nowIso = new Date().toISOString();

  const update: Record<string, unknown> = {
    updated_by: ctx.userId,
    updated_at: nowIso,
  };
  if (payload.adminSubdomain !== undefined) {
    update.admin_subdomain = payload.adminSubdomain || null;
  }
  if (payload.mfaEnforced !== undefined) update.mfa_enforced = payload.mfaEnforced;
  if (payload.auditRetentionDays !== undefined) {
    update.audit_retention_days = payload.auditRetentionDays;
  }
  if (payload.incidentRetentionDays !== undefined) {
    update.incident_retention_days = payload.incidentRetentionDays;
  }

  const { error } = await db
    .from("admin_platform_settings")
    .update(update)
    .eq("singleton", true);
  if (error) throw new Problem(503, "Unable to save platform settings.");

  if (payload.globalDailyLimit !== undefined && payload.globalConcurrentLimit !== undefined) {
    await db
      .from("usage_limits")
      .update({
        daily: payload.globalDailyLimit,
        concurrent: payload.globalConcurrentLimit,
      })
      .eq("singleton", true);
  }

  invalidatePlatformCaches();

  await writeAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "settings.updated",
    targetType: "platform_settings",
    targetId: "singleton",
    severity: "critical",
    metadata: payload,
    requestId: ctx.requestId,
  });

  return { ok: true };
});

export const POST = route(async (req) => {
  const ctx = await requireAdmin(req, "settings:write");
  await body(req, pruneSchema, 1024);
  const db = database();
  const settings = await getPlatformSettings(true);
  const { data, error } = await db.rpc("admin_prune_operational_logs", {
    p_incident_days: settings.incidentRetentionDays,
    p_security_days: settings.auditRetentionDays,
  });
  if (error) throw new Problem(503, "Unable to prune operational logs.");

  await writeAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "settings.logs_pruned",
    targetType: "operational_logs",
    targetId: "retention",
    severity: "warn",
    metadata: (data as Record<string, unknown>) ?? {},
    requestId: ctx.requestId,
  });

  return { ok: true, result: data };
});
