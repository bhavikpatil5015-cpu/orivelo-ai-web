import { ADMIN_ROLE_LABELS, ADMIN_ROLE_RANK, type AdminRole } from "@/lib/admin";
import { writeMandatoryAuditLog } from "@/server/admin/audit";
import { requireAdmin, resolveAdminRole } from "@/server/admin/rbac";
import { captureSecurityEvent } from "@/server/admin/telemetry";
import { database } from "@/server/database";
import { isMissingRelationError } from "@/server/persistence";
import { body, Problem, route } from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const patchUserSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("suspend"),
    userId: z.uuid(),
    reason: z.string().trim().min(5).max(400),
    confirm: z.literal("SUSPEND"),
  }),
  z.strictObject({
    action: z.literal("restore"),
    userId: z.uuid(),
    reason: z.string().trim().min(3).max(400),
  }),
  z.strictObject({
    action: z.literal("update_limits"),
    userId: z.uuid(),
    dailyLimitOverride: z.int().min(0).max(10000).nullable(),
    concurrentLimitOverride: z.int().min(1).max(16).nullable(),
    monthlyBudgetInrOverride: z.number().min(0).max(1_000_000).nullable(),
    notes: z.string().trim().max(500).nullable().optional(),
  }),
  z.strictObject({
    action: z.literal("revoke_sessions"),
    userId: z.uuid(),
    reason: z.string().trim().min(5).max(400),
    confirm: z.literal("REVOKE"),
  }),
  z.strictObject({
    action: z.literal("set_role"),
    userId: z.uuid(),
    role: z.enum(["super_admin", "admin", "developer", "support", "none"]),
    reason: z.string().trim().min(5).max(300),
    confirm: z.literal("CHANGE_ROLE"),
  }),
]);

export const GET = route(async (req) => {
  await requireAdmin(req, "users:read");
  const url = new URL(req.url);
  const page = Math.max(1, Math.min(200, Number(url.searchParams.get("page") || "1") || 1));
  const perPage = Math.max(10, Math.min(100, Number(url.searchParams.get("perPage") || "25") || 25));
  const q = (url.searchParams.get("q") || "").trim().toLowerCase();
  const statusFilter = (url.searchParams.get("status") || "all").toLowerCase();
  const roleFilter = (url.searchParams.get("role") || "all").toLowerCase();
  const inspectId = (url.searchParams.get("inspect") || "").trim();

  const db = database();

  // Privacy-preserving support diagnostic view (counts/status/timestamps only; NEVER message content).
  if (inspectId) {
    if (!/^[0-9a-f-]{36}$/i.test(inspectId)) {
      throw new Problem(400, "Invalid user ID.");
    }
    const [
      authUserRes,
      profileRes,
      controlRes,
      roleRes,
      tasksRes,
      usageRes,
      mcpRes,
      pluginRes,
    ] = await Promise.all([
      db.auth.admin.getUserById(inspectId),
      db.from("profiles").select("name,revision,active_at").eq("user_id", inspectId).maybeSingle(),
      db.from("admin_user_controls").select("*").eq("user_id", inspectId).maybeSingle(),
      db.from("admin_roles").select("role,mfa_required,granted_at,notes").eq("user_id", inspectId).maybeSingle(),
      db
        .from("agent_tasks")
        .select("id,kind,status,created_at,finished_at")
        .eq("user_id", inspectId)
        .order("created_at", { ascending: false })
        .limit(20),
      db
        .from("usage_records")
        .select("input_tokens,output_tokens,provider,model_id,created_at")
        .eq("user_id", inspectId)
        .order("created_at", { ascending: false })
        .limit(100),
      db
        .from("mcp_servers")
        .select("id,name,enabled,health_status,last_checked_at")
        .eq("user_id", inspectId),
      db
        .from("user_plugins")
        .select("id,enabled,visibility,usage_count,last_used_at")
        .eq("user_id", inspectId),
    ]);

    if (authUserRes.error || !authUserRes.data.user) {
      throw new Problem(404, "User account not found.");
    }
    const u = authUserRes.data.user;
    const usageRows = !usageRes.error && Array.isArray(usageRes.data) ? usageRes.data : [];
    const totalInputTokens = usageRows.reduce((s, r) => s + Number(r.input_tokens ?? 0), 0);
    const totalOutputTokens = usageRows.reduce((s, r) => s + Number(r.output_tokens ?? 0), 0);

    return {
      user: {
        id: u.id,
        email: u.email ?? "",
        name:
          (profileRes.data as { name?: string } | null)?.name ||
          String(u.user_metadata?.full_name ?? u.user_metadata?.display_name ?? ""),
        provider: String(u.app_metadata?.provider ?? "email"),
        emailVerified: Boolean(u.email_confirmed_at),
        createdAt: u.created_at,
        lastSignInAt: u.last_sign_in_at ?? null,
        activeAt: (profileRes.data as { active_at?: string } | null)?.active_at ?? null,
        revision: (profileRes.data as { revision?: number } | null)?.revision ?? 0,
        role: !roleRes.error && roleRes.data ? (roleRes.data as { role: AdminRole }).role : null,
        control: !controlRes.error ? controlRes.data : null,
      },
      diagnostics: {
        recentTasks: !tasksRes.error && Array.isArray(tasksRes.data) ? tasksRes.data : [],
        usageSampleCount: usageRows.length,
        totalInputTokens,
        totalOutputTokens,
        mcpServers: !mcpRes.error && Array.isArray(mcpRes.data) ? mcpRes.data : [],
        plugins: !pluginRes.error && Array.isArray(pluginRes.data) ? pluginRes.data : [],
        privacyNotice:
          "Support diagnostics show metadata, statuses, and counts only. Private prompts, messages, files, and credentials are never exposed.",
      },
    };
  }

  const listRes = await db.auth.admin.listUsers({ page, perPage });
  if (listRes.error) throw new Problem(503, "Unable to list accounts.");

  const userList = listRes.data.users ?? [];
  const ids = userList.map((u) => u.id);

  const [profilesRes, controlsRes, rolesRes, usageStatsRes] = await Promise.all([
    ids.length
      ? db.from("profiles").select("user_id,name,active_at,revision").in("user_id", ids)
      : Promise.resolve({ data: [], error: null }),
    ids.length
      ? db.from("admin_user_controls").select("*").in("user_id", ids)
      : Promise.resolve({ data: [], error: null }),
    ids.length
      ? db.from("admin_roles").select("user_id,role,mfa_required").in("user_id", ids)
      : Promise.resolve({ data: [], error: null }),
    ids.length
      ? db.from("agent_tasks").select("user_id,status").in("user_id", ids).limit(5000)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const migrationPending = Boolean(
    (controlsRes.error && isMissingRelationError(controlsRes.error)) ||
      (rolesRes.error && isMissingRelationError(rolesRes.error)),
  );

  const profileMap = new Map<string, { name?: string; active_at?: string; revision?: number }>();
  for (const p of !profilesRes.error && Array.isArray(profilesRes.data) ? profilesRes.data : []) {
    const r = p as { user_id: string; name?: string; active_at?: string; revision?: number };
    profileMap.set(r.user_id, r);
  }
  const controlMap = new Map<string, Record<string, unknown>>();
  for (const c of !controlsRes.error && Array.isArray(controlsRes.data) ? controlsRes.data : []) {
    const r = c as Record<string, unknown>;
    controlMap.set(String(r.user_id), r);
  }
  const roleMap = new Map<string, AdminRole>();
  for (const r of !rolesRes.error && Array.isArray(rolesRes.data) ? rolesRes.data : []) {
    const row = r as { user_id: string; role: AdminRole };
    roleMap.set(row.user_id, row.role);
  }
  const taskCounts = new Map<string, { total: number; failed: number }>();
  for (const t of !usageStatsRes.error && Array.isArray(usageStatsRes.data) ? usageStatsRes.data : []) {
    const row = t as { user_id: string; status: string };
    const prev = taskCounts.get(row.user_id) ?? { total: 0, failed: 0 };
    prev.total += 1;
    if (row.status === "failed") prev.failed += 1;
    taskCounts.set(row.user_id, prev);
  }

  const users = userList
    .map((u) => {
      const profile = profileMap.get(u.id);
      const ctrl = controlMap.get(u.id);
      const role = roleMap.get(u.id) ?? null;
      const counts = taskCounts.get(u.id) ?? { total: 0, failed: 0 };
      const suspended = Boolean(ctrl?.suspended);
      return {
        id: u.id,
        email: u.email ?? "",
        name:
          profile?.name ||
          String(u.user_metadata?.full_name ?? u.user_metadata?.display_name ?? "") ||
          "Member",
        provider: String(u.app_metadata?.provider ?? "email"),
        emailVerified: Boolean(u.email_confirmed_at),
        suspended,
        suspendedReason: typeof ctrl?.suspended_reason === "string" ? ctrl.suspended_reason : null,
        dailyLimitOverride:
          typeof ctrl?.daily_limit_override === "number" ? ctrl.daily_limit_override : null,
        concurrentLimitOverride:
          typeof ctrl?.concurrent_limit_override === "number"
            ? ctrl.concurrent_limit_override
            : null,
        monthlyBudgetInrOverride:
          ctrl?.monthly_budget_inr_override != null
            ? Number(ctrl.monthly_budget_inr_override)
            : null,
        role,
        roleLabel: role ? ADMIN_ROLE_LABELS[role] : "User",
        tasksTotal: counts.total,
        tasksFailed: counts.failed,
        activeAt: profile?.active_at ?? null,
        lastSignInAt: u.last_sign_in_at ?? null,
        createdAt: u.created_at,
      };
    })
    .filter((u) => {
      if (q && !u.email.toLowerCase().includes(q) && !u.name.toLowerCase().includes(q) && !u.id.toLowerCase().includes(q)) {
        return false;
      }
      if (statusFilter === "suspended" && !u.suspended) return false;
      if (statusFilter === "active" && u.suspended) return false;
      if (statusFilter === "unverified" && u.emailVerified) return false;
      if (roleFilter === "admin" && !u.role) return false;
      if (roleFilter !== "all" && roleFilter !== "admin" && u.role !== roleFilter) return false;
      return true;
    });

  return {
    users,
    total: listRes.data.total,
    page,
    perPage,
    migrationPending,
  };
});

export const PATCH = route(async (req) => {
  const payload = await body(req, patchUserSchema, 4096);
  const requiredPerm =
    payload.action === "set_role"
      ? "roles:manage"
      : payload.action === "suspend" || payload.action === "restore" || payload.action === "revoke_sessions"
        ? "users:suspend"
        : "users:write";
  const requiresFreshAuth =
    payload.action === "set_role" ||
    payload.action === "suspend" ||
    payload.action === "revoke_sessions";
  const ctx = await requireAdmin(req, requiredPerm, {
    requireRecentAuth: requiresFreshAuth,
    maxAuthAgeSeconds: 900,
  });
  const db = database();
  const nowIso = new Date().toISOString();

  // Enforce strict role hierarchy & Super Admin protection against horizontal/vertical tampering.
  const targetResolved = await resolveAdminRole(payload.userId);
  if (targetResolved) {
    const isEnvSuperAdmin =
      targetResolved.source === "env" || targetResolved.source === "env+database";
    if (isEnvSuperAdmin && payload.userId !== ctx.userId) {
      throw new Problem(403, "Bootstrap Super Admin accounts cannot be modified via the console.", {
        code: "super_admin_protected",
      });
    }
    if (ADMIN_ROLE_RANK[targetResolved.role] > ADMIN_ROLE_RANK[ctx.role]) {
      throw new Problem(403, "Cannot modify an account with a higher privilege level.", {
        code: "privilege_escalation_blocked",
      });
    }
    if (
      targetResolved.role === ctx.role &&
      ctx.role !== "super_admin" &&
      payload.userId !== ctx.userId
    ) {
      throw new Problem(403, "Cannot modify a peer administrator account.", {
        code: "privilege_escalation_blocked",
      });
    }
  }

  if (payload.action === "suspend") {
    if (payload.userId === ctx.userId) {
      throw new Problem(400, "You cannot suspend your own administrator account.");
    }
    // Fail-closed mandatory audit before mutating account state.
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "user.suspend",
      targetType: "user",
      targetId: payload.userId,
      severity: "critical",
      reason: payload.reason,
      requestId: ctx.requestId,
    });
    const { error } = await db.from("admin_user_controls").upsert(
      {
        user_id: payload.userId,
        suspended: true,
        suspended_reason: payload.reason,
        suspended_at: nowIso,
        suspended_by: ctx.userId,
        updated_at: nowIso,
      },
      { onConflict: "user_id" },
    );
    if (error) throw new Problem(503, "Unable to suspend user. Verify admin migration.");
    await db.auth.admin.updateUserById(payload.userId, { ban_duration: "87600h" }).catch(() => {});
    const revoked = await db.rpc("admin_revoke_app_sessions_audited", { p_actor_id: ctx.userId, p_actor_role: ctx.role, p_user_ids: [payload.userId], p_reason: payload.reason, p_request_id: ctx.requestId });
    if (revoked.error) throw new Problem(503, "Account suspended; application session revocation could not be confirmed.");
    void captureSecurityEvent({
      eventType: "user_suspended",
      severity: "high",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Suspended user ${payload.userId.slice(0, 8)}…`,
    });
    return { ok: true };
  }

  if (payload.action === "restore") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "user.restore",
      targetType: "user",
      targetId: payload.userId,
      severity: "warn",
      reason: payload.reason,
      requestId: ctx.requestId,
    });
    const { error } = await db.from("admin_user_controls").upsert(
      {
        user_id: payload.userId,
        suspended: false,
        suspended_reason: null,
        suspended_at: null,
        suspended_by: null,
        updated_at: nowIso,
      },
      { onConflict: "user_id" },
    );
    if (error) throw new Problem(503, "Unable to restore user.");
    await db.auth.admin.updateUserById(payload.userId, { ban_duration: "none" }).catch(() => {});
    return { ok: true };
  }

  if (payload.action === "update_limits") {
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "user.limits_updated",
      targetType: "user",
      targetId: payload.userId,
      severity: "warn",
      metadata: {
        dailyLimitOverride: payload.dailyLimitOverride,
        concurrentLimitOverride: payload.concurrentLimitOverride,
        monthlyBudgetInrOverride: payload.monthlyBudgetInrOverride,
      },
      requestId: ctx.requestId,
    });
    const { error } = await db.from("admin_user_controls").upsert(
      {
        user_id: payload.userId,
        daily_limit_override: payload.dailyLimitOverride,
        concurrent_limit_override: payload.concurrentLimitOverride,
        monthly_budget_inr_override: payload.monthlyBudgetInrOverride,
        ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
        updated_at: nowIso,
      },
      { onConflict: "user_id" },
    );
    if (error) throw new Problem(503, "Unable to save per-user limits.");
    return { ok: true };
  }

  if (payload.action === "revoke_sessions") {
    const revoked = await db.rpc("admin_revoke_app_sessions_audited", {
      p_actor_id: ctx.userId, p_actor_role: ctx.role,
      p_user_ids: [payload.userId], p_reason: payload.reason, p_request_id: ctx.requestId,
    });
    if (revoked.error || revoked.data !== 1) throw new Problem(503, "Unable to revoke application sessions.");
    return { ok: true };
  }

  if (payload.action === "set_role") {
    if (payload.userId === ctx.userId && payload.role !== "super_admin") {
      throw new Problem(400, "You cannot demote your own Super Admin account.");
    }
    if (payload.role === "super_admin" && ctx.role !== "super_admin") {
      throw new Problem(403, "Only a Super Admin can grant the Super Admin role.", {
        code: "privilege_escalation_blocked",
      });
    }
    await writeMandatoryAuditLog({
      actorId: ctx.userId,
      actorRole: ctx.role,
      action: "rbac.role_changed",
      targetType: "user",
      targetId: payload.userId,
      severity: "critical",
      reason: payload.reason,
      metadata: {
        previousRole: targetResolved?.role ?? "none",
        newRole: payload.role,
      },
      requestId: ctx.requestId,
    });
    if (payload.role === "none") {
      const { error } = await db.from("admin_roles").delete().eq("user_id", payload.userId);
      if (error) throw new Problem(503, "Unable to remove admin role.");
    } else {
      const { error } = await db.from("admin_roles").upsert(
        {
          user_id: payload.userId,
          role: payload.role,
          granted_by: ctx.userId,
          mfa_required: payload.role === "super_admin" || payload.role === "admin",
          notes: payload.reason,
          updated_at: nowIso,
        },
        { onConflict: "user_id" },
      );
      if (error) throw new Problem(503, "Unable to update admin role.");
    }
    // Revoke target's active sessions on role demotion or removal so old tokens lose access immediately.
    const downgraded =
      payload.role === "none" ||
      (targetResolved && ADMIN_ROLE_RANK[payload.role] < ADMIN_ROLE_RANK[targetResolved.role]);
    if (downgraded) {
      const revoked = await db.rpc("admin_revoke_app_sessions_audited", { p_actor_id: ctx.userId, p_actor_role: ctx.role, p_user_ids: [payload.userId], p_reason: payload.reason, p_request_id: ctx.requestId });
      if (revoked.error) throw new Problem(503, "Role changed; application session revocation could not be confirmed.");
    }
    void captureSecurityEvent({
      eventType: "admin_role_change",
      severity: "high",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Changed role for ${payload.userId.slice(0, 8)}… to ${payload.role}.`,
    });
    return { ok: true };
  }

  throw new Problem(400, "Invalid user action.");
});
