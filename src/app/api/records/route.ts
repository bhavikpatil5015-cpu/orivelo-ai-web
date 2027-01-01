import { identity } from "@/server/auth";
import { enforceAccessPolicies } from "@/server/admin/platform";
import { body, getClientIp, route, Problem } from "@/server/security";
import { checked, rows, tables } from "@/server/database";
import { readWorkspace } from "@/server/conversations";
import { z } from "zod";

export const GET = route(async (req) => {
  const { id, client } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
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
            .gte("step", 0)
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
    const MAX_EXPORT_PAGES = 200;
    for (const table of tables) {
      const items: unknown[] = [];
      for (let n = 0; n < MAX_EXPORT_PAGES; n++) {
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

export const DELETE = route(async (req) => {
  const { id, client } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const params = new URL(req.url).searchParams;
  const scope = params.get("scope");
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
    return { ok: true, scope: "artifacts" };
  }
  throw new Problem(400, "Unsupported delete scope.");
});
