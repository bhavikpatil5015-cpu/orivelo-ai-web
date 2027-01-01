import { z } from "zod";
import { logDiagnosticEvent } from "./diagnostics.ts";

export interface ProblemMeta {
  code?: string;
  scope?: string;
  retryAfterSeconds?: number;
  resetsAt?: string;
}

export class Problem extends Error {
  status: number;
  code?: string;
  scope?: string;
  retryAfterSeconds?: number;
  resetsAt?: string;
  constructor(status: number, message: string, meta?: ProblemMeta) {
    super(message);
    this.status = status;
    this.code = meta?.code;
    this.scope = meta?.scope;
    this.retryAfterSeconds = meta?.retryAfterSeconds;
    this.resetsAt = meta?.resetsAt;
  }
}

export const privateHeaders = {
  "Cache-Control": "private, no-store",
  Pragma: "no-cache",
  Expires: "0",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

export function admin(
  id: string,
  list = process.env.ORIVELO_ADMIN_IDS ?? process.env.FORGE_ADMIN_IDS ?? "",
) {
  return (
    !!id &&
    list
      .split(",")
      .map((x) => x.trim())
      .includes(id)
  );
}

export function normalizeOrigin(raw?: string | null): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function sameOrigin(req: Request, origin: string) {
  const expected = normalizeOrigin(origin);
  if (req.method === "GET" || req.method === "HEAD") return;
  if (!expected) throw new Problem(403, "Untrusted request origin.");

  // Reject explicit cross-site fetch metadata as defense-in-depth.
  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    throw new Problem(403, "Untrusted request origin.");
  }

  // Allow dedicated admin subdomain origin strictly when explicitly configured via ORIVELO_ADMIN_HOST.
  const allowedOrigins = new Set<string>([expected]);
  const rawAdminHost =
    process.env.ORIVELO_ADMIN_HOST?.trim() ||
    process.env.NEXT_PUBLIC_ADMIN_HOST?.trim() ||
    "";
  if (rawAdminHost) {
    const cleanAdminHost = rawAdminHost.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").toLowerCase();
    const expectedProto = new URL(expected).protocol;
    const adminOrigin = normalizeOrigin(`${expectedProto}//${cleanAdminHost}`);
    if (adminOrigin) {
      let pathname = "";
      try {
        pathname = new URL(req.url).pathname;
      } catch {
        pathname = "";
      }
      if (pathname.startsWith("/api/admin") || pathname === "/api/auth") {
        allowedOrigins.add(adminOrigin);
      }
    }
  }

  const requestOriginHeader = req.headers.get("origin");
  if (requestOriginHeader !== null) {
    const actual = normalizeOrigin(requestOriginHeader);
    if (!actual || !allowedOrigins.has(actual)) {
      throw new Problem(403, "Untrusted request origin.");
    }
    return;
  }

  const referer = normalizeOrigin(req.headers.get("referer"));
  if (referer && allowedOrigins.has(referer)) return;

  throw new Problem(403, "Untrusted request origin.");
}

// Bounded isolate-local sliding-window rate limiter to absorb bursts and abuse.
// Complements Supabase-backed account-wide quotas and never grows unbounded.
const RATE_BUCKETS = new Map<string, number[]>();
const MAX_RATE_BUCKETS = 2048;

const IPV4_OR_V6_RE = /^(?:\d{1,3}\.){3}\d{1,3}$|^[0-9a-fA-F:]{2,45}$/;

export function getClientIp(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip")?.trim();
  if (cf && cf.length <= 64 && IPV4_OR_V6_RE.test(cf)) return cf;
  const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff && xff.length <= 64 && IPV4_OR_V6_RE.test(xff)) return xff;
  return "unknown";
}

export function checkRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number,
  now = Date.now(),
): { ok: true } | { ok: false; retryAfterSeconds: number } {
  const cutoff = now - windowMs;
  const prev = RATE_BUCKETS.get(bucketKey);
  const active = prev ? prev.filter((ts) => ts > cutoff) : [];
  if (active.length >= maxRequests) {
    const oldest = active[0] ?? now;
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((oldest + windowMs - now) / 1000),
    );
    RATE_BUCKETS.set(bucketKey, active);
    return { ok: false, retryAfterSeconds };
  }
  active.push(now);
  RATE_BUCKETS.set(bucketKey, active);

  // Evict stale entries when approaching memory cap.
  if (RATE_BUCKETS.size > MAX_RATE_BUCKETS) {
    for (const [k, list] of RATE_BUCKETS) {
      if (!list.length || list[list.length - 1] <= cutoff) {
        RATE_BUCKETS.delete(k);
      }
      if (RATE_BUCKETS.size <= Math.floor(MAX_RATE_BUCKETS * 0.75)) break;
    }
    if (RATE_BUCKETS.size > MAX_RATE_BUCKETS) {
      const oldestKey = RATE_BUCKETS.keys().next().value;
      if (oldestKey !== undefined) RATE_BUCKETS.delete(oldestKey);
    }
  }
  return { ok: true };
}

const DISTRIBUTED_BLOCKS = new Map<string, number>();
const MAX_DISTRIBUTED_BLOCKS = 1024;
const RPC_MISSING_COOLDOWN_MS = 5 * 60_000;
const RPC_TRANSIENT_COOLDOWN_MS = 15_000;
const RPC_TIMEOUT_MS = 2_500;
let rpcUnavailableUntil = 0;

export function resetRateLimitsForTests() {
  RATE_BUCKETS.clear();
  DISTRIBUTED_BLOCKS.clear();
  rpcUnavailableUntil = 0;
}

export async function hashRateLimitKey(raw: string): Promise<string> {
  const bytes = new TextEncoder().encode(raw);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function recordDistributedBlock(localKey: string, retryAfterSeconds: number, now: number) {
  DISTRIBUTED_BLOCKS.set(localKey, now + retryAfterSeconds * 1000);
  if (DISTRIBUTED_BLOCKS.size > MAX_DISTRIBUTED_BLOCKS) {
    for (const [k, until] of DISTRIBUTED_BLOCKS) {
      if (until <= now) DISTRIBUTED_BLOCKS.delete(k);
      if (DISTRIBUTED_BLOCKS.size <= Math.floor(MAX_DISTRIBUTED_BLOCKS * 0.75)) break;
    }
    if (DISTRIBUTED_BLOCKS.size > MAX_DISTRIBUTED_BLOCKS) {
      const oldest = DISTRIBUTED_BLOCKS.keys().next().value;
      if (oldest !== undefined) DISTRIBUTED_BLOCKS.delete(oldest);
    }
  }
}

/**
 * Distributed rate limiter backed by Supabase `public.forge_check_rate_limit`
 * (service_role only) so limits hold across ALL Cloudflare Worker isolates.
 * - Rejects known distributed blocks locally in <1 ms (zero DB cost).
 * - Enforces the isolate-local limiter before calling Supabase.
 * - Applies a bounded timeout (2.5s) and negative-caches missing-RPC/outage
 *   responses so pending migrations or DB slowness never stall API latency.
 */
export async function checkDistributedRateLimit(
  scope: string,
  rawKey: string,
  maxRequests: number,
  windowSeconds: number,
  deps?: {
    now?: number;
    failClosed?: boolean;
    rpc?: (
      bucketHash: string,
      maxHits: number,
      windowSeconds: number,
    ) => Promise<{
      data: unknown;
      error: { code?: string; message?: string } | null;
    }>;
  },
): Promise<
  | { ok: true; source: "distributed" | "isolate-fallback" }
  | { ok: false; retryAfterSeconds: number; source: "distributed" | "isolate" }
> {
  const now = deps?.now ?? Date.now();
  const localKey = `${scope}:${rawKey}`;

  // Short-circuit callers already blocked by the distributed limiter.
  const blockedUntil = DISTRIBUTED_BLOCKS.get(localKey);
  if (blockedUntil !== undefined) {
    if (blockedUntil > now) {
      return {
        ok: false,
        retryAfterSeconds: Math.max(1, Math.ceil((blockedUntil - now) / 1000)),
        source: "distributed",
      };
    }
    DISTRIBUTED_BLOCKS.delete(localKey);
  }

  const local = checkRateLimit(localKey, maxRequests, windowSeconds * 1000, now);
  if (!local.ok) {
    return {
      ok: false,
      retryAfterSeconds: local.retryAfterSeconds,
      source: "isolate",
    };
  }
  if (!deps?.rpc && !process.env.SUPABASE_SECRET_KEY) {
    return { ok: true, source: "isolate-fallback" };
  }
  if (rpcUnavailableUntil > now) {
    if (deps?.failClosed) {
      throw new Problem(
        503,
        "Rate limit verification is temporarily unavailable. Please retry.",
        { code: "rate_limit_unavailable", retryAfterSeconds: 15 },
      );
    }
    return { ok: true, source: "isolate-fallback" };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const bucketHash = await hashRateLimitKey(localKey);
    const callRpc = async () => {
      if (deps?.rpc) return deps.rpc(bucketHash, maxRequests, windowSeconds);
      const { database } = await import("./database.ts");
      return database().rpc("forge_check_rate_limit", {
        p_bucket: bucketHash,
        p_max_hits: maxRequests,
        p_window_seconds: windowSeconds,
      });
    };
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("rate_limit_timeout")), RPC_TIMEOUT_MS);
    });
    const { data, error } = await Promise.race([callRpc(), timeout]);
    if (error) {
      const missingRpc =
        error.code === "PGRST202" ||
        error.code === "42883" ||
        /function.*does not exist|could not find the function/i.test(error.message ?? "");
      rpcUnavailableUntil =
        now + (missingRpc ? RPC_MISSING_COOLDOWN_MS : RPC_TRANSIENT_COOLDOWN_MS);
      if (deps?.failClosed) {
        throw new Problem(
          503,
          "Rate limit verification is temporarily unavailable. Please retry.",
          { code: "rate_limit_unavailable", retryAfterSeconds: 15 },
        );
      }
      return { ok: true, source: "isolate-fallback" };
    }
    if (!data || typeof data !== "object") {
      if (deps?.failClosed) {
        throw new Problem(
          503,
          "Rate limit verification is temporarily unavailable. Please retry.",
          { code: "rate_limit_unavailable", retryAfterSeconds: 15 },
        );
      }
      return { ok: true, source: "isolate-fallback" };
    }
    const res = data as { ok?: unknown; retry_after?: unknown };
    if (res.ok === false) {
      const retryAfterSeconds =
        typeof res.retry_after === "number" && res.retry_after > 0
          ? Math.ceil(res.retry_after)
          : windowSeconds;
      recordDistributedBlock(localKey, retryAfterSeconds, now);
      return { ok: false, retryAfterSeconds, source: "distributed" };
    }
    return { ok: true, source: "distributed" };
  } catch (err) {
    if (err instanceof Problem) throw err;
    rpcUnavailableUntil = now + RPC_TRANSIENT_COOLDOWN_MS;
    if (deps?.failClosed) {
      throw new Problem(
        503,
        "Rate limit verification is temporarily unavailable. Please retry.",
        { code: "rate_limit_unavailable", retryAfterSeconds: 15 },
      );
    }
    return { ok: true, source: "isolate-fallback" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function bytes(req: Request | Response, max: number) {
  if (!req.body || Number(req.headers.get("content-length")) > max)
    throw new Problem(413, "Request too large or empty.");
  const reader = req.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > max) {
        await reader.cancel();
        throw new Problem(413, "Size limit exceeded.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

const PROTO_POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function assertNoPrototypePollution(value: unknown, depth = 0): void {
  if (depth > 24 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoPrototypePollution(item, depth + 1);
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (PROTO_POLLUTION_KEYS.has(key)) {
      throw new Problem(400, "Malformed JSON payload.");
    }
    assertNoPrototypePollution((value as Record<string, unknown>)[key], depth + 1);
  }
}

export async function body<T>(req: Request, schema: z.ZodType<T>, max = 65536) {
  const contentType = req.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (contentType !== "application/json")
    throw new Problem(415, "Expected JSON.");
  const data = await bytes(req, max);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw new Problem(400, "Invalid JSON payload.");
  }
  assertNoPrototypePollution(parsed);
  try {
    return schema.parse(parsed);
  } catch {
    throw new Problem(400, "Check the submitted fields and size limits.");
  }
}

export function route(handler: (req: Request) => Promise<unknown>) {
  return async (req: Request) => {
    const rawId = req.headers.get("x-request-id")?.trim();
    const requestId =
      rawId && /^[a-zA-Z0-9._:-]{6,80}$/.test(rawId)
        ? rawId
        : crypto.randomUUID();
    const baseHeaders = { ...privateHeaders, "X-Request-Id": requestId };
    try {
      if (!process.env.APP_ORIGIN)
        throw new Problem(503, "Web authentication is not configured.", {
          code: "unconfigured",
        });
      sameOrigin(req, process.env.APP_ORIGIN);
      const result = await handler(req);
      if (result instanceof Response) {
        if (!result.headers.has("X-Request-Id")) {
          const headers = new Headers(result.headers);
          headers.set("X-Request-Id", requestId);
          return new Response(result.body, {
            status: result.status,
            statusText: result.statusText,
            headers,
          });
        }
        return result;
      }
      return Response.json(result, { headers: baseHeaders });
    } catch (err) {
      if (!(err instanceof Problem)) {
        logDiagnosticEvent("error", {
          scope: "route",
          event: "unhandled_error",
          requestId,
          errorCategory: err instanceof Error ? err.name : "UnknownError",
          errorCode: err instanceof Error ? err.message : "unhandled",
        });
        if (process.env.SUPABASE_SECRET_KEY?.trim()) {
          void import("./admin/telemetry.ts")
            .then(({ captureServerIncident }) =>
              captureServerIncident({
                title: err instanceof Error ? err.name : "Unhandled route error",
                errorMessage: err instanceof Error ? err.message : "Unhandled server error",
                stackTrace: err instanceof Error ? (err.stack ?? null) : null,
                component: new URL(req.url).pathname,
                category: "api",
                severity: "high",
                requestId,
              }),
            )
            .catch(() => {});
        }
      }
      const error =
        err instanceof Problem
          ? err
          : new Problem(503, "Service unavailable. Please try again.", {
              code: "service_unavailable",
            });
      const headers: Record<string, string> = { ...baseHeaders };
      if (
        (error.status === 429 || error.status === 503) &&
        typeof error.retryAfterSeconds === "number" &&
        Number.isFinite(error.retryAfterSeconds) &&
        error.retryAfterSeconds > 0
      ) {
        headers["Retry-After"] = String(Math.ceil(error.retryAfterSeconds));
      }
      return Response.json(
        {
          error: error.message,
          requestId,
          ...(error.code ? { code: error.code } : {}),
          ...(error.scope ? { scope: error.scope } : {}),
          ...(error.resetsAt ? { resetsAt: error.resetsAt } : {}),
          ...(typeof error.retryAfterSeconds === "number"
            ? { retryAfterSeconds: Math.ceil(error.retryAfterSeconds) }
            : {}),
        },
        { status: error.status, headers },
      );
    }
  };
}
