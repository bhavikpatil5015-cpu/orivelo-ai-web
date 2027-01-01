import { writeMandatoryAuditLog } from "@/server/admin/audit";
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

const emergencyRevokeSchema = z.strictObject({
  action: z.literal("revoke_admin_sessions"),
  reason: z.string().trim().min(5).max(400),
  confirm: z.literal("REVOKE_ADMINS"),
});

function isSafeIpPattern(pattern: string): boolean {
  const clean = pattern.trim();
  if (clean === "*" || clean.startsWith("*")) return false;
  if (clean.endsWith("*")) {
    const prefix = clean.slice(0, -1);
    return prefix.length >= 4 && !prefix.includes("*") && /\d/.test(prefix);
  }
  const cidr = clean.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\/(\d{1,2})$/);
  if (cidr) {
    const bits = Number(cidr[2]);
    return bits >= 8 && bits <= 32;
  }
  return /^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]{3,45}$/.test(clean);
}

export const POST = route(async (req) => {
  const raw = await body(req, z.union([emergencyRevokeSchema, addRuleSchema]), 2048);
  const db = database();

  if ("action" in raw && raw.action === "revoke_admin_sessions") {
    const ctx = await requireAdmin(req, "roles:manage", {
      requireRecentAuth: true,
      maxAuthAgeSeconds: 900,
    });
    const { data: roleRows, error: roleErr } = await db
      .from("admin_roles")
      .select("user_id,role");
    if (roleErr) throw new Problem(503, "Unable to list privileged accounts.");
    const targets = (Array.isArray(roleRows) ? roleRows : [])
      .map((r) => String((r as { user_id?: unknown }).user_id ?? ""))
      .filter((uid) => uid && uid !== ctx.userId);
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "security.emergency_admin_session_revoke",
      targetType: "admin_sessions",
      targetId: "all_other_admins",
      severity: "critical",
      reason: raw.reason,
      metadata: { targetCount: targets.length },
      requestId: ctx.requestId,
    });
    let revoked = 0;
    for (const uid of targets) {
      const { error } = await db.auth.admin.signOut(uid, "global");
      if (!error) revoked += 1;
    }
    return { ok: true, revoked, targeted: targets.length };
  }

  const payload = raw as z.infer<typeof addRuleSchema>;
  const ctx = await requireAdmin(req, "security:write");
  if (!isSafeIpPattern(payload.ipPattern)) {
    throw new Problem(
      400,
      "Invalid IP pattern. Use an exact IPv4/IPv6 address, CIDR /8–/32, or a prefix of at least 4 characters ending with *.",
    );
  }
  const expiresAt = payload.expiresHours
    ? new Date(Date.now() + payload.expiresHours * 3600 * 1000).toISOString()
    : null;

  await writeMandatoryAuditLog({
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

  return { ok: true, rule: data };
});

export const DELETE = route(async (req) => {
  const ctx = await requireAdmin(req, "security:write");
  const payload = await body(req, deleteRuleSchema, 1024);
  const db = database();

  await writeMandatoryAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: "security.ip_rule_removed",
    targetType: "ip_restriction",
    targetId: payload.id,
    severity: "warn",
    requestId: ctx.requestId,
  });

  const { error } = await db.from("admin_ip_restrictions").delete().eq("id", payload.id);
  if (error) throw new Problem(503, "Unable to delete access restriction rule.");
  invalidatePlatformCaches();

  return { ok: true };
});
