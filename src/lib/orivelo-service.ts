import {
  createEventDeduplicator,
  events,
  type RuntimeSSEEvent,
} from "./sse.ts";
import type { BrowserStreamState } from "./browser";
import type { Job } from "../server/agent";

export type Progress = {
  stage: string;
  content: string;
  site?: string;
  image?: string;
  steps?: string[];
  sessionId?: string;
  seq?: number;
  browser?: BrowserStreamState;
};

export interface GenerateOptions {
  sessionId?: string;
  onEvent?: (event: RuntimeSSEEvent) => void;
}

export async function generateText(
  user: string,
  input: Partial<Job>,
  signal: AbortSignal,
  report: (progress: Progress) => void,
  options?: GenerateOptions,
) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(165000)]);
  const requestId = options?.sessionId ?? crypto.randomUUID();
  const browserTimezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();
  const disableSuggestions = (() => {
    try {
      return (
        typeof localStorage !== "undefined" &&
        localStorage.getItem(`orivelo:auto-suggestions-disabled:${user}`) === "1"
      );
    } catch {
      return false;
    }
  })();
  const response = await fetch("/api/run", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-forge-user": user,
      "x-request-id": requestId,
    },
    body: JSON.stringify({
      ...input,
      request: requestId,
      clientContext: {
        timezone: browserTimezone,
        disableAutomationSuggestions: disableSuggestions,
        ...input.clientContext,
      },
    }),
  });
  if (!response.ok || !response.body) {
    const retryAfter = response.headers.get("Retry-After");
    let message =
      response.status === 502 || response.status === 504
        ? `AI service temporarily unavailable (HTTP ${response.status}). Please retry.`
        : response.status === 503
          ? "AI service is currently unavailable. Please try again shortly."
          : response.status === 429
            ? retryAfter
              ? `Usage limit reached. Please retry in ${retryAfter}s.`
              : "Usage limit reached. Try again later."
            : `Unable to start generation (HTTP ${response.status}).`;
    try {
      const raw = await response.text();
      if (raw) {
        const parsed = JSON.parse(raw) as { error?: string };
        if (typeof parsed?.error === "string" && parsed.error.trim()) {
          message = parsed.error;
        }
      }
    } catch {
      // Non-JSON gateway body (e.g. HTML 502/504 page); keep clean status message.
    }
    throw Object.assign(new Error(message), { status: response.status });
  }
  const dedupe = createEventDeduplicator(0);
  let content = "",
    stage = "Starting";
  let site: string | undefined, image: string | undefined;
  let browser: BrowserStreamState | undefined;
  const steps: string[] = [];
  const makeStreamError = (message: string, retryable = true) =>
    Object.assign(new Error(message), {
      ...(content.trim() ? { partialContent: content } : {}),
      retryable,
    });
  try {
    for await (const line of events(response.body, signal)) {
      if (!line) continue;
      let event: RuntimeSSEEvent & {
        site?: string;
        image?: string;
        reset?: boolean;
        browser?: BrowserStreamState;
      };
      try {
        event = JSON.parse(line);
      } catch {
        throw makeStreamError("Stream received a corrupted event. Retry the request.");
      }
      if (!dedupe.accept(event)) continue;
      options?.onEvent?.(event);
      if (event.error) throw makeStreamError(event.error, false);
      if (event.reset) content = "";
      if (event.browser) browser = event.browser;
      if (event.stage) {
        stage = event.stage;
        if (steps.at(-1) !== stage) steps.push(stage);
        if (event.site && event.site !== site) {
          site = event.site;
          image = undefined;
        }
        if (event.image) image = event.image;
      }
      if (event.delta) content += event.delta;
      if (event.done) {
        if (content) return content;
        throw makeStreamError("AI returned an empty response. Please retry.");
      }
      if (event.stage || event.delta || event.reset || event.browser) {
        report({
          stage,
          content,
          site,
          image,
          browser,
          steps: steps.slice(-12),
          sessionId: event.sessionId ?? requestId,
          seq: event.seq,
        });
      }
    }
  } catch (err) {
    if (signal.aborted) throw err;
    if (err && typeof err === "object" && "partialContent" in err) throw err;
    const msg = err instanceof Error ? err.message : "Stream interrupted. Retry the request.";
    throw makeStreamError(msg);
  }
  throw makeStreamError("Stream interrupted. Retry the request.");
}

export interface CodingAgentRunParams {
  runId: string;
  conversationId: string;
  projectId?: string;
  prompt: string;
  projectName?: string;
  activeFilePath?: string;
  projectSummary?: string;
}

export interface CodingAgentRunOutcome {
  runId: string;
  status: string;
  reason?: string | null;
  summary: string;
  text: string;
  evidence: Array<Record<string, unknown>>;
  replayed?: boolean;
  ttftMs?: number | null;
  durationMs?: number | null;
}

/**
 * Streams a durable Coding Agent run through `/api/editor/agent` (`OriveloCodingAgentDO` + `PiHarness`).
 */
export async function runCodingAgentStream(
  user: string,
  params: CodingAgentRunParams,
  signal: AbortSignal,
  report: (progress: Progress) => void,
  options?: { onProjectResolved?: (projectId: string) => void },
): Promise<CodingAgentRunOutcome> {
  const response = await fetch("/api/editor/agent", {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
      "x-forge-user": user,
      "x-request-id": params.runId,
    },
    body: JSON.stringify(params),
  });
  if (!response.ok || !response.body) {
    let message = `Unable to start coding agent (HTTP ${response.status}).`;
    let code: string | undefined;
    try {
      const parsed = (await response.json()) as { error?: string; code?: string };
      if (parsed?.error) message = parsed.error;
      if (parsed?.code) code = parsed.code;
    } catch {
      /* keep fallback message */
    }
    throw Object.assign(new Error(message), { status: response.status, code });
  }
  const resolvedProjectId = response.headers.get("X-Orivelo-Project-Id")?.trim();
  if (resolvedProjectId) {
    options?.onProjectResolved?.(resolvedProjectId);
  }
  const dedupe = createEventDeduplicator(0);
  let content = "";
  let stage = "Starting durable coding agent";
  for await (const line of events(response.body, signal)) {
    if (!line) continue;
    const ev = JSON.parse(line) as RuntimeSSEEvent & {
      status?: string;
      reason?: string | null;
      summary?: string;
      text?: string;
      evidence?: Array<Record<string, unknown>>;
      replayed?: boolean;
      ttftMs?: number | null;
      durationMs?: number | null;
      toolEvidence?: { summary?: string };
    };
    if (!dedupe.accept(ev)) continue;
    if (ev.stage) stage = ev.stage;
    if (ev.toolEvidence?.summary) stage = ev.toolEvidence.summary;
    if (ev.delta) content += ev.delta;
    if (ev.event === "task_cancelled") {
      return {
        runId: params.runId,
        status: "cancelled",
        reason: ev.reason ?? "Cancelled by user.",
        summary: ev.summary ?? "**Status:** Cancelled",
        text: content,
        evidence: ev.evidence ?? [],
        replayed: ev.replayed,
      };
    }
    if (ev.event === "task_failed" || ev.error) {
      return {
        runId: params.runId,
        status: ev.status ?? "failed",
        reason: ev.error ?? ev.reason ?? "Coding agent run failed.",
        summary: ev.summary ?? `**Status:** Failed — ${ev.error ?? "unknown error"}`,
        text: content,
        evidence: ev.evidence ?? [],
      };
    }
    if (ev.event === "task_completed" || ev.done) {
      return {
        runId: params.runId,
        status: ev.status ?? "completed",
        reason: ev.reason ?? null,
        summary: ev.summary ?? "",
        text: ev.text || content,
        evidence: ev.evidence ?? [],
        replayed: ev.replayed,
        ttftMs: ev.ttftMs ?? null,
        durationMs: ev.durationMs ?? null,
      };
    }
    report({ stage, content, sessionId: params.runId, seq: ev.seq });
  }
  throw new Error("Coding agent stream ended unexpectedly.");
}

export async function cancelCodingAgentRun(
  user: string,
  params: { runId: string; conversationId: string; projectId: string },
): Promise<boolean> {
  try {
    const res = await fetch("/api/editor/agent", {
      method: "DELETE",
      headers: {
        "Content-Type": "application/json",
        "x-forge-user": user,
      },
      body: JSON.stringify(params),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function upload(
  user: string,
  file: File,
  signal: AbortSignal,
  progress: (percent: number) => void,
) {
  return new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    if (file.size > 65536 || !file.size || !/\.(txt|csv|md)$/i.test(file.name))
      throw Error("Choose TXT, MD or CSV files up to 64 KiB.");
    const req = new XMLHttpRequest();
    req.open("POST", "/api/files");
    req.timeout = 30000;
    req.setRequestHeader("x-forge-user", user);
    req.setRequestHeader("x-filename", encodeURIComponent(file.name));
    const abort = () => req.abort();
    signal.addEventListener("abort", abort, { once: true });
    req.upload.onprogress = (e) =>
      progress(Math.round((100 * e.loaded) / file.size));
    let failureReason = "";
    req.onerror = () => {
      failureReason = "Network error during upload.";
    };
    req.ontimeout = () => {
      failureReason = "Upload timed out. Check your connection and retry.";
    };
    req.onloadend = () => {
      signal.removeEventListener("abort", abort);
      if (failureReason) {
        reject(Error(failureReason));
        return;
      }
      try {
        const data = JSON.parse(req.responseText);
        if (req.status === 200 && data.id) resolve(data.id);
        else reject(Error(data.error || "Upload rejected."));
      } catch {
        reject(Error("Upload interrupted."));
      }
    };
    req.send(file);
  });
}
