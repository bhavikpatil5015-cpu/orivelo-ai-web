import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { invalidatePlatformCaches } from "@/server/admin/platform";
import { requireAdmin } from "@/server/admin/rbac";
import { captureSecurityEvent } from "@/server/admin/telemetry";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const policySchema = z.strictObject({
  targetType: z.enum(["mcp", "plugin"]),
  targetKey: z.string().trim().min(1).max(140),
  blocked: z.boolean(),
  reason: z.string().trim().min(3).max(400),
});

export const GET = route(async (req) => {
  await requireAdmin(req, "integrations:read");
  const db = database();

  // STRICT metadata-only projection: NEVER select encrypted_auth, encrypted_credential,
  // encrypted_oauth_tokens, or oauth_config_json (client secrets).
  const [mcpRes, pluginsRes, policiesRes, approvalsRes, toolErrorsRes] = await Promise.all([
    db
      .from("mcp_servers")
      .select(
        "id,user_id,name,url,transport,auth_type,default_permission,enabled,health_status,protocol_version,last_checked_at,last_error,oauth_expires_at,created_at,updated_at",
      )
      .order("updated_at", { ascending: false })
      .limit(100),
    db
      .from("user_plugins")
      .select(
        "id,user_id,visibility,enabled,usage_count,last_used_at,oauth_expires_at,created_at,updated_at",
      )
      .order("updated_at", { ascending: false })
      .limit(100),
    db.from("admin_integration_policies").select("*").order("updated_at", { ascending: false }),
    db
      .from("tool_approvals")
      .select("approval_id,user_id,task_id,tool_name,source,source_id,risk_level,status,execution_status,expires_at,decided_at,created_at")
      .order("created_at", { ascending: false })
      .limit(40),
    db
      .from("tool_audit_log")
      .select("id,user_id,tool_name,source,source_id,status,duration_ms,error_code,summary,verified,created_at")
      .neq("status", "ok")
      .order("created_at", { ascending: false })
      .limit(40),
  ]);

  const migrationPending = Boolean(
    policiesRes.error && isMissingRelationError(policiesRes.error),
  );

  return {
    migrationPending,
    mcpServers: !mcpRes.error && Array.isArray(mcpRes.data) ? mcpRes.data : [],
    plugins: !pluginsRes.error && Array.isArray(pluginsRes.data) ? pluginsRes.data : [],
    policies: !policiesRes.error && Array.isArray(policiesRes.data) ? policiesRes.data : [],
    approvals: !approvalsRes.error && Array.isArray(approvalsRes.data) ? approvalsRes.data : [],
    toolErrors: !toolErrorsRes.error && Array.isArray(toolErrorsRes.data) ? toolErrorsRes.data : [],
  };
});

export const PATCH = route(async (req) => {
  const ctx = await requireAdmin(req, "integrations:write");
  const payload = await body(req, policySchema, 2048);
  const db = database();
  const policyId = `${payload.targetType}:${payload.targetKey.toLowerCase()}`;

  await writeMandatoryAuditLog({
    actorId: ctx.userId,
    actorRole: ctx.role,
    action: payload.blocked ? "integration.blocked" : "integration.unblocked",
    targetType: payload.targetType,
    targetId: payload.targetKey,
    severity: payload.blocked ? "critical" : "warn",
    reason: payload.reason,
    requestId: ctx.requestId,
  });

  const { error } = await db.from("admin_integration_policies").upsert(
    {
      id: policyId,
      target_type: payload.targetType,
      target_key: payload.targetKey,
      blocked: payload.blocked,
      reason: payload.reason,
      blocked_by: ctx.userId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" },
  );
  if (error) throw new Problem(503, "Unable to update integration policy. Verify admin migration.");

  invalidatePlatformCaches();
  void captureSecurityEvent({
    eventType: payload.blocked ? "integration_disabled" : "integration_enabled",
    severity: payload.blocked ? "high" : "medium",
    sourceIp: ctx.ip,
    userId: ctx.userId,
    requestId: ctx.requestId,
    detail: `${payload.blocked ? "Blocked" : "Unblocked"} ${payload.targetType} integration "${payload.targetKey}".`,
  });

  return { ok: true, id: policyId };
});
