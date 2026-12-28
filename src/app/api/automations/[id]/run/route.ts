import { z } from "zod";
import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { runAutomationNow } from "@/server/automations/orchestrator";

function extractId(req: Request): string {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  const idx = parts.indexOf("automations");
  const raw = idx >= 0 ? (parts[idx + 1] ?? "") : "";
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid automation ID.");
  return parsed.data;
}

const runSchema = z.object({
  idempotencyKey: z.string().trim().min(4).max(160).optional(),
  inputPayload: z.record(z.string(), z.unknown()).optional(),
  approved: z.boolean().optional(),
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:run", id, 12, 60);
  if (!rl.ok) {
    throw new Problem(
      429,
      `Too many manual runs. Wait ${rl.retryAfterSeconds}s and retry.`,
      { code: "rate_limit", retryAfterSeconds: rl.retryAfterSeconds },
    );
  }
  const automationId = extractId(req);
  const input = await body(req, runSchema, 16384);
  return runAutomationNow(id, automationId, {
    idempotencyKey: input.idempotencyKey,
    inputPayload: input.inputPayload,
    approved: input.approved,
    signal: AbortSignal.any([req.signal, AbortSignal.timeout(90_000)]),
  });
});
