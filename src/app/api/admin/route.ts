import { getBloodRuntimeStatus } from "@/lib/blood/runtime";
import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { requireAdmin } from "@/server/admin/rbac";
import { checked, database } from "@/server/database";
import { logDiagnosticEvent } from "@/server/diagnostics";
import { body, Problem, route } from "@/server/security";
import { isWorkersAiAvailable } from "@/server/workers-ai";
import { z } from "zod";

export const dynamic = "force-dynamic";

export const GET = route(async (req) => {
  await requireAdmin(req, "overview:read");
  const db = database();
  const stats = checked(await db.rpc("forge_stats"));
  const users = await db.auth.admin.listUsers({ page: 1, perPage: 1 });
  if (users.error) throw new Problem(503, "Unable to count accounts.");
  const workersAiReady = await isWorkersAiAvailable();
  const ai = workersAiReady
    ? "Workers AI (AI) bound · connectivity unverified"
    : "Not configured";
  const runtime = getBloodRuntimeStatus();
  return {
    ...stats,
    registered: users.data.total,
    database: "Connected",
    ai,
    runtime: {
      engine: runtime.engine,
      abiVersion: runtime.abiVersion,
      enabled: runtime.enabled,
      circuitOpen: runtime.circuitOpen,
      calls: runtime.calls,
      fallbacks: runtime.fallbacks,
      fallbackReason: runtime.fallbackReason,
    },
  };
});

export const PUT = route(async (req) => {
  const ctx = await requireAdmin(req, "limits:write");
  const db = database();
  const limits = await body(
    req,
    z.strictObject({
      daily: z.int().min(1).max(500),
      concurrent: z.int().min(1).max(4),
    }),
  );
  await writeMandatoryAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "limits.update",
    targetType: "usage_limits",
    targetId: "singleton",
    severity: "warn",
    metadata: limits,
    requestId: ctx.requestId,
  });
  const updated = checked(
    await db
      .from("usage_limits")
      .update(limits)
      .eq("singleton", true)
      .select("singleton")
      .maybeSingle(),
  );
  if (!updated) throw new Problem(503, "Usage limits row is missing.");
  logDiagnosticEvent("info", {
    scope: "route",
    event: "admin_limits_updated",
    errorCode: `daily=${limits.daily},concurrent=${limits.concurrent}`,
    sessionId: ctx.userId,
  });
  return { ok: true };
});
