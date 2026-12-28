import { z } from "zod";
import { identity } from "@/server/auth";
import { body, route, Problem } from "@/server/security";
import { normalizeSafeRelPath } from "@/lib/linux-actions";

const key = z.string().regex(/^[\w-]{1,100}$/);
const path = z.string().min(1).max(200).refine(p =>
  normalizeSafeRelPath(p) === p && !["__proto__", "constructor", "prototype"].includes(p));
const schema = z.object({
  project: key, session: key, revision: z.number().int().nonnegative(),
  title: z.string().min(1).max(100),
  runtime: z.enum(["static", "webcontainer", "linux"]),
  changes: z.record(path, z.string().max(262144).nullable()),
  pending: z.array(path).max(120),
  complete: z.boolean(),
  events: z.array(z.object({
    seq: z.number().int().positive(),
    type: z.enum(["file.committed", "verification.failed", "verification.passed", "model.recovery"]),
    detail: z.string().max(240), at: z.number().int().nonnegative(),
  }).strict()).max(64).optional(),
}).strict();

export const GET = route(async req => {
  const { client, id } = await identity(req);
  const project = key.safeParse(new URL(req.url).searchParams.get("project"));
  if (!project.success) throw new Problem(400, "Invalid project.");
  const [files, checkpoint] = await Promise.all([
    client.from("studio_projects").select("revision,files,name").eq("owner_id", id).eq("id", project.data).maybeSingle(),
    client.from("project_execution_checkpoints").select("state").eq("owner_id", id).eq("project_id", project.data).maybeSingle(),
  ]);
  if (files.error || checkpoint.error) throw new Problem(503, "Project storage unavailable.");
  const revision = Number(files.data?.revision ?? 0);
  const state = checkpoint.data?.state;
  return { revision, files: files.data?.files ?? {}, title: files.data?.name,
    pending: state?.revision === revision && !state.complete ? state.pending : [] };
});

export const POST = route(async req => {
  const { client, id } = await identity(req);
  const data = await body(req, schema, 2_000_000);
  let revision = data.revision;
  if (Object.keys(data.changes).length) {
    const saved = await client.rpc("studio_push", {
      project_id: data.project, title: data.title, expected: revision,
      changes: data.changes, remove_project: false,
    });
    if (saved.error) {
      if (/revision conflict/i.test(saved.error.message)) throw new Problem(409, "Cloud project changed.");
      throw new Problem(503, "Could not save project files.");
    }
    revision = Number(saved.data);
  } else {
    // A checkpoint must not announce successful delivery after its files were
    // deleted or replaced by another session. No data is restored on conflict.
    const current = await client.from("studio_projects").select("revision").eq("owner_id", id).eq("id", data.project).maybeSingle();
    if (current.error) throw new Problem(503, "Project storage unavailable.");
    if (!current.data || Number(current.data.revision) !== revision) throw new Problem(409, "Cloud project changed.");
  }
  const checkpoint = await client.rpc("project_checkpoint_upsert", {
    p_project_id: data.project, p_session_id: data.session, p_runtime: data.runtime,
    p_state: { revision, pending: data.pending, complete: data.complete, ...(data.events ? { events: data.events } : {}) },
  });
  return { revision, checkpointSaved: !checkpoint.error };
});

