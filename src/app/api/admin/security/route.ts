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
    const envIds = (process.env.ORIVELO_ADMIN_IDS ?? process.env.FORGE_ADMIN_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) && id !== ctx.userId);
    const { data, error } = await db.rpc("admin_revoke_all_other_admins_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_reason: raw.reason,
      p_extra_user_ids: envIds,
    });
    if (error || !data || typeof data !== "object") {
      throw new Problem(503, "Unable to atomically revoke administrator sessions.");
    }
    const res = data as { revoked?: unknown; targeted?: unknown; sessionsRevoked?: unknown };
    return {
      ok: true,
      revoked: Number(res.revoked ?? 0),
      targeted: Number(res.targeted ?? 0),
      sessionsRevoked: Number(res.sessionsRevoked ?? 0),
    };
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

  const { data, error } = await db.rpc("admin_upsert_ip_rule_audited", {
    p_actor_id: ctx.userId,
    p_actor_role: ctx.role,
    p_request_id: ctx.requestId,
    p_ip_pattern: payload.ipPattern,
    p_action: payload.action,
    p_reason: payload.reason,
    p_expires_at: expiresAt,
  });
  if (error || !data || typeof data !== "object") {
    throw new Problem(503, "Unable to atomically save access restriction rule.");
  }

  invalidatePlatformCaches();

  return { ok: true, rule: (data as { rule?: unknown }).rule ?? null };
});

export const DELETE = route(async (req) => {
  const ctx = await requireAdmin(req, "security:write");
  const payload = await body(req, deleteRuleSchema, 1024);
  const db = database();

  const { data, error } = await db.rpc("admin_delete_ip_rule_audited", {
    p_actor_id: ctx.userId,
    p_actor_role: ctx.role,
    p_request_id: ctx.requestId,
    p_rule_id: payload.id,
  });
  if (error || !data) {
    if (error?.code === "P0002") {
      throw new Problem(404, "Access restriction rule not found.");
    }
    throw new Problem(503, "Unable to atomically delete access restriction rule.");
  }
  invalidatePlatformCaches();

  return { ok: true };
});
