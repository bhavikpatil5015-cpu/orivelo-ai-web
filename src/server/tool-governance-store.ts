/**
 * Orivelo AI — Tool Governance Store (Approvals, Pending Tasks, Audit Trail, Artifacts)
 *
 * Manages:
 * - Single-use TTL-bounded tool approvals (strict user/task/tool/inputDigest binding, replay-proof)
 * - Durable pending Agent task state for safe recovery across Worker isolates
 * - Sanitized execution evidence / audit log (SHA-256 digests, zero secrets)
 * - Secure, expiring, integrity-verified downloadable artifacts
 * - Zero silent isolate-memory fallback in production
 */

import type {
  AgentPlanStep,
  ToolCallRequest,
  ToolExecutionEvidence,
  ToolPendingApproval,
} from "../lib/tools.ts";
import {
  canonicalJson,
  durableStorageError,
  isDurableStorageRequired,
  isSupabaseConfigured,
} from "./persistence.ts";
import { Problem } from "./security.ts";
import { sha256Hex } from "./ssrf.ts";

export interface StoredApproval {
  approvalId: string;
  userId: string;
  taskId: string;
  conversationId?: string;
  pendingTaskId?: string;
  toolName: string;
  source: ToolPendingApproval["source"];
  sourceId?: string;
  riskLevel: ToolPendingApproval["riskLevel"];
  reason: string;
  args: Record<string, unknown>;
  inputDigest?: string;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  expiresAt: string;
  decidedAt?: string;
  createdAt: string;
}

export interface StoredPendingTask {
  id: string;
  userId: string;
  conversationId: string;
  promptId?: string;
  goal: string;
  approvalId: string;
  plan: AgentPlanStep[];
  remainingCalls: ToolCallRequest[];
  completedResults: Array<{
    callId: string;
    toolName: string;
    status: string;
    summary: string;
    data?: unknown;
  }>;
  status: "awaiting_approval" | "resuming" | "completed" | "denied" | "cancelled" | "failed" | "expired";
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredArtifact {
  id: string;
  userId: string;
  taskId?: string;
  name: string;
  mimeType: string;
  bytes: number;
  contentText: string;
  sha256: string;
  expiresAt?: string;
  createdAt: string;
}

const MEM_APPROVALS = new Map<string, StoredApproval>();
const MEM_PENDING_TASKS = new Map<string, StoredPendingTask>();
const MEM_AUDIT: Array<ToolExecutionEvidence & { userId: string; taskId?: string }> = [];
const MEM_ARTIFACTS = new Map<string, StoredArtifact>();
const MEM_WRITE_RESERVATIONS = new Map<string, DurableWriteReservation>();
const MEM_AUTH_LEDGER: DurableAuthLedgerEntry[] = [];
const MAX_MEM_AUDIT = 256;
const MAX_MEM_LEDGER = 512;
const MAX_ARTIFACT_BYTES = 512 * 1024;
const DEFAULT_ARTIFACT_TTL_HOURS = 24 * 7; // 7 days

export interface DurableWriteReservation {
  id: string;
  userId: string;
  scopeKey: string;
  idempotencyKey: string;
  taskId: string;
  callId: string;
  toolName: string;
  source: ToolPendingApproval["source"];
  sourceId?: string;
  riskLevel: ToolPendingApproval["riskLevel"];
  inputDigest: string;
  countsTowardBudget: boolean;
  budgetCap: number;
  status: "authorized" | "completed" | "failed" | "uncertain" | "denied";
  outputDigest?: string;
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DurableAuthLedgerEntry {
  seq: number;
  reservationId?: string;
  eventKind: "preauth" | "outcome" | "denied";
  userId: string;
  scopeKey: string;
  taskId: string;
  callId: string;
  toolName: string;
  source: ToolPendingApproval["source"];
  sourceId?: string;
  riskLevel: ToolPendingApproval["riskLevel"];
  inputDigest: string;
  outputDigest?: string;
  status: DurableWriteReservation["status"];
  errorCode?: string;
  createdAt: string;
}

export interface ReserveToolExecutionInput {
  userId: string;
  scopeKey: string;
  idempotencyKey: string;
  taskId: string;
  callId: string;
  toolName: string;
  source: ToolPendingApproval["source"];
  sourceId?: string;
  riskLevel: ToolPendingApproval["riskLevel"];
  inputDigest: string;
  isWrite: boolean;
  budgetCap: number;
}

export type ReserveToolExecutionResult =
  | { ok: true; reservationId: string; used: number; cap: number }
  | {
      ok: false;
      code:
        | "budget_writes"
        | "duplicate_execution"
        | "uncertain_outcome_duplicate"
        | "invalid_preauth_request"
        | "preauth_unavailable";
      duplicate?: boolean;
      reservationId?: string;
      existingStatus?: string;
      used?: number;
      cap?: number;
      error?: string;
    };

/**
 * Builds a stable, owner-scoped budget key shared across retries, follow-up
 * Worker isolates, and approval continuations for the same user prompt.
 */
export function buildAgentBudgetScopeKey(params: {
  conversationId?: string;
  promptId?: string;
  taskId: string;
}): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 72);
  if (params.conversationId && params.promptId) {
    return `conv:${clean(params.conversationId)}:prompt:${clean(params.promptId)}`;
  }
  if (params.conversationId) {
    return `conv:${clean(params.conversationId)}:task:${clean(params.taskId)}`;
  }
  return `task:${clean(params.taskId)}`;
}

export function resetGovernanceStoreForTests(): void {
  MEM_APPROVALS.clear();
  MEM_PENDING_TASKS.clear();
  MEM_AUDIT.length = 0;
  MEM_ARTIFACTS.clear();
  MEM_WRITE_RESERVATIONS.clear();
  MEM_AUTH_LEDGER.length = 0;
}

function appendMemLedger(entry: Omit<DurableAuthLedgerEntry, "seq" | "createdAt">): void {
  MEM_AUTH_LEDGER.push({
    ...entry,
    seq: MEM_AUTH_LEDGER.length + 1,
    createdAt: new Date().toISOString(),
  });
  if (MEM_AUTH_LEDGER.length > MAX_MEM_LEDGER) {
    MEM_AUTH_LEDGER.splice(0, MEM_AUTH_LEDGER.length - MAX_MEM_LEDGER);
  }
}

/**
 * Atomically reserves a cross-request write-budget slot AND appends an immutable
 * pre-execution authorization entry BEFORE any sensitive tool handler runs.
 * Fails closed when durable storage is unavailable or migration is pending.
 */
export async function reserveDurableToolExecution(
  input: ReserveToolExecutionInput,
): Promise<ReserveToolExecutionResult> {
  const cap = Math.max(0, Math.min(50, Math.floor(input.budgetCap)));
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db.rpc("reserve_agent_tool_execution", {
      p_user_id: input.userId,
      p_scope_key: input.scopeKey.slice(0, 200),
      p_idempotency_key: input.idempotencyKey.slice(0, 200),
      p_task_id: input.taskId.slice(0, 128),
      p_call_id: input.callId.slice(0, 128),
      p_tool_name: input.toolName.slice(0, 128),
      p_source: input.source,
      p_source_id: input.sourceId?.slice(0, 64) ?? null,
      p_risk_level: input.riskLevel,
      p_input_digest: input.inputDigest,
      p_is_write: input.isWrite,
      p_budget_cap: cap,
    });
    if (error) throw durableStorageError("tool authorization ledger", error);
    const res = (data ?? {}) as Record<string, unknown>;
    if (res.ok === true && typeof res.reservation_id === "string") {
      return {
        ok: true,
        reservationId: res.reservation_id,
        used: Number(res.used ?? 0),
        cap: Number(res.cap ?? cap),
      };
    }
    const code = String(res.code ?? "preauth_unavailable") as Exclude<
      ReserveToolExecutionResult,
      { ok: true }
    >["code"];
    return {
      ok: false,
      code,
      duplicate: Boolean(res.duplicate),
      reservationId: typeof res.reservation_id === "string" ? res.reservation_id : undefined,
      existingStatus: typeof res.existing_status === "string" ? res.existing_status : undefined,
      used: typeof res.used === "number" ? res.used : undefined,
      cap: typeof res.cap === "number" ? res.cap : cap,
    };
  }

  requireTestMemoryFallback("tool authorization ledger");
  if (!/^[0-9a-f]{64}$/.test(input.inputDigest)) {
    return { ok: false, code: "invalid_preauth_request" };
  }
  const compositeKey = `${input.userId}\0${input.scopeKey}\0${input.idempotencyKey}`;
  const existing = MEM_WRITE_RESERVATIONS.get(compositeKey);
  if (existing) {
    const code =
      existing.status === "uncertain" ? "uncertain_outcome_duplicate" : "duplicate_execution";
    appendMemLedger({
      reservationId: existing.id,
      eventKind: "denied",
      userId: input.userId,
      scopeKey: input.scopeKey,
      taskId: input.taskId,
      callId: input.callId,
      toolName: input.toolName,
      source: input.source,
      sourceId: input.sourceId,
      riskLevel: input.riskLevel,
      inputDigest: input.inputDigest,
      status: "denied",
      errorCode: code,
    });
    return {
      ok: false,
      code,
      duplicate: true,
      reservationId: existing.id,
      existingStatus: existing.status,
    };
  }

  let used = 0;
  for (const r of MEM_WRITE_RESERVATIONS.values()) {
    if (
      r.userId === input.userId &&
      r.scopeKey === input.scopeKey &&
      r.countsTowardBudget &&
      (r.status === "authorized" ||
        r.status === "completed" ||
        r.status === "failed" ||
        r.status === "uncertain")
    ) {
      used += 1;
    }
  }
  if (input.isWrite && used >= cap) {
    appendMemLedger({
      eventKind: "denied",
      userId: input.userId,
      scopeKey: input.scopeKey,
      taskId: input.taskId,
      callId: input.callId,
      toolName: input.toolName,
      source: input.source,
      sourceId: input.sourceId,
      riskLevel: input.riskLevel,
      inputDigest: input.inputDigest,
      status: "denied",
      errorCode: "budget_writes",
    });
    return { ok: false, code: "budget_writes", used, cap };
  }

  const now = new Date().toISOString();
  const reservationId = crypto.randomUUID();
  MEM_WRITE_RESERVATIONS.set(compositeKey, {
    id: reservationId,
    userId: input.userId,
    scopeKey: input.scopeKey,
    idempotencyKey: input.idempotencyKey,
    taskId: input.taskId,
    callId: input.callId,
    toolName: input.toolName,
    source: input.source,
    sourceId: input.sourceId,
    riskLevel: input.riskLevel,
    inputDigest: input.inputDigest,
    countsTowardBudget: input.isWrite,
    budgetCap: cap,
    status: "authorized",
    createdAt: now,
    updatedAt: now,
  });
  appendMemLedger({
    reservationId,
    eventKind: "preauth",
    userId: input.userId,
    scopeKey: input.scopeKey,
    taskId: input.taskId,
    callId: input.callId,
    toolName: input.toolName,
    source: input.source,
    sourceId: input.sourceId,
    riskLevel: input.riskLevel,
    inputDigest: input.inputDigest,
    status: "authorized",
  });
  return { ok: true, reservationId, used: input.isWrite ? used + 1 : used, cap };
}

export async function finalizeDurableToolExecution(params: {
  userId: string;
  reservationId: string;
  status: "completed" | "failed" | "uncertain" | "denied";
  outputDigest?: string;
  errorCode?: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data, error } = await db.rpc("finalize_agent_tool_execution", {
      p_user_id: params.userId,
      p_reservation_id: params.reservationId,
      p_status: params.status,
      p_output_digest: params.outputDigest ?? null,
      p_error_code: params.errorCode?.slice(0, 80) ?? null,
    });
    if (error) return { ok: false, error: durableStorageError("tool authorization ledger", error).message };
    const res = (data ?? {}) as Record<string, unknown>;
    return res.ok === true ? { ok: true } : { ok: false, error: String(res.code ?? "finalize_failed") };
  }
  requireTestMemoryFallback("tool authorization ledger");
  for (const r of MEM_WRITE_RESERVATIONS.values()) {
    if (r.id === params.reservationId && r.userId === params.userId && r.status === "authorized") {
      r.status = params.status;
      r.outputDigest = params.outputDigest;
      r.errorCode = params.errorCode;
      r.updatedAt = new Date().toISOString();
      appendMemLedger({
        reservationId: r.id,
        eventKind: "outcome",
        userId: r.userId,
        scopeKey: r.scopeKey,
        taskId: r.taskId,
        callId: r.callId,
        toolName: r.toolName,
        source: r.source,
        sourceId: r.sourceId,
        riskLevel: r.riskLevel,
        inputDigest: r.inputDigest,
        outputDigest: params.outputDigest,
        status: params.status,
        errorCode: params.errorCode,
      });
      return { ok: true };
    }
  }
  return { ok: false, error: "reservation_not_authorized" };
}

export function getAuthLedgerForTests(userId: string): DurableAuthLedgerEntry[] {
  return MEM_AUTH_LEDGER.filter((e) => e.userId === userId).map((e) => ({ ...e }));
}

function shouldUseSupabase(): boolean {
  return isSupabaseConfigured();
}

function requireTestMemoryFallback(resource: string): void {
  if (isDurableStorageRequired()) {
    throw durableStorageError(resource);
  }
}

async function getDb() {
  const { database } = await import("./database.ts");
  return database();
}

export function getArtifactTtlMs(): number {
  const raw = Number(process.env.ORIVELO_ARTIFACT_TTL_HOURS);
  const hours = Number.isFinite(raw) && raw >= 1 && raw <= 24 * 365 ? raw : DEFAULT_ARTIFACT_TTL_HOURS;
  return hours * 60 * 60 * 1000;
}

function isArtifactExpired(createdAt: string, expiresAt?: string | null, now = Date.now()): boolean {
  if (expiresAt) {
    const exp = Date.parse(expiresAt);
    if (Number.isFinite(exp)) return exp <= now;
  }
  const ts = Date.parse(createdAt);
  if (!Number.isFinite(ts)) return false;
  return now - ts > getArtifactTtlMs();
}

export async function recordToolAudit(
  userId: string,
  taskId: string | undefined,
  evidence: ToolExecutionEvidence,
): Promise<void> {
  if (shouldUseSupabase()) {
    const { error } = await (await getDb()).from("tool_audit_log").insert({
      user_id: userId,
      task_id: taskId ?? null,
      call_id: evidence.callId.slice(0, 128),
      tool_name: evidence.toolName.slice(0, 128),
      source: evidence.source,
      source_id: evidence.sourceId ?? null,
      status: evidence.status,
      duration_ms: Math.max(0, Math.round(evidence.durationMs)),
      attempts: Math.max(1, evidence.attempts),
      input_digest: evidence.inputDigest,
      output_digest: evidence.outputDigest,
      summary: evidence.summary.slice(0, 400),
      error_code: evidence.errorCode?.slice(0, 80) ?? null,
      verified: evidence.verified,
      executes_code: evidence.executesCode,
    });
    if (error) throw durableStorageError("tool audit log", error);
    return;
  }
  requireTestMemoryFallback("tool audit log");
  MEM_AUDIT.unshift({ ...evidence, userId, taskId });
  if (MEM_AUDIT.length > MAX_MEM_AUDIT) MEM_AUDIT.length = MAX_MEM_AUDIT;
}

export async function listToolAudit(
  userId: string,
  limit = 40,
): Promise<Array<ToolExecutionEvidence & { taskId?: string }>> {
  const cap = Math.max(1, Math.min(100, limit));
  if (shouldUseSupabase()) {
    const { data, error } = await (await getDb())
      .from("tool_audit_log")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(cap);
    if (error) throw durableStorageError("tool audit log", error);
    return Array.isArray(data)
      ? data.map((r) => {
          const row = r as Record<string, unknown>;
          return {
            taskId: typeof row.task_id === "string" ? row.task_id : undefined,
            callId: String(row.call_id),
            toolName: String(row.tool_name),
            source: (row.source as ToolExecutionEvidence["source"]) ?? "builtin",
            sourceId: typeof row.source_id === "string" ? row.source_id : undefined,
            status: row.status as ToolExecutionEvidence["status"],
            durationMs: Number(row.duration_ms ?? 0),
            attempts: Number(row.attempts ?? 1),
            inputDigest: String(row.input_digest),
            outputDigest: String(row.output_digest),
            summary: String(row.summary),
            errorCode: typeof row.error_code === "string" ? row.error_code : undefined,
            verified: Boolean(row.verified),
            executesCode: Boolean(row.executes_code),
            timestamp: String(row.created_at),
          };
        })
      : [];
  }
  requireTestMemoryFallback("tool audit log");
  return MEM_AUDIT.filter((e) => e.userId === userId).slice(0, cap);
}

export async function createToolApproval(
  userId: string,
  taskId: string,
  approval: ToolPendingApproval,
  rawArgs: Record<string, unknown>,
  options: { inputDigest?: string; conversationId?: string; pendingTaskId?: string } = {},
): Promise<StoredApproval> {
  const inputDigest = options.inputDigest ?? (await sha256Hex(canonicalJson(rawArgs)));
  const rec: StoredApproval = {
    approvalId: approval.approvalId,
    userId,
    taskId,
    conversationId: options.conversationId,
    pendingTaskId: options.pendingTaskId,
    toolName: approval.toolName,
    source: approval.source,
    sourceId: approval.sourceId,
    riskLevel: approval.riskLevel,
    reason: approval.reason.slice(0, 300),
    args: rawArgs,
    inputDigest,
    status: "pending",
    expiresAt: approval.expiresAt,
    createdAt: new Date().toISOString(),
  };

  if (shouldUseSupabase()) {
    const { error } = await (await getDb()).from("tool_approvals").insert({
      approval_id: rec.approvalId,
      user_id: rec.userId,
      task_id: rec.taskId,
      conversation_id: rec.conversationId ?? null,
      pending_task_id: rec.pendingTaskId ?? null,
      tool_name: rec.toolName,
      source: rec.source,
      source_id: rec.sourceId ?? null,
      risk_level: rec.riskLevel,
      reason: rec.reason,
      args_json: rec.args,
      input_digest: rec.inputDigest ?? null,
      status: rec.status,
      expires_at: rec.expiresAt,
    });
    if (error) throw durableStorageError("tool approvals", error);
    return rec;
  }
  requireTestMemoryFallback("tool approvals");
  MEM_APPROVALS.set(rec.approvalId, rec);
  return rec;
}

export async function consumeToolApproval(
  userId: string,
  approvalId: string,
  decision: "approve" | "deny",
  expected?: { toolName?: string; inputDigest?: string },
): Promise<StoredApproval> {
  const now = new Date();
  const nextStatus = decision === "approve" ? "consumed" : "denied";

  const verifyBinding = async (rec: StoredApproval) => {
    if (expected?.toolName && rec.toolName !== expected.toolName) {
      throw new Problem(403, "Approval tool name mismatch.", { code: "approval_binding_mismatch" });
    }
    const actualDigest = await sha256Hex(canonicalJson(rec.args ?? {}));
    if (rec.inputDigest && rec.inputDigest !== actualDigest) {
      throw new Problem(403, "Approval arguments integrity check failed.", {
        code: "approval_binding_mismatch",
      });
    }
    if (expected?.inputDigest && expected.inputDigest !== actualDigest) {
      throw new Problem(403, "Approval arguments digest mismatch.", {
        code: "approval_binding_mismatch",
      });
    }
  };

  if (shouldUseSupabase()) {
    const db = await getDb();
    const { data: existing, error: loadErr } = await db
      .from("tool_approvals")
      .select("*")
      .eq("approval_id", approvalId)
      .eq("user_id", userId)
      .maybeSingle();
    if (loadErr) throw durableStorageError("tool approvals", loadErr);
    if (!existing) throw new Problem(404, "Approval request not found.");

    const row = existing as Record<string, unknown>;
    if (row.status !== "pending") {
      throw new Problem(409, "This approval has already been decided or consumed.");
    }
    if (Date.parse(String(row.expires_at)) <= now.getTime()) {
      await db
        .from("tool_approvals")
        .update({ status: "expired", decided_at: now.toISOString() })
        .eq("approval_id", approvalId)
        .eq("user_id", userId)
        .eq("status", "pending");
      throw new Problem(410, "Approval request has expired.");
    }

    const preview: StoredApproval = {
      approvalId: String(row.approval_id),
      userId: String(row.user_id),
      taskId: String(row.task_id),
      conversationId: typeof row.conversation_id === "string" ? row.conversation_id : undefined,
      pendingTaskId: typeof row.pending_task_id === "string" ? row.pending_task_id : undefined,
      toolName: String(row.tool_name),
      source: row.source as StoredApproval["source"],
      sourceId: typeof row.source_id === "string" ? row.source_id : undefined,
      riskLevel: row.risk_level as StoredApproval["riskLevel"],
      reason: String(row.reason),
      args: (row.args_json as Record<string, unknown>) ?? {},
      inputDigest: typeof row.input_digest === "string" ? row.input_digest : undefined,
      status: "pending",
      expiresAt: String(row.expires_at),
      createdAt: String(row.created_at),
    };
    await verifyBinding(preview);

    const { data: updated, error: updErr } = await db
      .from("tool_approvals")
      .update({
        status: nextStatus,
        decided_at: now.toISOString(),
        ...(nextStatus === "consumed" ? { consumed_at: now.toISOString() } : {}),
      })
      .eq("approval_id", approvalId)
      .eq("user_id", userId)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();
    if (updErr) throw durableStorageError("tool approvals", updErr);
    if (!updated) {
      throw new Problem(409, "Approval could not be consumed (concurrent update).");
    }
    return {
      ...preview,
      status: nextStatus,
      decidedAt: now.toISOString(),
    };
  }

  requireTestMemoryFallback("tool approvals");
  const local = MEM_APPROVALS.get(approvalId);
  if (!local) throw new Problem(404, "Approval request not found.");
  if (local.userId !== userId) throw new Problem(403, "Access denied to another user's approval.");
  if (local.status !== "pending") {
    throw new Problem(409, "This approval has already been decided or consumed.");
  }
  if (Date.parse(local.expiresAt) <= now.getTime()) {
    local.status = "expired";
    throw new Problem(410, "Approval request has expired.");
  }
  await verifyBinding(local);
  local.status = nextStatus;
  local.decidedAt = now.toISOString();
  return { ...local };
}

export async function recordApprovalExecutionStatus(
  userId: string,
  approvalId: string,
  executionStatus: string,
): Promise<void> {
  if (shouldUseSupabase()) {
    await (await getDb())
      .from("tool_approvals")
      .update({ execution_status: executionStatus.slice(0, 64) })
      .eq("approval_id", approvalId)
      .eq("user_id", userId);
  }
}

export async function savePendingTask(task: Omit<StoredPendingTask, "createdAt" | "updatedAt">): Promise<StoredPendingTask> {
  const now = new Date().toISOString();
  const full: StoredPendingTask = { ...task, createdAt: now, updatedAt: now };
  if (shouldUseSupabase()) {
    const { error } = await (await getDb()).from("agent_pending_tasks").upsert(
      {
        id: full.id,
        user_id: full.userId,
        conversation_id: full.conversationId,
        prompt_id: full.promptId ?? null,
        goal: full.goal.slice(0, 48_000),
        approval_id: full.approvalId,
        plan_json: full.plan,
        remaining_calls_json: full.remainingCalls,
        completed_results_json: full.completedResults,
        status: full.status,
        expires_at: full.expiresAt,
        updated_at: now,
      },
      { onConflict: "id" },
    );
    if (error) throw durableStorageError("pending tasks", error);
    return full;
  }
  requireTestMemoryFallback("pending tasks");
  MEM_PENDING_TASKS.set(full.id, full);
  return full;
}

function rowToPendingTask(row: Record<string, unknown>): StoredPendingTask {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    conversationId: String(row.conversation_id),
    promptId: typeof row.prompt_id === "string" ? row.prompt_id : undefined,
    goal: String(row.goal),
    approvalId: String(row.approval_id),
    plan: Array.isArray(row.plan_json) ? (row.plan_json as AgentPlanStep[]) : [],
    remainingCalls: Array.isArray(row.remaining_calls_json)
      ? (row.remaining_calls_json as ToolCallRequest[])
      : [],
    completedResults: Array.isArray(row.completed_results_json)
      ? (row.completed_results_json as StoredPendingTask["completedResults"])
      : [],
    status: row.status as StoredPendingTask["status"],
    expiresAt: String(row.expires_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export async function getPendingTaskByApproval(
  userId: string,
  approvalId: string,
): Promise<StoredPendingTask | null> {
  if (shouldUseSupabase()) {
    const { data, error } = await (await getDb())
      .from("agent_pending_tasks")
      .select("*")
      .eq("user_id", userId)
      .eq("approval_id", approvalId)
      .maybeSingle();
    if (error) throw durableStorageError("pending tasks", error);
    return data ? rowToPendingTask(data as Record<string, unknown>) : null;
  }
  requireTestMemoryFallback("pending tasks");
  for (const t of MEM_PENDING_TASKS.values()) {
    if (t.userId === userId && t.approvalId === approvalId) return { ...t };
  }
  return null;
}

/** Claim once, without resurrecting an expired or already-resuming task. */
export async function claimPendingTaskForResume(userId: string, id: string): Promise<void> {
  const now = new Date().toISOString();
  if (shouldUseSupabase()) {
    const { data, error } = await (await getDb())
      .from("agent_pending_tasks")
      .update({ status: "resuming", updated_at: now })
      .eq("id", id)
      .eq("user_id", userId)
      .eq("status", "awaiting_approval")
      .gt("expires_at", now)
      .select("id")
      .maybeSingle();
    if (error) throw durableStorageError("pending tasks", error);
    if (!data) throw new Problem(409, "Pending task no longer available for continuation.", { code: "approval_task_inactive" });
    return;
  }
  requireTestMemoryFallback("pending tasks");
  const task = MEM_PENDING_TASKS.get(id);
  if (!task || task.userId !== userId || task.status !== "awaiting_approval" ||
      Date.parse(task.expiresAt) <= Date.parse(now)) {
    throw new Problem(409, "Pending task no longer available for continuation.", { code: "approval_task_inactive" });
  }
  task.status = "resuming";
  task.updatedAt = now;
}

export async function updatePendingTaskStatus(
  userId: string,
  id: string,
  patch: {
    status: StoredPendingTask["status"];
    plan?: AgentPlanStep[];
    completedResults?: StoredPendingTask["completedResults"];
    remainingCalls?: ToolCallRequest[];
  },
): Promise<void> {
  const now = new Date().toISOString();
  if (shouldUseSupabase()) {
    const { error } = await (await getDb())
      .from("agent_pending_tasks")
      .update({
        status: patch.status,
        ...(patch.plan ? { plan_json: patch.plan } : {}),
        ...(patch.completedResults ? { completed_results_json: patch.completedResults } : {}),
        ...(patch.remainingCalls ? { remaining_calls_json: patch.remainingCalls } : {}),
        updated_at: now,
      })
      .eq("id", id)
      .eq("user_id", userId);
    if (error) throw durableStorageError("pending tasks", error);
    return;
  }
  requireTestMemoryFallback("pending tasks");
  const hit = MEM_PENDING_TASKS.get(id);
  if (hit && hit.userId === userId) {
    hit.status = patch.status;
    if (patch.plan) hit.plan = patch.plan;
    if (patch.completedResults) hit.completedResults = patch.completedResults;
    if (patch.remainingCalls) hit.remainingCalls = patch.remainingCalls;
    hit.updatedAt = now;
  }
}

/**
 * Auto-expires unanswered pending approvals and pending tasks for a conversation
 * when a new user turn begins, preventing stale approvals from lingering.
 */
export async function expirePendingApprovalsForConversation(
  userId: string,
  conversationId: string,
): Promise<number> {
  const now = new Date().toISOString();
  if (shouldUseSupabase()) {
    const db = await getDb();
    const [{ count: apCount, error: apErr }, { error: ptErr }] = await Promise.all([
      db
        .from("tool_approvals")
        .update({ status: "expired", decided_at: now }, { count: "exact" })
        .eq("user_id", userId)
        .eq("conversation_id", conversationId)
        .eq("status", "pending"),
      db
        .from("agent_pending_tasks")
        .update({ status: "expired", updated_at: now })
        .eq("user_id", userId)
        .eq("conversation_id", conversationId)
        .eq("status", "awaiting_approval"),
    ]);
    if (apErr) throw durableStorageError("tool approvals", apErr);
    if (ptErr) throw durableStorageError("pending tasks", ptErr);
    return apCount ?? 0;
  }
  requireTestMemoryFallback("tool approvals");
  let expiredCount = 0;
  for (const ap of MEM_APPROVALS.values()) {
    if (ap.userId === userId && ap.conversationId === conversationId && ap.status === "pending") {
      ap.status = "expired";
      ap.decidedAt = now;
      expiredCount += 1;
    }
  }
  for (const pt of MEM_PENDING_TASKS.values()) {
    if (pt.userId === userId && pt.conversationId === conversationId && pt.status === "awaiting_approval") {
      pt.status = "expired";
      pt.updatedAt = now;
    }
  }
  return expiredCount;
}

export async function saveGeneratedArtifact(
  userId: string,
  input: { taskId?: string; name: string; mimeType: string; contentText: string },
): Promise<StoredArtifact> {
  const safeName =
    input.name.replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/\.\.+/g, ".").slice(0, 120) || "report.md";
  const bytes = new TextEncoder().encode(input.contentText).byteLength;
  if (bytes === 0 || bytes > MAX_ARTIFACT_BYTES) {
    throw new Problem(413, `Artifact size must be between 1 and ${MAX_ARTIFACT_BYTES} bytes.`);
  }
  const digest = await sha256Hex(input.contentText);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + getArtifactTtlMs()).toISOString();
  const rec: StoredArtifact = {
    id: crypto.randomUUID(),
    userId,
    taskId: input.taskId,
    name: safeName,
    mimeType: input.mimeType,
    bytes,
    contentText: input.contentText,
    sha256: digest,
    expiresAt,
    createdAt,
  };

  if (shouldUseSupabase()) {
    const { error } = await (await getDb()).from("agent_artifacts").insert({
      id: rec.id,
      user_id: rec.userId,
      task_id: rec.taskId ?? null,
      name: rec.name,
      mime_type: rec.mimeType,
      bytes: rec.bytes,
      content_text: rec.contentText,
      sha256: rec.sha256,
      expires_at: rec.expiresAt,
    });
    if (error) throw durableStorageError("artifacts", error);
    return rec;
  }
  requireTestMemoryFallback("artifacts");
  MEM_ARTIFACTS.set(rec.id, rec);
  return rec;
}

export async function deleteOwnedArtifact(userId: string, id: string): Promise<boolean> {
  if (shouldUseSupabase()) {
    const db = await getDb();
    const { error, count } = await db
      .from("agent_artifacts")
      .delete({ count: "exact" })
      .eq("id", id)
      .eq("user_id", userId);
    if (error) throw durableStorageError("artifacts", error);
    // Clean up any indexed RAG chunks for this artifact (safe if migration is pending).
    await db
      .from("rag_chunks")
      .delete()
      .eq("user_id", userId)
      .eq("source_kind", "artifact")
      .eq("source_id", id)
      .then(() => undefined, () => undefined);
    const local = MEM_ARTIFACTS.get(id);
    if (local && local.userId === userId) MEM_ARTIFACTS.delete(id);
    return (count ?? 0) > 0;
  }
  requireTestMemoryFallback("artifacts");
  const hit = MEM_ARTIFACTS.get(id);
  if (!hit || hit.userId !== userId) return false;
  return MEM_ARTIFACTS.delete(id);
}

export async function getOwnedArtifact(userId: string, id: string): Promise<StoredArtifact | null> {
  let rec: StoredArtifact | null = null;
  if (shouldUseSupabase()) {
    const { data, error } = await (await getDb())
      .from("agent_artifacts")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw durableStorageError("artifacts", error);
    if (!data) return null;
    const r = data as Record<string, unknown>;
    rec = {
      id: String(r.id),
      userId: String(r.user_id),
      taskId: typeof r.task_id === "string" ? r.task_id : undefined,
      name: String(r.name),
      mimeType: String(r.mime_type),
      bytes: Number(r.bytes),
      contentText: String(r.content_text),
      sha256: String(r.sha256),
      expiresAt: typeof r.expires_at === "string" ? r.expires_at : undefined,
      createdAt: String(r.created_at),
    };
  } else {
    requireTestMemoryFallback("artifacts");
    const hit = MEM_ARTIFACTS.get(id);
    if (!hit || hit.userId !== userId) return null;
    rec = hit;
  }

  if (isArtifactExpired(rec.createdAt, rec.expiresAt)) {
    await deleteOwnedArtifact(userId, id).catch(() => {});
    return null;
  }
  // Verify stored SHA-256 content integrity before serving to caller.
  const actualSha = await sha256Hex(rec.contentText);
  if (actualSha !== rec.sha256) {
    throw new Problem(500, "Artifact integrity verification failed.", {
      code: "artifact_corrupted",
    });
  }
  return rec;
}

export async function listUserArtifacts(
  userId: string,
  limit = 20,
): Promise<Array<Omit<StoredArtifact, "contentText">>> {
  const cap = Math.max(1, Math.min(50, limit));
  const now = Date.now();
  if (shouldUseSupabase()) {
    const { data, error } = await (await getDb())
      .from("agent_artifacts")
      .select("id,user_id,task_id,name,mime_type,bytes,sha256,expires_at,created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(cap);
    if (error) throw durableStorageError("artifacts", error);
    return Array.isArray(data)
      ? data
          .map((row) => {
            const r = row as Record<string, unknown>;
            return {
              id: String(r.id),
              userId: String(r.user_id),
              taskId: typeof r.task_id === "string" ? r.task_id : undefined,
              name: String(r.name),
              mimeType: String(r.mime_type),
              bytes: Number(r.bytes),
              sha256: String(r.sha256),
              expiresAt: typeof r.expires_at === "string" ? r.expires_at : undefined,
              createdAt: String(r.created_at),
            };
          })
          .filter((a) => !isArtifactExpired(a.createdAt, a.expiresAt, now))
      : [];
  }
  requireTestMemoryFallback("artifacts");
  return [...MEM_ARTIFACTS.values()]
    .filter((a) => a.userId === userId && !isArtifactExpired(a.createdAt, a.expiresAt, now))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, cap)
    .map(({ contentText: _omit, ...rest }) => {
      void _omit;
      return rest;
    });
}
