import { BUILD_META } from "@/lib/build-meta.generated";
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

  const { data, error } = await db.rpc("admin_update_deployment_audited", {
    p_actor_id: ctx.userId,
    p_actor_role: ctx.role,
    p_request_id: ctx.requestId,
    p_action: payload.action,
    p_patch: payload,
  });
  if (error || !data || typeof data !== "object") {
    throw new Problem(503, "Unable to atomically apply deployment operation.");
  }

  if (payload.action === "set_maintenance" || payload.action === "set_feature_flag") {
    invalidatePlatformCaches();
  }

  return data;
});
