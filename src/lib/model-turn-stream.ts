import { events } from "./sse.ts";

/** Opt-in wire format; older clients and fixtures continue using JSON. */
export const MODEL_TURN_STREAM = "text/event-stream";

type TurnEvent<T> =
  | { type: "heartbeat" }
  | { type: "result"; result: T }
  | {
      type: "error";
      error: string;
      status: number;
      code?: string;
      scope?: string;
      resetsAt?: string;
      retryAfterSeconds?: number;
    };

export interface ModelTurnError extends Error {
  status?: number;
  code?: string;
  scope?: string;
  resetsAt?: string;
  retryAfterSeconds?: number;
}

function createTurnError(info: {
  error: string;
  status?: number;
  code?: string;
  scope?: string;
  resetsAt?: string;
  retryAfterSeconds?: number;
}): ModelTurnError {
  const err = new Error(info.error) as ModelTurnError;
  if (typeof info.status === "number") err.status = info.status;
  if (info.code) err.code = info.code;
  if (info.scope) err.scope = info.scope;
  if (info.resetsAt) err.resetsAt = info.resetsAt;
  if (typeof info.retryAfterSeconds === "number") err.retryAfterSeconds = info.retryAfterSeconds;
  return err;
}

export function streamModelTurn<T>(
  parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  errorInfo: (error: unknown) => {
    error: string;
    status: number;
    code?: string;
    scope?: string;
    resetsAt?: string;
    retryAfterSeconds?: number;
  },
  heartbeatMs = 10_000,
): Response {
  const disconnected = new AbortController();
  const signal = AbortSignal.any([parent, disconnected.signal]);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send = (event: TurnEvent<T>) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          cleanup();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
        try {
          controller.close();
        } catch {
          /* Stream may already be closed after client disconnect. */
        }
      };
      const fail = (error: unknown) => {
        if (closed) return;
        send({ type: "error", ...errorInfo(error) });
        close();
      };
      const onAbort = () => fail(signal.reason);
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
        disconnected.abort();
      };
      const timer = setInterval(() => send({ type: "heartbeat" }), heartbeatMs);
      if (signal.aborted) {
        onAbort();
        return;
      }
      send({ type: "heartbeat" });
      signal.addEventListener("abort", onAbort, { once: true });
      void Promise.resolve().then(() => {
        signal.throwIfAborted();
        return run(signal);
      }).then((result) => {
        if (closed) return;
        send({ type: "result", result });
        close();
      }, fail);
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, {
    headers: {
      "Content-Type": MODEL_TURN_STREAM + "; charset=utf-8",
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function readModelTurn<T>(
  response: Response,
  signal: AbortSignal,
  onHeartbeat: () => void = () => {},
): Promise<T> {
  if (!response.ok) {
    let message = `Model runtime returned HTTP ${response.status}.`;
    let code: string | undefined;
    let scope: string | undefined;
    let resetsAt: string | undefined;
    let retryAfterSeconds: number | undefined;
    const retryHeader = Number(response.headers.get("Retry-After"));
    if (Number.isFinite(retryHeader) && retryHeader > 0) retryAfterSeconds = retryHeader;
    try {
      const text = await response.text();
      if (text) {
        const body = JSON.parse(text) as {
          error?: string;
          code?: string;
          scope?: string;
          resetsAt?: string;
          retryAfterSeconds?: number;
        };
        if (typeof body?.error === "string") message = body.error;
        if (typeof body?.code === "string") code = body.code;
        if (typeof body?.scope === "string") scope = body.scope;
        if (typeof body?.resetsAt === "string") resetsAt = body.resetsAt;
        if (typeof body?.retryAfterSeconds === "number") retryAfterSeconds = body.retryAfterSeconds;
      }
    } catch {
      // Keep the HTTP status for non-JSON gateway responses (502/504 HTML pages).
    }
    throw createTurnError({
      error: message,
      status: response.status,
      code,
      scope,
      resetsAt,
      retryAfterSeconds,
    });
  }
  if (!response.headers.get("Content-Type")?.includes(MODEL_TURN_STREAM)) {
    try {
      return await response.json() as T;
    } catch {
      throw createTurnError({
        error: "Model runtime returned an unreadable response.",
        status: 502,
        code: "invalid_output",
      });
    }
  }
  if (!response.body) {
    throw createTurnError({
      error: "Model runtime returned an empty response.",
      status: 502,
      code: "invalid_output",
    });
  }
  for await (const data of events(response.body, signal)) {
    if (!data) continue;
    let event: TurnEvent<T>;
    try {
      event = JSON.parse(data) as TurnEvent<T>;
    } catch {
      throw createTurnError({
        error: "Model stream delivered a corrupted event. Saved files are preserved; retry when ready.",
        status: 502,
        code: "invalid_output",
      });
    }
    if (event.type === "heartbeat") onHeartbeat();
    else if (event.type === "error") throw createTurnError(event);
    else if (event.type === "result") return event.result;
  }
  throw createTurnError({
    error: "Model connection ended before a complete result arrived. Your saved project files are preserved; retry this task when connected.",
    status: 502,
    code: "stream_interrupted",
  });
}
