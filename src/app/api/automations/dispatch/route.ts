import { logDiagnosticEvent } from "@/server/diagnostics";
import {
  checkDistributedRateLimit,
  getClientIp,
  privateHeaders,
  Problem,
} from "@/server/security";
import { timingSafeEqualSecret } from "@/server/automations/security";
import { dispatchDueAutomations } from "@/server/automations/orchestrator";

/**
 * Authenticated background scheduler / Cloudflare Cron dispatcher endpoint.
 * Protected by constant-time comparison against `AUTOMATION_DISPATCH_SECRET`.
 */
export async function POST(req: Request) {
  const rawId = req.headers.get("x-request-id")?.trim();
  const requestId =
    rawId && /^[a-zA-Z0-9._:-]{6,80}$/.test(rawId)
      ? rawId
      : crypto.randomUUID();
  const headers: Record<string, string> = {
    ...privateHeaders,
    "X-Request-Id": requestId,
  };
  try {
    const ip = getClientIp(req);
    const rl = await checkDistributedRateLimit("automations:dispatch", ip, 20, 60);
    if (!rl.ok) {
      headers["Retry-After"] = String(Math.ceil(rl.retryAfterSeconds));
      throw new Problem(429, "Dispatcher rate limit exceeded.", {
        code: "rate_limit",
        retryAfterSeconds: rl.retryAfterSeconds,
      });
    }

    const expected = process.env.AUTOMATION_DISPATCH_SECRET?.trim() ?? "";
    if (expected.length < 16) {
      throw new Problem(
        503,
        "AUTOMATION_DISPATCH_SECRET is not configured on the server.",
        { code: "unconfigured" },
      );
    }
    const auth = req.headers.get("authorization") ?? "";
    const match = auth.match(/^Bearer\s+(.+)$/i);
    if (!match || !(await timingSafeEqualSecret(match[1].trim(), expected))) {
      throw new Problem(401, "Invalid scheduler authorization token.");
    }

    const result = await dispatchDueAutomations({
      maxBatch: 4,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(55_000)]),
    });
    return Response.json({ ok: true, requestId, ...result }, { headers });
  } catch (err) {
    if (!(err instanceof Problem)) {
      logDiagnosticEvent("error", {
        scope: "automations",
        event: "dispatch_unhandled_error",
        requestId,
        errorCategory: err instanceof Error ? err.name : "UnknownError",
        errorCode: err instanceof Error ? err.message : "dispatch_error",
      });
    }
    const error =
      err instanceof Problem
        ? err
        : new Problem(503, "Automation dispatch failed.");
    if (error.status === 429 && error.retryAfterSeconds) {
      headers["Retry-After"] = String(Math.ceil(error.retryAfterSeconds));
    }
    return Response.json(
      { error: error.message, requestId, ...(error.code ? { code: error.code } : {}) },
      { status: error.status, headers },
    );
  }
}
