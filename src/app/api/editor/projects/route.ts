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

// Bounded per-isolate idempotency cache to prevent duplicate project rows on retries.
const projectIdempotencyCache = new Map<string, { projectId: string; expiresAt: number }>();
const IDEMPOTENCY_TTL_MS = 10 * 60_000;

function lookupCachedProjectId(cacheKey: string): string | null {
  const now = Date.now();
  const entry = projectIdempotencyCache.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    projectIdempotencyCache.delete(cacheKey);
    return null;
  }
  return entry.projectId;
}

function storeCachedProjectId(cacheKey: string, projectId: string) {
  const now = Date.now();
  if (projectIdempotencyCache.size > 500) {
    for (const [k, v] of projectIdempotencyCache.entries()) {
      if (v.expiresAt <= now) projectIdempotencyCache.delete(k);
    }
  }
  projectIdempotencyCache.set(cacheKey, {
    projectId,
    expiresAt: now + IDEMPOTENCY_TTL_MS,
  });
}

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
  const idempotencyKey = (
    req.headers.get("idempotency-key")?.trim() ||
    input.idempotencyKey?.trim() ||
    ""
  ).slice(0, 128);
  const cacheKey = idempotencyKey ? `${id}::${idempotencyKey}` : "";

  const loadExistingProjectWithFiles = async (projectId: string) => {
    const { data: existingProj } = await client
      .from("editor_projects")
      .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
      .eq("user_id", id)
      .eq("id", projectId)
      .maybeSingle();
    if (!existingProj) return null;
    const { data: existingFiles } = await client
      .from("editor_files")
      .select("id,project_id,path,kind,language,content,byte_size,content_hash,revision,updated_at")
      .eq("user_id", id)
      .eq("project_id", projectId)
      .order("path", { ascending: true });
    return {
      project: serializeProject(existingProj as Record<string, unknown>),
      files: (existingFiles ?? []).map((f) => ({
        id: String(f.id),
        projectId: String(f.project_id),
        path: String(f.path),
        kind: f.kind === "folder" ? "folder" : "file",
        language: String(f.language ?? "plaintext"),
        content: String(f.content ?? ""),
        byteSize: Number(f.byte_size ?? 0),
        contentHash: String(f.content_hash ?? ""),
        revision: Number(f.revision ?? 1),
        updatedAt: String(f.updated_at),
        loaded: true,
      })),
      deduplicated: true,
    };
  };

  if (idempotencyKey) {
    // 1. Durable cross-Worker lookup in PostgreSQL `editor_projects.metadata->>'idempotencyKey'`.
    const { data: durableHit } = await client
      .from("editor_projects")
      .select("id")
      .eq("user_id", id)
      .filter("metadata->>idempotencyKey", "eq", idempotencyKey)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (durableHit?.id) {
      const existing = await loadExistingProjectWithFiles(String(durableHit.id));
      if (existing) {
        storeCachedProjectId(cacheKey, String(durableHit.id));
        return existing;
      }
    }
    // 2. Fast-path in-isolate cache (only supplementary hint; DB is source of truth).
    const cachedId = lookupCachedProjectId(cacheKey);
    if (cachedId) {
      const existing = await loadExistingProjectWithFiles(cachedId);
      if (existing) return existing;
    }
  }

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
      metadata: idempotencyKey ? { idempotencyKey } : {},
    })
    .select("id,user_id,name,description,default_branch,revision,created_at,updated_at")
    .single();
  if (error) {
    // Concurrent insert race hit unique index on (user_id, metadata->>'idempotencyKey').
    if (idempotencyKey && String((error as { code?: string }).code ?? "") === "23505") {
      const { data: winner } = await client
        .from("editor_projects")
        .select("id")
        .eq("user_id", id)
        .filter("metadata->>idempotencyKey", "eq", idempotencyKey)
        .limit(1)
        .maybeSingle();
      if (winner?.id) {
        const existing = await loadExistingProjectWithFiles(String(winner.id));
        if (existing) {
          storeCachedProjectId(cacheKey, String(winner.id));
          return existing;
        }
      }
    }
    mapEditorDbError(error);
  }

  const project = serializeProject(data as Record<string, unknown>);
  if (cacheKey) storeCachedProjectId(cacheKey, project.id);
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
