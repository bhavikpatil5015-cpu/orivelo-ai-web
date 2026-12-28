import { z } from "zod";
import {
  bytes,
  checkDistributedRateLimit,
  getClientIp,
  privateHeaders,
  Problem,
} from "@/server/security";
import { ingestWebhookEvent } from "@/server/automations/orchestrator";

/**
 * External authenticated webhook trigger endpoint.
 * Intentionally does NOT require browser cookies or sameOrigin;
 * authentication uses HMAC-SHA256 signature + timestamp replay window OR
 * per-automation revocable bearer token hash.
 */
export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  const headers = { ...privateHeaders, "X-Request-Id": requestId };
  try {
    const parts = new URL(req.url).pathname.split("/").filter(Boolean);
    const idRaw = parts[parts.length - 1] ?? "";
    const parsedId = z.uuid().safeParse(idRaw);
    if (!parsedId.success) {
      throw new Problem(400, "Invalid webhook ID.");
    }

    const ip = getClientIp(req);
    const rl = await checkDistributedRateLimit(
      "automations:webhook",
      `${parsedId.data}:${ip}`,
      30,
      60,
    );
    if (!rl.ok) {
      throw new Problem(429, "Webhook rate limit exceeded.", {
        code: "rate_limit",
        retryAfterSeconds: rl.retryAfterSeconds,
      });
    }

    const contentType = req.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new Problem(415, "Expected application/json webhook payload.");
    }
    const rawBytes = await bytes(req, 32768);
    const rawBody = new TextDecoder().decode(rawBytes);
    let payload: Record<string, unknown>;
    try {
      const json = JSON.parse(rawBody);
      if (!json || typeof json !== "object" || Array.isArray(json)) {
        throw new Error("object required");
      }
      payload = json as Record<string, unknown>;
    } catch {
      throw new Problem(400, "Invalid JSON webhook payload.");
    }

    const result = await ingestWebhookEvent({
      automationId: parsedId.data,
      rawBody,
      headers: req.headers,
      payload,
    });
    return Response.json({ ...result, requestId }, { headers });
  } catch (err) {
    const error =
      err instanceof Problem
        ? err
        : new Problem(503, "Webhook processing unavailable.");
    return Response.json(
      {
        error: error.message,
        requestId,
        ...(error.code ? { code: error.code } : {}),
      },
      { status: error.status, headers },
    );
  }
}
