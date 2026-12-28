import { z } from "zod";
import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { controlAutomationRun, getRunDetail } from "@/server/automations/orchestrator";

function extractRunId(req: Request): string {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  const raw = parts[parts.length - 1] ?? "";
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid run ID.");
  return parsed.data;
}

export const GET = route(async (req) => {
  const { id } = await identity(req);
  return getRunDetail(id, extractRunId(req));
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:runctl", id, 20, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(
    req,
    z.object({ action: z.enum(["cancel", "approve", "reject", "retry"]) }),
  );
  return controlAutomationRun(
    id,
    extractRunId(req),
    input.action,
    AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]),
  );
});
