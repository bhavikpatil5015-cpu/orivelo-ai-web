import { identity } from "@/server/auth";
import { body, route, Problem } from "@/server/security";
import { checked, rows, tables } from "@/server/database";
import { readWorkspace } from "@/server/conversations";
import { z } from "zod";
export const GET = route(async (req) => {
  const { id, client } = await identity(req);
  const params = new URL(req.url).searchParams;
  const page = Number(params.get("page") || 0);
  if (!Number.isSafeInteger(page) || page < 0 || page > 100000)
    throw new Problem(400, "Invalid page.");
  if (params.get("table") === "history") {
    const runs = await rows(client, id, "agent_tasks", page);
    const steps = runs.length
      ? checked(
          await client
            .from("agent_execution_events")
            .select("task_id,step,label,result")
            .eq("user_id", id)
            .in(
              "task_id",
              runs.map((r) => r.id),
            )
            .order("step"),
        )
      : [];
    return [runs, steps];
  }
  if (params.get("table") === "export") {
    const result: Record<string, unknown> = {
      workspace: await readWorkspace(client, id),
    };
    for (const table of tables) {
      const items: unknown[] = [];
      for (let n = 0; ; n++) {
        const batch = await rows(client, id, table, n);
        items.push(...batch);
        if (batch.length < 49) break;
      }
      result[table] = items;
    }
    return result;
  }
  const table = z.enum(tables).safeParse(params.get("table"));
  if (!table.success) throw new Problem(400, "Select a collection.");
  return rows(client, id, table.data, page);
});
const text = z.string().trim().min(1).max(4000);
const schema = z.discriminatedUnion("table", [
  z.object({
    table: z.literal("research_projects"),
    title: text,
    body: z.object({
      note: text,
      experiment: z.string().max(4000),
      result: z.string().max(4000),
    }),
  }),
  z.object({
    table: z.literal("automation_workflows"),
    title: text,
    body: z.object({ steps: z.array(text.max(800)).min(1).max(5) }),
  }),
  z.object({
    table: z.literal("dev_team_projects"),
    title: text,
    body: z.object({ brief: text, assignments: z.string().max(6000) }),
  }),
]);
export const POST = route(async (req) => {
  const { id, client } = await identity(req);
  const { table, title, body: record } = await body(req, schema);
  const db = client;
  const count = await db
    .from(table)
    .select("id", { head: true, count: "exact" })
    .eq("user_id", id);
  checked(count);
  if ((count.count ?? 0) >= 200)
    throw new Problem(429, "Project limit reached.");
  return checked(
    await db
      .from(table)
      .insert({ user_id: id, title, body: record })
      .select()
      .single(),
  );
});
export const DELETE = route(async (req) => {
  const { id, client } = await identity(req);
  const params = new URL(req.url).searchParams;
  const scope = params.get("scope");
  if (scope === "projects") {
    await body(req, z.object({ confirm: z.literal("DELETE_ALL_PROJECTS") }));
    for (const table of [
      "research_projects",
      "automation_workflows",
      "dev_team_projects",
    ] as const) {
      checked(await client.from(table).delete().eq("user_id", id));
    }
    // Remove cloud Studio projects if present via owner-isolated RPC.
    const studioRows = await client
      .from("studio_projects")
      .select("id,name,revision")
      .eq("owner_id", id);
    let studioFailed = 0;
    if (!studioRows.error && Array.isArray(studioRows.data)) {
      for (const proj of studioRows.data) {
        const p = proj as { id: string; name: string; revision: number };
        const rpc = await client.rpc("studio_push", {
          project_id: p.id,
          title: p.name,
          expected: p.revision,
          changes: {},
          remove_project: true,
        });
        if (rpc.error) studioFailed += 1;
      }
    }
    if (studioFailed > 0) {
      throw new Problem(
        503,
        `Could not remove ${studioFailed} Studio cloud project(s). Please retry.`,
      );
    }
    return { ok: true, scope: "projects" };
  }
  if (scope === "artifacts" || params.get("table") === "history") {
    await body(
      req,
      z.object({
        confirm: z.enum(["delete execution content", "CLEAR_EXECUTION_HISTORY"]),
      }),
    );
    // Never touch usage_records, agent_tasks, or usage_limits.
    checked(
      await client.from("agent_execution_events").delete().eq("user_id", id),
    );
    const rtEvents = await client.from("runtime_events").delete().eq("user_id", id);
    if (rtEvents.error && rtEvents.error.code !== "42P01" && rtEvents.error.code !== "PGRST205") {
      console.warn("[orivelo:data-controls] runtime_events_clear_skipped");
    }
    return { ok: true, scope: "artifacts" };
  }
  const { table, key } = await body(
    req,
    z.object({
      table: z.enum([
        "research_projects",
        "automation_workflows",
        "dev_team_projects",
      ]),
      key: z.uuid(),
    }),
  );
  checked(await client.from(table).delete().eq("user_id", id).eq("id", key));
  return { ok: true };
});
