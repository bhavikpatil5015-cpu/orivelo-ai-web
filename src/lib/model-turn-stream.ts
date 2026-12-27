import { events } from "./sse.ts";

/** Opt-in wire format; older clients and fixtures continue using JSON. */
export const MODEL_TURN_STREAM = "text/event-stream";

type TurnEvent<T> =
  | { type: "heartbeat" }
  | { type: "result"; result: T }
  | { type: "error"; error: string; status: number };

export function streamModelTurn<T>(
  parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  errorInfo: (error: unknown) => { error: string; status: number },
  heartbeatMs = 10_000,
): Response {
  const disconnected = new AbortController();
  const signal = AbortSignal.any([parent, disconnected.signal]);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let timer: ReturnType<typeof setInterval> | undefined;
      const send = (event: TurnEvent<T>) => {
        if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      };
      const close = () => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
        controller.close();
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
        if (timer !== undefined) clearInterval(timer);
        signal.removeEventListener("abort", onAbort);
        disconnected.abort();
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      send({ type: "heartbeat" });
      timer = setInterval(() => send({ type: "heartbeat" }), heartbeatMs);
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
    try {
      const body = await response.json() as { error?: string };
      if (typeof body?.error === "string") message = body.error;
    } catch {
      // Keep the HTTP status for non-JSON gateway responses.
    }
    throw new Error(message);
  }
  if (!response.headers.get("Content-Type")?.includes(MODEL_TURN_STREAM)) {
    return await response.json() as T;
  }
  if (!response.body) throw new Error("Model runtime returned an empty response.");
  for await (const data of events(response.body, signal)) {
    const event = JSON.parse(data) as TurnEvent<T>;
    if (event.type === "heartbeat") onHeartbeat();
    else if (event.type === "error") throw new Error(event.error);
    else if (event.type === "result") return event.result;
  }
  throw new Error("Model connection ended before a complete result arrived. Your saved project files are preserved; retry this task when connected.");
}
