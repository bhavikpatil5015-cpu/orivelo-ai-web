/**
 * Orivelo AI — Universal Tool Engine
 *
 * Centralized, model-agnostic tool registry and execution engine featuring:
 * - Dynamic registration, unregistration, and discovery
 * - Structured JSON-Schema input validation (and output object check)
 * - Capability-based selection & routing
 * - Dependency-aware DAG execution with cycle detection (Blood WASM)
 * - Sequential and bounded-parallel execution
 * - Execution timeouts, AbortSignal cancellation, bounded retries & backoff
 * - Resource budgets (max calls, max total output bytes)
 * - Idempotency / duplicate execution prevention
 * - Server-authoritative permission enforcement & single-use approval queue
 * - Sanitized execution evidence & SHA-256 digests (zero raw secrets)
 */

import { isReadOnlyRetrievalTool } from "../lib/adaptive-rag.ts";
import { bloodHasDependencyCycle } from "../lib/blood/runtime.ts";
import { rankToolsByRelevance } from "../lib/retrieval.ts";
import type {
  JsonSchemaObject,
  ToolCallRequest,
  ToolCapabilityTag,
  ToolDescriptor,
  ToolExecutionEvidence,
  ToolExecutionResult,
  ToolPendingApproval,
  ToolPermissionPolicy,
  ToolResultStatus,
} from "../lib/tools.ts";
import { redactSensitiveText } from "./diagnostics.ts";
import { canonicalJson } from "./persistence.ts";
import { fenceUntrustedText, sha256Hex } from "./ssrf.ts";

export interface ToolExecutionContext {
  userId: string;
  taskId: string;
  conversationId?: string;
  signal: AbortSignal;
  /** Server-resolved permission override map (toolName -> allow/ask/deny). */
  permissions?: Record<string, ToolPermissionPolicy>;
  /** Single-use approved keys bound to exact callId/approvalId + optional `toolName:inputDigest`. */
  approvedCallKeys?: ReadonlySet<string>;
  onApprovalRequired?: (
    approval: ToolPendingApproval,
    rawArgs: Record<string, unknown>,
    inputDigest: string,
  ) => Promise<void> | void;
  onAudit?: (evidence: ToolExecutionEvidence) => Promise<void> | void;
  onAuditError?: (error: unknown, evidence: ToolExecutionEvidence) => Promise<void> | void;
  failClosedOnAuditError?: boolean;
  /** Durable cross-request budget scope key (owner + conversation/prompt). */
  writeScopeKey?: string;
  /** Hard cap on writes enforced even when executeOne is invoked without DAG state. */
  maxWrites?: number;
  /** When true (e.g., corrective RAG round), reject every non-read-only tool regardless of metadata. */
  requireReadOnly?: boolean;
  /** Force pre-execution authorization ledger reservation before invoking sensitive handlers. */
  requirePreAuth?: boolean;
  /**
   * Called strictly BEFORE invoking a sensitive/write tool handler.
   * Returning `{ ok: false }` or throwing prevents the handler from running at all (0 invocations).
   */
  preAuthorize?: (params: {
    callId: string;
    toolName: string;
    source: ToolDescriptor["source"];
    sourceId?: string;
    riskLevel: ToolDescriptor["riskLevel"];
    inputDigest: string;
    idempotencyKey: string;
    isWrite: boolean;
    budgetCap: number;
  }) => Promise<
    | { ok: true; reservationId: string }
    | { ok: false; code: string; reason?: string }
  >;
  /** Called after handler completes (or fails/times out uncertainly) to append outcome to ledger. */
  onFinalizeAuth?: (params: {
    reservationId: string;
    status: "completed" | "failed" | "uncertain" | "denied";
    outputDigest?: string;
    errorCode?: string;
  }) => Promise<void> | void;
  onProgress?: (event: { callId: string; toolName: string; status: ToolResultStatus | "started"; durationMs?: number; summary?: string }) => void;
}

export interface RegisteredTool {
  descriptor: ToolDescriptor;
  handler: (
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<{
    data: unknown;
    summary?: string;
    fencedLabel?: string;
    fencedText?: string;
    verified?: boolean;
  }>;
}

export interface BudgetLimits {
  maxCalls: number;
  maxOutputBytes: number;
  maxConcurrency: number;
  /** Optional hard cap on write/high-risk/code-executing tool runs inside this execution. */
  maxWrites?: number;
}

export const DEFAULT_TOOL_BUDGET: BudgetLimits = {
  maxCalls: 12,
  maxOutputBytes: 128 * 1024,
  maxConcurrency: 3,
};

function matchesJsonType(value: unknown, expected: unknown): boolean {
  if (typeof expected !== "string") return true;
  if (expected === "array") return Array.isArray(value);
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  if (expected === "null") return value === null;
  if (expected === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return typeof value === expected;
}

/**
 * Lightweight zero-dependency JSON Schema validator supporting object properties,
 * required fields, primitive types, enums, min/max lengths & bounds.
 */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: JsonSchemaObject,
): { ok: true } | { ok: false; errors: string[] } {
  if (!matchesJsonType(value, schema.type)) {
    return { ok: false, errors: [`Expected ${schema.type}.`] };
  }
  const obj = value as Record<string, unknown>;
  const errors: string[] = [];

  for (const req of schema.required ?? []) {
    if (!(req in obj) || obj[req] === undefined) {
      errors.push(`Missing required field "${req}".`);
    }
  }
  const props = schema.properties ?? {};
  for (const [key, val] of Object.entries(obj)) {
    const propSchema = props[key];
    if (!propSchema) {
      if (schema.additionalProperties === false) {
        errors.push(`Unexpected field "${key}".`);
      }
      continue;
    }
    if (val === undefined) continue;
    if (propSchema.type && !matchesJsonType(val, propSchema.type)) {
      errors.push(`Field "${key}" must be ${String(propSchema.type)}.`);
      continue;
    }
    if (Array.isArray(propSchema.enum) && !propSchema.enum.includes(val)) {
      errors.push(`Field "${key}" must be one of the allowed values.`);
    }
    if (typeof val === "string") {
      if (typeof propSchema.minLength === "number" && val.length < propSchema.minLength) {
        errors.push(`Field "${key}" is too short.`);
      }
      if (typeof propSchema.maxLength === "number" && val.length > propSchema.maxLength) {
        errors.push(`Field "${key}" exceeds maxLength.`);
      }
    }
    if (typeof val === "number") {
      if (typeof propSchema.minimum === "number" && val < propSchema.minimum) {
        errors.push(`Field "${key}" is below minimum.`);
      }
      if (typeof propSchema.maximum === "number" && val > propSchema.maximum) {
        errors.push(`Field "${key}" exceeds maximum.`);
      }
    }
    if (Array.isArray(val)) {
      if (typeof propSchema.minItems === "number" && val.length < propSchema.minItems) {
        errors.push(`Field "${key}" has fewer items than required.`);
      }
      if (typeof propSchema.maxItems === "number" && val.length > propSchema.maxItems) {
        errors.push(`Field "${key}" exceeds maxItems.`);
      }
      if (propSchema.items && typeof propSchema.items === "object" && !Array.isArray(propSchema.items)) {
        const itemSchema = propSchema.items as Record<string, unknown>;
        if (typeof itemSchema.type === "string") {
          for (let i = 0; i < Math.min(val.length, 32); i++) {
            if (!matchesJsonType(val[i], itemSchema.type)) {
              errors.push(`Field "${key}[${i}]" must be ${itemSchema.type}.`);
              break;
            }
          }
        }
      }
    }
    if (val !== null && typeof val === "object" && !Array.isArray(val) && propSchema.type === "object" && propSchema.properties) {
      const nested = validateAgainstJsonSchema(val, propSchema as JsonSchemaObject);
      if (!nested.ok) {
        for (const ne of nested.errors.slice(0, 3)) {
          errors.push(`${key}.${ne}`);
        }
      }
    }
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true };
}

function sanitizeArgsPreview(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args).slice(0, 12)) {
    if (/(?:password|secret|token|api[_-]?key|authorization|bearer|cookie|credential)/i.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = redactSensitiveText(v, 140);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else {
      out[k] = Array.isArray(v) ? `[array:${v.length}]` : "[object]";
    }
  }
  return out;
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (/(?:timeout|ETIMEDOUT|ECONNRESET|502|503|504|temporarily unavailable|fetch failed)/i.test(msg)) {
    return true;
  }
  const status =
    err && typeof err === "object" && "status" in err && typeof err.status === "number"
      ? err.status
      : 0;
  return status === 502 || status === 503 || status === 504;
}

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  parentSignal: AbortSignal,
  timeoutMs: number,
): Promise<{ ok: true; value: T } | { ok: false; kind: "timeout" | "cancelled" | "error"; error: unknown }> {
  const ac = new AbortController();
  let timedOut = false;
  const onParent = () => ac.abort(parentSignal.reason);
  if (parentSignal.aborted) {
    return { ok: false, kind: "cancelled", error: parentSignal.reason };
  }
  parentSignal.addEventListener("abort", onParent, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort(new DOMException("Tool execution timed out", "TimeoutError"));
  }, timeoutMs);
  try {
    const value = await fn(ac.signal);
    return { ok: true, value };
  } catch (error) {
    if (parentSignal.aborted) return { ok: false, kind: "cancelled", error };
    if (timedOut) return { ok: false, kind: "timeout", error };
    return { ok: false, kind: "error", error };
  } finally {
    clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParent);
  }
}

export class UniversalToolEngine {
  private tools = new Map<string, RegisteredTool>();

  register(tool: RegisteredTool): void {
    const name = tool.descriptor.name.trim();
    if (!/^[a-z0-9][a-z0-9._-]{1,95}$/i.test(name)) {
      throw new Error(`Invalid tool name "${name}".`);
    }
    this.tools.set(name, {
      ...tool,
      descriptor: {
        ...tool.descriptor,
        name,
        timeoutMs: Math.max(500, Math.min(60_000, tool.descriptor.timeoutMs)),
        maxRetries: Math.max(0, Math.min(3, tool.descriptor.maxRetries)),
      },
    });
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  list(filter?: {
    source?: ToolDescriptor["source"];
    capability?: ToolCapabilityTag;
    onlyAvailable?: boolean;
  }): ToolDescriptor[] {
    const out: ToolDescriptor[] = [];
    for (const entry of this.tools.values()) {
      const d = entry.descriptor;
      if (filter?.source && d.source !== filter.source) continue;
      if (filter?.capability && !d.capabilities.includes(filter.capability)) continue;
      if (filter?.onlyAvailable && !d.available) continue;
      out.push(d);
    }
    return out;
  }

  /**
   * Selects relevant available tools for a user intent without hardcoding a fixed app list.
   */
  selectForCapabilities(
    capabilities: ToolCapabilityTag[],
    options: { includeAsk?: boolean; permissions?: Record<string, ToolPermissionPolicy> } = {},
  ): ToolDescriptor[] {
    const want = new Set(capabilities);
    return this.list({ onlyAvailable: true }).filter((d) => {
      const perm = options.permissions?.[d.name] ?? d.defaultPermission;
      if (perm === "deny") return false;
      if (perm === "ask" && options.includeAsk === false) return false;
      if (want.size === 0) return true;
      return d.capabilities.some((c) => want.has(c));
    });
  }

  /**
   * Ranks available authorized tools by BM25 relevance against the user goal,
   * preventing large MCP/plugin catalogs from starving relevant tools or built-ins.
   */
  selectRelevant(
    query: string,
    options: {
      limit?: number;
      preferredCapabilities?: ToolCapabilityTag[];
      includeAsk?: boolean;
      permissions?: Record<string, ToolPermissionPolicy>;
    } = {},
  ): ToolDescriptor[] {
    const allowed = this.list({ onlyAvailable: true }).filter((d) => {
      const perm = options.permissions?.[d.name] ?? d.defaultPermission;
      if (perm === "deny") return false;
      if (perm === "ask" && options.includeAsk === false) return false;
      return true;
    });
    return rankToolsByRelevance(allowed, query, {
      limit: options.limit ?? 16,
      preferredCapabilities: options.preferredCapabilities,
    });
  }

  /**
   * Detects missing or unavailable tool names requested in a plan.
   */
  detectUnavailable(toolNames: string[]): Array<{ name: string; reason: string }> {
    const missing: Array<{ name: string; reason: string }> = [];
    for (const name of toolNames) {
      const entry = this.tools.get(name);
      if (!entry) missing.push({ name, reason: "Tool is not registered." });
      else if (!entry.descriptor.available) {
        missing.push({
          name,
          reason: entry.descriptor.unavailableReason ?? "Tool is currently unavailable.",
        });
      }
    }
    return missing;
  }

  /**
   * Executes a single tool call with full validation, permission check,
   * timeout, retry, fencing, and SHA-256 audit evidence.
   */
  async executeOne(
    request: ToolCallRequest,
    ctx: ToolExecutionContext,
    state?: {
      idempotencyCache: Map<string, ToolExecutionResult>;
      callsUsed: number;
      writesUsed: number;
      outputBytesUsed: number;
      budget: BudgetLimits;
    },
  ): Promise<ToolExecutionResult> {
    const started = Date.now();
    const budget = state?.budget ?? DEFAULT_TOOL_BUDGET;
    const inputDigest = await sha256Hex(canonicalJson(request.args ?? {}));

    const finish = async (
      status: ToolResultStatus,
      opts: {
        data?: unknown;
        fencedText?: string;
        error?: string;
        errorCode?: string;
        retryable?: boolean;
        attempts?: number;
        cached?: boolean;
        summary: string;
        verified?: boolean;
        pendingApproval?: ToolPendingApproval;
        source?: ToolDescriptor["source"];
        sourceId?: string;
        executesCode?: boolean;
      },
    ): Promise<ToolExecutionResult> => {
      const durationMs = Date.now() - started;
      const outPayload = opts.data !== undefined ? JSON.stringify(opts.data) : (opts.error ?? "");
      const outputDigest = await sha256Hex(outPayload);
      const evidence: ToolExecutionEvidence = {
        callId: request.callId,
        toolName: request.toolName,
        source: opts.source ?? "builtin",
        sourceId: opts.sourceId,
        status,
        durationMs,
        attempts: opts.attempts ?? 1,
        inputDigest,
        outputDigest,
        summary: redactSensitiveText(opts.summary, 360),
        verified: Boolean(opts.verified),
        executesCode: Boolean(opts.executesCode),
        errorCode: opts.errorCode,
        timestamp: new Date().toISOString(),
      };
      ctx.onProgress?.({
        callId: request.callId,
        toolName: request.toolName,
        status,
        durationMs,
        summary: evidence.summary,
      });
      let auditFailed = false;
      if (ctx.onAudit) {
        try {
          await Promise.resolve(ctx.onAudit(evidence));
        } catch (auditErr) {
          auditFailed = true;
          console.error("[orivelo:tool-engine] audit write failed", {
            toolName: evidence.toolName,
            callId: evidence.callId,
            status: evidence.status,
            error: auditErr instanceof Error ? auditErr.message : "unknown_error",
          });
          if (ctx.onAuditError) {
            await Promise.resolve(ctx.onAuditError(auditErr, evidence)).catch(() => {});
          }
        }
      }
      const effectiveStatus: ToolResultStatus =
        auditFailed && ctx.failClosedOnAuditError && status === "ok" ? "error" : status;
      const effectiveError =
        auditFailed && ctx.failClosedOnAuditError && status === "ok"
          ? "Audit ledger write failed; sensitive action result withheld (fail-closed)."
          : opts.error;
      return {
        callId: request.callId,
        toolName: request.toolName,
        status: effectiveStatus,
        data: auditFailed && ctx.failClosedOnAuditError && status === "ok" ? undefined : opts.data,
        fencedText: auditFailed && ctx.failClosedOnAuditError && status === "ok" ? undefined : opts.fencedText,
        error: effectiveError,
        errorCode: auditFailed && ctx.failClosedOnAuditError && status === "ok" ? "audit_integrity_failure" : opts.errorCode,
        retryable: Boolean(opts.retryable),
        durationMs,
        attempts: opts.attempts ?? 1,
        cached: opts.cached,
        ...(auditFailed ? { auditFailed: true } : {}),
        pendingApproval: opts.pendingApproval,
        evidence,
      };
    };

    if (ctx.signal.aborted) {
      return finish("cancelled", { summary: "Cancelled before execution.", errorCode: "cancelled" });
    }

    const entry = this.tools.get(request.toolName);
    if (!entry) {
      return finish("unavailable", {
        error: `Tool "${request.toolName}" is not registered.`,
        errorCode: "tool_not_found",
        summary: "Requested tool is not registered.",
      });
    }
    const desc = entry.descriptor;
    if (!desc.available) {
      return finish("unavailable", {
        source: desc.source,
        sourceId: desc.sourceId,
        error: desc.unavailableReason ?? `Tool "${desc.name}" is unavailable.`,
        errorCode: "tool_unavailable",
        summary: desc.unavailableReason ?? "Tool unavailable.",
      });
    }

    if (state) {
      if (state.callsUsed >= budget.maxCalls) {
        return finish("budget_exceeded", {
          source: desc.source,
          sourceId: desc.sourceId,
          error: `Tool call budget reached (${budget.maxCalls}).`,
          errorCode: "budget_calls",
          summary: "Tool call budget exceeded.",
        });
      }
      if (request.idempotencyKey && state.idempotencyCache.has(request.idempotencyKey)) {
        const hit = state.idempotencyCache.get(request.idempotencyKey)!;
        return { ...hit, callId: request.callId, cached: true };
      }
    }

    const inputCheck = validateAgainstJsonSchema(request.args ?? {}, desc.inputSchema);
    if (!inputCheck.ok) {
      return finish("invalid_input", {
        source: desc.source,
        sourceId: desc.sourceId,
        error: `Invalid arguments: ${inputCheck.errors.join(" ")}`,
        errorCode: "invalid_input",
        summary: `Invalid input (${inputCheck.errors.length} issue(s)).`,
      });
    }

    // Server-authoritative permission check
    const policy: ToolPermissionPolicy =
      ctx.permissions?.[desc.name] ?? desc.defaultPermission;
    if (policy === "deny") {
      return finish("denied", {
        source: desc.source,
        sourceId: desc.sourceId,
        error: `Permission denied for tool "${desc.name}".`,
        errorCode: "permission_denied",
        summary: "Blocked by tool permission policy.",
      });
    }
    const approvalKeyExact = `${desc.name}:${inputDigest}`;
    const approvalSatisfied =
      Boolean(ctx.approvedCallKeys?.has(request.callId)) ||
      Boolean(ctx.approvedCallKeys?.has(approvalKeyExact)) ||
      Boolean(request.idempotencyKey && ctx.approvedCallKeys?.has(request.idempotencyKey));
    if (policy === "ask" && !approvalSatisfied) {
      const pendingApproval: ToolPendingApproval = {
        approvalId: crypto.randomUUID(),
        toolName: desc.name,
        source: desc.source,
        sourceId: desc.sourceId,
        riskLevel: desc.riskLevel,
        reason: request.reason ?? `Allow "${desc.title}" (${desc.riskLevel} risk)?`,
        argsPreview: sanitizeArgsPreview(request.args ?? {}),
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      };
      if (ctx.onApprovalRequired) {
        await Promise.resolve(ctx.onApprovalRequired(pendingApproval, request.args ?? {}, inputDigest));
      }
      return finish("approval_required", {
        source: desc.source,
        sourceId: desc.sourceId,
        pendingApproval,
        summary: `Awaiting user approval for ${desc.name}.`,
        errorCode: "approval_required",
      });
    }

    if (ctx.requireReadOnly && !isReadOnlyRetrievalTool(desc)) {
      return finish("denied", {
        source: desc.source,
        sourceId: desc.sourceId,
        error: `Tool "${desc.name}" is forbidden during read-only corrective retrieval.`,
        errorCode: "corrective_read_only",
        summary: "Blocked non-read-only tool during corrective retrieval.",
      });
    }

    const isExternalUnverifiedWrite =
      (desc.source === "mcp" || desc.source === "plugin") && !isReadOnlyRetrievalTool(desc);
    const isSensitiveWrite =
      desc.capabilities.includes("write") ||
      desc.capabilities.includes("delete") ||
      desc.capabilities.includes("execute") ||
      desc.capabilities.includes("payment") ||
      desc.riskLevel === "high" ||
      desc.riskLevel === "critical" ||
      Boolean(desc.executesCode) ||
      isExternalUnverifiedWrite;
    const effectiveMaxWrites =
      typeof budget.maxWrites === "number"
        ? budget.maxWrites
        : typeof ctx.maxWrites === "number"
          ? ctx.maxWrites
          : undefined;

    // Enforce local write budget BEFORE any await — including when executeOne has no DAG state.
    if (isSensitiveWrite && typeof effectiveMaxWrites === "number") {
      if (effectiveMaxWrites <= 0 || (state && state.writesUsed >= effectiveMaxWrites)) {
        return finish("budget_exceeded", {
          source: desc.source,
          sourceId: desc.sourceId,
          error: `Write-action budget reached (${effectiveMaxWrites}).`,
          errorCode: "budget_writes",
          summary: `Blocked by write-action budget (${effectiveMaxWrites}).`,
        });
      }
      if (state) {
        // Reserve synchronously before any await so concurrent batch slices cannot overshoot.
        state.writesUsed += 1;
      }
    }

    // Atomic append-only pre-execution authorization BEFORE invoking handler (fail closed).
    let reservationId: string | undefined;
    if (ctx.preAuthorize && (isSensitiveWrite || ctx.requirePreAuth)) {
      const idempotencyKey =
        request.idempotencyKey ?? `${desc.name}:${request.callId}:${inputDigest.slice(0, 24)}`;
      let preauthRes:
        | { ok: true; reservationId: string }
        | { ok: false; code: string; reason?: string };
      try {
        preauthRes = await ctx.preAuthorize({
          callId: request.callId,
          toolName: desc.name,
          source: desc.source,
          sourceId: desc.sourceId,
          riskLevel: desc.riskLevel,
          inputDigest,
          idempotencyKey,
          isWrite: isSensitiveWrite,
          budgetCap: effectiveMaxWrites ?? 2,
        });
      } catch (preauthErr) {
        if (state && isSensitiveWrite && typeof effectiveMaxWrites === "number") {
          state.writesUsed = Math.max(0, state.writesUsed - 1);
        }
        const msg =
          preauthErr instanceof Error
            ? redactSensitiveText(preauthErr.message, 200)
            : "Pre-execution authorization unavailable.";
        return finish("error", {
          source: desc.source,
          sourceId: desc.sourceId,
          attempts: 0,
          error: `Pre-execution authorization failed; tool was NOT executed. (${msg})`,
          errorCode: "preauth_unavailable",
          summary: "Blocked before execution: authorization ledger unavailable.",
        });
      }
      if (!preauthRes.ok) {
        if (state && isSensitiveWrite && typeof effectiveMaxWrites === "number") {
          state.writesUsed = Math.max(0, state.writesUsed - 1);
        }
        const isBudget = preauthRes.code === "budget_writes";
        const isDup =
          preauthRes.code === "duplicate_execution" ||
          preauthRes.code === "uncertain_outcome_duplicate";
        return finish(isBudget ? "budget_exceeded" : "denied", {
          source: desc.source,
          sourceId: desc.sourceId,
          attempts: 0,
          error:
            preauthRes.reason ??
            (isBudget
              ? `Durable write-action budget reached (${effectiveMaxWrites ?? 2}).`
              : isDup
                ? "Duplicate or uncertain write execution blocked (fail-closed)."
                : "Pre-execution authorization denied; tool was NOT executed."),
          errorCode: preauthRes.code,
          summary: isBudget
            ? `Blocked by durable write budget (${effectiveMaxWrites ?? 2}).`
            : isDup
              ? "Blocked duplicate/uncertain write replay."
              : "Blocked before execution by pre-authorization.",
        });
      }
      reservationId = preauthRes.reservationId;
    }

    if (state) state.callsUsed += 1;
    ctx.onProgress?.({
      callId: request.callId,
      toolName: desc.name,
      status: "started",
    });

    // Never auto-retry sensitive/write tools after pre-auth to prevent duplicate external side effects.
    const maxAttempts = isSensitiveWrite ? 1 : 1 + (desc.idempotent ? desc.maxRetries : 0);
    let lastError: unknown;
    const finalizeAuth = async (
      status: "completed" | "failed" | "uncertain" | "denied",
      outputDigest?: string,
      errorCode?: string,
    ) => {
      if (!reservationId || !ctx.onFinalizeAuth) return;
      await Promise.resolve(
        ctx.onFinalizeAuth({ reservationId, status, outputDigest, errorCode }),
      ).catch(() => {});
    };

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const outcome = await runWithTimeout(
        (sig) => entry.handler(request.args ?? {}, { ...ctx, signal: sig }),
        ctx.signal,
        desc.timeoutMs,
      );
      if (outcome.ok) {
        const payload = outcome.value;
        if (desc.outputSchema) {
          const outCheck = validateAgainstJsonSchema(payload.data, desc.outputSchema);
          if (!outCheck.ok) {
            await finalizeAuth("completed", undefined, "invalid_output");
            return finish("invalid_output", {
              source: desc.source,
              sourceId: desc.sourceId,
              attempts: attempt,
              error: `Tool output failed schema check: ${outCheck.errors.join(" ")}`,
              errorCode: "invalid_output",
              summary: "Output rejected by schema validation.",
            });
          }
        }
        const serialized = typeof payload.data === "string" ? payload.data : JSON.stringify(payload.data ?? null);
        const bytesLen = new TextEncoder().encode(serialized).length;
        if (state && state.outputBytesUsed + bytesLen > budget.maxOutputBytes) {
          await finalizeAuth("completed", undefined, "budget_bytes");
          return finish("budget_exceeded", {
            source: desc.source,
            sourceId: desc.sourceId,
            attempts: attempt,
            error: "Tool output byte budget exceeded.",
            errorCode: "budget_bytes",
            summary: "Output exceeded resource budget.",
          });
        }
        if (state) state.outputBytesUsed += bytesLen;

        const fencedText =
          payload.fencedText ??
          fenceUntrustedText(
            typeof payload.data === "string" ? payload.data : serialized,
            payload.fencedLabel ?? desc.name,
            4000,
          );
        const res = await finish("ok", {
          source: desc.source,
          sourceId: desc.sourceId,
          attempts: attempt,
          data: payload.data,
          fencedText,
          summary: payload.summary ?? `Completed ${desc.title}.`,
          verified: payload.verified ?? true,
          executesCode: Boolean(desc.executesCode),
        });
        await finalizeAuth("completed", res.evidence.outputDigest);
        if (state && request.idempotencyKey && desc.idempotent) {
          state.idempotencyCache.set(request.idempotencyKey, res);
        }
        return res;
      }

      lastError = outcome.error;
      if (outcome.kind === "cancelled") {
        await finalizeAuth(isSensitiveWrite ? "uncertain" : "failed", undefined, "cancelled");
        return finish("cancelled", {
          source: desc.source,
          sourceId: desc.sourceId,
          attempts: attempt,
          error: isSensitiveWrite
            ? "Tool execution cancelled; outcome may be uncertain — do not auto-retry."
            : "Tool execution cancelled.",
          errorCode: isSensitiveWrite ? "uncertain_outcome" : "cancelled",
          summary: isSensitiveWrite ? "Cancelled with uncertain outcome." : "Cancelled by caller.",
        });
      }
      if (outcome.kind === "timeout") {
        if (attempt < maxAttempts) continue;
        await finalizeAuth(isSensitiveWrite ? "uncertain" : "failed", undefined, "timeout");
        return finish("timeout", {
          source: desc.source,
          sourceId: desc.sourceId,
          attempts: attempt,
          retryable: !isSensitiveWrite,
          error: isSensitiveWrite
            ? `Tool "${desc.name}" timed out after ${desc.timeoutMs}ms; outcome is uncertain — do not auto-retry.`
            : `Tool "${desc.name}" timed out after ${desc.timeoutMs}ms.`,
          errorCode: isSensitiveWrite ? "uncertain_outcome" : "timeout",
          summary: isSensitiveWrite
            ? `Timed out with uncertain outcome after ${desc.timeoutMs}ms.`
            : `Timed out after ${desc.timeoutMs}ms.`,
        });
      }
      if (attempt < maxAttempts && isRetryableError(outcome.error)) {
        await new Promise((r) => setTimeout(r, 150 * Math.pow(2, attempt - 1)));
        continue;
      }
      break;
    }

    const msg = lastError instanceof Error ? lastError.message : "Tool execution failed.";
    const uncertainErr = isSensitiveWrite && isRetryableError(lastError);
    await finalizeAuth(
      uncertainErr ? "uncertain" : "failed",
      undefined,
      uncertainErr ? "uncertain_outcome" : "execution_error",
    );
    return finish("error", {
      source: desc.source,
      sourceId: desc.sourceId,
      attempts: maxAttempts,
      retryable: !isSensitiveWrite && isRetryableError(lastError),
      error: redactSensitiveText(msg, 240),
      errorCode: uncertainErr ? "uncertain_outcome" : "execution_error",
      summary: redactSensitiveText(msg, 180),
      executesCode: Boolean(desc.executesCode),
    });
  }

  /**
   * Executes a dependency-aware DAG of tool calls using bounded parallelism for
   * independent ready steps and sequential ordering for dependent steps.
   */
  async executeDag(
    requests: ToolCallRequest[],
    ctx: ToolExecutionContext,
    budget: Partial<BudgetLimits> = {},
  ): Promise<{
    results: Map<string, ToolExecutionResult>;
    hasCycle: boolean;
    pendingApprovals: ToolPendingApproval[];
  }> {
    const resolvedBudget: BudgetLimits = { ...DEFAULT_TOOL_BUDGET, ...budget };
    const results = new Map<string, ToolExecutionResult>();
    const pendingApprovals: ToolPendingApproval[] = [];
    if (requests.length === 0) {
      return { results, hasCycle: false, pendingApprovals };
    }

    // Cycle check via Blood WASM
    const idToIdx = new Map<string, number>();
    requests.forEach((r, i) => idToIdx.set(r.callId, i));
    const adj = new Uint8Array(requests.length * requests.length);
    for (const r of requests) {
      const target = idToIdx.get(r.callId)!;
      for (const dep of r.dependsOn ?? []) {
        const src = idToIdx.get(dep);
        if (src !== undefined) adj[src * requests.length + target] = 1;
      }
    }
    if (bloodHasDependencyCycle(adj, requests.length).hasCycle) {
      return { results, hasCycle: true, pendingApprovals };
    }

    const remaining = new Map<string, ToolCallRequest>(requests.map((r) => [r.callId, r]));
    const sharedState = {
      idempotencyCache: new Map<string, ToolExecutionResult>(),
      callsUsed: 0,
      writesUsed: 0,
      outputBytesUsed: 0,
      budget: resolvedBudget,
    };

    while (remaining.size > 0 && !ctx.signal.aborted) {
      const ready: ToolCallRequest[] = [];
      for (const req of remaining.values()) {
        const deps = req.dependsOn ?? [];
        const allResolved = deps.every((d) => results.has(d) || !idToIdx.has(d));
        if (allResolved) ready.push(req);
      }
      if (ready.length === 0) break;

      // Partition failed-dependency steps so we never run downstream steps on broken inputs
      const runnable: ToolCallRequest[] = [];
      for (const req of ready) {
        const blockedDep = (req.dependsOn ?? []).find((d) => {
          const r = results.get(d);
          return r && r.status !== "ok";
        });
        if (blockedDep) {
          remaining.delete(req.callId);
          const depStatus = results.get(blockedDep)!.status;
          const nowIso = new Date().toISOString();
          const digest = await sha256Hex("");
          results.set(req.callId, {
            callId: req.callId,
            toolName: req.toolName,
            status: depStatus === "approval_required" ? "approval_required" : "denied",
            error: `Skipped because dependency "${blockedDep}" ended with status "${depStatus}".`,
            errorCode: "dependency_failed",
            retryable: false,
            durationMs: 0,
            attempts: 0,
            evidence: {
              callId: req.callId,
              toolName: req.toolName,
              source: this.tools.get(req.toolName)?.descriptor.source ?? "builtin",
              status: depStatus === "approval_required" ? "approval_required" : "denied",
              durationMs: 0,
              attempts: 1,
              inputDigest: digest,
              outputDigest: digest,
              summary: `Skipped due to dependency "${blockedDep}" (${depStatus}).`,
              verified: false,
              executesCode: false,
              errorCode: "dependency_failed",
              timestamp: nowIso,
            },
          });
        } else {
          runnable.push(req);
        }
      }

      // Execute ready batch with bounded concurrency
      for (let i = 0; i < runnable.length; i += resolvedBudget.maxConcurrency) {
        const slice = runnable.slice(i, i + resolvedBudget.maxConcurrency);
        const batchOutcomes = await Promise.all(
          slice.map((req) => this.executeOne(req, ctx, sharedState)),
        );
        for (const out of batchOutcomes) {
          remaining.delete(out.callId);
          results.set(out.callId, out);
          if (out.pendingApproval) pendingApprovals.push(out.pendingApproval);
        }
      }
    }

    return { results, hasCycle: false, pendingApprovals };
  }
}
