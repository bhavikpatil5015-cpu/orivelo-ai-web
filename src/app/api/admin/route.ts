import { defaultExecutionEngine } from "@/lib/blood/execution-engine";
import { getBloodRuntimeStatus } from "@/lib/blood/runtime";
import { identity } from "@/server/auth";
import { logDiagnosticEvent } from "@/server/diagnostics";
import {
  route,
  body,
  admin,
  checkDistributedRateLimit,
  Problem,
} from "@/server/security";
import { database, checked } from "@/server/database";
import { isWorkersAiAvailable } from "@/server/workers-ai";
import { z } from "zod";
async function authorize(req: Request) {
  const { id } = await identity(req);
  if (!admin(id)) throw new Problem(403, "Administrator access required.");
  const rl = await checkDistributedRateLimit("admin", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Rate limited. Retry in ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  return { db: database(), id };
}
export const GET = route(async (req) => {
  const { db } = await authorize(req);
  const stats = checked(await db.rpc("forge_stats"));
  const users = await db.auth.admin.listUsers({ page: 1, perPage: 1 });
  if (users.error) throw new Problem(503, "Unable to count accounts.");
  const workersAiReady = await isWorkersAiAvailable();
  const ai = workersAiReady ? "Workers AI (AI) bound · connectivity unverified" : "Not configured";
  const runtime = getBloodRuntimeStatus();
  const execution = defaultExecutionEngine.getTelemetry();
  return {
    ...stats,
    registered: users.data.total,
    database: "Connected",
    ai,
    runtime: {
      engine: runtime.engine,
      abiVersion: runtime.abiVersion,
      enabled: runtime.enabled,
      circuitOpen: runtime.circuitOpen,
      calls: runtime.calls,
      fallbacks: runtime.fallbacks,
      fallbackReason: runtime.fallbackReason,
    },
    execution,
  };
});
export const PUT = route(async (req) => {
  const { db, id } = await authorize(req);
  const limits = await body(
    req,
    z.object({
      daily: z.int().min(1).max(500),
      concurrent: z.int().min(1).max(4),
    }),
  );
  const updated = checked(
    await db
      .from("usage_limits")
      .update(limits)
      .eq("singleton", true)
      .select("singleton")
      .maybeSingle(),
  );
  if (!updated) throw new Problem(503, "Usage limits row is missing.");
  logDiagnosticEvent("info", {
    scope: "route",
    event: "admin_limits_updated",
    errorCode: `daily=${limits.daily},concurrent=${limits.concurrent}`,
    sessionId: id,
  });
  return { ok: true };
});
