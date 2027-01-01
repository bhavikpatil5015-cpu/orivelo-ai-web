/**
 * Orivelo AI — Tamper-Resistant Hash-Chained Audit Log Writer & Verifier
 */

import { canonicalJson, isMissingRelationError } from "../persistence.ts";
import { redactSensitiveText } from "../diagnostics.ts";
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
 * Reports whether every entry's hash matches its canonical payload and links
 * cleanly to the preceding entry's hash.
 */
export async function verifyAuditChain(
  entriesAsc: AuditLogEntry[],
): Promise<{ intact: boolean; checked: number; brokenAtId: string | null }> {
  if (entriesAsc.length === 0) return { intact: true, checked: 0, brokenAtId: null };
  for (let i = 0; i < entriesAsc.length; i++) {
    const row = entriesAsc[i]!;
    if (i > 0) {
      const prev = entriesAsc[i - 1]!;
      if (row.prev_hash !== prev.entry_hash) {
        return { intact: false, checked: i + 1, brokenAtId: row.id };
      }
    }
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
  return { intact: true, checked: entriesAsc.length, brokenAtId: null };
}

export async function writeAuditLog(input: AuditLogInput): Promise<void> {
  if (!process.env.SUPABASE_SECRET_KEY?.trim()) return;
  try {
    const { database } = await import("../database.ts");
    const db = database();
    const { data: latest, error: latestErr } = await db
      .from("admin_audit_logs")
      .select("entry_hash")
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (latestErr && isMissingRelationError(latestErr)) return;

    const prevHash =
      latest && typeof (latest as { entry_hash?: unknown }).entry_hash === "string"
        ? (latest as { entry_hash: string }).entry_hash
        : "GENESIS";
    const severity: AuditSeverity = input.severity ?? "info";
    const reason = input.reason ? redactSensitiveText(input.reason, 480) : null;
    const metadata = (sanitizeAuditMetadata(input.metadata ?? {}) as Record<string, unknown>) ?? {};
    const targetId = input.targetId ? redactSensitiveText(input.targetId, 160) : null;
    const requestId = input.requestId ? input.requestId.slice(0, 128) : null;

    const entryHash = await computeAuditEntryHash({
      prevHash,
      actorId: input.actorId,
      actorRole: input.actorRole,
      action: input.action.slice(0, 120),
      targetType: input.targetType.slice(0, 64),
      targetId,
      severity,
      reason,
      metadata,
      requestId,
    });

    await db.from("admin_audit_logs").insert({
      actor_id: input.actorId,
      actor_role: input.actorRole.slice(0, 40),
      action: input.action.slice(0, 120),
      target_type: input.targetType.slice(0, 64),
      target_id: targetId,
      severity,
      reason,
      metadata_json: metadata,
      request_id: requestId,
      prev_hash: prevHash,
      entry_hash: entryHash,
    });
  } catch {
    // Audit logging should never crash an unrelated request path,
    // though admin mutations record synchronously when DB is reachable.
  }
}
