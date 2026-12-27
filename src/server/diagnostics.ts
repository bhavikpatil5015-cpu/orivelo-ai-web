/**
 * Orivelo AI — Phase 2.7.1 Structured Server Diagnostics
 *
 * Emits single-line, privacy-safe operational logs strictly allow-listing
 * scalar operational telemetry (no prompts, code, credentials, emails, or cookies).
 */

export type DiagnosticLevel = "info" | "warn" | "error";

export interface DiagnosticEvent {
  scope: "run" | "runtime" | "usage" | "inference" | "records" | "route";
  event: string;
  requestId?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  kind?: string;
  durationMs?: number;
  inputTokens?: number | null;
  outputTokens?: number | null;
  estimatedInputTokens?: number | null;
  estimatedOutputTokens?: number | null;
  estimatedNeurons?: number | null;
  status?: number | null;
  errorCode?: string | null;
  errorCategory?: string | null;
  quotaSource?: string | null;
  recovered?: boolean;
  retries?: number;
  aborted?: boolean;
  toolCalls?: number;
  partial?: boolean;
}

function cleanScalar(value: unknown): string | number | boolean | null | undefined {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/sk-[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
      .replace(/sb_(?:secret|publishable)_[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
      .slice(0, 120);
  }
  return undefined;
}

export function logDiagnosticEvent(
  level: DiagnosticLevel,
  payload: DiagnosticEvent,
): void {
  const safe: Record<string, string | number | boolean | null> = {
    ts: new Date().toISOString(),
    scope: payload.scope,
    event: payload.event,
  };
  for (const [k, v] of Object.entries(payload)) {
    if (k === "scope" || k === "event" || v === undefined) continue;
    const cleaned = cleanScalar(v);
    if (cleaned !== undefined) safe[k] = cleaned;
  }
  const line = `[orivelo:${payload.scope}] ${JSON.stringify(safe)}`;
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}
