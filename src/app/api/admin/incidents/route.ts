import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { requireAdmin } from "@/server/admin/rbac";
import {
  analyzeIncidentRootCause,
  buildSanitizedIncidentExport,
  type IncidentCategory,
} from "@/server/admin/telemetry";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const patchIncidentSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("set_status"),
    id: z.uuid(),
    status: z.enum(["open", "investigating", "resolved", "reopened"]),
    resolutionNote: z.string().trim().max(1000).optional(),
  }),
  z.strictObject({
    action: z.literal("analyze"),
    id: z.uuid(),
  }),
]);

export const GET = route(async (req) => {
  await requireAdmin(req, "incidents:read");
  const url = new URL(req.url);
  const exportId = (url.searchParams.get("exportId") || "").trim();
  const db = database();

  if (exportId) {
    if (!/^[0-9a-f-]{36}$/i.test(exportId)) throw new Problem(400, "Invalid incident ID.");
    const { data, error } = await db
      .from("admin_incidents")
      .select("*")
      .eq("id", exportId)
      .maybeSingle();
    if (error || !data) throw new Problem(404, "Incident not found.");
    const sanitized = buildSanitizedIncidentExport(data as Record<string, unknown>);
    return new Response(JSON.stringify(sanitized, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="orivelo-incident-${exportId.slice(0, 8)}.json"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page") || "1") || 1));
  const perPage = Math.max(10, Math.min(100, Number(url.searchParams.get("perPage") || "25") || 25));
  const status = (url.searchParams.get("status") || "all").toLowerCase();
  const severity = (url.searchParams.get("severity") || "all").toLowerCase();
  const category = (url.searchParams.get("category") || "all").toLowerCase();
  const q = (url.searchParams.get("q") || "").trim();

  let query = db
    .from("admin_incidents")
    .select("*", { count: "exact" })
    .order("last_seen_at", { ascending: false })
    .range((page - 1) * perPage, page * perPage - 1);

  if (status !== "all") query = query.eq("status", status);
  if (severity !== "all") query = query.eq("severity", severity);
  if (category !== "all") query = query.eq("category", category);
  if (q) {
    const safeQ = q.replace(/[%_,()."'\\]/g, "");
    if (safeQ) {
      query = query.or(
        `title.ilike.%${safeQ}%,error_message.ilike.%${safeQ}%,component.ilike.%${safeQ}%,request_id.ilike.%${safeQ}%`,
      );
    }
  }

  const [incRes, auditFailuresRes] = await Promise.all([
    query,
    db
      .from("tool_audit_log")
      .select("call_id,tool_name,source,status,duration_ms,error_code,summary,task_id,created_at")
      .neq("status", "ok")
      .order("created_at", { ascending: false })
      .limit(15),
  ]);

  const migrationPending = Boolean(
    incRes.error && isMissingRelationError(incRes.error),
  );

  return {
    migrationPending,
    incidents: !incRes.error && Array.isArray(incRes.data) ? incRes.data : [],
    total: !incRes.error && typeof incRes.count === "number" ? incRes.count : 0,
    page,
    perPage,
    toolFailures: !auditFailuresRes.error && Array.isArray(auditFailuresRes.data)
      ? auditFailuresRes.data
      : [],
  };
});

export const PATCH = route(async (req) => {
  const ctx = await requireAdmin(req, "incidents:write");
  const payload = await body(req, patchIncidentSchema, 4096);
  const db = database();
  const nowIso = new Date().toISOString();

  if (payload.action === "set_status") {
    const update: Record<string, unknown> = {
      status: payload.status,
      updated_at: nowIso,
    };
    if (payload.resolutionNote !== undefined) {
      update.resolution_note = payload.resolutionNote;
    }
    if (payload.status === "resolved") {
      update.resolved_at = nowIso;
      update.resolved_by = ctx.userId;
    } else if (payload.status === "reopened" || payload.status === "open") {
      update.resolved_at = null;
      update.resolved_by = null;
    }
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: `incident.${payload.status}`,
      targetType: "incident",
      targetId: payload.id,
      severity: payload.status === "reopened" ? "warn" : "info",
      reason: payload.resolutionNote ?? null,
      requestId: ctx.requestId,
    });
    const { data, error } = await db
      .from("admin_incidents")
      .update(update)
      .eq("id", payload.id)
      .select("*")
      .maybeSingle();
    if (error || !data) throw new Problem(404, "Incident not found or unable to update.");
    return { ok: true, incident: data };
  }

  if (payload.action === "analyze") {
    const { data: existing, error: loadErr } = await db
      .from("admin_incidents")
      .select("id,category,error_code,error_message,component")
      .eq("id", payload.id)
      .maybeSingle();
    if (loadErr || !existing) throw new Problem(404, "Incident not found.");
    const r = existing as {
      category: IncidentCategory;
      error_code?: string | null;
      error_message: string;
      component?: string | null;
    };
    const rca = analyzeIncidentRootCause({
      category: r.category,
      errorCode: r.error_code,
      errorMessage: r.error_message,
      component: r.component,
    });
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "incident.analyze",
      targetType: "incident",
      targetId: payload.id,
      severity: "info",
      requestId: ctx.requestId,
    });
    const { data: updated, error: updErr } = await db
      .from("admin_incidents")
      .update({
        root_cause_analysis: rca.analysis,
        suggested_fix: rca.suggestedFix,
        updated_at: nowIso,
      })
      .eq("id", payload.id)
      .select("*")
      .maybeSingle();
    if (updErr || !updated) throw new Problem(503, "Unable to save root cause analysis.");
    return { ok: true, incident: updated };
  }

  throw new Problem(400, "Invalid incident action.");
});
