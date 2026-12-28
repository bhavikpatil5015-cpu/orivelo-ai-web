import { z } from "zod";
import { automationUpdateSchema } from "@/lib/automations";
import { identity } from "@/server/auth";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import {
  deleteAutomation,
  duplicateAutomation,
  getAutomationDetail,
  updateAutomation,
} from "@/server/automations/orchestrator";

function extractId(req: Request): string {
  const parts = new URL(req.url).pathname.split("/").filter(Boolean);
  const raw = parts[parts.length - 1] ?? "";
  const parsed = z.uuid().safeParse(raw);
  if (!parsed.success) throw new Problem(400, "Invalid automation ID.");
  return parsed.data;
}

export const GET = route(async (req) => {
  const { id } = await identity(req);
  const automationId = extractId(req);
  return getAutomationDetail(id, automationId);
});

const patchSchema = automationUpdateSchema.extend({
  rotateWebhookToken: z.boolean().optional(),
});

export const PATCH = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:write", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const automationId = extractId(req);
  const input = await body(req, patchSchema, 32768);
  const { rotateWebhookToken, ...patch } = input;
  return updateAutomation(id, automationId, patch, { rotateWebhookToken });
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:write", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const automationId = extractId(req);
  const input = await body(req, z.object({ action: z.literal("duplicate") }));
  if (input.action === "duplicate") {
    return duplicateAutomation(id, automationId);
  }
  throw new Problem(400, "Unsupported action.");
});

export const DELETE = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("automations:write", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const automationId = extractId(req);
  return deleteAutomation(id, automationId);
});
