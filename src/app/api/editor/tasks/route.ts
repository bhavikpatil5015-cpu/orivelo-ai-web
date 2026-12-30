import { z } from "zod";
import { identity } from "@/server/auth";
import {
  body,
  checkDistributedRateLimit,
  Problem,
  route,
} from "@/server/security";
import {
  claimAndRecoverUserTasks,
  createDurableTask,
  finishDurableTask,
  listUserTasks,
  saveDurableCheckpoint,
} from "@/server/task-journal";

const createSchema = z.object({
  action: z.literal("create"),
  projectId: z.string().trim().min(1).max(128),
  kind: z.enum(["multi_file_patch", "fix_loop", "regression_run", "automation"]),
  maxAttempts: z.int().min(1).max(5).optional(),
  leaseOwner: z.string().trim().min(1).max(128).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});

const checkpointSchema = z.object({
  action: z.literal("checkpoint"),
  taskId: z.string().uuid(),
  fencingToken: z.int().min(1),
  stepIndex: z.int().min(0).max(10_000),
  completedStepIds: z.array(z.string().max(240)).max(200),
  hasMutations: z.boolean(),
  payload: z.record(z.string(), z.unknown()).default({}),
});

const recoverSchema = z.object({
  action: z.literal("recover"),
  projectId: z.string().trim().min(1).max(128).optional(),
  workerId: z.string().trim().min(1).max(128).optional(),
  limit: z.int().min(1).max(20).optional(),
});

const finishSchema = z.object({
  action: z.literal("finish"),
  taskId: z.string().uuid(),
  fencingToken: z.int().min(1),
  status: z.enum(["completed", "rolled_back", "failed", "interrupted"]),
  lastError: z.string().max(1000).nullable().optional(),
});

const recordEvidenceSchema = z.object({
  action: z.literal("record_evidence"),
  projectId: z.string().uuid(),
  runId: z.string().max(120).optional(),
  tool: z.enum(["run_file", "run_tests"]),
  entryPath: z.string().max(240).optional(),
  executionMode: z.enum(["executed", "static-preflight-only", "unsupported"]),
  compilerExecuted: z.boolean(),
  ok: z.boolean(),
  exitCode: z.int().min(0).max(255).optional(),
  passed: z.int().min(0).max(1000).default(0),
  failed: z.int().min(0).max(1000).default(0),
  error: z.string().max(500).optional(),
});

const postSchema = z.discriminatedUnion("action", [
  createSchema,
  checkpointSchema,
  recoverSchema,
  finishSchema,
  recordEvidenceSchema,
]);

import { uuidSchema } from "@/server/editor";

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const rl = await checkDistributedRateLimit("editor_tasks_get", id, 60, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many requests. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const url = new URL(req.url);
  const projectId = url.searchParams.get("projectId")?.trim().slice(0, 128) || undefined;
  if (projectId && uuidSchema.safeParse(projectId).success) {
    const { data: proj } = await client
      .from("editor_projects")
      .select("id")
      .eq("user_id", id)
      .eq("id", projectId)
      .maybeSingle();
    if (!proj) throw new Problem(404, "Project not found.");
  }
  return await listUserTasks(id, projectId);
});

export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  const rl = await checkDistributedRateLimit("editor_tasks_post", id, 60, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many requests. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const payload = await body(req, postSchema, 128 * 1024);

  if (payload.action === "create") {
    if (uuidSchema.safeParse(payload.projectId).success) {
      const { data: proj } = await client
        .from("editor_projects")
        .select("id")
        .eq("user_id", id)
        .eq("id", payload.projectId)
        .maybeSingle();
      if (!proj) throw new Problem(404, "Project not found.");
    }
    return await createDurableTask({
      userId: id,
      projectId: payload.projectId,
      kind: payload.kind,
      maxAttempts: payload.maxAttempts,
      leaseOwner: payload.leaseOwner ?? `web-${id.slice(0, 8)}`,
      payload: payload.payload,
    });
  }

  if (payload.action === "checkpoint") {
    return await saveDurableCheckpoint({
      userId: id,
      taskId: payload.taskId,
      fencingToken: payload.fencingToken,
      stepIndex: payload.stepIndex,
      completedStepIds: payload.completedStepIds,
      hasMutations: payload.hasMutations,
      payload: payload.payload,
    });
  }

  if (payload.action === "recover") {
    return await claimAndRecoverUserTasks({
      userId: id,
      projectId: payload.projectId,
      workerId: payload.workerId ?? `recover-${crypto.randomUUID().slice(0, 8)}`,
      limit: payload.limit ?? 10,
    });
  }

  if (payload.action === "record_evidence") {
    const { data: proj } = await client
      .from("editor_projects")
      .select("id")
      .eq("user_id", id)
      .eq("id", payload.projectId)
      .maybeSingle();
    if (!proj) throw new Problem(404, "Project not found.");

    // Independently read EXACT current file revisions from PostgreSQL via RLS — never trust client revisions.
    const { data: currentFiles, error: filesErr } = await client
      .from("editor_files")
      .select("path,revision")
      .eq("user_id", id)
      .eq("project_id", payload.projectId)
      .eq("kind", "file");
    if (filesErr) throw new Problem(503, "Could not snapshot project revisions.");
    const fileRevisions: Record<string, number> = {};
    for (const row of currentFiles ?? []) {
      fileRevisions[String(row.path)] = Number(row.revision ?? 1);
    }

    const evidencePayload: Record<string, unknown> = {
      runId: payload.runId ?? null,
      tool: payload.tool,
      entryPath: payload.entryPath ?? null,
      executionMode: payload.executionMode,
      compilerExecuted: payload.compilerExecuted,
      runtimeSource: "browser-sandbox",
      ok: payload.ok,
      exitCode: payload.exitCode ?? (payload.ok ? 0 : 1),
      passed: payload.passed,
      failed: payload.failed,
      fileRevisions,
      ...(payload.error ? { error: payload.error } : {}),
    };
    const created = await createDurableTask({
      userId: id,
      projectId: payload.projectId,
      kind: "regression_run",
      maxAttempts: 1,
      leaseOwner: `evidence-${id.slice(0, 8)}`,
      payload: evidencePayload,
    });
    if (!created.available || !created.task) {
      return { available: false, evidenceId: null, fileRevisions };
    }
    const status =
      payload.ok && payload.executionMode === "executed" && payload.compilerExecuted
        ? "completed"
        : "failed";
    await finishDurableTask({
      userId: id,
      taskId: created.task.id,
      fencingToken: created.task.fencingToken,
      status,
      lastError: payload.error ?? null,
    });
    return {
      available: true,
      evidenceId: created.task.id,
      fileRevisions,
      status,
    };
  }

  const ok = await finishDurableTask({
    userId: id,
    taskId: payload.taskId,
    fencingToken: payload.fencingToken,
    status: payload.status,
    lastError: payload.lastError ?? null,
  });
  return { ok };
});
