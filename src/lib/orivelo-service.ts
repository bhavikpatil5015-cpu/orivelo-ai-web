import {
  createEventDeduplicator,
  events,
  nextReconnectDelayMs,
  type RuntimeSSEEvent,
} from "./sse.ts";
import {
  classifyFileKind,
  isSafeAttachmentFilename,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
} from "./file-intelligence.ts";
import type { BrowserStreamState } from "./browser";
import type { Job } from "../server/agent";

const MAX_TRANSIENT_RETRIES = 2;

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableHttpFailure(status: number, code: string | undefined, retryAfterSec: number): boolean {
  if (status === 502 || status === 503 || status === 504) return code !== "unconfigured";
  if (status === 429) {
    if (code === "provider_exhausted" || code === "internal_limit") return false;
    return retryAfterSec <= 10;
  }
  return false;
}

export type Progress = {
  stage: string;
  content: string;
  site?: string;
  image?: string;
  steps?: string[];
  sessionId?: string;
  seq?: number;
  browser?: BrowserStreamState;
  lifecycle?: string;
  plan?: RuntimeSSEEvent["plan"];
  toolCall?: RuntimeSSEEvent["toolCall"];
  pendingApproval?: RuntimeSSEEvent["pendingApproval"];
  replanReason?: string;
  route?: RuntimeSSEEvent["route"];
  grounding?: RuntimeSSEEvent["grounding"];
  trace?: RuntimeSSEEvent["trace"];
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
  // A disconnected paid request may already have incurred a charge. Never replay automatically.
  const maxRetries = input.model?.startsWith("velona:") ? 0 : MAX_TRANSIENT_RETRIES;
  signal = AbortSignal.any([signal, AbortSignal.timeout(165000)]);
  const browserTimezone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    } catch {
      return "UTC";
    }
  })();
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    // Use a fresh request UUID on retry attempts so `forge_reserve` never rejects
    // a safe no-output transient retry with HTTP 409 duplicate_request.
    const requestId =
      attempt === 0 ? (options?.sessionId ?? crypto.randomUUID()) : crypto.randomUUID();
    let response: Response;
    try {
      response = await fetch("/api/run", {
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
            ...input.clientContext,
          },
        }),
      });
    } catch (fetchErr) {
      if (signal.aborted || attempt >= maxRetries) throw fetchErr;
      report({
        stage: `Reconnecting… (${attempt + 1}/${maxRetries})`,
        content: "",
      });
      await sleepWithAbort(nextReconnectDelayMs(attempt, { baseMs: 600, maxMs: 4000 }), signal);
      continue;
    }

    if (!response.ok || !response.body) {
      const retryAfterHeader = response.headers.get("Retry-After");
      const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : 0;
      let message =
        response.status === 502 || response.status === 504
          ? `AI service temporarily unavailable (HTTP ${response.status}). Please retry.`
          : response.status === 503
            ? "AI service is currently unavailable. Please try again shortly."
            : response.status === 429
              ? retryAfterHeader
                ? `Usage limit reached. Please retry in ${retryAfterHeader}s.`
                : "Usage limit reached. Try again later."
              : `Unable to start generation (HTTP ${response.status}).`;
      let errorCode: string | undefined;
      try {
        const raw = await response.text();
        if (raw) {
          const parsed = JSON.parse(raw) as { error?: string; code?: string };
          if (typeof parsed?.error === "string" && parsed.error.trim()) {
            message = parsed.error;
          }
          if (typeof parsed?.code === "string") {
            errorCode = parsed.code;
          }
        }
      } catch {
        // Non-JSON gateway body (e.g. HTML 502/504 page); keep clean status message.
      }
      if (
        attempt < maxRetries &&
        isRetryableHttpFailure(
          response.status,
          errorCode,
          Number.isFinite(retryAfterSec) ? retryAfterSec : 999,
        )
      ) {
        const delayMs =
          response.status === 429 && retryAfterSec > 0
            ? Math.min(10_000, Math.ceil(retryAfterSec * 1000))
            : nextReconnectDelayMs(attempt, { baseMs: 600, maxMs: 4000 });
        report({
          stage: `Temporary error — retrying… (${attempt + 1}/${maxRetries})`,
          content: "",
        });
        await sleepWithAbort(delayMs, signal);
        continue;
      }
      throw Object.assign(new Error(message), { status: response.status, code: errorCode });
    }

    const dedupe = createEventDeduplicator(0);
    let content = "",
      stage = "Starting";
    let site: string | undefined, image: string | undefined;
    let browser: BrowserStreamState | undefined;
    let lifecycle: string | undefined;
    let plan: RuntimeSSEEvent["plan"];
    let toolCall: RuntimeSSEEvent["toolCall"];
    let pendingApproval: RuntimeSSEEvent["pendingApproval"];
    let replanReason: string | undefined;
    let route: RuntimeSSEEvent["route"];
    let grounding: RuntimeSSEEvent["grounding"];
    let trace: RuntimeSSEEvent["trace"];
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
        if (event.lifecycle) lifecycle = event.lifecycle;
        if (event.plan) plan = event.plan;
        if (event.toolCall) toolCall = event.toolCall;
        if (event.pendingApproval) pendingApproval = event.pendingApproval;
        if (event.replanReason) replanReason = event.replanReason;
        if (event.route) route = event.route;
        if (event.grounding) grounding = event.grounding;
        if (event.trace) trace = event.trace;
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
        if (event.stage || event.delta || event.reset || event.browser || event.lifecycle || event.toolCall || event.pendingApproval || event.route || event.trace) {
          report({
            stage,
            content,
            site,
            image,
            browser,
            lifecycle,
            plan,
            toolCall,
            pendingApproval,
            replanReason,
            route,
            grounding,
            trace,
            steps: steps.slice(-12),
            sessionId: event.sessionId ?? requestId,
            seq: event.seq,
          });
        }
      }
    } catch (err) {
      if (signal.aborted) throw err;
      const errObj = err && typeof err === "object" ? (err as { partialContent?: unknown; retryable?: boolean }) : null;
      const canRetryEmpty =
        !content.trim() &&
        !errObj?.partialContent &&
        errObj?.retryable !== false &&
        attempt < maxRetries;
      if (canRetryEmpty) {
        report({
          stage: `Stream interrupted — retrying… (${attempt + 1}/${maxRetries})`,
          content: "",
        });
        await sleepWithAbort(nextReconnectDelayMs(attempt, { baseMs: 600, maxMs: 4000 }), signal);
        continue;
      }
      if (errObj && "partialContent" in errObj) throw err;
      const msg = err instanceof Error ? err.message : "Stream interrupted. Retry the request.";
      throw makeStreamError(msg);
    }
    if (!content.trim() && attempt < maxRetries) {
      report({
        stage: `Stream interrupted — retrying… (${attempt + 1}/${maxRetries})`,
        content: "",
      });
      await sleepWithAbort(nextReconnectDelayMs(attempt, { baseMs: 600, maxMs: 4000 }), signal);
      continue;
    }
    throw makeStreamError("Stream interrupted. Retry the request.");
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
    if (!file.size || !isSafeAttachmentFilename(file.name)) {
      throw Error("Unsupported or unsafe attachment file type.");
    }
    const kind = classifyFileKind(file.name);
    const maxBytes =
      kind === "image"
        ? MAX_IMAGE_BYTES
        : kind === "pdf" || kind === "docx" || kind === "xlsx"
          ? MAX_DOCUMENT_BYTES
          : MAX_TEXT_FILE_BYTES;
    if (file.size > maxBytes) {
      throw Error(`"${file.name}" exceeds the ${Math.round(maxBytes / 1024)} KiB limit.`);
    }
    const isLegacySmallText =
      file.size <= 65536 && /^[\p{L}\p{N}_ -]{1,100}\.(txt|csv|md)$/iu.test(file.name);
    const req = new XMLHttpRequest();
    req.open("POST", isLegacySmallText ? "/api/files" : "/api/files?parse=1");
    req.timeout = 45000;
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
        const resolvedId = data.id ?? data.artifactId;
        if (req.status === 200 && resolvedId) resolve(resolvedId);
        else reject(Error(data.error || "Upload rejected."));
      } catch {
        reject(Error("Upload interrupted."));
      }
    };
    req.send(file);
  });
}
