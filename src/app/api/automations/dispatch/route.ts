import { privateHeaders, Problem } from "@/server/security";
import { timingSafeEqual } from "@/server/automations/security";
import { dispatchDueAutomations } from "@/server/automations/orchestrator";

/**
 * Authenticated background scheduler / Cloudflare Cron dispatcher endpoint.
 * Protected by timing-safe comparison against `AUTOMATION_DISPATCH_SECRET`.
 */
export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  const headers = { ...privateHeaders, "X-Request-Id": requestId };
  try {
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
    if (!match || !timingSafeEqual(match[1].trim(), expected)) {
      throw new Problem(401, "Invalid scheduler authorization token.");
    }

    const result = await dispatchDueAutomations({
      maxBatch: 4,
      signal: AbortSignal.any([req.signal, AbortSignal.timeout(55_000)]),
    });
    return Response.json({ ok: true, requestId, ...result }, { headers });
  } catch (err) {
    const error =
      err instanceof Problem
        ? err
        : new Problem(503, "Automation dispatch failed.");
    return Response.json(
      { error: error.message, requestId },
      { status: error.status, headers },
    );
  }
}
