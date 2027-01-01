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
    // Single-transaction atomic suspension + auth.sessions revocation + sessions_revoked_at + audit.
    const { data: rpcData, error: rpcErr } = await db.rpc("admin_mutate_user_control_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_target_user_id: payload.userId,
      p_action: "suspend",
      p_reason: payload.reason,
      p_patch: {},
    });
    if (rpcErr || !rpcData) {
      throw new Problem(503, "Unable to atomically suspend user and revoke sessions.");
    }
    // External Auth ban state tracking (cannot participate in PostgreSQL transaction).
    const banRes = await db.auth.admin
      .updateUserById(payload.userId, { ban_duration: "87600h" })
      .catch((err) => ({ error: err instanceof Error ? err : new Error("ban_failed") }));
    if (banRes.error) {
      await writeMandatoryAuditLog({
        actorId: ctx.userId,
        actorRole: ctx.role,
        action: "user.suspend_external_ban_failed",
        targetType: "user",
        targetId: payload.userId,
        severity: "critical",
        reason: "DB suspension and session revocation succeeded, but Auth ban sync failed.",
        metadata: { phase: "failed", externalOp: "auth.updateUserById.ban" },
        requestId: ctx.requestId,
      }).catch(() => {});
    }
    void captureSecurityEvent({
      eventType: "user_suspended",
      severity: "high",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Suspended user ${payload.userId.slice(0, 8)}… and revoked active sessions.`,
    });
    return { ok: true, externalBanSynced: !banRes.error };
  }

  if (payload.action === "restore") {
    const { data: rpcData, error: rpcErr } = await db.rpc("admin_mutate_user_control_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_target_user_id: payload.userId,
      p_action: "restore",
      p_reason: payload.reason,
      p_patch: {},
    });
    if (rpcErr || !rpcData) throw new Problem(503, "Unable to atomically restore user.");
    const unbanRes = await db.auth.admin
      .updateUserById(payload.userId, { ban_duration: "none" })
      .catch((err) => ({ error: err instanceof Error ? err : new Error("unban_failed") }));
    if (unbanRes.error) {
      await writeMandatoryAuditLog({
        actorId: ctx.userId,
        actorRole: ctx.role,
        action: "user.restore_external_unban_failed",
        targetType: "user",
        targetId: payload.userId,
        severity: "warn",
        reason: "DB restore succeeded, but Auth unban sync failed.",
        metadata: { phase: "failed", externalOp: "auth.updateUserById.unban" },
        requestId: ctx.requestId,
      }).catch(() => {});
    }
    return { ok: true, externalBanSynced: !unbanRes.error };
  }

  if (payload.action === "update_limits") {
    const { data: rpcData, error: rpcErr } = await db.rpc("admin_mutate_user_control_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_target_user_id: payload.userId,
      p_action: "update_limits",
      p_reason: null,
      p_patch: {
        dailyLimitOverride: payload.dailyLimitOverride,
        concurrentLimitOverride: payload.concurrentLimitOverride,
        monthlyBudgetInrOverride: payload.monthlyBudgetInrOverride,
        ...(payload.notes !== undefined ? { notes: payload.notes } : {}),
      },
    });
    if (rpcErr || !rpcData) throw new Problem(503, "Unable to atomically save per-user limits.");
    return { ok: true };
  }

  if (payload.action === "revoke_sessions") {
    // Officially supported DB-level session revocation (admin.signOut requires a JWT, not a user UUID).
    const { data: rpcData, error: rpcErr } = await db.rpc("admin_revoke_sessions_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_target_user_id: payload.userId,
      p_reason: payload.reason,
    });
    if (rpcErr || !rpcData) {
      throw new Problem(503, "Unable to atomically revoke user sessions.");
    }
    return {
      ok: true,
      sessionsRevoked: Number((rpcData as { sessionsRevoked?: unknown }).sessionsRevoked ?? 0),
    };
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
    // Single-transaction atomic role update + session revocation on downgrade/removal + audit.
    const { data: rpcData, error: rpcErr } = await db.rpc("admin_set_role_audited", {
      p_actor_id: ctx.userId,
      p_actor_role: ctx.role,
      p_request_id: ctx.requestId,
      p_target_user_id: payload.userId,
      p_new_role: payload.role,
      p_reason: payload.reason,
    });
    if (rpcErr || !rpcData) {
      throw new Problem(503, "Unable to atomically update administrator role.");
    }
    void captureSecurityEvent({
      eventType: "admin_role_change",
      severity: "high",
      sourceIp: ctx.ip,
      userId: ctx.userId,
      requestId: ctx.requestId,
      detail: `Changed role for ${payload.userId.slice(0, 8)}… to ${payload.role}.`,
    });
    return {
      ok: true,
      sessionsRevoked: Number((rpcData as { sessionsRevoked?: unknown }).sessionsRevoked ?? 0),
    };
  }

  throw new Problem(400, "Invalid user action.");
});
