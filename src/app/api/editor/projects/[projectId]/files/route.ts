import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { validateEditorPath } from "@/lib/editor/paths";
import {
  fileActionSchema,
  mapEditorDbError,
  saveEditorFileRecord,
  saveFileSchema,
  uuidSchema,
} from "@/server/editor";

function extractProjectId(req: Request): string {
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  // /api/editor/projects/[projectId]/files
  const idx = segments.indexOf("projects");
  const raw = idx >= 0 ? (segments[idx + 1] ?? "") : "";
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid project ID.");
  return parsed.data;
}

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const url = new URL(req.url);
  const rawPath = url.searchParams.get("path");

  if (rawPath !== null) {
    const check = validateEditorPath(rawPath);
    if (!check.ok) throw new Problem(400, check.reason, { code: "invalid_path" });
    const { data, error } = await client
      .from("editor_files")
      .select("id,project_id,path,kind,language,content,byte_size,content_hash,revision,updated_at")
      .eq("user_id", id)
      .eq("project_id", projectId)
      .eq("path", check.path)
      .maybeSingle();
    if (error) mapEditorDbError(error);
    if (!data) throw new Problem(404, "File not found.");
    const row = data as Record<string, unknown>;
    return {
      file: {
        id: String(row.id),
        projectId: String(row.project_id),
        path: String(row.path),
        kind: row.kind === "folder" ? "folder" : "file",
        language: String(row.language ?? "plaintext"),
        content: String(row.content ?? ""),
        byteSize: Number(row.byte_size ?? 0),
        contentHash: String(row.content_hash ?? ""),
        revision: Number(row.revision ?? 1),
        updatedAt: String(row.updated_at),
        loaded: true,
      },
    };
  }

  const { data, error } = await client
    .from("editor_files")
    .select("id,project_id,path,kind,language,byte_size,content_hash,revision,updated_at")
    .eq("user_id", id)
    .eq("project_id", projectId)
    .order("path", { ascending: true });
  if (error) mapEditorDbError(error);
  return {
    files: (data ?? []).map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: String(row.id),
        projectId: String(row.project_id),
        path: String(row.path),
        kind: row.kind === "folder" ? "folder" : "file",
        language: String(row.language ?? "plaintext"),
        content: "",
        byteSize: Number(row.byte_size ?? 0),
        contentHash: String(row.content_hash ?? ""),
        revision: Number(row.revision ?? 1),
        updatedAt: String(row.updated_at),
        loaded: row.kind === "folder",
      };
    }),
  };
});

export const PUT = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rl = await checkDistributedRateLimit("editor-write", id, 120, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many file saves. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, saveFileSchema, 600 * 1024);
  const saved = await saveEditorFileRecord(client, projectId, input);
  return { file: saved };
});

export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rl = await checkDistributedRateLimit("editor-write", id, 60, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many file operations. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, fileActionSchema, 2 * 1024 * 1024);

  if (input.action === "rename") {
    const { data, error } = await client.rpc("editor_rename_path", {
      p_project_id: projectId,
      p_old_path: input.oldPath,
      p_new_path: input.newPath,
    });
    if (error) mapEditorDbError(error);
    const row = Array.isArray(data) ? data[0] : data;
    return {
      movedCount: Number(row?.moved_count ?? 0),
      projectRevision: Number(row?.project_revision ?? 1),
    };
  }

  // Bounded batch import (client chunks large ZIPs safely under Worker CPU limits)
  const saved = [];
  for (const item of input.files) {
    const rec = await saveEditorFileRecord(client, projectId, {
      path: item.path,
      kind: item.kind,
      content: item.content,
      language: item.language,
      summary: "ZIP import",
    });
    saved.push(rec);
  }
  return { savedCount: saved.length, files: saved };
});

export const DELETE = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rl = await checkDistributedRateLimit("editor-write", id, 120, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many delete requests. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const rawPath = new URL(req.url).searchParams.get("path") ?? "";
  const check = validateEditorPath(rawPath);
  if (!check.ok) throw new Problem(400, check.reason, { code: "invalid_path" });

  const { data, error } = await client.rpc("editor_delete_path", {
    p_project_id: projectId,
    p_path: check.path,
  });
  if (error) mapEditorDbError(error);
  const row = Array.isArray(data) ? data[0] : data;
  return {
    deletedCount: Number(row?.deleted_count ?? 0),
    projectRevision: Number(row?.project_revision ?? 1),
  };
});
