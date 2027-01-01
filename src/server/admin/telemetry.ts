/**
 * Orivelo AI — Sanitized Incident Tracking, Root-Cause Analysis & Security Events
 *
 * Strictly scrubs secrets, JWTs, API keys, passwords, emails, and user content.
 * Uses isolate-local cooldown throttling so error storms never overload Supabase
 * or degrade inference latency.
 */

import { BUILD_META } from "../../lib/build-meta.generated.ts";
import { redactSensitiveText } from "../diagnostics.ts";
import { isMissingRelationError } from "../persistence.ts";
import { sha256Hex } from "../ssrf.ts";

export type IncidentSeverity = "low" | "medium" | "high" | "critical";
export type IncidentCategory =
  | "frontend"
  | "backend"
  | "api"
  | "database"
  | "ai"
  | "mcp"
  | "plugin"
  | "security"
  | "auth";

export interface CaptureIncidentInput {
  title: string;
  severity?: IncidentSeverity;
  category: IncidentCategory;
  errorCode?: string | null;
  errorMessage: string;
  stackTrace?: string | null;
  component?: string | null;
  requestId?: string | null;
  trace?: Array<Record<string, unknown>>;
}

export interface CaptureSecurityEventInput {
  eventType: string;
  severity?: IncidentSeverity;
  sourceIp?: string | null;
  userId?: string | null;
  requestId?: string | null;
  path?: string | null;
  detail: string;
  metadata?: Record<string, unknown>;
}

const SENSITIVE_EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const SECRET_KV_RE =
  /((?:password|passwd|secret|token|api[_-]?key|authorization|cookie|credential)\s*[:=]\s*)[^\s,;"'}]+/gi;

export function scrubDiagnosticText(raw: string, maxLength = 500): string {
  const step1 = redactSensitiveText(raw, Math.max(maxLength, 1000));
  return step1
    .replace(SENSITIVE_EMAIL_RE, "[REDACTED_EMAIL]")
    .replace(SECRET_KV_RE, "$1[REDACTED]")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic [REDACTED]")
    .slice(0, maxLength);
}

export function scrubStackTrace(stack?: string | null): string | null {
  if (!stack) return null;
  return scrubDiagnosticText(stack, 3800);
}

export function analyzeIncidentRootCause(input: {
  category: IncidentCategory;
  errorCode?: string | null;
  errorMessage: string;
  component?: string | null;
}): { analysis: string; suggestedFix: string } {
  const text = `${input.errorCode ?? ""} ${input.errorMessage} ${input.component ?? ""}`.toLowerCase();

  if (/4006|3036|neuron|daily\s+free\s+allocation|quota/.test(text)) {
    return {
      analysis:
        "Cloudflare Workers AI free-tier daily neuron allocation or configured safety cap was reached. Requests failed closed to prevent paid overage.",
      suggestedFix:
        "Wait for UTC midnight reset, lower output token pressure in Usage & Billing, or review heavy request patterns in Overview. Do not enable paid inference without explicit budget approval.",
    };
  }
  if (/pgrst205|pgrst202|42p01|42883|42703|migration_pending|does not exist/.test(text)) {
    return {
      analysis:
        "A database table, column, or RPC referenced by the application is missing in Supabase, indicating a pending additive migration.",
      suggestedFix:
        "Review pending SQL files in supabase/migrations/ and apply them safely to the linked Supabase project, then re-check Health and Overview.",
    };
  }
  if (/mfa_required|mfa_enrollment|aal2/.test(text)) {
    return {
      analysis:
        "A privileged administrator attempted an action without a verified TOTP second factor (aal2 session assurance).",
      suggestedFix:
        "Enroll and verify an authenticator app in the Admin MFA Gate before accessing privileged controls.",
    };
  }
  if (/oauth|mcp_auth_required|401|unauthorized|invalid_grant/.test(text)) {
    return {
      analysis:
        "An upstream integration or user session rejected credentials due to an expired token, revoked OAuth grant, or invalid secret.",
      suggestedFix:
        "Inspect the affected MCP server or plugin under MCP & Plugins (health status) and have the owner reconnect OAuth or rotate the encrypted credential.",
    };
  }
  if (/timeout|aborted|etimedout|504|502/.test(text)) {
    return {
      analysis:
        "An upstream call exceeded its timeout window or terminated mid-stream (transient provider latency, network drop, or large prompt).",
      suggestedFix:
        "Check correlated requestId traces and provider latency trends. If persistent, verify Workers AI binding health and reduce prompt/context payload size.",
    };
  }
  if (/rate_limit|429|too many/.test(text)) {
    return {
      analysis:
        "Distributed or isolate-local rate limiting rejected excessive requests within a short burst window.",
      suggestedFix:
        "Check Security events for repeated IPs or accounts. Apply an application-level throttle/block rule if abuse is confirmed.",
    };
  }
  if (/ssrf|blocked.*url|private.*ip/.test(text)) {
    return {
      analysis:
        "Outbound fetch protection blocked a request targeting a non-public, loopback, or restricted network address.",
      suggestedFix:
        "Verify the configured MCP endpoint or plugin baseUrl uses a valid public HTTPS domain. Keep SSRF protections enabled.",
    };
  }
  if (/vault|decrypt/.test(text)) {
    return {
      analysis:
        "AES-256-GCM credential decryption failed, typically due to a rotated vault key missing from ORIVELO_VAULT_PREVIOUS_KEYS or mismatched AAD context.",
      suggestedFix:
        "Restore the prior key into ORIVELO_VAULT_PREVIOUS_KEYS during rotation or ask the affected owner to re-enter the integration credential.",
    };
  }
  if (input.category === "database") {
    return {
      analysis:
        "A Supabase PostgreSQL query or RPC failed. Likely RLS restriction, constraint violation, connection saturation, or transient outage.",
      suggestedFix:
        "Verify SUPABASE_SECRET_KEY availability, inspect the sanitized error code, and confirm RLS policies and indexes match the latest migration.",
    };
  }
  if (input.category === "frontend") {
    return {
      analysis:
        "A client-side runtime error occurred in the browser UI. Often caused by a stale deployment chunk, null guard miss, or offline fetch interruption.",
      suggestedFix:
        "Compare app_version against Deployments to check for version skew. Reproduce in an isolated browser session using the sanitized diagnostic export.",
    };
  }
  return {
    analysis: `Operational error detected in the ${input.category} subsystem (${input.errorCode || "unclassified"}).`,
    suggestedFix:
      "Inspect the correlated request ID, trace steps, and component metadata. Confirm whether the incident clusters on a recent deployment version.",
  };
}

export async function computeIncidentFingerprint(input: {
  category: string;
  errorCode?: string | null;
  component?: string | null;
  errorMessage: string;
}): Promise<string> {
  // Normalize dynamic UUIDs, timestamps, and numbers so duplicate errors group reliably.
  const normalizedMsg = input.errorMessage
    .toLowerCase()
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}[^\s]*/g, "<ts>")
    .replace(/\b\d+\b/g, "<n>")
    .slice(0, 160);
  return sha256Hex(
    `${input.category}|${input.errorCode ?? ""}|${input.component ?? ""}|${normalizedMsg}`,
  );
}

const INCIDENT_COOLDOWN = new Map<string, number>();
const SECURITY_COOLDOWN = new Map<string, number>();
const COOLDOWN_MS = 15_000;
const MAX_COOLDOWN_KEYS = 256;

function allowEmit(cache: Map<string, number>, key: string, now = Date.now()): boolean {
  const until = cache.get(key);
  if (until && until > now) return false;
  cache.set(key, now + COOLDOWN_MS);
  if (cache.size > MAX_COOLDOWN_KEYS) {
    for (const [k, exp] of cache) {
      if (exp <= now) cache.delete(k);
    }
    if (cache.size > MAX_COOLDOWN_KEYS) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
  }
  return true;
}

export async function captureServerIncident(input: CaptureIncidentInput): Promise<void> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) return;
  try {
    const cleanMsg = scrubDiagnosticText(input.errorMessage, 580);
    const cleanTitle = scrubDiagnosticText(input.title, 190);
    const fingerprint = await computeIncidentFingerprint({
      category: input.category,
      errorCode: input.errorCode,
      component: input.component,
      errorMessage: cleanMsg,
    });
    if (!allowEmit(INCIDENT_COOLDOWN, fingerprint)) return;

    const rca = analyzeIncidentRootCause({
      category: input.category,
      errorCode: input.errorCode,
      errorMessage: cleanMsg,
      component: input.component,
    });
    const safeTrace = Array.isArray(input.trace)
      ? input.trace.slice(0, 20).map((step) => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(step).slice(0, 12)) {
            if (/secret|token|password|key|cookie|auth|prompt|content/i.test(k)) continue;
            out[k] = typeof v === "string" ? scrubDiagnosticText(v, 180) : v;
          }
          return out;
        })
      : [];

    const { database } = await import("../database.ts");
    const { error } = await database().rpc("admin_record_incident", {
      p_fingerprint: fingerprint,
      p_title: cleanTitle,
      p_severity: input.severity ?? "medium",
      p_category: input.category,
      p_error_code: input.errorCode ? scrubDiagnosticText(input.errorCode, 80) : null,
      p_error_message: cleanMsg,
      p_stack_trace: scrubStackTrace(input.stackTrace),
      p_component: input.component ? scrubDiagnosticText(input.component, 120) : null,
      p_app_version: BUILD_META.version,
      p_commit_sha: BUILD_META.shortCommit,
      p_request_id: input.requestId ?? null,
      p_trace_json: safeTrace,
      p_root_cause_analysis: rca.analysis,
      p_suggested_fix: rca.suggestedFix,
    });
    if (error && isMissingRelationError(error)) return;
  } catch {
    // Non-blocking telemetry must never impact user requests.
  }
}

export async function captureSecurityEvent(input: CaptureSecurityEventInput): Promise<void> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) return;
  try {
    const key = `${input.eventType}:${input.sourceIp ?? "na"}:${input.path ?? "na"}`;
    if (!allowEmit(SECURITY_COOLDOWN, key)) return;

    const safeMeta: Record<string, unknown> = {};
    if (input.metadata) {
      for (const [k, v] of Object.entries(input.metadata).slice(0, 16)) {
        if (/secret|token|password|key|cookie|email/i.test(k)) continue;
        safeMeta[k] = typeof v === "string" ? scrubDiagnosticText(v, 160) : v;
      }
    }

    const { database } = await import("../database.ts");
    const { error } = await database().from("admin_security_events").insert({
      event_type: input.eventType.slice(0, 80),
      severity: input.severity ?? "medium",
      source_ip: input.sourceIp ? input.sourceIp.slice(0, 64) : null,
      user_id: input.userId ?? null,
      request_id: input.requestId ? input.requestId.slice(0, 128) : null,
      path: input.path ? scrubDiagnosticText(input.path, 200) : null,
      detail: scrubDiagnosticText(input.detail, 480),
      metadata_json: safeMeta,
    });
    if (error && isMissingRelationError(error)) return;
  } catch {
    // Non-blocking security telemetry.
  }
}

export function buildSanitizedIncidentExport(incident: Record<string, unknown>) {
  return {
    exportedAt: new Date().toISOString(),
    sanitized: true,
    notice:
      "All secrets, API keys, authentication tokens, passwords, emails, and private user content are stripped from this export.",
    id: incident.id,
    fingerprint: incident.fingerprint,
    title: scrubDiagnosticText(String(incident.title ?? ""), 200),
    severity: incident.severity,
    category: incident.category,
    status: incident.status,
    errorCode: incident.error_code ?? null,
    errorMessage: scrubDiagnosticText(String(incident.error_message ?? ""), 600),
    stackTrace: scrubStackTrace(typeof incident.stack_trace === "string" ? incident.stack_trace : null),
    component: incident.component ?? null,
    appVersion: incident.app_version ?? null,
    commitSha: incident.commit_sha ?? null,
    requestId: incident.request_id ?? null,
    occurrences: incident.occurrences ?? 1,
    trace: Array.isArray(incident.trace_json) ? incident.trace_json : [],
    rootCauseAnalysis: incident.root_cause_analysis ?? null,
    suggestedFix: incident.suggested_fix ?? null,
    firstSeenAt: incident.first_seen_at ?? null,
    lastSeenAt: incident.last_seen_at ?? null,
    resolvedAt: incident.resolved_at ?? null,
  };
}
