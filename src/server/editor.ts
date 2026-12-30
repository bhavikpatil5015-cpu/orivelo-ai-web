/**
 * Orivelo AI — Server helpers for Phase 7.1 AI Code Editor APIs
 *
 * Uses the caller's authenticated Supabase client so PostgreSQL RLS
 * (`user_id = (select auth.uid())`) enforces strict per-user isolation.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import {
  EDITOR_LIMITS,
  computeContentHash,
  detectLanguageFromPath,
  utf8ByteLength,
  validateEditorPath,
} from "../lib/editor/paths.ts";
import {
  MUTATING_EDITOR_TOOLS,
  type EditorToolContinuationPayload,
} from "../lib/editor/tool-loop.ts";
import { verifyCheckpointSha256 } from "../lib/editor/crypto-integrity.ts";
import { Problem } from "./security.ts";

export const uuidSchema = z.string().uuid();

export const editorPathSchema = z
  .string()
  .min(1)
  .max(EDITOR_LIMITS.MAX_PATH_LENGTH)
  .refine((val) => validateEditorPath(val).ok, {
    message: "Invalid or unsafe file path.",
  });

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  template: z
    .enum(["empty", "typescript", "python", "web", "sql-notes"])
    .optional(),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
});

export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(500).optional(),
});

export const saveFileSchema = z.object({
  path: editorPathSchema,
  kind: z.enum(["file", "folder"]).default("file"),
  content: z.string().max(EDITOR_LIMITS.MAX_FILE_BYTES).default(""),
  language: z.string().trim().min(1).max(40).optional(),
  expectedRevision: z.int().min(1).nullable().optional(),
  summary: z.string().max(200).optional(),
});

export const fileActionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("rename"),
    oldPath: editorPathSchema,
    newPath: editorPathSchema,
  }),
  z.object({
    action: z.literal("batch_import"),
    files: z
      .array(
        z.object({
          path: editorPathSchema,
          kind: z.enum(["file", "folder"]).default("file"),
          content: z.string().max(EDITOR_LIMITS.MAX_FILE_BYTES).default(""),
          language: z.string().trim().min(1).max(40).optional(),
        }),
      )
      .min(1)
      .max(100),
  }),
]);

export const restoreRevisionSchema = z.object({
  path: editorPathSchema,
  revision: z.int().min(1),
});

export function mapEditorDbError(err: unknown): never {
  const e = (err && typeof err === "object" ? err : {}) as {
    code?: string;
    message?: string;
  };
  const code = String(e.code ?? "");
  const msg = String(e.message ?? "");

  if (
    code === "PGRST205" ||
    code === "PGRST202" ||
    code === "42P01" ||
    code === "42883" ||
    /relation.*editor_.*does not exist|could not find the table.*editor_|could not find the function.*editor_/i.test(
      msg,
    )
  ) {
    throw new Problem(
      503,
      "Editor cloud tables are not migrated yet. Changes remain saved locally in your browser.",
      { code: "migration_pending" },
    );
  }
  if (msg.includes("editor_revision_conflict") || code === "40001") {
    throw new Problem(
      409,
      "This file was modified elsewhere. Refresh to review the latest revision.",
      { code: "revision_conflict" },
    );
  }
  if (msg.includes("editor_path_conflict") || code === "23505") {
    throw new Problem(409, "A file or folder already exists at that path.", {
      code: "path_conflict",
    });
  }
  if (msg.includes("editor_project_not_found") || code === "42501") {
    throw new Problem(404, "Project not found.", { code: "not_found" });
  }
  if (msg.includes("editor_path_not_found") || code === "P0002") {
    throw new Problem(404, "File or folder not found.", { code: "not_found" });
  }
  if (msg.includes("operation identity conflict")) {
    throw new Problem(
      409,
      "Operation ID was already used with different inputs.",
      { code: "operation_conflict" },
    );
  }
  if (
    msg.includes("editor_project_file_limit") ||
    msg.includes("editor_project_size_limit") ||
    msg.includes("editor_file_too_large") ||
    msg.includes("editor_receipt_limit")
  ) {
    throw new Problem(413, "Project, file size, or operation receipt quota exceeded.", {
      code: "quota_exceeded",
    });
  }
  if (
    msg.includes("editor_invalid_path") ||
    msg.includes("editor_cannot_move_into_self") ||
    msg.includes("editor_kind_mismatch") ||
    code === "22023"
  ) {
    throw new Problem(400, "Invalid path or file operation.", {
      code: "invalid_path",
    });
  }
  throw new Problem(503, "Editor storage is temporarily unavailable.", {
    code: "editor_storage_error",
  });
}

export async function saveEditorFileRecord(
  client: SupabaseClient,
  projectId: string,
  input: {
    path: string;
    kind: "file" | "folder";
    content: string;
    language?: string;
    expectedRevision?: number | null;
    summary?: string;
  },
) {
  const checked = validateEditorPath(input.path);
  if (!checked.ok) {
    throw new Problem(400, checked.reason, { code: "invalid_path" });
  }
  const cleanContent = input.kind === "folder" ? "" : input.content;
  const bytes = utf8ByteLength(cleanContent);
  if (bytes > EDITOR_LIMITS.MAX_FILE_BYTES) {
    throw new Problem(413, "File exceeds the 512 KiB limit.", {
      code: "quota_exceeded",
    });
  }
  const language = input.language?.trim() || detectLanguageFromPath(checked.path);
  const hash = input.kind === "folder" ? "" : await computeContentHash(cleanContent);

  const { data, error } = await client.rpc("editor_save_file", {
    p_project_id: projectId,
    p_path: checked.path,
    p_kind: input.kind,
    p_content: cleanContent,
    p_language: language,
    p_content_hash: hash,
    p_expected_revision: input.expectedRevision ?? null,
    p_summary: input.summary ?? "",
  });
  if (error) mapEditorDbError(error);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row) {
    throw new Problem(503, "Failed to save file.");
  }
  return {
    id: String(row.file_id),
    path: checked.path,
    kind: input.kind,
    language,
    byteSize: Number(row.byte_size ?? bytes),
    contentHash: hash,
    revision: Number(row.file_revision ?? 1),
    projectRevision: Number(row.project_revision ?? 1),
    updatedAt: String(row.updated_at ?? new Date().toISOString()),
  };
}

export function serializeProject(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    userId: String(row.user_id),
    name: String(row.name),
    description: String(row.description ?? ""),
    defaultBranch: String(row.default_branch ?? "main"),
    revision: Number(row.revision ?? 1),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

/**
 * Independently verifies client-reported mutating editor tool results against
 * PostgreSQL using the caller's authenticated RLS Supabase client.
 *
 * Zero-trust guarantee: forged client `toolContinuation` payloads can NEVER
 * unlock `allowVerifiedEditorClaims` in `verification.ts` unless every claimed
 * cloud mutation actually exists in the caller's own project tables.
 */
export async function verifyClaimedEditorMutations(
  client: SupabaseClient,
  userId: string,
  continuation?: EditorToolContinuationPayload,
  expectedProjectId?: string,
): Promise<boolean> {
  if (!continuation?.toolResults?.length) return false;
  // Partial failures or pending approvals must NEVER unlock broad "files edited" claims.
  const anyMutatingFailedOrPending = continuation.toolResults.some(
    (r) =>
      MUTATING_EDITOR_TOOLS.has(r.tool) &&
      (!r.ok || Boolean(r.requiresApproval)),
  );
  if (anyMutatingFailedOrPending) return false;

  const claimed = continuation.toolResults.filter(
    (r) =>
      r.ok &&
      !r.requiresApproval &&
      r.syncMode === "cloud" &&
      MUTATING_EDITOR_TOOLS.has(r.tool) &&
      r.tool !== "delete_file",
  );
  if (claimed.length === 0) return false;

  try {
    let confirmed = 0;
    for (const item of claimed) {
      const pidParsed = uuidSchema.safeParse(item.projectId ?? "");
      if (!pidParsed.success) return false;
      const projectId = pidParsed.data;
      if (expectedProjectId && projectId !== expectedProjectId) return false;
      if (continuation.projectId && projectId !== continuation.projectId) return false;

      if (item.tool === "create_project") {
        const { data, error } = await client
          .from("editor_projects")
          .select("id")
          .eq("user_id", userId)
          .eq("id", projectId)
          .maybeSingle();
        if (error || !data) return false;
        confirmed += 1;
        continue;
      }

      const paths = item.paths?.length
        ? item.paths
        : item.path
          ? [item.path]
          : [];
      if (paths.length === 0) return false;
      const validPaths: string[] = [];
      for (const p of paths) {
        const checked = validateEditorPath(p);
        if (!checked.ok) return false;
        validPaths.push(checked.path);
      }

      const { data, error } = await client
        .from("editor_files")
        .select("path,revision")
        .eq("user_id", userId)
        .eq("project_id", projectId)
        .in("path", validPaths);
      if (error || !data) return false;

      const byPath = new Map(
        data.map((row) => [String(row.path), Number(row.revision ?? 0)]),
      );
      for (const vp of validPaths) {
        const actualRev = byPath.get(vp);
        if (actualRev === undefined) return false;
        if (
          validPaths.length === 1 &&
          typeof item.revision === "number" &&
          actualRev !== item.revision
        ) {
          return false;
        }
        if (
          item.fileRevisions &&
          typeof item.fileRevisions[vp] === "number" &&
          actualRev !== item.fileRevisions[vp]
        ) {
          return false;
        }
      }
      confirmed += 1;
    }
    return confirmed > 0;
  } catch {
    return false;
  }
}

/**
 * Zero-trust execution evidence verification.
 * NEVER trusts client-supplied `ok`, `executionMode`, `compilerExecuted`, or test counts alone.
 * Every claimed executed `run_tests` / `run_file` MUST be backed by a persisted, SHA-256
 * verified `editor_trusted_execution` row owned by `(userId, projectId)` whose recorded file revisions
 * EXACTLY match the current PostgreSQL `editor_files` revisions. Fails closed on any error.
 */
export async function verifyClaimedTestRuns(
  client: SupabaseClient,
  userId: string,
  continuation?: EditorToolContinuationPayload,
  expectedProjectId?: string,
): Promise<boolean> {
  if (!continuation?.toolResults?.length) return false;
  const runEntries = continuation.toolResults.filter(
    (r) => r.tool === "run_tests" || r.tool === "run_file",
  );
  if (runEntries.length === 0) return false;

  // Reject immediately if ANY run failed, was static-only, unsupported, or lacks an evidenceId/projectId.
  for (const r of runEntries) {
    if (
      !r.ok ||
      r.executionMode !== "executed" ||
      r.compilerExecuted !== true ||
      !r.evidenceId ||
      !uuidSchema.safeParse(r.evidenceId).success ||
      !r.projectId ||
      !uuidSchema.safeParse(r.projectId).success
    ) {
      return false;
    }
    if (expectedProjectId && r.projectId !== expectedProjectId) return false;
    if (continuation.projectId && r.projectId !== continuation.projectId) return false;
  }

  try {
    for (const r of runEntries) {
      const projectId = r.projectId!;
      const evidenceId = r.evidenceId!;
      // Browser-journal rows are explicitly NOT trusted execution receipts.
      const { data: row, error } = await client
        .from("editor_trusted_execution")
        .select(
          "id,user_id,project_id,run_id,kind,status,step_index,completed_step_ids,has_mutations,checkpoint_sha256,checkpoint_json",
        )
        .eq("user_id", userId)
        .eq("project_id", projectId)
        .eq("id", evidenceId)
        .eq("kind", "regression_run")
        .eq("status", "completed")
        .maybeSingle();
      if (error || !row) return false;
      if (
        continuation.runId &&
        typeof (row as { run_id?: unknown }).run_id === "string" &&
        (row as { run_id: string }).run_id !== continuation.runId
      ) {
        return false;
      }

      const payload = (row.checkpoint_json ?? {}) as Record<string, unknown>;
      const integrityOk = await verifyCheckpointSha256(
        String(row.checkpoint_sha256 ?? ""),
        Number(row.step_index ?? 0),
        Array.isArray(row.completed_step_ids) ? (row.completed_step_ids as string[]) : [],
        Boolean(row.has_mutations),
        payload,
      );
      if (!integrityOk) return false;
      if (
        payload.ok !== true ||
        payload.executionMode !== "executed" ||
        payload.compilerExecuted !== true
      ) {
        return false;
      }
      if (
        continuation.runId &&
        typeof payload.runId === "string" &&
        payload.runId !== continuation.runId
      ) {
        return false;
      }
      // Bind evidence strictly to EXACT current file revisions in PostgreSQL so stale
      // or unrelated past test runs can NEVER validate newly edited files.
      const recordedRevs =
        payload.fileRevisions && typeof payload.fileRevisions === "object"
          ? (payload.fileRevisions as Record<string, unknown>)
          : null;
      if (!recordedRevs || Object.keys(recordedRevs).length === 0) return false;

      const revPaths = Object.keys(recordedRevs).filter((p) => validateEditorPath(p).ok);
      if (revPaths.length === 0) return false;
      const { data: currentFiles, error: filesErr } = await client
        .from("editor_files")
        .select("path,revision")
        .eq("user_id", userId)
        .eq("project_id", projectId)
        .eq("kind", "file");
      if (filesErr || !currentFiles) return false;

      const currentByPath = new Map(
        currentFiles.map((f) => [String(f.path), Number(f.revision ?? 0)]),
      );
      if (currentByPath.size !== revPaths.length) return false;
      for (const p of revPaths) {
        const expectedRev = Number(recordedRevs[p]);
        const actualRev = currentByPath.get(p);
        if (!Number.isInteger(expectedRev) || actualRev !== expectedRev) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

