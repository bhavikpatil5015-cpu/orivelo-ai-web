import { z } from "zod";
import { identity } from "@/server/auth";
import { admin, body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { updateAutomationSettings } from "@/server/automations/orchestrator";

const adminPatchSchema = z.object({
  killSwitch: z.boolean().optional(),
  killSwitchReason: z.string().max(300).optional(),
  globalMaxConcurrent: z.number().int().min(1).max(20).optional(),
});

export const PATCH = route(async (req) => {
  const { id } = await identity(req);
  if (!admin(id)) {
    throw new Problem(403, "Administrator access required.");
  }
  const rl = await checkDistributedRateLimit("automations:admin", id, 15, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const patch = await body(req, adminPatchSchema);
  const updated = await updateAutomationSettings(patch);
  return { ok: true, settings: updated };
});
