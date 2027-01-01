/**
 * Orivelo AI — Tamper-Resistant Hash-Chained Audit Log Writer & Verifier
 *
 * Uses transactional PostgreSQL advisory locking (`public.admin_append_audit_log`)
 * and unique `prev_hash` constraints to prevent concurrent hash-chain forks.
 * Privileged mutations MUST call `writeMandatoryAuditLog`, which fails closed
 * (HTTP 503) if audit recording fails or is unavailable.
 */

import { canonicalJson } from "../persistence.ts";
import { redactSensitiveText } from "../diagnostics.ts";
import { Problem } from "../security.ts";
import { sha256Hex } from "../ssrf.ts";

export type AuditSeverity = "info" | "warn" | "critical";

export interface AuditLogInput {
  actorId: string | null;
  actorRole: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  severity?: AuditSeverity;
  reason?: string | null;
  metadata?: Record<string, unknown>;
  requestId?: string | null;
}

export interface AuditLogEntry {
  id: string;
  seq?: number;
  chain_version?: number;
  actor_id: string | null;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string | null;
  severity: AuditSeverity;
  reason: string | null;
  metadata_json: Record<string, unknown>;
  request_id: string | null;
  prev_hash: string;
  entry_hash: string;
  created_at: string;
}

const FORBIDDEN_META_KEY =
  /secret|token|password|api[_-]?key|authorization|cookie|credential|private[_-]?key|verifier/i;

export function sanitizeAuditMetadata(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return redactSensitiveText(value, 240);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeAuditMetadata(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 25)) {
      if (FORBIDDEN_META_KEY.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeAuditMetadata(v, depth + 1);
      }
    }
    return out;
  }
  return undefined;
}

export async function computeAuditEntryHash(payload: {
  prevHash: string;
  actorId: string | null;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string | null;
  severity: AuditSeverity;
  reason: string | null;
  metadata: Record<string, unknown>;
  requestId: string | null;
}): Promise<string> {
  return sha256Hex(
    canonicalJson({
      prevHash: payload.prevHash,
      actorId: payload.actorId ?? "",
      actorRole: payload.actorRole,
      action: payload.action,
      targetType: payload.targetType,
      targetId: payload.targetId ?? "",
      severity: payload.severity,
      reason: payload.reason ?? "",
      metadata: payload.metadata,
      requestId: payload.requestId ?? "",
    }),
  );
}

/**
 * Verifies a chronologically ascending array of audit log entries.
 * Enforces GENESIS anchor on entry 0, unbroken `prev_hash` links, and exact
 * hash verification for chain_version 1 entries (chain_version 2 entries are
 * verified authoritatively by `public.admin_verify_audit_chain` in PostgreSQL).
 */
export async function verifyAuditChain(
  entriesAsc: AuditLogEntry[],
): Promise<{ intact: boolean; checked: number; brokenAtId: string | null }> {
  if (entriesAsc.length === 0) return { intact: true, checked: 0, brokenAtId: null };
  for (let i = 0; i < entriesAsc.length; i++) {
    const row = entriesAsc[i]!;
    if (i === 0 && row.prev_hash !== "GENESIS") {
      return { intact: false, checked: 1, brokenAtId: row.id };
    }
    if (i > 0) {
      const prev = entriesAsc[i - 1]!;
      if (row.prev_hash !== prev.entry_hash) {
        return { intact: false, checked: i + 1, brokenAtId: row.id };
      }
    }
    if ((row.chain_version ?? 1) === 1) {
      const expected = await computeAuditEntryHash({
        prevHash: row.prev_hash,
        actorId: row.actor_id,
        actorRole: row.actor_role,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        severity: row.severity,
        reason: row.reason,
        metadata: row.metadata_json ?? {},
        requestId: row.request_id,
      });
      if (expected !== row.entry_hash) {
        return { intact: false, checked: i + 1, brokenAtId: row.id };
      }
    }
  }
  return { intact: true, checked: entriesAsc.length, brokenAtId: null };
}

function normalizeAuditInput(input: AuditLogInput) {
  return {
    actorId: input.actorId,
    actorRole: input.actorRole.slice(0, 40),
    action: input.action.slice(0, 120),
    targetType: input.targetType.slice(0, 64),
    targetId: input.targetId ? redactSensitiveText(input.targetId, 160) : null,
    severity: (input.severity ?? "info") as AuditSeverity,
    reason: input.reason ? redactSensitiveText(input.reason, 480) : null,
    metadata: (sanitizeAuditMetadata(input.metadata ?? {}) as Record<string, unknown>) ?? {},
    requestId: input.requestId ? input.requestId.slice(0, 128) : null,
  };
}

/**
 * Concurrency-safe, fail-closed audit log writer for privileged mutations.
 * Calls `public.admin_append_audit_log` (advisory-locked + unique prev_hash).
 * Throws HTTP 503 if audit logging cannot be verified/persisted.
 */
export async function writeMandatoryAuditLog(input: AuditLogInput): Promise<{
  id: string;
  seq: number | null;
  entryHash: string;
}> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) {
    throw new Problem(
      503,
      "Mandatory audit logging is unavailable; privileged operation denied.",
      { code: "audit_unavailable" },
    );
  }
  const clean = normalizeAuditInput(input);
  try {
    const { database } = await import("../database.ts");
    const db = database();
    const { data, error } = await db.rpc("admin_append_audit_log", {
      p_actor_id: clean.actorId,
      p_actor_role: clean.actorRole,
      p_action: clean.action,
      p_target_type: clean.targetType,
      p_target_id: clean.targetId,
      p_severity: clean.severity,
      p_reason: clean.reason,
      p_metadata_json: clean.metadata,
      p_request_id: clean.requestId,
    });
    if (error || !data || typeof data !== "object") {
      throw new Problem(
        503,
        "Mandatory audit recording failed; privileged operation refused.",
        { code: "audit_unavailable" },
      );
    }
    const row = data as { id?: unknown; seq?: unknown; entry_hash?: unknown };
    if (typeof row.id !== "string" || typeof row.entry_hash !== "string") {
      throw new Problem(
        503,
        "Mandatory audit recording returned invalid confirmation.",
        { code: "audit_unavailable" },
      );
    }
    return {
      id: row.id,
      seq: typeof row.seq === "number" ? row.seq : null,
      entryHash: row.entry_hash,
    };
  } catch (err) {
    if (err instanceof Problem) throw err;
    throw new Problem(
      503,
      "Mandatory audit logging failed; privileged operation refused.",
      { code: "audit_unavailable" },
    );
  }
}

/**
 * Compatibility alias that enforces mandatory fail-closed audit logging.
 */
export async function writeAuditLog(input: AuditLogInput): Promise<void> {
  await writeMandatoryAuditLog(input);
}
