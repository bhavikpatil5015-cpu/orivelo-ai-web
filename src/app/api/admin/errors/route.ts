import { enforceAccessPolicies } from "@/server/admin/platform";
import { captureServerIncident } from "@/server/admin/telemetry";
import { identity } from "@/server/auth";
import {
  body,
  checkDistributedRateLimit,
  getClientIp,
  Problem,
  route,
} from "@/server/security";
import { z } from "zod";

export const dynamic = "force-dynamic";

const clientErrorSchema = z.strictObject({
  title: z.string().trim().min(1).max(160),
  message: z.string().trim().min(1).max(500),
  stack: z.string().max(3000).optional(),
  component: z.string().trim().max(100).optional(),
  severity: z.enum(["low", "medium", "high", "critical"]).optional(),
  requestId: z.string().trim().max(100).optional(),
});

/**
 * Authenticated, strictly sanitized client-side error ingestion endpoint.
 * Scrubs all secrets, tokens, emails, and passwords before grouping in `admin_incidents`.
 */
export const POST = route(async (req) => {
  const { id } = await identity(req);
  await enforceAccessPolicies(getClientIp(req), id);
  const rl = await checkDistributedRateLimit("client_err", id, 12, 60);
  if (!rl.ok) {
    throw new Problem(429, "Too many error reports.", {
      code: "rate_limit",
      retryAfterSeconds: rl.retryAfterSeconds,
    });
  }
  const payload = await body(req, clientErrorSchema, 8192);
  await captureServerIncident({
    title: payload.title,
    errorMessage: payload.message,
    stackTrace: payload.stack ?? null,
    component: payload.component ?? "frontend",
    severity: payload.severity ?? "medium",
    category: "frontend",
    requestId: payload.requestId ?? null,
  });
  return { ok: true };
});
