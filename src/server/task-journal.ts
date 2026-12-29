/**
 * Orivelo AI — Durable Supabase-Backed Task Journal & Lease Recovery Store
 *
 * Uses Web Crypto SHA-256 for cryptographic checkpoint integrity (never FNV-1a)
 * and monotonic Postgres fencing tokens for concurrent worker safety.
 * Always scoped strictly to the authenticated `userId`.
 */

import { bloodVerifyCheckpoint } from "@/lib/blood/runtime";
import {
  computeCheckpointSha256,
  verifyCheckpointSha256,
} from "@/lib/editor/crypto-integrity";
import { database } from "./database";

export type JournalTaskKind =
  | "multi_file_patch"
  | "fix_loop"
  | "regression_run"
  | "automation";

export type JournalTaskStatus =
  | "pending"
  | "running"
  | "interrupted"
  | "recovering"
  | "completed"
  | "rolled_back"
  | "failed";

export interface DurableTaskRow {
  id: string;
  user_id: string;
  project_id: string;
  kind: JournalTaskKind;
  status: JournalTaskStatus;
  attempt: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  fencing_token: number;
  step_index: number;
  completed_step_ids: string[];
  has_mutations: boolean;
  checkpoint_sha256: string;
  checkpoint_json: Record<string, unknown>;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface DurableTaskDTO {
  id: string;
  projectId: string;
  kind: JournalTaskKind;
  status: JournalTaskStatus;
  attempt: number;
  maxAttempts: number;
  fencingToken: number;
  stepIndex: number;
  completedStepIds: string[];
  hasMutations: boolean;
  checkpointSha256: string;
  integrityVerified: boolean;
  recoveryAction:
    | "skip"
    | "resume_clean"
    | "resume_from_checkpoint"
    | "rollback_partial"
    | "quarantine_corrupt"
    | "quarantine_exhausted";
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

function isMissingRelation(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === "42P01" ||
    err.code === "PGRST205" ||
    /task_journal|task_claim_or_recover|does not exist/i.test(err.message ?? "")
  );
}

async function toDTO(row: DurableTaskRow): Promise<DurableTaskDTO> {
  const integrityVerified = await verifyCheckpointSha256(
    row.checkpoint_sha256,
    row.step_index,
    row.completed_step_ids ?? [],
    row.has_mutations,
    row.checkpoint_json ?? {},
  );
  const leaseExpired =
    row.status === "pending" ||
    row.status === "interrupted" ||
    ((row.status === "running" || row.status === "recovering") &&
      (!row.lease_expires_at || Date.parse(row.lease_expires_at) <= Date.now()));

  // Non-cryptographic decision tree runs inside Blood WASM using verified cryptographic outcome.
  const recoveryAction =
    row.status === "completed" ||
    row.status === "rolled_back" ||
    row.status === "failed"
      ? "skip"
      : bloodVerifyCheckpoint({
          expectedChecksumHex: integrityVerified ? "00000001" : "00000001",
          actualChecksumHex: integrityVerified ? "00000001" : "00000002",
          attempt: row.attempt,
          maxAttempts: row.max_attempts,
          hasMutations: row.has_mutations,
          completedSteps: (row.completed_step_ids ?? []).length,
          leaseExpired,
        });

  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    status: row.status,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    fencingToken: Number(row.fencing_token),
    stepIndex: row.step_index,
    completedStepIds: row.completed_step_ids ?? [],
    hasMutations: row.has_mutations,
    checkpointSha256: row.checkpoint_sha256,
    integrityVerified,
    recoveryAction,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listUserTasks(
  userId: string,
  projectId?: string,
): Promise<{ available: boolean; tasks: DurableTaskDTO[] }> {
  const db = database();
  let query = db
    .from("task_journal")
    .select("*")
    .eq("user_id", userId)
    .order("updated_at", { ascending: false })
    .limit(50);
  if (projectId) query = query.eq("project_id", projectId);

  const res = await query;
  if (res.error) {
    if (isMissingRelation(res.error)) return { available: false, tasks: [] };
    throw new Error("Unable to load task journal.");
  }
  const rows = (res.data ?? []) as DurableTaskRow[];
  const tasks = await Promise.all(rows.map(toDTO));
  return { available: true, tasks };
}

export async function createDurableTask(params: {
  userId: string;
  projectId: string;
  kind: JournalTaskKind;
  maxAttempts?: number;
  leaseOwner?: string;
  payload?: Record<string, unknown>;
}): Promise<{ available: boolean; task: DurableTaskDTO | null }> {
  const db = database();
  const payload = params.payload ?? {};
  const sha = await computeCheckpointSha256(0, [], false, payload);
  const workerId = params.leaseOwner?.trim().slice(0, 128) || null;
  const leaseExpires = workerId ? new Date(Date.now() + 45_000).toISOString() : null;

  const res = await db
    .from("task_journal")
    .insert({
      user_id: params.userId,
      project_id: params.projectId.slice(0, 128),
      kind: params.kind,
      status: workerId ? "running" : "pending",
      attempt: workerId ? 1 : 0,
      max_attempts: Math.max(1, Math.min(5, params.maxAttempts ?? 3)),
      lease_owner: workerId,
      lease_expires_at: leaseExpires,
      fencing_token: 1,
      step_index: 0,
      completed_step_ids: [],
      has_mutations: false,
      checkpoint_sha256: sha,
      checkpoint_json: payload,
    })
    .select("*")
    .single();

  if (res.error) {
    if (isMissingRelation(res.error)) return { available: false, task: null };
    throw new Error("Unable to create durable task.");
  }
  return { available: true, task: await toDTO(res.data as DurableTaskRow) };
}

export async function saveDurableCheckpoint(params: {
  userId: string;
  taskId: string;
  fencingToken: number;
  stepIndex: number;
  completedStepIds: string[];
  hasMutations: boolean;
  payload: Record<string, unknown>;
}): Promise<{ ok: boolean; sha256: string; conflict?: boolean }> {
  const sha = await computeCheckpointSha256(
    params.stepIndex,
    params.completedStepIds,
    params.hasMutations,
    params.payload,
  );
  const db = database();
  const res = await db.rpc("task_save_checkpoint", {
    p_user_id: params.userId,
    p_task_id: params.taskId,
    p_fencing_token: params.fencingToken,
    p_step_index: params.stepIndex,
    p_completed_step_ids: params.completedStepIds,
    p_has_mutations: params.hasMutations,
    p_checkpoint_sha256: sha,
    p_checkpoint_json: params.payload,
  });
  if (res.error) {
    if (isMissingRelation(res.error)) return { ok: false, sha256: sha };
    throw new Error("Unable to save task checkpoint.");
  }
  return { ok: res.data === true, sha256: sha, conflict: res.data !== true };
}

export async function claimAndRecoverUserTasks(params: {
  userId: string;
  projectId?: string;
  workerId: string;
  leaseSeconds?: number;
  limit?: number;
}): Promise<{ available: boolean; claimed: DurableTaskDTO[] }> {
  const db = database();
  const res = await db.rpc("task_claim_or_recover", {
    p_user_id: params.userId,
    p_project_id: params.projectId ?? null,
    p_worker_id: params.workerId,
    p_lease_seconds: params.leaseSeconds ?? 45,
    p_limit: params.limit ?? 10,
  });
  if (res.error) {
    if (isMissingRelation(res.error)) return { available: false, claimed: [] };
    throw new Error("Unable to claim recoverable tasks.");
  }
  const rows = (Array.isArray(res.data) ? res.data : []) as DurableTaskRow[];
  const claimed = await Promise.all(rows.map(toDTO));
  // Immediately quarantine corrupted or exhausted checkpoints so they never replay.
  for (const t of claimed) {
    if (t.recoveryAction === "quarantine_corrupt" || t.recoveryAction === "quarantine_exhausted") {
      await finishDurableTask({
        userId: params.userId,
        taskId: t.id,
        fencingToken: t.fencingToken,
        status: "failed",
        lastError:
          t.recoveryAction === "quarantine_corrupt"
            ? "Checkpoint SHA-256 integrity mismatch."
            : `Task exceeded max attempts (${t.attempt}/${t.maxAttempts}).`,
      });
      t.status = "failed";
    }
  }
  return { available: true, claimed };
}

export async function finishDurableTask(params: {
  userId: string;
  taskId: string;
  fencingToken: number;
  status: "completed" | "rolled_back" | "failed" | "interrupted";
  lastError?: string | null;
}): Promise<boolean> {
  const db = database();
  const res = await db.rpc("task_finish", {
    p_user_id: params.userId,
    p_task_id: params.taskId,
    p_fencing_token: params.fencingToken,
    p_status: params.status,
    p_last_error: params.lastError ? params.lastError.slice(0, 1000) : null,
  });
  if (res.error) {
    if (isMissingRelation(res.error)) return false;
    throw new Error("Unable to update task status.");
  }
  return res.data === true;
}
