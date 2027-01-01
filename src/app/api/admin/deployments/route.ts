import { BUILD_META } from "@/lib/build-meta.generated";
import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { getPlatformSettings, invalidatePlatformCaches } from "@/server/admin/platform";
import { requireAdmin } from "@/server/admin/rbac";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const deploymentPatchSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("set_maintenance"),
    enabled: z.boolean(),
    message: z.string().trim().min(5).max(400).optional(),
    confirm: z.literal("MAINTENANCE"),
  }),
  z.strictObject({
    action: z.literal("set_feature_flag"),
    key: z.string().regex(/^[a-z][a-z0-9_]{1,48}$/),
    enabled: z.boolean(),
  }),
  z.strictObject({
    action: z.literal("record_deployment"),
    version: z.string().trim().min(1).max(48),
    commitSha: z.string().trim().min(4).max(64),
    branch: z.string().trim().min(1).max(80).default("main"),
    environment: z.string().trim().min(1).max(40).default("production"),
    status: z.enum(["pending", "deployed", "rollback", "failed"]),
    notes: z.string().trim().max(600).optional(),
    confirm: z.literal("AUTHORIZE"),
  }),
]);

export const GET = route(async (req) => {
  await requireAdmin(req, "deployments:read");
  const db = database();

  const [historyRes, incidentsByVerRes, settings] = await Promise.all([
    db
      .from("admin_deployments")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(50),
    db
      .from("admin_incidents")
      .select("app_version,status,severity")
      .order("last_seen_at", { ascending: false })
      .limit(200),
    getPlatformSettings(true),
  ]);

  const migrationPending = Boolean(
    historyRes.error && isMissingRelationError(historyRes.error),
  );

  const incidentsByVersion: Record<string, { total: number; open: number; critical: number }> = {};
  if (!incidentsByVerRes.error && Array.isArray(incidentsByVerRes.data)) {
    for (const row of incidentsByVerRes.data) {
      const r = row as { app_version?: string | null; status?: string; severity?: string };
      const ver = r.app_version || "unknown";
      const cur = incidentsByVersion[ver] ?? { total: 0, open: 0, critical: 0 };
      cur.total += 1;
      if (r.status === "open" || r.status === "investigating" || r.status === "reopened") {
        cur.open += 1;
      }
      if (r.severity === "critical") cur.critical += 1;
      incidentsByVersion[ver] = cur;
    }
  }

  return {
    migrationPending,
    current: {
      version: BUILD_META.version,
      commit: BUILD_META.commit,
      shortCommit: BUILD_META.shortCommit,
      branch: BUILD_META.branch,
      dirty: BUILD_META.dirty,
      environment: BUILD_META.environment,
      builtAt: BUILD_META.builtAt,
      status: "deployed",
    },
    maintenanceMode: settings.maintenanceMode,
    maintenanceMessage: settings.maintenanceMessage,
    featureFlags: settings.featureFlags,
    history: !historyRes.error && Array.isArray(historyRes.data) ? historyRes.data : [],
    incidentsByVersion,
    governanceNote:
      "Deployments, rollbacks, and production configuration changes require explicit human authorization. Autonomous AI code deployments are disabled.",
  };
});

export const PATCH = route(async (req) => {
  const ctx = await requireAdmin(req, "deployments:write", {
    requireRecentAuth: true,
    maxAuthAgeSeconds: 900,
  });
  const payload = await body(req, deploymentPatchSchema, 4096);
  const db = database();
  const nowIso = new Date().toISOString();

  if (payload.action === "set_maintenance") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: payload.enabled ? "platform.maintenance_enabled" : "platform.maintenance_disabled",
      targetType: "platform_settings",
      targetId: "singleton",
      severity: "critical",
      reason: payload.message ?? null,
      requestId: ctx.requestId,
    });
    const update: Record<string, unknown> = {
      maintenance_mode: payload.enabled,
      updated_by: ctx.userId,
      updated_at: nowIso,
    };
    if (payload.message) update.maintenance_message = payload.message;
    const { error } = await db
      .from("admin_platform_settings")
      .update(update)
      .eq("singleton", true);
    if (error) throw new Problem(503, "Unable to update maintenance mode.");
    invalidatePlatformCaches();
    return { ok: true, maintenanceMode: payload.enabled };
  }

  if (payload.action === "set_feature_flag") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "platform.feature_flag_updated",
      targetType: "feature_flag",
      targetId: payload.key,
      severity: "warn",
      metadata: { enabled: payload.enabled },
      requestId: ctx.requestId,
    });
    const current = await getPlatformSettings(true);
    const nextFlags = { ...current.featureFlags, [payload.key]: payload.enabled };
    const { error } = await db
      .from("admin_platform_settings")
      .update({
        feature_flags_json: nextFlags,
        updated_by: ctx.userId,
        updated_at: nowIso,
      })
      .eq("singleton", true);
    if (error) throw new Problem(503, "Unable to update feature flag.");
    invalidatePlatformCaches();
    return { ok: true, featureFlags: nextFlags };
  }

  if (payload.action === "record_deployment") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: `deployment.${payload.status}`,
      targetType: "deployment",
      targetId: `${payload.version}@${payload.commitSha.slice(0, 7)}`,
      severity: payload.status === "rollback" ? "critical" : "warn",
      reason: payload.notes ?? null,
      requestId: ctx.requestId,
    });
    const { data, error } = await db
      .from("admin_deployments")
      .insert({
        version: payload.version,
        commit_sha: payload.commitSha,
        branch: payload.branch,
        environment: payload.environment,
        status: payload.status,
        notes: payload.notes ?? null,
        deployed_by: ctx.userId,
      })
      .select("*")
      .maybeSingle();
    if (error || !data) throw new Problem(503, "Unable to record deployment entry.");
    return { ok: true, deployment: data };
  }

  throw new Problem(400, "Invalid deployment action.");
});
