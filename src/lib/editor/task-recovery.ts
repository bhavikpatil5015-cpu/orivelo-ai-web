/**
 * Orivelo AI — P0 Automatic Recovery of Interrupted Tasks
 *
 * Blood-backed checkpointed task journal with:
 * - Atomic state transitions (`pending` -> `running` -> `interrupted` -> `recovering` -> `completed` | `rolled_back` | `failed`)
 * - Lease ownership & expiry detection for stale/crashed tasks
 * - Blood WASM FNV-1a checksum integrity verification on every checkpoint snapshot
 * - Safe recovery planner: resumes untouched tasks, replays/rolls back partial tasks,
 *   and quarantines corrupted checkpoints or retry-exhausted tasks without corrupting user data.
 */

import { bloodFnv1a32, bloodVerifyCheckpoint } from "../blood/runtime.ts";

export type RecoverableTaskStatus =
  | "pending"
  | "running"
  | "interrupted"
  | "recovering"
  | "completed"
  | "rolled_back"
  | "failed";

export interface TaskCheckpointSnapshot {
  stepIndex: number;
  completedStepIds: string[];
  hasMutations: boolean;
  payload: Record<string, unknown>;
  /** Blood WASM FNV-1a 32-bit hex digest covering canonical snapshot payload. */
  checksum: string;
  recordedAt: string;
}

export interface RecoverableTaskRecord {
  id: string;
  projectId: string;
  kind: "multi_file_patch" | "fix_loop" | "regression_run" | "automation";
  status: RecoverableTaskStatus;
  attempt: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  checkpoint: TaskCheckpointSnapshot;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskRecoveryPlan {
  taskId: string;
  action: "resume_clean" | "resume_from_checkpoint" | "rollback_partial" | "quarantine" | "skip";
  reason: string;
  checksumValid: boolean;
}

export interface TaskRecoveryStore {
  get(id: string): Promise<RecoverableTaskRecord | null>;
  put(record: RecoverableTaskRecord): Promise<void>;
  list(): Promise<RecoverableTaskRecord[]>;
}

/**
 * Deterministic canonical JSON stringify (sorts object keys) so checksums remain
 * stable across runtime reloads and storage backends.
 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

/**
 * Computes a Blood WASM FNV-1a 32-bit checksum for a checkpoint snapshot.
 */
export function computeCheckpointChecksum(
  stepIndex: number,
  completedStepIds: ReadonlyArray<string>,
  hasMutations: boolean,
  payload: Record<string, unknown>,
): string {
  const input = `${stepIndex}|${completedStepIds.join(",")}|${hasMutations ? 1 : 0}|${canonicalJson(payload)}`;
  return bloodFnv1a32(input).toString(16).padStart(8, "0");
}

export function createTaskCheckpoint(
  stepIndex: number,
  completedStepIds: string[],
  hasMutations: boolean,
  payload: Record<string, unknown> = {},
  now = new Date(),
): TaskCheckpointSnapshot {
  const cleanIds = [...completedStepIds];
  return {
    stepIndex,
    completedStepIds: cleanIds,
    hasMutations,
    payload,
    checksum: computeCheckpointChecksum(stepIndex, cleanIds, hasMutations, payload),
    recordedAt: now.toISOString(),
  };
}

export function verifyTaskCheckpoint(snapshot: TaskCheckpointSnapshot): boolean {
  if (!snapshot || typeof snapshot.checksum !== "string") return false;
  const expected = computeCheckpointChecksum(
    snapshot.stepIndex,
    snapshot.completedStepIds,
    snapshot.hasMutations,
    snapshot.payload,
  );
  return snapshot.checksum === expected;
}

export function isTaskLeaseExpired(record: RecoverableTaskRecord, nowMs = Date.now()): boolean {
  if (record.status !== "running" && record.status !== "recovering") return false;
  if (record.leaseExpiresAt === null) return true;
  return record.leaseExpiresAt <= nowMs;
}

/**
 * Classifies how to safely recover a task after interruption, crash, or reload.
 */
export function planTaskRecovery(
  record: RecoverableTaskRecord,
  nowMs = Date.now(),
): TaskRecoveryPlan {
  if (
    record.status === "completed" ||
    record.status === "rolled_back" ||
    record.status === "failed"
  ) {
    return {
      taskId: record.id,
      action: "skip",
      reason: `Task already in terminal state "${record.status}".`,
      checksumValid: true,
    };
  }

  const leaseStale = isTaskLeaseExpired(record, nowMs);
  const expectedChecksum = computeCheckpointChecksum(
    record.checkpoint.stepIndex,
    record.checkpoint.completedStepIds,
    record.checkpoint.hasMutations,
    record.checkpoint.payload,
  );
  const decision = bloodVerifyCheckpoint({
    expectedChecksumHex: expectedChecksum,
    actualChecksumHex: record.checkpoint.checksum,
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    hasMutations: record.checkpoint.hasMutations,
    completedSteps: record.checkpoint.completedStepIds.length,
    leaseExpired: record.status !== "running" || leaseStale,
  });

  switch (decision) {
    case "skip":
      return {
        taskId: record.id,
        action: "skip",
        reason: "Task lease is still active on another owner.",
        checksumValid: true,
      };
    case "quarantine_corrupt":
      return {
        taskId: record.id,
        action: "quarantine",
        reason: "Checkpoint integrity checksum mismatch (possible corruption or tampering).",
        checksumValid: false,
      };
    case "quarantine_exhausted":
      return {
        taskId: record.id,
        action: "quarantine",
        reason: `Task exceeded max recovery attempts (${record.attempt}/${record.maxAttempts}).`,
        checksumValid: true,
      };
    case "rollback_partial":
      return {
        taskId: record.id,
        action: "rollback_partial",
        reason: `Interrupted after ${record.checkpoint.completedStepIds.length} mutating step(s); rolling back to verified checkpoint.`,
        checksumValid: true,
      };
    case "resume_from_checkpoint":
      return {
        taskId: record.id,
        action: "resume_from_checkpoint",
        reason: `Resuming cleanly from step ${record.checkpoint.stepIndex}.`,
        checksumValid: true,
      };
    default:
      return {
        taskId: record.id,
        action: "resume_clean",
        reason: "No side effects recorded; safe to restart from step 0.",
        checksumValid: true,
      };
  }
}

export class InMemoryTaskRecoveryStore implements TaskRecoveryStore {
  private readonly records = new Map<string, RecoverableTaskRecord>();

  async get(id: string): Promise<RecoverableTaskRecord | null> {
    const r = this.records.get(id);
    return r ? structuredClone(r) : null;
  }

  async put(record: RecoverableTaskRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }

  async list(): Promise<RecoverableTaskRecord[]> {
    return Array.from(this.records.values()).map((r) => structuredClone(r));
  }
}

export interface RecoveryExecutionHandlers {
  onResume?: (record: RecoverableTaskRecord, plan: TaskRecoveryPlan) => Promise<"completed" | "failed">;
  onRollback?: (record: RecoverableTaskRecord, plan: TaskRecoveryPlan) => Promise<boolean>;
}

export interface RecoverySweepReport {
  scanned: number;
  resumed: string[];
  rolledBack: string[];
  quarantined: string[];
  skipped: string[];
}

/**
 * Automatically sweeps stale/interrupted tasks, claims leases, verifies Blood
 * checksums, resumes or rolls back safely, and records final states.
 */
export async function recoverInterruptedTasks(
  store: TaskRecoveryStore,
  handlers: RecoveryExecutionHandlers,
  options?: { workerId?: string; leaseMs?: number; nowMs?: number },
): Promise<RecoverySweepReport> {
  const nowMs = options?.nowMs ?? Date.now();
  const leaseMs = options?.leaseMs ?? 30_000;
  const workerId = options?.workerId ?? `recovery-${crypto.randomUUID().slice(0, 8)}`;

  const report: RecoverySweepReport = {
    scanned: 0,
    resumed: [],
    rolledBack: [],
    quarantined: [],
    skipped: [],
  };

  const all = await store.list();
  for (const record of all) {
    report.scanned++;
    const plan = planTaskRecovery(record, nowMs);
    if (plan.action === "skip") {
      report.skipped.push(record.id);
      continue;
    }
    if (plan.action === "quarantine") {
      await store.put({
        ...record,
        status: "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: plan.reason,
        updatedAt: new Date(nowMs).toISOString(),
      });
      report.quarantined.push(record.id);
      continue;
    }

    // Claim recovery lease
    const claimed: RecoverableTaskRecord = {
      ...record,
      status: "recovering",
      attempt: record.attempt + 1,
      leaseOwner: workerId,
      leaseExpiresAt: nowMs + leaseMs,
      updatedAt: new Date(nowMs).toISOString(),
    };
    await store.put(claimed);

    if (plan.action === "rollback_partial") {
      const ok = handlers.onRollback ? await handlers.onRollback(claimed, plan) : false;
      await store.put({
        ...claimed,
        status: ok ? "rolled_back" : "failed",
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: ok ? null : "Automatic rollback handler failed or missing.",
        updatedAt: new Date().toISOString(),
      });
      if (ok) report.rolledBack.push(record.id);
      else report.quarantined.push(record.id);
      continue;
    }

    // resume_clean or resume_from_checkpoint
    const outcome = handlers.onResume ? await handlers.onResume(claimed, plan) : "failed";
    await store.put({
      ...claimed,
      status: outcome,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: outcome === "completed" ? null : "Recovery resume did not complete.",
      updatedAt: new Date().toISOString(),
    });
    if (outcome === "completed") report.resumed.push(record.id);
    else report.quarantined.push(record.id);
  }

  return report;
}

export function createRecoverableTask(params: {
  id?: string;
  projectId: string;
  kind: RecoverableTaskRecord["kind"];
  maxAttempts?: number;
  leaseOwner?: string;
  leaseMs?: number;
  payload?: Record<string, unknown>;
  nowMs?: number;
}): RecoverableTaskRecord {
  const nowMs = params.nowMs ?? Date.now();
  const iso = new Date(nowMs).toISOString();
  return {
    id: params.id ?? crypto.randomUUID(),
    projectId: params.projectId,
    kind: params.kind,
    status: params.leaseOwner ? "running" : "pending",
    attempt: params.leaseOwner ? 1 : 0,
    maxAttempts: Math.max(1, Math.min(5, params.maxAttempts ?? 3)),
    leaseOwner: params.leaseOwner ?? null,
    leaseExpiresAt: params.leaseOwner ? nowMs + (params.leaseMs ?? 30_000) : null,
    checkpoint: createTaskCheckpoint(0, [], false, params.payload ?? {}, new Date(nowMs)),
    lastError: null,
    createdAt: iso,
    updatedAt: iso,
  };
}
