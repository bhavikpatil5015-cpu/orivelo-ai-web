import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { EDITOR_LIMITS } from "@/lib/editor/paths";
import { buildTemplateFiles } from "@/lib/editor/templates";
import {
  createProjectSchema,
  mapEditorDbError,
  saveEditorFileRecord,
  serializeProject,
} from "@/server/editor";

export const GET = route(async (req) => {
  const { client, id } = await identity(req);
  const { data, error } = await client
    .from("editor_projects")
    .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
    .eq("user_id", id)
    .order("updated_at", { ascending: false })
    .limit(EDITOR_LIMITS.MAX_PROJECTS_PER_USER);

  if (error) mapEditorDbError(error);
  return {
    projects: (data ?? []).map((row) => serializeProject(row as Record<string, unknown>)),
  };
});

export const POST = route(async (req) => {
  const { client, id } = await identity(req);
  const rl = await checkDistributedRateLimit("editor-project-create", id, 20, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many projects created. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, createProjectSchema, 16 * 1024);

  const countRes = await client
    .from("editor_projects")
    .select("id", { count: "exact", head: true })
    .eq("user_id", id);
  if (countRes.error) mapEditorDbError(countRes.error);
  if ((countRes.count ?? 0) >= EDITOR_LIMITS.MAX_PROJECTS_PER_USER) {
    throw new Problem(413, `You have reached the limit of ${EDITOR_LIMITS.MAX_PROJECTS_PER_USER} projects.`, {
      code: "quota_exceeded",
    });
  }

  const { data, error } = await client
    .from("editor_projects")
    .insert({
      user_id: id,
      name: input.name,
      description: input.description,
    })
    .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
    .single();
  if (error) mapEditorDbError(error);

  const project = serializeProject(data as Record<string, unknown>);
  const starterFiles = buildTemplateFiles(input.template ?? "typescript", input.name);
  const createdFiles = [];
  for (const file of starterFiles) {
    const saved = await saveEditorFileRecord(client, project.id, {
      path: file.path,
      kind: "file",
      content: file.content,
      language: file.language,
      summary: "Initial template",
    });
    createdFiles.push({
      ...saved,
      projectId: project.id,
      content: file.content,
      loaded: true,
    });
  }
  return { project, files: createdFiles };
});
