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
  BrowserActionEvidence,
  BrowserCheckpoint,
  BrowserClarification,
  BrowserIntervention,
  BrowserOutcomeKind,
  BrowserPendingApproval,
  BrowserPlanStep,
  BrowserRecoveryEvent,
  BrowserSourceEvidence,
  BrowserSuccessCriterion,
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
  planState?: BrowserPlanStep[];
  successCriteria?: BrowserSuccessCriterion[];
  recoveryEvents?: BrowserRecoveryEvent[];
  clarification?: BrowserClarification;
  status: BrowserTaskStatus;
  outcomeKind?: BrowserOutcomeKind;
  step: number;
  maxSteps: number;
  currentUrl?: string;
  currentTitle?: string;
  checkpoints: BrowserCheckpoint[];
  evidence: BrowserSourceEvidence[];
  actionEvidence?: BrowserActionEvidence[];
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
  leaseFencingToken?: number;
  checkpointRevision?: number;
  durationMs: number;
  createdAt: string;
  updatedAt: string;
}

export const TERMINAL_BROWSER_STATUSES = new Set<BrowserTaskStatus>([
  "completed",
  "partially_completed",
  "blocked",
  "cancelled",
  "failed",
]);

export function isTerminalBrowserStatus(status: BrowserTaskStatus): boolean {
  return TERMINAL_BROWSER_STATUSES.has(status);
}

const utf8Encoder = new TextEncoder();

function trimArrayToByteBudget<T>(items: T[], maxBytes: number): T[] {
  const out = [...items];
  while (out.length > 0 && utf8Encoder.encode(JSON.stringify(out)).length > maxBytes) {
    out.shift();
  }
  return out;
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
    planState: Array.isArray(r.plan_state) ? (r.plan_state as BrowserPlanStep[]) : undefined,
    successCriteria: Array.isArray(r.success_criteria)
      ? (r.success_criteria as BrowserSuccessCriterion[])
      : undefined,
    recoveryEvents: Array.isArray(r.recovery_events)
      ? (r.recovery_events as BrowserRecoveryEvent[])
      : undefined,
    clarification:
      r.clarification && typeof r.clarification === "object"
        ? (r.clarification as BrowserClarification)
        : undefined,
    status: (r.status as BrowserTaskStatus) ?? "paused",
    outcomeKind:
      typeof r.outcome_kind === "string"
        ? (r.outcome_kind as BrowserOutcomeKind)
        : undefined,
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
    actionEvidence: Array.isArray(r.action_evidence)
      ? (r.action_evidence as BrowserActionEvidence[])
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
    leaseFencingToken:
      typeof r.lease_fencing_token === "number" ? r.lease_fencing_token : 0,
    checkpointRevision:
      typeof r.checkpoint_revision === "number" ? r.checkpoint_revision : 0,
    durationMs: typeof r.duration_ms === "number" ? r.duration_ms : 0,
    createdAt: String(r.created_at ?? new Date().toISOString()),
    updatedAt: String(r.updated_at ?? new Date().toISOString()),
  };
}

export async function saveBrowserSession(
  record: PersistedBrowserSession,
): Promise<void> {
  const existingMem = MEM_SESSIONS.get(record.sessionId);
  if (existingMem && existingMem.userId !== record.userId) {
    throw new Problem(403, "Access denied to another user's browser session.");
  }
  MEM_SESSIONS.set(record.sessionId, record);
  if (!canUseSupabase(record.userId)) return;
  try {
    const db = await getDb();
    const { data: existingRow } = await db
      .from("browser_sessions")
      .select("user_id")
      .eq("session_id", record.sessionId)
      .maybeSingle();
    if (existingRow && (existingRow as { user_id?: string }).user_id !== record.userId) {
      throw new Problem(403, "Access denied to another user's browser session.");
    }
    const { error } = await db.from("browser_sessions").upsert(
      {
        session_id: record.sessionId,
        user_id: record.userId,
        cf_session_id: record.cfSessionId ?? null,
        status: record.status,
        active_tab_id: record.activeTabId,
        tabs: record.tabs.slice(0, 4).map((t) => ({
          tabId: t.tabId,
          url: redactSensitiveUrl(t.url).slice(0, 400),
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
    if (err instanceof Problem) throw err;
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

export interface SaveBrowserTaskResult {
  saved: boolean;
  cancelRequested: boolean;
  pauseRequested: boolean;
  effectiveStatus: BrowserTaskStatus;
  conflictReason?: string;
  checkpointRevision?: number;
  leaseFencingToken?: number;
}

/**
 * Atomically creates a brand-new browser task with mandatory initial lease,
 * fencing token = 1, and checkpoint revision = 1.
 */
export async function createBrowserTaskWithLease(
  record: PersistedBrowserTask,
  leaseOwner: string,
  leaseSeconds = 90,
): Promise<{
  created: boolean;
  conflictReason?: string;
  fencingToken: number;
  checkpointRevision: number;
}> {
  const cleanOwner = leaseOwner.trim();
  if (!cleanOwner || cleanOwner.length > 128) {
    return { created: false, conflictReason: "lease_missing", fencingToken: 0, checkpointRevision: 0 };
  }

  if (canUseSupabase(record.userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_create_task_with_lease", {
        p_task_id: record.taskId,
        p_user_id: record.userId,
        p_conversation_id: record.conversationId.slice(0, 128),
        p_goal: record.goal.slice(0, 2000),
        p_max_steps: Math.max(1, Math.min(20, record.maxSteps)),
        p_idempotency_key: record.idempotencyKey ?? null,
        p_lease_owner: cleanOwner,
        p_lease_seconds: leaseSeconds,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        if (!isMissingSchemaError(error)) {
          return { created: false, conflictReason: "persistence_error", fencingToken: 0, checkpointRevision: 0 };
        }
        // Phase 6.2.1 RPC not yet applied in DB; fall through to safe local+v1 create path below.
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          created?: boolean;
          conflict_reason?: string | null;
          fencing_token?: number | string;
          checkpoint_revision?: number | string;
        };
        const created = Boolean(row.created);
        const fencingToken = Number(row.fencing_token ?? 0);
        const checkpointRevision = Number(row.checkpoint_revision ?? 0);
        if (created) {
          MEM_TASKS.set(record.taskId, {
            ...record,
            status: "running",
            leaseOwner: cleanOwner,
            leaseExpiresAt: new Date(Date.now() + leaseSeconds * 1000).toISOString(),
            leaseFencingToken: fencingToken,
            checkpointRevision,
          });
        }
        return {
          created,
          conflictReason: row.conflict_reason ?? undefined,
          fencingToken,
          checkpointRevision,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!isMissingSchemaError(err)) {
        return { created: false, conflictReason: "persistence_error", fencingToken: 0, checkpointRevision: 0 };
      }
    }
  }

  const prev = MEM_TASKS.get(record.taskId);
  if (prev) {
    if (prev.userId !== record.userId) {
      throw new Problem(403, "Access denied to another user's browser task.");
    }
    return {
      created: false,
      conflictReason: "task_exists",
      fencingToken: prev.leaseFencingToken ?? 0,
      checkpointRevision: prev.checkpointRevision ?? 0,
    };
  }
  const now = Date.now();
  MEM_TASKS.set(record.taskId, {
    ...record,
    status: "running",
    leaseOwner: cleanOwner,
    leaseExpiresAt: new Date(now + leaseSeconds * 1000).toISOString(),
    leaseFencingToken: 1,
    checkpointRevision: 1,
    actionEvidence: record.actionEvidence ?? [],
    updatedAt: new Date(now).toISOString(),
  });
  return { created: true, fencingToken: 1, checkpointRevision: 1 };
}

export async function saveBrowserTask(
  record: PersistedBrowserTask,
  options: { requireLease?: boolean; leaseSeconds?: number } = {},
): Promise<SaveBrowserTaskResult> {
  const sanitizedUrl = record.currentUrl
    ? redactSensitiveUrl(record.currentUrl).slice(0, 500)
    : undefined;
  const sanitizedCheckpoints = trimArrayToByteBudget(
    record.checkpoints.slice(-20).map((c) => ({
      ...c,
      url: redactSensitiveUrl(c.url).slice(0, 400),
      title: c.title.slice(0, 120),
      actionLabel: c.actionLabel.slice(0, 120),
    })),
    28_000,
  );
  const sanitizedEvidence = trimArrayToByteBudget(
    record.evidence.slice(0, 8).map((e) => ({
      ...e,
      url: redactSensitiveUrl(e.url).slice(0, 400),
      title: e.title.slice(0, 140),
      excerpt: e.excerpt.slice(0, 1200),
    })),
    56_000,
  );
  const sanitizedActionEvidence = trimArrayToByteBudget(
    (record.actionEvidence ?? []).slice(-20).map((a) => ({
      ...a,
      url: redactSensitiveUrl(a.url).slice(0, 320),
      detail: a.detail.slice(0, 180),
    })),
    14_000,
  );
  const requireLease = options.requireLease ?? false;
  const cleanOwner = (record.leaseOwner ?? "").trim();

  const validateAndBuildLocal = ():
    | { ok: true; next: PersistedBrowserTask }
    | { ok: false; res: SaveBrowserTaskResult } => {
    const prev = MEM_TASKS.get(record.taskId);
    if (prev && prev.userId !== record.userId) {
      throw new Problem(403, "Access denied to another user's browser task.");
    }
    if (requireLease && (!cleanOwner || cleanOwner.length > 128)) {
      return {
        ok: false,
        res: {
          saved: false,
          cancelRequested: Boolean(prev?.cancelRequested),
          pauseRequested: Boolean(prev?.pauseRequested),
          effectiveStatus: prev?.status ?? record.status,
          conflictReason: "lease_missing",
          checkpointRevision: prev?.checkpointRevision ?? 0,
          leaseFencingToken: prev?.leaseFencingToken ?? 0,
        },
      };
    }

    if (prev) {
      // Terminal state immutability.
      if (isTerminalBrowserStatus(prev.status)) {
        return {
          ok: false,
          res: {
            saved: false,
            cancelRequested: prev.cancelRequested,
            pauseRequested: prev.pauseRequested,
            effectiveStatus: prev.status,
            conflictReason: "terminal_state",
            checkpointRevision: prev.checkpointRevision ?? 0,
            leaseFencingToken: prev.leaseFencingToken ?? 0,
          },
        };
      }

      if (requireLease || cleanOwner) {
        if (!prev.leaseOwner) {
          return {
            ok: false,
            res: {
              saved: false,
              cancelRequested: prev.cancelRequested,
              pauseRequested: prev.pauseRequested,
              effectiveStatus: prev.status,
              conflictReason: "lease_missing",
              checkpointRevision: prev.checkpointRevision ?? 0,
              leaseFencingToken: prev.leaseFencingToken ?? 0,
            },
          };
        }
        if (prev.leaseOwner !== cleanOwner) {
          return {
            ok: false,
            res: {
              saved: false,
              cancelRequested: prev.cancelRequested,
              pauseRequested: prev.pauseRequested,
              effectiveStatus: prev.status,
              conflictReason: "lease_conflict",
              checkpointRevision: prev.checkpointRevision ?? 0,
              leaseFencingToken: prev.leaseFencingToken ?? 0,
            },
          };
        }
        if (prev.leaseExpiresAt && Date.parse(prev.leaseExpiresAt) <= Date.now()) {
          return {
            ok: false,
            res: {
              saved: false,
              cancelRequested: prev.cancelRequested,
              pauseRequested: prev.pauseRequested,
              effectiveStatus: prev.status,
              conflictReason: "lease_expired",
              checkpointRevision: prev.checkpointRevision ?? 0,
              leaseFencingToken: prev.leaseFencingToken ?? 0,
            },
          };
        }
        if (
          typeof prev.leaseFencingToken === "number" &&
          prev.leaseFencingToken > 0 &&
          typeof record.leaseFencingToken === "number" &&
          record.leaseFencingToken !== prev.leaseFencingToken
        ) {
          return {
            ok: false,
            res: {
              saved: false,
              cancelRequested: prev.cancelRequested,
              pauseRequested: prev.pauseRequested,
              effectiveStatus: prev.status,
              conflictReason: "fencing_token_mismatch",
              checkpointRevision: prev.checkpointRevision ?? 0,
              leaseFencingToken: prev.leaseFencingToken,
            },
          };
        }
        if (
          typeof prev.checkpointRevision === "number" &&
          typeof record.checkpointRevision === "number" &&
          record.checkpointRevision !== prev.checkpointRevision
        ) {
          return {
            ok: false,
            res: {
              saved: false,
              cancelRequested: prev.cancelRequested,
              pauseRequested: prev.pauseRequested,
              effectiveStatus: prev.status,
              conflictReason: "revision_conflict",
              checkpointRevision: prev.checkpointRevision,
              leaseFencingToken: prev.leaseFencingToken ?? 0,
            },
          };
        }
      }

      if (record.step < prev.step) {
        return {
          ok: false,
          res: {
            saved: false,
            cancelRequested: prev.cancelRequested,
            pauseRequested: prev.pauseRequested,
            effectiveStatus: prev.status,
            conflictReason: "stale_step",
            checkpointRevision: prev.checkpointRevision ?? 0,
            leaseFencingToken: prev.leaseFencingToken ?? 0,
          },
        };
      }

      if (prev.cancelRequested && record.status !== "cancelled") {
        return {
          ok: false,
          res: {
            saved: false,
            cancelRequested: true,
            pauseRequested: prev.pauseRequested,
            effectiveStatus: prev.status,
            conflictReason: "cancelled",
            checkpointRevision: prev.checkpointRevision ?? 0,
            leaseFencingToken: prev.leaseFencingToken ?? 0,
          },
        };
      }

      if (prev.pauseRequested && record.status === "running") {
        return {
          ok: false,
          res: {
            saved: false,
            cancelRequested: prev.cancelRequested,
            pauseRequested: true,
            effectiveStatus: prev.status,
            conflictReason: "pause_requested",
            checkpointRevision: prev.checkpointRevision ?? 0,
            leaseFencingToken: prev.leaseFencingToken ?? 0,
          },
        };
      }
    }

    const mergedConsumed = [
      ...new Set([
        ...(prev?.consumedApprovalIds ?? []),
        ...record.consumedApprovalIds,
      ]),
    ].slice(-24);
    const effectiveCancel = Boolean(prev?.cancelRequested || record.cancelRequested);
    const effectivePause = Boolean(
      prev?.pauseRequested || record.pauseRequested,
    );
    const effectiveStatus: BrowserTaskStatus = effectiveCancel
      ? "cancelled"
      : effectivePause && record.status === "running"
        ? "paused"
        : record.status;
    const isTerminal = isTerminalBrowserStatus(effectiveStatus);
    const shouldReleaseLease =
      isTerminal ||
      effectiveStatus === "paused" ||
      effectiveStatus === "awaiting_approval" ||
      effectiveStatus === "awaiting_user";
    const safePending =
      effectiveCancel ||
      isTerminal ||
      (record.pendingApproval && mergedConsumed.includes(record.pendingApproval.id))
        ? undefined
        : record.pendingApproval;
    const nextRev = (prev?.checkpointRevision ?? 0) + 1;
    const nextToken =
      prev?.leaseFencingToken && prev.leaseFencingToken > 0
        ? prev.leaseFencingToken
        : record.leaseFencingToken && record.leaseFencingToken > 0
          ? record.leaseFencingToken
          : cleanOwner
            ? 1
            : 0;
    const leaseSecs = options.leaseSeconds ?? 90;

    return {
      ok: true,
      next: {
        ...record,
        currentUrl: sanitizedUrl,
        checkpoints: sanitizedCheckpoints,
        evidence: sanitizedEvidence,
        actionEvidence: sanitizedActionEvidence,
        consumedApprovalIds: mergedConsumed,
        pendingApproval: safePending,
        intervention: isTerminal ? undefined : record.intervention,
        cancelRequested: effectiveCancel,
        pauseRequested: isTerminal ? false : effectivePause,
        status: effectiveStatus,
        outcomeKind: effectiveCancel ? "cancelled" : record.outcomeKind,
        checkpointRevision: nextRev,
        leaseFencingToken: nextToken,
        leaseOwner: shouldReleaseLease ? undefined : (cleanOwner || prev?.leaseOwner),
        leaseExpiresAt: shouldReleaseLease
          ? undefined
          : cleanOwner
            ? new Date(Date.now() + leaseSecs * 1000).toISOString()
            : prev?.leaseExpiresAt,
      },
    };
  };

  if (canUseSupabase(record.userId)) {
    const db = await getDb();
    try {
      const payload = {
        p_task_id: record.taskId,
        p_user_id: record.userId,
        p_conversation_id: record.conversationId.slice(0, 128),
        p_session_id: record.sessionId ?? null,
        p_cf_session_id: record.cfSessionId ?? null,
        p_goal: record.goal.slice(0, 2000),
        p_plan: record.plan.slice(0, 8),
        p_status: record.status,
        p_outcome_kind: record.outcomeKind ?? null,
        p_step: record.step,
        p_max_steps: record.maxSteps,
        p_current_url: sanitizedUrl ?? null,
        p_current_title: record.currentTitle?.slice(0, 240) ?? null,
        p_checkpoints: sanitizedCheckpoints,
        p_evidence: sanitizedEvidence,
        p_action_evidence: sanitizedActionEvidence,
        p_seen_signatures: record.seenSignatures.slice(-40),
        p_pending_approval: record.pendingApproval ?? null,
        p_consumed_approval_ids: [...new Set(record.consumedApprovalIds)].slice(-24),
        p_intervention: record.intervention ?? null,
        p_summary: record.summary?.slice(0, 2000) ?? null,
        p_pause_requested: record.pauseRequested,
        p_cancel_requested: record.cancelRequested,
        p_idempotency_key: record.idempotencyKey ?? null,
        p_duration_ms: Math.max(0, Math.round(record.durationMs)),
        p_lease_owner: cleanOwner || null,
        p_fencing_token: record.leaseFencingToken ?? 0,
        p_expected_revision: record.checkpointRevision ?? 0,
        p_renew_lease_seconds: options.leaseSeconds ?? 90,
      };
      // Strictly use fenced checkpoint RPC — legacy `browser_save_checkpoint_safe` bypass removed.
      const { data, error } = await db.rpc("browser_save_checkpoint_fenced", payload);

      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        if (!markSchemaMissingIfNeeded(error)) {
          return {
            saved: false,
            cancelRequested: record.cancelRequested,
            pauseRequested: record.pauseRequested,
            effectiveStatus: record.status,
            conflictReason: "persistence_error",
          };
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          saved?: boolean;
          effective_status?: BrowserTaskStatus;
          cancel_requested?: boolean;
          pause_requested?: boolean;
          conflict_reason?: string | null;
          checkpoint_revision?: number | string;
          lease_fencing_token?: number | string;
        };
        const result: SaveBrowserTaskResult = {
          saved: Boolean(row.saved),
          cancelRequested: Boolean(row.cancel_requested),
          pauseRequested: Boolean(row.pause_requested),
          effectiveStatus: row.effective_status ?? record.status,
          conflictReason: row.conflict_reason ?? undefined,
          checkpointRevision:
            row.checkpoint_revision !== undefined
              ? Number(row.checkpoint_revision)
              : undefined,
          leaseFencingToken:
            row.lease_fencing_token !== undefined
              ? Number(row.lease_fencing_token)
              : undefined,
        };
        if (result.saved) {
          MEM_TASKS.set(record.taskId, {
            ...record,
            currentUrl: sanitizedUrl,
            checkpoints: sanitizedCheckpoints,
            evidence: sanitizedEvidence,
            actionEvidence: sanitizedActionEvidence,
            status: result.effectiveStatus,
            cancelRequested: result.cancelRequested,
            pauseRequested: result.pauseRequested,
            checkpointRevision: result.checkpointRevision ?? (record.checkpointRevision ?? 0) + 1,
            leaseFencingToken: result.leaseFencingToken ?? record.leaseFencingToken,
            leaseOwner: isTerminalBrowserStatus(result.effectiveStatus)
              ? undefined
              : cleanOwner || record.leaseOwner,
            leaseExpiresAt: isTerminalBrowserStatus(result.effectiveStatus)
              ? undefined
              : new Date(Date.now() + (options.leaseSeconds ?? 90) * 1000).toISOString(),
          });
        }
        return result;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!markSchemaMissingIfNeeded(err)) {
        return {
          saved: false,
          cancelRequested: record.cancelRequested,
          pauseRequested: record.pauseRequested,
          effectiveStatus: record.status,
          conflictReason: "persistence_error",
        };
      }
    }
  }

  const localCheck = validateAndBuildLocal();
  if (!localCheck.ok) return localCheck.res;
  MEM_TASKS.set(record.taskId, localCheck.next);
  return {
    saved: true,
    cancelRequested: localCheck.next.cancelRequested,
    pauseRequested: localCheck.next.pauseRequested,
    effectiveStatus: localCheck.next.status,
    checkpointRevision: localCheck.next.checkpointRevision,
    leaseFencingToken: localCheck.next.leaseFencingToken,
  };
}

const EXPIRED_LEASE_GRACE_MS = 5_000;

export function isBrowserTaskLeaseExpired(
  task: Pick<PersistedBrowserTask, "status" | "cancelRequested" | "leaseExpiresAt">,
  now = Date.now(),
): boolean {
  if (task.status !== "running" || task.cancelRequested) return false;
  if (!task.leaseExpiresAt) return false;
  const expiresMs = Date.parse(task.leaseExpiresAt);
  return Number.isFinite(expiresMs) && expiresMs < now - EXPIRED_LEASE_GRACE_MS;
}

/**
 * Safely recovers an orphaned `running` browser task whose lease expired >5s ago.
 * Transitions ONLY `running -> paused` atomically while preserving every checkpoint,
 * evidence item, action evidence, and Phase 6.3 planning/recovery record.
 * Never touches active leases, cancelled, or terminal tasks.
 */
export async function recoverExpiredBrowserTaskIfNeeded(
  userId: string,
  task: PersistedBrowserTask,
): Promise<PersistedBrowserTask> {
  if (!isBrowserTaskLeaseExpired(task)) return task;

  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_recover_expired_task", {
        p_task_id: task.taskId,
        p_user_id: userId,
      });
      if (!error && Array.isArray(data) && data[0]) {
        const row = data[0] as {
          recovered?: boolean;
          effective_status?: BrowserTaskStatus | null;
          checkpoint_revision?: number | string;
        };
        if (row.recovered && row.effective_status) {
          const recovered: PersistedBrowserTask = {
            ...task,
            status: row.effective_status,
            outcomeKind: "paused",
            pauseRequested: true,
            leaseOwner: undefined,
            leaseExpiresAt: undefined,
            checkpointRevision:
              row.checkpoint_revision !== undefined
                ? Number(row.checkpoint_revision)
                : (task.checkpointRevision ?? 0) + 1,
            updatedAt: new Date().toISOString(),
          };
          MEM_TASKS.set(task.taskId, recovered);
          return recovered;
        }
        return task;
      }
      if (error && !isMissingSchemaError(error)) {
        return task;
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!isMissingSchemaError(err)) return task;
    }
  }

  // Fallback for tests/local memory or before stabilization migration is applied.
  const mem = MEM_TASKS.get(task.taskId);
  if (mem && mem.userId === userId && isBrowserTaskLeaseExpired(mem)) {
    mem.status = "paused";
    mem.outcomeKind = "paused";
    mem.pauseRequested = true;
    mem.leaseOwner = undefined;
    mem.leaseExpiresAt = undefined;
    mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
    mem.updatedAt = new Date().toISOString();
    return mem;
  }
  return task;
}

export async function recoverStaleRunningTasksForUser(
  userId: string,
  limit = 8,
): Promise<number> {
  const tasks = await listUserPersistedBrowserTasks(userId, limit);
  let recoveredCount = 0;
  for (const t of tasks) {
    if (t.status === "paused" && t.pauseRequested && t.outcomeKind === "paused") {
      recoveredCount += 1;
    }
  }
  return recoveredCount;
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
        const safe = await recoverExpiredBrowserTaskIfNeeded(userId, mapped);
        MEM_TASKS.set(safe.taskId, safe);
        return safe;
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
  return mem ? recoverExpiredBrowserTaskIfNeeded(userId, mem) : null;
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
        const mapped = data.map((row) => mapTaskRow(row as Record<string, unknown>));
        return Promise.all(
          mapped.map((t) => recoverExpiredBrowserTaskIfNeeded(userId, t)),
        );
      }
      if (error) markSchemaMissingIfNeeded(error);
    } catch (err) {
      markSchemaMissingIfNeeded(err);
    }
  }
  const local = [...MEM_TASKS.values()]
    .filter((t) => t.userId === userId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, limit);
  return Promise.all(
    local.map((t) => recoverExpiredBrowserTaskIfNeeded(userId, t)),
  );
}

/**
 * Atomically claims a fenced lease on a browser task so two isolates or retried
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
  fencingToken?: number;
  checkpointRevision?: number;
  conflictReason?: string;
}> {
  const cleanOwner = leaseOwner.trim();
  if (!cleanOwner || cleanOwner.length > 128) {
    return {
      acquired: false,
      cancelRequested: false,
      pauseRequested: false,
      conflictReason: "lease_invalid",
    };
  }

  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_claim_task_lease_v2", {
        p_task_id: taskId,
        p_user_id: userId,
        p_lease_owner: cleanOwner,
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
            conflictReason: "persistence_error",
          };
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          acquired?: boolean;
          current_status?: BrowserTaskStatus | null;
          cancel_requested?: boolean;
          pause_requested?: boolean;
          fencing_token?: number | string;
          checkpoint_revision?: number | string;
          conflict_reason?: string | null;
        };
        return {
          acquired: Boolean(row.acquired),
          status: row.current_status ?? undefined,
          cancelRequested: Boolean(row.cancel_requested),
          pauseRequested: Boolean(row.pause_requested),
          fencingToken:
            row.fencing_token !== undefined ? Number(row.fencing_token) : undefined,
          checkpointRevision:
            row.checkpoint_revision !== undefined
              ? Number(row.checkpoint_revision)
              : undefined,
          conflictReason: row.conflict_reason ?? undefined,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!markSchemaMissingIfNeeded(err)) {
        return {
          acquired: false,
          cancelRequested: false,
          pauseRequested: false,
          conflictReason: "persistence_error",
        };
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) {
    return {
      acquired: false,
      cancelRequested: false,
      pauseRequested: false,
      conflictReason: "task_not_found",
    };
  }
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (mem.cancelRequested || isTerminalBrowserStatus(mem.status)) {
    return {
      acquired: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "terminal_state",
    };
  }
  if (mem.pauseRequested || mem.status === "paused") {
    return {
      acquired: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "paused",
    };
  }
  const now = Date.now();
  if (
    mem.leaseOwner &&
    mem.leaseOwner !== cleanOwner &&
    mem.leaseExpiresAt &&
    Date.parse(mem.leaseExpiresAt) > now
  ) {
    return {
      acquired: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "lease_conflict",
    };
  }
  const nextToken = (mem.leaseFencingToken ?? 0) + 1;
  mem.leaseOwner = cleanOwner;
  mem.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
  mem.leaseFencingToken = nextToken;
  mem.updatedAt = new Date(now).toISOString();
  return {
    acquired: true,
    status: mem.status,
    cancelRequested: mem.cancelRequested,
    pauseRequested: mem.pauseRequested,
    fencingToken: nextToken,
    checkpointRevision: mem.checkpointRevision ?? 0,
  };
}

/**
 * Atomically requests pause without needing to own the active worker lease.
 */
export async function requestPauseBrowserTaskPersisted(
  userId: string,
  taskId: string,
): Promise<{
  applied: boolean;
  effectiveStatus: BrowserTaskStatus;
  pauseRequested: boolean;
  cancelRequested: boolean;
  checkpointRevision?: number;
}> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_request_pause", {
        p_task_id: taskId,
        p_user_id: userId,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        if (!isMissingSchemaError(error)) {
          throw new Problem(503, "Failed to persist browser pause request.");
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          applied?: boolean;
          effective_status?: BrowserTaskStatus | null;
          pause_requested?: boolean;
          cancel_requested?: boolean;
          checkpoint_revision?: number | string;
        };
        if (!row.effective_status) {
          throw new Problem(404, "Browser task not found.");
        }
        const mem = MEM_TASKS.get(taskId);
        if (mem && mem.userId === userId) {
          mem.pauseRequested = Boolean(row.pause_requested);
          mem.cancelRequested = Boolean(row.cancel_requested);
          mem.status = row.effective_status;
          if (row.applied) {
            mem.leaseOwner = undefined;
            mem.leaseExpiresAt = undefined;
          }
          if (row.checkpoint_revision !== undefined) {
            mem.checkpointRevision = Number(row.checkpoint_revision);
          }
        }
        return {
          applied: Boolean(row.applied),
          effectiveStatus: row.effective_status,
          pauseRequested: Boolean(row.pause_requested),
          cancelRequested: Boolean(row.cancel_requested),
          checkpointRevision:
            row.checkpoint_revision !== undefined
              ? Number(row.checkpoint_revision)
              : undefined,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!isMissingSchemaError(err)) {
        throw new Problem(503, "Failed to persist browser pause request.");
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) throw new Problem(404, "Browser task not found.");
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (isTerminalBrowserStatus(mem.status)) {
    return {
      applied: false,
      effectiveStatus: mem.status,
      pauseRequested: mem.pauseRequested,
      cancelRequested: mem.cancelRequested,
      checkpointRevision: mem.checkpointRevision ?? 0,
    };
  }
  mem.pauseRequested = true;
  if (mem.status === "running") {
    mem.status = "paused";
    mem.outcomeKind = "paused";
  }
  mem.leaseOwner = undefined;
  mem.leaseExpiresAt = undefined;
  mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
  mem.updatedAt = new Date().toISOString();
  return {
    applied: true,
    effectiveStatus: mem.status,
    pauseRequested: true,
    cancelRequested: mem.cancelRequested,
    checkpointRevision: mem.checkpointRevision,
  };
}

/**
 * Atomically resumes a paused or awaiting_user task with a fresh fencing token
 * and incremented checkpoint revision. Rejects cancelled, terminal, and awaiting_approval tasks.
 */
export async function resumeBrowserTaskPersisted(
  userId: string,
  taskId: string,
  leaseOwner: string,
  leaseSeconds = 90,
): Promise<{
  resumed: boolean;
  status?: BrowserTaskStatus;
  cancelRequested: boolean;
  pauseRequested: boolean;
  fencingToken?: number;
  checkpointRevision?: number;
  conflictReason?: string;
}> {
  const cleanOwner = leaseOwner.trim();
  if (!cleanOwner || cleanOwner.length > 128) {
    return {
      resumed: false,
      cancelRequested: false,
      pauseRequested: false,
      conflictReason: "lease_invalid",
    };
  }

  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_resume_task", {
        p_task_id: taskId,
        p_user_id: userId,
        p_lease_owner: cleanOwner,
        p_lease_seconds: leaseSeconds,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        if (!isMissingSchemaError(error)) {
          return {
            resumed: false,
            cancelRequested: false,
            pauseRequested: false,
            conflictReason: "persistence_error",
          };
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          resumed?: boolean;
          current_status?: BrowserTaskStatus | null;
          cancel_requested?: boolean;
          pause_requested?: boolean;
          fencing_token?: number | string;
          checkpoint_revision?: number | string;
          conflict_reason?: string | null;
        };
        if (row.resumed) {
          const mem = MEM_TASKS.get(taskId);
          if (mem && mem.userId === userId) {
            mem.status = "running";
            mem.outcomeKind = undefined;
            mem.pauseRequested = false;
            mem.intervention = undefined;
            mem.leaseOwner = cleanOwner;
            mem.leaseExpiresAt = new Date(Date.now() + leaseSeconds * 1000).toISOString();
            if (row.fencing_token !== undefined) mem.leaseFencingToken = Number(row.fencing_token);
            if (row.checkpoint_revision !== undefined) mem.checkpointRevision = Number(row.checkpoint_revision);
          }
        }
        return {
          resumed: Boolean(row.resumed),
          status: row.current_status ?? undefined,
          cancelRequested: Boolean(row.cancel_requested),
          pauseRequested: Boolean(row.pause_requested),
          fencingToken:
            row.fencing_token !== undefined ? Number(row.fencing_token) : undefined,
          checkpointRevision:
            row.checkpoint_revision !== undefined
              ? Number(row.checkpoint_revision)
              : undefined,
          conflictReason: row.conflict_reason ?? undefined,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!isMissingSchemaError(err)) {
        return {
          resumed: false,
          cancelRequested: false,
          pauseRequested: false,
          conflictReason: "persistence_error",
        };
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) {
    return {
      resumed: false,
      cancelRequested: false,
      pauseRequested: false,
      conflictReason: "task_not_found",
    };
  }
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (mem.cancelRequested || isTerminalBrowserStatus(mem.status)) {
    return {
      resumed: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "terminal_state",
    };
  }
  if (mem.status === "awaiting_approval") {
    return {
      resumed: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "approval_required",
    };
  }
  const now = Date.now();
  if (
    mem.leaseOwner &&
    mem.leaseOwner !== cleanOwner &&
    mem.leaseExpiresAt &&
    Date.parse(mem.leaseExpiresAt) > now
  ) {
    return {
      resumed: false,
      status: mem.status,
      cancelRequested: mem.cancelRequested,
      pauseRequested: mem.pauseRequested,
      fencingToken: mem.leaseFencingToken ?? 0,
      checkpointRevision: mem.checkpointRevision ?? 0,
      conflictReason: "lease_conflict",
    };
  }
  mem.status = "running";
  mem.outcomeKind = undefined;
  mem.pauseRequested = false;
  mem.intervention = undefined;
  mem.leaseOwner = cleanOwner;
  mem.leaseExpiresAt = new Date(now + leaseSeconds * 1000).toISOString();
  mem.leaseFencingToken = (mem.leaseFencingToken ?? 0) + 1;
  mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
  mem.updatedAt = new Date(now).toISOString();
  return {
    resumed: true,
    status: "running",
    cancelRequested: false,
    pauseRequested: false,
    fencingToken: mem.leaseFencingToken,
    checkpointRevision: mem.checkpointRevision,
  };
}

/**
 * Atomically cancels a task without overwriting already-completed or failed tasks.
 */
export async function requestCancelBrowserTaskPersisted(
  userId: string,
  taskId: string,
): Promise<{
  applied: boolean;
  effectiveStatus: BrowserTaskStatus;
  cancelRequested: boolean;
  checkpointRevision?: number;
}> {
  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_request_cancel", {
        p_task_id: taskId,
        p_user_id: userId,
      });
      if (error) {
        if (/browser_task_forbidden/i.test(error.message ?? "")) {
          throw new Problem(403, "Access denied to another user's browser task.");
        }
        if (!isMissingSchemaError(error)) {
          throw new Problem(503, "Failed to persist browser cancellation.");
        }
      } else if (Array.isArray(data) && data[0]) {
        const row = data[0] as {
          applied?: boolean;
          effective_status?: BrowserTaskStatus | null;
          cancel_requested?: boolean;
          checkpoint_revision?: number | string;
        };
        if (!row.effective_status) {
          throw new Problem(404, "Browser task not found.");
        }
        const mem = MEM_TASKS.get(taskId);
        if (mem && mem.userId === userId) {
          mem.cancelRequested = Boolean(row.cancel_requested);
          mem.pauseRequested = false;
          mem.status = row.effective_status;
          if (row.effective_status === "cancelled") {
            mem.pendingApproval = undefined;
            mem.leaseOwner = undefined;
            mem.leaseExpiresAt = undefined;
          }
          if (row.checkpoint_revision !== undefined) {
            mem.checkpointRevision = Number(row.checkpoint_revision);
          }
        }
        return {
          applied: Boolean(row.applied),
          effectiveStatus: row.effective_status,
          cancelRequested: Boolean(row.cancel_requested),
          checkpointRevision:
            row.checkpoint_revision !== undefined
              ? Number(row.checkpoint_revision)
              : undefined,
        };
      }
    } catch (err) {
      if (err instanceof Problem) throw err;
      if (!isMissingSchemaError(err)) {
        throw new Problem(503, "Failed to persist browser cancellation.");
      }
    }
  }

  const mem = MEM_TASKS.get(taskId);
  if (!mem) throw new Problem(404, "Browser task not found.");
  if (mem.userId !== userId) {
    throw new Problem(403, "Access denied to another user's browser task.");
  }
  if (
    mem.status === "completed" ||
    mem.status === "partially_completed" ||
    mem.status === "blocked" ||
    mem.status === "failed"
  ) {
    return {
      applied: false,
      effectiveStatus: mem.status,
      cancelRequested: mem.cancelRequested,
      checkpointRevision: mem.checkpointRevision ?? 0,
    };
  }
  if (mem.status === "cancelled" && mem.cancelRequested) {
    return {
      applied: true,
      effectiveStatus: "cancelled",
      cancelRequested: true,
      checkpointRevision: mem.checkpointRevision ?? 0,
    };
  }
  mem.cancelRequested = true;
  mem.pauseRequested = false;
  mem.status = "cancelled";
  mem.outcomeKind = "cancelled";
  mem.pendingApproval = undefined;
  mem.leaseOwner = undefined;
  mem.leaseExpiresAt = undefined;
  mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
  mem.updatedAt = new Date().toISOString();
  return {
    applied: true,
    effectiveStatus: "cancelled",
    cancelRequested: true,
    checkpointRevision: mem.checkpointRevision,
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
  const cleanId = approvalId.trim();
  if (!cleanId || cleanId.length > 128) return { consumed: false };

  if (canUseSupabase(userId)) {
    try {
      const db = await getDb();
      const { data, error } = await db.rpc("browser_consume_approval", {
        p_task_id: taskId,
        p_user_id: userId,
        p_approval_id: cleanId,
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
        if (row.consumed) {
          const mem = MEM_TASKS.get(taskId);
          if (mem && mem.userId === userId) {
            mem.consumedApprovalIds = [...new Set([...mem.consumedApprovalIds, cleanId])];
            mem.pendingApproval = undefined;
            mem.status = "running";
            mem.pauseRequested = false;
            mem.leaseOwner = undefined;
            mem.leaseExpiresAt = undefined;
            mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
          }
        }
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
    mem.cancelRequested ||
    isTerminalBrowserStatus(mem.status) ||
    mem.consumedApprovalIds.includes(cleanId) ||
    mem.status !== "awaiting_approval" ||
    mem.pendingApproval?.id !== cleanId
  ) {
    return { consumed: false };
  }
  const exp = mem.pendingApproval.expiresAt;
  const nowMs = Date.now();
  const actionObj = mem.pendingApproval.action as unknown as { type?: unknown } | undefined;
  const validAction =
    Boolean(actionObj && typeof actionObj === "object" && typeof actionObj.type === "string" && actionObj.type.trim().length > 0);
  const validExpiry =
    typeof exp === "number" &&
    Number.isInteger(exp) &&
    exp > 0 &&
    exp >= nowMs &&
    exp <= nowMs + 86_400_000;
  if (!validAction || !validExpiry) {
    mem.pendingApproval = undefined;
    mem.status = "paused";
    mem.outcomeKind = "paused";
    mem.pauseRequested = true;
    mem.leaseOwner = undefined;
    mem.leaseExpiresAt = undefined;
    mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
    mem.updatedAt = new Date(nowMs).toISOString();
    return { consumed: false };
  }
  const action = mem.pendingApproval.action;
  mem.consumedApprovalIds = [...mem.consumedApprovalIds, cleanId];
  mem.pendingApproval = undefined;
  mem.status = "running";
  mem.pauseRequested = false;
  mem.leaseOwner = undefined;
  mem.leaseExpiresAt = undefined;
  mem.checkpointRevision = (mem.checkpointRevision ?? 0) + 1;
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

/**
 * Persists Phase 6.3 structured plan state, success criteria, self-recovery
 * events, and clarification prompts using the fenced additive RPC (gracefully
 * skipped if the Phase 6.3 migration has not been applied yet).
 */
export async function saveBrowserTaskIntelligence(params: {
  taskId: string;
  userId: string;
  leaseOwner: string;
  fencingToken: number;
  planState?: BrowserPlanStep[];
  successCriteria?: BrowserSuccessCriterion[];
  recoveryEvents?: BrowserRecoveryEvent[];
  clarification?: BrowserClarification;
}): Promise<{ saved: boolean; conflictReason?: string }> {
  const sanitizedPlan = trimArrayToByteBudget((params.planState ?? []).slice(0, 8), 7500);
  const sanitizedCriteria = trimArrayToByteBudget(
    (params.successCriteria ?? []).slice(0, 6),
    7500,
  );
  const sanitizedRecovery = trimArrayToByteBudget(
    (params.recoveryEvents ?? []).slice(-16),
    15000,
  );

  const mem = MEM_TASKS.get(params.taskId);
  if (mem) {
    if (mem.userId !== params.userId) {
      throw new Problem(403, "Access denied to another user's browser task.");
    }
    if (isTerminalBrowserStatus(mem.status)) {
      return { saved: false, conflictReason: "terminal_state" };
    }
    if (mem.leaseOwner && mem.leaseOwner !== params.leaseOwner) {
      return { saved: false, conflictReason: "lease_conflict" };
    }
    if (
      typeof mem.leaseFencingToken === "number" &&
      mem.leaseFencingToken > 0 &&
      mem.leaseFencingToken !== params.fencingToken
    ) {
      return { saved: false, conflictReason: "fencing_token_mismatch" };
    }
    mem.planState = sanitizedPlan;
    mem.successCriteria = sanitizedCriteria;
    mem.recoveryEvents = sanitizedRecovery;
    mem.clarification = params.clarification;
  }

  if (!canUseSupabase(params.userId)) {
    return { saved: Boolean(mem) };
  }
  try {
    const db = await getDb();
    const { data, error } = await db.rpc("browser_save_task_intelligence", {
      p_task_id: params.taskId,
      p_user_id: params.userId,
      p_lease_owner: params.leaseOwner,
      p_fencing_token: params.fencingToken,
      p_plan_state: sanitizedPlan,
      p_success_criteria: sanitizedCriteria,
      p_recovery_events: sanitizedRecovery,
      p_clarification: params.clarification ?? null,
    });
    if (error) {
      if (/browser_task_forbidden/i.test(error.message ?? "")) {
        throw new Problem(403, "Access denied to another user's browser task.");
      }
      // Do not poison global missing-table cooldown for optional Phase 6.3 RPC.
      if (isMissingSchemaError(error)) {
        return { saved: false, conflictReason: "migration_pending" };
      }
      return { saved: false, conflictReason: "persistence_error" };
    }
    if (Array.isArray(data) && data[0]) {
      const row = data[0] as { saved?: boolean; conflict_reason?: string | null };
      return { saved: Boolean(row.saved), conflictReason: row.conflict_reason ?? undefined };
    }
    return { saved: true };
  } catch (err) {
    if (err instanceof Problem) throw err;
    return { saved: false, conflictReason: "persistence_error" };
  }
}
