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

  if (payload.action === "set_status") {
    const { data, error } = await db.rpc("admin_update_incident_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_incident_id: payload.id,
      p_action: "set_status",
      p_patch: {
        status: payload.status,
        ...(payload.resolutionNote !== undefined ? { resolutionNote: payload.resolutionNote } : {}),
      },
    });
    if (error || !data || typeof data !== "object") {
      if (error?.code === "P0002") throw new Problem(404, "Incident not found.");
      throw new Problem(503, "Unable to atomically update incident.");
    }
    return { ok: true, incident: (data as { incident?: unknown }).incident ?? null };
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
    const { data, error } = await db.rpc("admin_update_incident_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_incident_id: payload.id,
      p_action: "analyze",
      p_patch: {
        rootCauseAnalysis: rca.analysis,
        suggestedFix: rca.suggestedFix,
      },
    });
    if (error || !data || typeof data !== "object") {
      if (error?.code === "P0002") throw new Problem(404, "Incident not found.");
      throw new Problem(503, "Unable to atomically save root cause analysis.");
    }
    return { ok: true, incident: (data as { incident?: unknown }).incident ?? null };
  }

  throw new Problem(400, "Invalid incident action.");
});
