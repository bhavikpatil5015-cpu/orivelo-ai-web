import { writeAuditLog } from "@/server/admin/audit";
import { invalidatePlatformCaches } from "@/server/admin/platform";
import { requireAdmin } from "@/server/admin/rbac";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const addRuleSchema = z.strictObject({
  ipPattern: z
    .string()
    .trim()
    .min(3)
    .max(80)
    .regex(/^[0-9a-fA-F.:/*]+$/, "Use a valid IP address or prefix ending with *."),
  action: z.enum(["block", "throttle"]),
  reason: z.string().trim().min(5).max(400),
  expiresHours: z.int().min(1).max(24 * 365).nullable().optional(),
});

const deleteRuleSchema = z.strictObject({
  id: z.uuid(),
});

export const GET = route(async (req) => {
  await requireAdmin(req, "security:read");
  const url = new URL(req.url);
  const severity = (url.searchParams.get("severity") || "all").toLowerCase();
  const eventType = (url.searchParams.get("eventType") || "all").trim();
  const db = database();

  let evQuery = db
    .from("admin_security_events")
    .select("*")
    .order("created_at", { ascending: false })
    .limit(100);
  if (severity !== "all") evQuery = evQuery.eq("severity", severity);
  if (eventType !== "all") evQuery = evQuery.eq("event_type", eventType);

  const [eventsRes, rulesRes, rateLimitRes, rolesRes] = await Promise.all([
    evQuery,
    db.from("admin_ip_restrictions").select("*").order("created_at", { ascending: false }),
    db
      .from("edge_rate_limits")
      .select("window_start,hits,expires_at")
      .gte("expires_at", new Date().toISOString())
      .order("hits", { ascending: false })
      .limit(20),
    db
      .from("admin_roles")
      .select("user_id,role,mfa_required,granted_at,updated_at")
      .order("updated_at", { ascending: false }),
  ]);

  const migrationPending = Boolean(
    eventsRes.error && isMissingRelationError(eventsRes.error),
  );

  const events = !eventsRes.error && Array.isArray(eventsRes.data) ? eventsRes.data : [];
  const countsByType: Record<string, number> = {};
  for (const e of events) {
    const t = String((e as { event_type?: unknown }).event_type ?? "other");
    countsByType[t] = (countsByType[t] ?? 0) + 1;
  }

  return {
    migrationPending,
    events,
    countsByType,
    ipRules: !rulesRes.error && Array.isArray(rulesRes.data) ? rulesRes.data : [],
    activeRateBuckets:
      !rateLimitRes.error && Array.isArray(rateLimitRes.data) ? rateLimitRes.data : [],
    privilegedAccounts: !rolesRes.error && Array.isArray(rolesRes.data) ? rolesRes.data : [],
    protections: {
      csrfSameOrigin: true,
      securityHeaders: true,
      rlsEnabled: true,
      distributedRateLimit: true,
      ssrfProtection: true,
      secretRedaction: true,
    },
  };
});

export const POST = route(async (req) => {
  const ctx = await requireAdmin(req, "security:write");
  const payload = await body(req, addRuleSchema, 2048);
  const db = database();
  const expiresAt = payload.expiresHours
    ? new Date(Date.now() + payload.expiresHours * 3600 * 1000).toISOString()
    : null;

  const { data, error } = await db
    .from("admin_ip_restrictions")
    .upsert(
      {
        ip_pattern: payload.ipPattern,
        action: payload.action,
        reason: payload.reason,
        expires_at: expiresAt,
        created_by: ctx.userId,
      },
      { onConflict: "ip_pattern" },
    )
    .select("*")
    .maybeSingle();
  if (error || !data) throw new Problem(503, "Unable to save access restriction rule.");

  invalidatePlatformCaches();

  await writeAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: `security.ip_${payload.action}`,
    targetType: "ip_restriction",
    targetId: payload.ipPattern,
    severity: "critical",
    reason: payload.reason,
    metadata: { expiresAt },
    requestId: ctx.requestId,
  });

  return { ok: true, rule: data };
});

export const DELETE = route(async (req) => {
  const ctx = await requireAdmin(req, "security:write");
  const payload = await body(req, deleteRuleSchema, 1024);
  const db = database();

  const { error } = await db.from("admin_ip_restrictions").delete().eq("id", payload.id);
  if (error) throw new Problem(503, "Unable to delete access restriction rule.");
  invalidatePlatformCaches();

  await writeAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "security.ip_rule_removed",
    targetType: "ip_restriction",
    targetId: payload.id,
    severity: "warn",
    requestId: ctx.requestId,
  });
  return { ok: true };
});
