import { z } from "zod";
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

  const requestOriginHeader = req.headers.get("origin");
  if (requestOriginHeader !== null) {
    const actual = normalizeOrigin(requestOriginHeader);
    if (actual !== expected) throw new Problem(403, "Untrusted request origin.");
    return;
  }

  const referer = normalizeOrigin(req.headers.get("referer"));
  if (referer === expected) return;

  throw new Problem(403, "Untrusted request origin.");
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
export async function body<T>(req: Request, schema: z.ZodType<T>, max = 65536) {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json")
    throw new Problem(415, "Expected JSON.");
  const data = await bytes(req, max);
  try {
    return schema.parse(JSON.parse(new TextDecoder().decode(data)));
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
