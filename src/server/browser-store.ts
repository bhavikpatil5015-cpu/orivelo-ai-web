/**
 * Orivelo AI — Phase 6.1.1 Persistent Browser State Store
 *
 * Persists browser sessions, tasks, checkpoints, atomic leases, single-use
 * approval consumption, and daily usage in Supabase (`service_role` only).
 * Falls back cleanly to isolate memory ONLY when Supabase is unconfigured
 * (unit tests / local dev) or the browser migration is not yet applied
 * (negative-cached so requests never stall), while strictly preserving
 * per-user ownership validation and replay protection in both modes.
 */

import type {
  BrowserAction,
  BrowserCheckpoint,
  BrowserIntervention,
  BrowserPendingApproval,
  BrowserSourceEvidence,
  BrowserTabInfo,
  BrowserTaskStatus,
} from "../lib/browser.ts";
import { redactSensitiveUrl } from "./browser-security.ts";
import { Problem } from "./security.ts";

export interface PersistedBrowserSession {
  sessionId: string;
  userId: string;
  cfSessionId?: string;
  status: "active" | "paused" | "closed" | "expired";
  activeTabId: string;
  tabs: BrowserTabInfo[];
  totalActions: number;
  keepAliveMs: number;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  expiresAt: string;
  lastUsedAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface PersistedBrowserTask {
  taskId: string;
  userId: string;
  conversationId: string;
  sessionId?: string;
  cfSessionId?: string;
  goal: string;
  plan: string[];
  status: BrowserTaskStatus;
  step: number;
  maxSteps: number;
  currentUrl?: string;
  currentTitle?: string;
  checkpoints: BrowserCheckpoint[];
  evidence: BrowserSourceEvidence[];
  seenSignatures: string[];
  pendingApproval?: BrowserPendingApproval;
  consumedApprovalIds: string[];
  intervention?: BrowserIntervention;
  summary?: string;
  pauseRequested: boolean;
  cancelRequested: boolean;
  idempotencyKey?: string;
  leaseOwner?: string;
  leaseExpiresAt?: string;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
}

export type PersistenceBackend = "supabase" | "memory-fallback";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MEM_SESSIONS = new Map<string, PersistedBrowserSession>();
const MEM_TASKS = new Map<string, PersistedBrowserTask>();
const MEM_USAGE = new Map<string, { usedMs: number; sessionCount: number }>();

const MISSING_TABLE_COOLDOWN_MS = 5 * 60_000;
let supabaseUnavailableUntil = 0;

// Test-only hook for simulating Supabase DB errors to prove fail-closed behavior.
let dbOverrideForTests:
  | {
      rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
      from?: (table: string) => unknown;
    }
  | null = null;

export function setBrowserStoreDbOverrideForTests(override: typeof dbOverrideForTests) {
  dbOverrideForTests = override;
}

export function resetBrowserStoreForTests() {
  MEM_SESSIONS.clear();
  MEM_TASKS.clear();
  MEM_USAGE.clear();
  supabaseUnavailableUntil = 0;
  dbOverrideForTests = null;
}

function isMissingSchemaError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : "";
  return (
    code === "42P01" ||
    code === "PGRST205" ||
    code === "PGRST202" ||
    code === "42883" ||
    /does not exist|could not find the (?:table|function)/i.test(msg)
  );
}

function canUseSupabase(userId?: string): boolean {
  if (dbOverrideForTests) return true;
  if (Date.now() < supabaseUnavailableUntil) return false;
  if (!process.env.SUPABASE_SECRET_KEY) return false;
  if (userId && !UUID_RE.test(userId)) return false;
  return true;
}

async function getDb() {
  if (dbOverrideForTests) return dbOverrideForTests as unknown as Awaited<ReturnType<(typeof import("./database.ts"))["database"]>>;
  const { database } = await import("./database.ts");
  return database();
}

function markSchemaMissingIfNeeded(err: unknown): boolean {
  if (isMissingSchemaError(err)) {
    supabaseUnavailableUntil = Date.now() + MISSING_TABLE_COOLDOWN_MS;
    return true;
  }
  return false;
}

export function getBrowserPersistenceMode(userId?: string): PersistenceBackend {
  return canUseSupabase(userId) ? "supabase" : "memory-fallback";
}

function mapSessionRow(r: Record<string, unknown>): PersistedBrowserSession {
  return {
    sessionId: String(r.session_id),
    userId: String(r.user_id),
    cfSessionId: typeof r.cf_session_id === "string" ? r.cf_session_id : undefined,
    status: (r.status as PersistedBrowserSession["status"]) ?? "active",
    activeTabId: typeof r.active_tab_id === "string" ? r.active_tab_id : "t1",
    tabs: Array.isArray(r.tabs) ? (r.tabs as BrowserTabInfo[]) : [],
    totalActions: typeof r.total_actions === "number" ? r.total_actions : 0,
    keepAliveMs: typeof r.keep_alive_ms === "number" ? r.keep_alive_ms : 120_000,
    leaseOwner: typeof r.lease_owner === "string" ? r.lease_owner : undefined,
    leaseExpiresAt:
      typeof r.lease_expires_at === "string" ? r.lease_expires_at : undefined,
    expiresAt: String(r.expires_at ?? new Date().toISOString()),
    lastUsedAt: String(r.last_used_at ?? new Date().toISOString()),
    createdAt: String(r.created_at ?? new Date().toISOString()),
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  };
}

function mapTaskRow(r: Record<string, unknown>): PersistedBrowserTask {
  return {
    taskId: String(r.task_id),
    userId: String(r.user_id),
    conversationId: String(r.conversation_id),
    sessionId: typeof r.session_id === "string" ? r.session_id : undefined,
    cfSessionId: typeof r.cf_session_id === "string" ? r.cf_session_id : undefined,
    goal: String(r.goal),
    plan: Array.isArray(r.plan) ? (r.plan as string[]) : [],
    status: (r.status as BrowserTaskStatus) ?? "paused",
    step: typeof r.step === "number" ? r.step : 0,
    maxSteps: typeof r.max_steps === "number" ? r.max_steps : 6,
    currentUrl: typeof r.current_url === "string" ? r.current_url : undefined,
    currentTitle: typeof r.current_title === "string" ? r.current_title : undefined,
    checkpoints: Array.isArray(r.checkpoints)
      ? (r.checkpoints as BrowserCheckpoint[])
      : [],
    evidence: Array.isArray(r.evidence)
      ? (r.evidence as BrowserSourceEvidence[])
      : [],
    seenSignatures: Array.isArray(r.seen_signatures)
      ? (r.seen_signatures as string[])
      : [],
    pendingApproval:
      r.pending_approval && typeof r.pending_approval === "object"
        ? (r.pending_approval as BrowserPendingApproval)
        : undefined,
    consumedApprovalIds: Array.isArray(r.consumed_approval_ids)
      ? (r.consumed_approval_ids as string[])
      : [],
    intervention:
      r.intervention && typeof r.intervention === "object"
        ? (r.intervention as BrowserIntervention)
        : undefined,
    summary: typeof r.summary === "string" ? r.summary : undefined,
    pauseRequested: Boolean(r.pause_requested),
    cancelRequested: Boolean(r.cancel_requested),
    idempotencyKey:
      typeof r.idempotency_key === "string" ? r.idempotency_key : undefined,
    leaseOwner: typeof r.lease_owner === "string" ? r.lease_owner : undefined,
    leaseExpiresAt:
      typeof r.lease_expires_at === "string" ? r.lease_expires_at : undefined,
    durationMs: typeof r.duration_ms === "number" ? r.duration_ms : 0,
    createdAt: String(r.created_at ?? new Date().toISOString()),
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  };
}

export async function saveBrowserSession(
  record: PersistedBrowserSession,
): Promise<void> {
  MEM_SESSIONS.set(record.sessionId, record);
  if (!canUseSupabase(record.userId)) return;
  try {
    const db = await getDb();
    const { error } = await db.from("browser_sessions").upsert(
      {
        session_id: record.sessionId,
        user_id: record.userId,
        cf_session_id: record.cfSessionId ?? null,
        status: record.status,
        active_tab_id: record.activeTabId,
        tabs: record.tabs.slice(0, 4).map((t) => ({
          tabId: t.tabId,
          url: t.url.slice(0, 400),
          title: t.title.slice(0, 140),
          active: t.active,
        })),
        total_actions: record.totalActions,
        keep_alive_ms: record.keepAliveMs,
        lease_owner: record.leaseOwner ?? null,
        lease_expires_at: record.leaseExpiresAt ?? null,
        expires_at: record.expiresAt,
        last_used_at: record.lastUsedAt,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "session_id" },
    );
    if (error) markSchemaMissingIfNeeded(error);
  } catch (err) {
    markSchemaMissingIfNeeded(err);
  }
}

export async function loadBrowserSession(
  userId: string,
  sessionId: string,
): Promise<PersistedBrowserSession | null> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("browser_sessions")
        .select("*")
        .eq("session_id", sessionId)
        .maybeSingle();
      if (error) {
        markSchemaMissingIfNeeded(error);
      } else if (data) {
        const mapped = mapSessionRow(data as Record<string, unknown>);
        if (mapped.userId !== userId) {
          throw new Problem(403, "Access denied to another user's browser session.");
        }
        MEM_SESSIONS.set(mapped.sessionId, mapped);
        return mapped;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      markSchemaMissingIfNeeded(err);
    }
  }
  const mem = MEM_SESSIONS.get(sessionId) ?? null;
  if (mem && mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser session.");
  }
  return mem;
}

export async function saveBrowserTask(
  record: PersistedBrowserTask,
): Promise<{
  saved: boolean;
  cancelRequested: boolean;
  pauseRequested: boolean;
  effectiveStatus: BrowserTaskStatus;
}> {
  const sanitizedUrl = record.currentUrl
    ? redactSensitiveUrl(record.currentUrl).slice(0, 500)
    : undefined;
  const sanitizedCheckpoints = record.checkpoints.slice(-20).map((c) => ({
    ...c,
    url: redactSensitiveUrl(c.url).slice(0, 500),
  }));
  const sanitizedEvidence = record.evidence.slice(0, 8).map((e) => ({
    ...e,
    url: redactSensitiveUrl(e.url).slice(0, 500),
    title: e.title.slice(0, 140),
    excerpt: e.excerpt.slice(0, 1400),
  }));

  // Safe local merge: never let a stale writer overwrite cancel/consumed approvals.
  const prev = MEM_TASKS.get(record.taskId);
  if (prev && prev.userId !== record.userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  const mergedConsumed = [
    ...new Set([
      ...(prev?.consumedApprovalIds ?? []),
      ...record.consumedApprovalIds,
    ]),
  ].slice(-24);
  const effectiveCancel = Boolean(prev?.cancelRequested || record.cancelRequested);
  const effectivePause = Boolean(
    record.pauseRequested ||
      (prev?.pauseRequested && record.status === "running" && record.step <= prev.step),
  );
  const effectiveStatus: BrowserTaskStatus = effectiveCancel
    ? "cancelled"
    : effectivePause && record.status === "running"
      ? "paused"
      : record.status;
  const safePending =
    effectiveCancel ||
    (record.pendingApproval && mergedConsumed.includes(record.pendingApproval.id))
      ? undefined
      : record.pendingApproval;

  const mergedLocal: PersistedBrowserTask = {
    ...record,
    currentUrl: sanitizedUrl,
    checkpoints: sanitizedCheckpoints,
    evidence: sanitizedEvidence,
    consumedApprovalIds: mergedConsumed,
    pendingApproval: safePending,
    cancelRequested: effectiveCancel,
    pauseRequested: effectivePause,
    status: effectiveStatus,
  };
  MEM_TASKS.set(record.taskId, mergedLocal);

  if (!canUseSupabase(record.userId)) {
    return {
      saved: true,
      cancelRequested: effectiveCancel,
      pauseRequested: effectivePause,
      effectiveStatus,
    };
  }
  try {
    const db = await getDb();
    const { data, error } = await db.rpc("browser_save_checkpoint_safe", {
      p_task_id: mergedLocal.taskId,
      p_user_id: mergedLocal.userId,
      p_conversation_id: mergedLocal.conversationId,
      p_session_id: mergedLocal.sessionId ?? null,
      p_cf_session_id: mergedLocal.cfSessionId ?? null,
      p_goal: mergedLocal.goal.slice(0, 2000),
      p_plan: mergedLocal.plan.slice(0, 8),
      p_status: mergedLocal.status,
      p_step: mergedLocal.step,
      p_max_steps: mergedLocal.maxSteps,
      p_current_url: mergedLocal.currentUrl ?? null,
      p_current_title: mergedLocal.currentTitle?.slice(0, 240) ?? null,
      p_checkpoints: mergedLocal.checkpoints,
      p_evidence: mergedLocal.evidence,
      p_seen_signatures: mergedLocal.seenSignatures.slice(-40),
      p_pending_approval: mergedLocal.pendingApproval ?? null,
      p_consumed_approval_ids: mergedLocal.consumedApprovalIds,
      p_intervention: mergedLocal.intervention ?? null,
      p_summary: mergedLocal.summary?.slice(0, 2000) ?? null,
      p_pause_requested: mergedLocal.pauseRequested,
      p_cancel_requested: mergedLocal.cancelRequested,
      p_idempotency_key: mergedLocal.idempotencyKey ?? null,
      p_duration_ms: Math.max(0, Math.round(mergedLocal.durationMs)),
      p_lease_owner: mergedLocal.leaseOwner ?? null,
    });
    if (error) {
      if (/browser_task_forbidden/i.test(error.message ?? "")) {
        throw new Problem(403, "Access denied to another user's browser task.");
      }
      if (!markSchemaMissingIfNeeded(error)) {
        return {
          saved: false,
          cancelRequested: effectiveCancel,
          pauseRequested: effectivePause,
          effectiveStatus,
        };
      }
    } else if (Array.isArray(data) && data[0]) {
      const row = data[0] as {
        saved?: boolean;
        effective_status?: BrowserTaskStatus;
        cancel_requested?: boolean;
        pause_requested?: boolean;
      };
      return {
        saved: Boolean(row.saved),
        cancelRequested: Boolean(row.cancel_requested),
        pauseRequested: Boolean(row.pause_requested),
        effectiveStatus: row.effective_status ?? effectiveStatus,
      };
    }
  } catch (err) {
    if (err instanceof Problem) throw err;
    markSchemaMissingIfNeeded(err);
    return {
      saved: false,
      cancelRequested: effectiveCancel,
      pauseRequested: effectivePause,
      effectiveStatus,
    };
  }
  return {
    saved: true,
    cancelRequested: effectiveCancel,
    pauseRequested: effectivePause,
    effectiveStatus,
  };
}

export async function loadBrowserTask(
  userId: string,
  taskId: string,
): Promise<PersistedBrowserTask | null> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("browser_tasks")
        .select("*")
        .eq("task_id", taskId)
        .maybeSingle();
      if (error) {
        markSchemaMissingIfNeeded(error);
      } else if (data) {
        const mapped = mapTaskRow(data as Record<string, unknown>);
        if (mapped.userId !== userId) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        MEM_TASKS.set(mapped.taskId, mapped);
        return mapped;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      markSchemaMissingIfNeeded(err);
    }
  }
  const mem = MEM_TASKS.get(taskId) ?? null;
  if (mem && mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  return mem;
}

export async function listUserPersistedBrowserTasks(
  userId: string,
  limit = 10,
): Promise<PersistedBrowserTask[]> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db
        .from("browser_tasks")
        .select("*")
        .eq("user_id", userId)
        .order("updated_at", { ascending: false })
        .limit(Math.max(1, Math.min(25, limit)));
      if (!error && Array.isArray(data)) {
        return data.map((row) => mapTaskRow(row as Record<string, unknown>));
      }
      if (error) markSchemaMissingIfNeeded(error);
    } catch (err) {
      markSchemaMissingIfNeeded(err);
    }
  }
  return [...MEM_TASKS.values()]
    .filter((t) => t.userId === userId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
}

/**
 * Atomically claims a lease on a browser task so two isolates or retried
 * mobile requests cannot execute the same step concurrently.
 */
export async function claimBrowserTaskLease(
  userId: string,
  taskId: string,
  leaseOwner: string,
  leaseSeconds = 90,
): Promise<{
  acquired: boolean;
  status?: BrowserTaskStatus;
  cancelRequested: boolean;
  pauseRequested: boolean;
}> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_claim_task_lease", {
        p_task_id: taskId,
        p_user_id: userId,
        p_lease_owner: leaseOwner,
        p_lease_seconds: leaseSeconds,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        // Fail closed on transient DB/network errors when Supabase persistence is active
        // so two isolates cannot double-execute a task step without a verified lease.
        if (!markSchemaMissingIfNeeded(error)) {
          return {
            acquired: false,
            cancelRequested: false,
            pauseRequested: false,
          };
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          acquired?: boolean;
          current_status?: BrowserTaskStatus | null;
          cancel_requested?: boolean;
          pause_requested?: boolean;
        };
        return {
          acquired: Boolean(row.acquired),
          status: row.current_status ?? undefined,
          cancelRequested: Boolean(row.cancel_requested),
          pauseRequested: Boolean(row.pause_requested),
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!markSchemaMissingIfNeeded(err)) {
        return {
          acquired: false,
          cancelRequested: false,
          pauseRequested: false,
        };
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) {
    return { acquired: false, cancelRequested: false, pauseRequested: false };
  }
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (mem.cancelRequested || mem.status === "cancelled" || mem.status === "completed") {
    return {
      acquired: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
    };
  }
  const now = Date.now();
  if (
    mem.leaseOwner &&
    mem.leaseOwner !== leaseOwner &&
    mem.leaseExpiresAt &&
    Date.parse(mem.leaseExpiresAt) > now
  ) {
    return {
      acquired: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
    };
  }
  mem.leaseOwner = leaseOwner;
  mem.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
  mem.updatedAt = new Date(now).toISOString();
  return {
    acquired: true,
    status: mem.status,
    cancelRequested: mem.cancelRequested,
    pauseRequested: mem.pauseRequested,
  };
}

/**
 * Atomically consumes a sensitive-action approval ID exactly once so double-taps,
 * network retries, or isolate replays can NEVER re-execute a sensitive action.
 */
export async function consumeBrowserApproval(
  userId: string,
  taskId: string,
  approvalId: string,
): Promise<{ consumed: boolean; action?: BrowserAction }> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_consume_approval", {
        p_task_id: taskId,
        p_user_id: userId,
        p_approval_id: approvalId,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        // Fail closed on DB/network errors so sensitive actions can NEVER replay
        // via isolate-local fallback when Supabase state cannot be verified.
        if (!markSchemaMissingIfNeeded(error)) {
          return { consumed: false };
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as { consumed?: boolean; action_json?: BrowserAction | null };
        return {
          consumed: Boolean(row.consumed),
          action: row.action_json ?? undefined,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!markSchemaMissingIfNeeded(err)) {
        return { consumed: false };
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) return { consumed: false };
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (
    mem.consumedApprovalIds.includes(approvalId) ||
    mem.status !== "awaiting_approval" ||
    mem.pendingApproval?.id !== approvalId
  ) {
    return { consumed: false };
  }
  const action = mem.pendingApproval.action;
  mem.consumedApprovalIds = [...mem.consumedApprovalIds, approvalId];
  mem.pendingApproval = undefined;
  mem.status = "running";
  mem.updatedAt = new Date().toISOString();
  return { consumed: true, action };
}

export async function recordPersistedBrowserUsage(
  dayKey: string,
  deltaMs: number,
  isNewSession = false,
): Promise<number> {
  const safeDelta = Math.max(0, Math.min(300_000, Math.round(deltaMs)));
  const mem = MEM_USAGE.get(dayKey) ?? { usedMs: 0, sessionCount: 0 };
  mem.usedMs += safeDelta;
  if (isNewSession) mem.sessionCount += 1;
  MEM_USAGE.set(dayKey, mem);

  if (!canUseSupabase()) return mem.usedMs;
  try {
    const db = await getDb();
    const { data, error } = await db.rpc("browser_record_usage_ms", {
      p_day_key: dayKey,
      p_delta_ms: safeDelta,
      p_new_session: isNewSession,
    });
    if (!error && typeof data === "number") {
      mem.usedMs = data;
      return data;
    }
    if (error) markSchemaMissingIfNeeded(error);
  } catch (err) {
    markSchemaMissingIfNeeded(err);
  }
  return mem.usedMs;
}

export async function readPersistedBrowserUsage(dayKey: string): Promise<number> {
  const mem = MEM_USAGE.get(dayKey)?.usedMs ?? 0;
  if (!canUseSupabase()) return mem;
  try {
    const db = await getDb();
    const { data, error } = await db
      .from("browser_usage_daily")
      .select("used_ms")
      .eq("day_key", dayKey)
      .maybeSingle();
    if (!error && data && typeof (data as { used_ms?: unknown }).used_ms === "number") {
      return (data as { used_ms: number }).used_ms;
    }
    if (error) markSchemaMissingIfNeeded(error);
  } catch (err) {
    markSchemaMissingIfNeeded(err);
  }
  return mem;
}

export async function cleanupExpiredPersistedSessions(): Promise<number> {
  const nowIso = new Date().toISOString();
  let expiredLocal = 0;
  for (const s of MEM_SESSIONS.values()) {
    if ((s.status === "active" || s.status === "paused") && s.expiresAt < nowIso) {
      s.status = "expired";
      s.leaseOwner = undefined;
      s.leaseExpiresAt = undefined;
      expiredLocal += 1;
    }
  }
  if (!canUseSupabase()) return expiredLocal;
  try {
    const db = await getDb();
    const { data, error } = await db.rpc("browser_cleanup_expired_sessions");
    if (!error && typeof data === "number") return data;
    if (error) markSchemaMissingIfNeeded(error);
  } catch (err) {
    markSchemaMissingIfNeeded(err);
  }
  return expiredLocal;
}
