/**
 * Orivelo AI — Structured Sanitized Server Diagnostics
 *
 * Emits single-line, privacy-safe operational logs strictly allow-listing
 * scalar operational telemetry (no prompts, code, credentials, emails, or cookies).
 */

import { bloodRedactScan } from "../lib/blood/runtime.ts";

export type DiagnosticLevel = "info" | "warn" | "error";

export interface DiagnosticEvent {
  scope:
    | "run"
    | "usage"
    | "inference"
    | "records"
    | "route"
    | "auth"
    | "research"
    | "automations"
    | "db";
  event: string;
  requestId?: string;
  sessionId?: string;
  provider?: string;
  model?: string;
  kind?: string;
  durationMs?: number;
  ttftMs?: number | null;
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
  partial?: boolean;
  sourcesCount?: number;
}

export function redactSensitiveText(value: string, maxLength = 120): string {
  // Fast Blood WASM pre-screen skips all 6 regex passes on clean operational strings.
  if (bloodRedactScan(value) === 0) {
    return value.slice(0, maxLength);
  }
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\btvly-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
    .replace(/([?&](?:token|api[_-]?key|access_token|code|secret)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, maxLength);
}

function cleanScalar(value: unknown): string | number | boolean | null | undefined {
  if (value === null || value === undefined) return value;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  if (typeof value === "string") {
    return redactSensitiveText(value, 120);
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
