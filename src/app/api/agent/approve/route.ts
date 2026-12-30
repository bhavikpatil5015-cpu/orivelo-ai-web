import { z } from "zod";
import { identity } from "@/server/auth";
import { registerBuiltinTools } from "@/server/builtin-tools";
import { registerUserMcpTools } from "@/server/mcp-store";
import { registerUserPluginTools } from "@/server/plugin-store";
import { body, checkDistributedRateLimit, Problem, route } from "@/server/security";
import { UniversalToolEngine } from "@/server/tool-engine";
import { consumeToolApproval, recordToolAudit } from "@/server/tool-governance-store";

export const dynamic = "force-dynamic";

const approvalSchema = z.strictObject({
  approvalId: z.string().uuid(),
  decision: z.enum(["approve", "deny"]),
});

export const POST = route(async (req) => {
  const { id } = await identity(req);
  const rl = await checkDistributedRateLimit("tool-approve", id, 30, 60);
  if (!rl.ok) {
    throw new Problem(429, `Too many approval requests. Wait ${rl.retryAfterSeconds}s.`, {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const input = await body(req, approvalSchema, 4096);
  const approval = await consumeToolApproval(id, input.approvalId, input.decision);

  if (input.decision === "deny") {
    return {
      ok: true,
      status: "denied",
      toolName: approval.toolName,
    };
  }

  // Re-build user-scoped tool engine and execute the single approved call once.
  const engine = new UniversalToolEngine();
  registerBuiltinTools(engine);
  await Promise.all([
    registerUserMcpTools(id, engine),
    registerUserPluginTools(id, engine),
  ]);

  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(30_000)]);
  const result = await engine.executeOne(
    {
      callId: approval.approvalId,
      toolName: approval.toolName,
      args: approval.args,
    },
    {
      userId: id,
      taskId: approval.taskId,
      signal,
      approvedCallKeys: new Set([approval.approvalId]),
      onAudit: (ev) => recordToolAudit(id, approval.taskId, ev),
    },
  );

  return {
    ok: result.status === "ok",
    status: result.status,
    toolName: result.toolName,
    summary: result.evidence.summary,
    data: result.data,
    error: result.error,
    durationMs: result.durationMs,
  };
});
