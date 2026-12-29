import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import {
  mapEditorDbError,
  serializeProject,
  updateProjectSchema,
  uuidSchema,
} from "@/server/editor";

function extractProjectId(req: Request): string {
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  const raw = segments.at(-1) ?? "";
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid project ID.");
  return parsed.data;
}

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const includeContent = new URL(req.url).searchParams.get("content") === "1";

  const [projRes, filesRes] = await Promise.all([
    client
      .from("editor_projects")
      .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
      .eq("user_id", id)
      .eq("id", projectId)
      .maybeSingle(),
    client
      .from("editor_files")
      .select(
        includeContent
          ? "id,project_id,path,kind,language,content,byte_size,content_hash,revision,updated_at"
          : "id,project_id,path,kind,language,byte_size,content_hash,revision,updated_at",
      )
      .eq("user_id", id)
      .eq("project_id", projectId)
      .order("path", { ascending: true }),
  ]);

  if (projRes.error) mapEditorDbError(projRes.error);
  if (!projRes.data) throw new Problem(404, "Project not found.");
  if (filesRes.error) mapEditorDbError(filesRes.error);

  const files = ((filesRes.data ?? []) as unknown as Array<Record<string, unknown>>).map((row) => ({
    id: String(row.id),
    projectId: String(row.project_id),
    path: String(row.path),
    kind: row.kind === "folder" ? ("folder" as const) : ("file" as const),
    language: String(row.language ?? "plaintext"),
    content: includeContent ? String(row.content ?? "") : "",
    byteSize: Number(row.byte_size ?? 0),
    contentHash: String(row.content_hash ?? ""),
    revision: Number(row.revision ?? 1),
    updatedAt: String(row.updated_at),
    loaded: includeContent || row.kind === "folder",
  }));

  return {
    project: serializeProject(projRes.data as Record<string, unknown>),
    files,
  };
});

export const PATCH = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rl = await checkDistributedRateLimit("editor-write", id, 120, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many edits. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, updateProjectSchema, 8 * 1024);
  if (input.name === undefined && input.description === undefined) {
    throw new Problem(400, "Provide a name or description to update.");
  }

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (input.name !== undefined) patch.name = input.name;
  if (input.description !== undefined) patch.description = input.description;

  const { data, error } = await client
    .from("editor_projects")
    .update(patch)
    .eq("user_id", id)
    .eq("id", projectId)
    .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
    .maybeSingle();
  if (error) mapEditorDbError(error);
  if (!data) throw new Problem(404, "Project not found.");
  return { project: serializeProject(data as Record<string, unknown>) };
});

export const DELETE = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const { error, count } = await client
    .from("editor_projects")
    .delete({ count: "exact" })
    .eq("user_id", id)
    .eq("id", projectId);
  if (error) mapEditorDbError(error);
  if (!count) throw new Problem(404, "Project not found.");
  return { ok: true, id: projectId };
});
