import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { validateEditorPath } from "@/lib/editor/paths";
import {
  mapEditorDbError,
  restoreRevisionSchema,
  saveEditorFileRecord,
  uuidSchema,
} from "@/server/editor";

function extractProjectId(req: Request): string {
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  const idx = segments.indexOf("projects");
  const raw = idx >= 0 ? (segments[idx + 1] ?? "") : "";
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid project ID.");
  return parsed.data;
}

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rawPath = new URL(req.url).searchParams.get("path") ?? "";
  const check = validateEditorPath(rawPath);
  if (!check.ok) throw new Problem(400, check.reason, { code: "invalid_path" });

  const fileRes = await client
    .from("editor_files")
    .select("id,revision")
    .eq("user_id", id)
    .eq("project_id", projectId)
    .eq("path", check.path)
    .maybeSingle();
  if (fileRes.error) mapEditorDbError(fileRes.error);
  if (!fileRes.data) return { revisions: [] };

  const revRes = await client
    .from("editor_file_revisions")
    .select("id,file_id,project_id,revision,content,byte_size,content_hash,summary,created_at")
    .eq("user_id", id)
    .eq("project_id", projectId)
    .eq("file_id", String(fileRes.data.id))
    .order("revision", { ascending: false })
    .limit(20);
  if (revRes.error) mapEditorDbError(revRes.error);

  return {
    revisions: (revRes.data ?? []).map((r) => {
      const row = r as Record<string, unknown>;
      return {
        id: String(row.id),
        fileId: String(row.file_id),
        projectId: String(row.project_id),
        revision: Number(row.revision),
        content: String(row.content ?? ""),
        byteSize: Number(row.byte_size ?? 0),
        contentHash: String(row.content_hash ?? ""),
        summary: String(row.summary ?? ""),
        createdAt: String(row.created_at),
      };
    }),
  };
});

export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  const projectId = extractProjectId(req);
  const rl = await checkDistributedRateLimit("editor-write", id, 60, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many restores. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, restoreRevisionSchema, 8 * 1024);

  const fileRes = await client
    .from("editor_files")
    .select("id,language,revision")
    .eq("user_id", id)
    .eq("project_id", projectId)
    .eq("path", input.path)
    .maybeSingle();
  if (fileRes.error) mapEditorDbError(fileRes.error);
  if (!fileRes.data) throw new Problem(404, "File not found.");

  const revRes = await client
    .from("editor_file_revisions")
    .select("content")
    .eq("user_id", id)
    .eq("project_id", projectId)
    .eq("file_id", String(fileRes.data.id))
    .eq("revision", input.revision)
    .maybeSingle();
  if (revRes.error) mapEditorDbError(revRes.error);
  if (!revRes.data) throw new Problem(404, "Revision not found.");

  const content = String(revRes.data.content ?? "");
  const saved = await saveEditorFileRecord(client, projectId, {
    path: input.path,
    kind: "file",
    content,
    language: String(fileRes.data.language ?? "plaintext"),
    expectedRevision: Number(fileRes.data.revision),
    summary: `Restored from r${input.revision}`,
  });

  return { file: { ...saved, content, loaded: true } };
});
