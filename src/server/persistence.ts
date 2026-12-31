/**
 * Orivelo AI — Durable Persistence Policy Helpers
 *
 * Ensures production / configured environments NEVER silently downgrade
 * durable operations (OAuth, credentials, approvals, memories, artifacts,
 * MCP/plugin registrations) to ephemeral Worker isolate memory.
 */

import { Problem } from "./security.ts";

let explicitTestMemoryAllowed = false;

export function setTestMemoryAllowed(allowed: boolean): void {
  explicitTestMemoryAllowed = allowed;
}

/**
 * True whenever the runtime is expected to persist durably in Supabase.
 * In production or whenever `SUPABASE_SECRET_KEY` is configured, isolate-memory
 * fallback is strictly disabled and callers receive an explicit recoverable 503.
 */
export function isDurableStorageRequired(): boolean {
  if (explicitTestMemoryAllowed) return false;
  if (Boolean(process.env.SUPABASE_SECRET_KEY?.trim())) return true;
  if (process.env.NODE_ENV === "production") return true;
  if (process.env.CF_PAGES === "1") return true;
  return false;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(process.env.SUPABASE_SECRET_KEY?.trim());
}

export function isMissingRelationError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const msg = typeof obj.message === "string" ? obj.message : "";
  return (
    code === "PGRST205" ||
    code === "42P01" ||
    code === "PGRST202" ||
    code === "42883" ||
    /relation .* does not exist|could not find the table|could not find the function/i.test(msg)
  );
}

export function isMissingColumnError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { code?: unknown; message?: unknown };
  const code = typeof obj.code === "string" ? obj.code : "";
  const msg = typeof obj.message === "string" ? obj.message : "";
  return code === "42703" || code === "PGRST204" || /column .* does not exist|could not find the '.*' column/i.test(msg);
}

export function durableStorageError(resource: string, err?: unknown): Problem {
  if (err instanceof Problem) return err;
  if (isMissingRelationError(err) || isMissingColumnError(err)) {
    return new Problem(
      503,
      `Durable storage for ${resource} requires the latest database migration. Please apply pending Supabase migrations and retry.`,
      { code: "migration_pending" },
    );
  }
  return new Problem(
    503,
    `Durable storage for ${resource} is temporarily unavailable. Please retry shortly.`,
    { code: "durable_storage_unavailable" },
  );
}

/**
 * Deterministic canonical JSON serialization (object keys sorted recursively)
 * so SHA-256 input digests and deduplication keys are order-independent.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}
