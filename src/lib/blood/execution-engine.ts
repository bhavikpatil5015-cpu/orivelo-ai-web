/**
 * Orivelo AI — Internal Blood-Powered Execution Engine (Phase 7.5)
 *
 * Extends the existing Blood WASM runtime (ABI 10002) into Orivelo's internal
 * execution controller without duplicating existing Blood kernels or modifying
 * the frozen ABI 10002 binary.
 *
 * Blood WASM kernels reused directly:
 * - `bloodHasDependencyCycle` (Kahn's cycle detection)
 * - `bloodEstimateTokens` / `bloodBudgetPack` (resource budget sizing)
 * - `bloodValidateText` (UTF-8, size, control chars, delimiter validation)
 * - `bloodAnalyzeTokenStats` (structural syntax verification)
 * - `bloodFnv1a32` (non-cryptographic idempotency/deduplication keys ONLY)
 * - `bloodClassifyTaskError` (deterministic failure classification)
 * - `bloodRedactScan` (secret pre-screening before surfacing diagnostics)
 * - `bloodVerifyCheckpoint` (checkpoint recovery & rollback state machine)
 *
 * Host adapters handle platform operations Blood WASM cannot perform:
 * async scheduling, AbortSignal cancellation, Web Crypto SHA-256 digests,
 * isolated Web Worker / VM execution, and durable persistence.
 *
 * Confidential: internal engine telemetry MUST only be exposed via authorized
 * `/api/admin`, never on public `/api/health` or unauthenticated responses.
 */

import {
  bloodAnalyzeTokenStats,
  bloodBudgetPack,
  bloodClassifyTaskError,
  bloodEstimateTokens,
  bloodFnv1a32,
  bloodHasDependencyCycle,
  bloodRedactScan,
  bloodValidateText,
  bloodVerifyCheckpoint,
  getBloodRuntimeStatus,
} from "./runtime.ts";
import {
  computeCheckpointSha256,
  verifyCheckpointSha256,
} from "../editor/crypto-integrity.ts";
import { validateEditorPath } from "../editor/paths.ts";
import type {
  BloodRecoveryDecisionCode,
  BloodRuntimeEngine,
  BloodTaskErrorCode,
} from "./types.ts";

export type ExecutionLifecycleState =
  | "queued"
  | "validating"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "rolled_back";

export type ExecutionMode =
  | "executed"
  | "static-preflight-only"
  | "unsupported";

export type SupportedRuntimeId =
  | "javascript"
  | "typescript"
  | "blood-static"
  | "python-unavailable";

export interface ExecutionBudget {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxTimeoutMs: number;
  maxSteps: number;
  maxOutputLines: number;
  maxOutputChars: number;
  maxRetries: number;
  maxMemoryHintMb: number;
  maxTokenBudget: number;
}

export const DEFAULT_EXECUTION_BUDGET: Readonly<ExecutionBudget> = {
  maxFiles: 64,
  maxFileBytes: 512 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxTimeoutMs: 5_000,
  maxSteps: 32,
  maxOutputLines: 100,
  maxOutputChars: 1_000,
  maxRetries: 3,
  maxMemoryHintMb: 64,
  maxTokenBudget: 120_000,
};

export interface ExecutionTaskNode {
  id: string;
  dependsOn: ReadonlyArray<string>;
  priority?: number;
}

export interface ExecutionOrderResult {
  ok: true;
  order: string[];
  engine: BloodRuntimeEngine;
}

export interface ExecutionOrderError {
  ok: false;
  code: "dependency_cycle" | "unknown_dependency" | "limit_exceeded";
  message: string;
  engine: BloodRuntimeEngine;
}

export interface SecurityPolicyViolation {
  code:
    | "invalid_path"
    | "sensitive_file"
    | "blocked_specifier"
    | "cross_project"
    | "size_limit"
    | "secret_detected"
    | "control_chars"
    | "invalid_utf8";
  severity: "block" | "warn";
  path?: string;
  message: string;
}

export interface ExecutionPolicyEvaluation {
  ok: boolean;
  violations: SecurityPolicyViolation[];
  engine: BloodRuntimeEngine;
}

export interface BudgetEvaluation {
  ok: boolean;
  filesCount: number;
  totalBytes: number;
  estimatedTokens: number;
  packableCount: number;
  violations: string[];
}

export interface StructuredExecutionOutput {
  ok: boolean;
  runtime: SupportedRuntimeId;
  executionMode: ExecutionMode;
  compilerExecuted: boolean;
  exitCode: number;
  stdout: string[];
  stderr: string[];
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  modules: string[];
  warnings: string[];
  policyViolations: SecurityPolicyViolation[];
  errorCategory?: BloodTaskErrorCode;
  engine: BloodRuntimeEngine;
}

export interface ExecutionTaskRecord {
  id: string;
  projectId: string;
  idempotencyKey: string;
  state: ExecutionLifecycleState;
  priority: number;
  createdAtMs: number;
  startedAtMs?: number;
  finishedAtMs?: number;
  error?: string;
  errorCategory?: BloodTaskErrorCode;
}

const TERMINAL_STATES = new Set<ExecutionLifecycleState>([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "rolled_back",
]);

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx)|.*credentials.*\.json|secrets?\..*)$/i;

const BLOCKED_SPEC_RE =
  /^(?:https?:|data:|blob:|file:|node:|javascript:|ftp:|ws:|wss:)/i;

function scrubSecrets(text: string): string {
  // Blood WASM fast-path pre-screen skips regex completely on clean text.
  if (bloodRedactScan(text) === 0) return text;
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:sk|tvly)-[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\b(token|key|secret|code)=([^&\s"']+)/gi, "$1=[REDACTED]");
}

/**
 * Resolves a dependency-safe topological execution order and detects cycles
 * directly via Blood WASM `orivelo_cycle_check`.
 */
export function resolveExecutionOrder(
  nodes: ReadonlyArray<ExecutionTaskNode>,
): ExecutionOrderResult | ExecutionOrderError {
  const n = nodes.length;
  if (n === 0) {
    return { ok: true, order: [], engine: getBloodRuntimeStatus().engine };
  }
  if (n > 512) {
    return {
      ok: false,
      code: "limit_exceeded",
      message: `Execution graph (${n} nodes) exceeds Blood WASM limit of 512.`,
      engine: getBloodRuntimeStatus().engine,
    };
  }

  const indexById = new Map<string, number>();
  nodes.forEach((node, idx) => indexById.set(node.id, idx));

  const adj = new Uint8Array(n * n);
  const indeg = new Int32Array(n);
  const dependents: number[][] = Array.from({ length: n }, () => []);

  for (let i = 0; i < n; i++) {
    const node = nodes[i]!;
    for (const depId of node.dependsOn) {
      const depIdx = indexById.get(depId);
      if (depIdx === undefined) {
        return {
          ok: false,
          code: "unknown_dependency",
          message: `Task "${node.id}" depends on unknown task "${depId}".`,
          engine: getBloodRuntimeStatus().engine,
        };
      }
      if (adj[depIdx * n + i] === 0) {
        adj[depIdx * n + i] = 1;
        indeg[i]!++;
        dependents[depIdx]!.push(i);
      }
    }
  }

  const cycle = bloodHasDependencyCycle(adj, n);
  if (cycle.hasCycle) {
    return {
      ok: false,
      code: "dependency_cycle",
      message: "Circular dependency detected in execution graph.",
      engine: cycle.engine,
    };
  }

  // Priority-aware Kahn's topological sort (higher priority runs first among ready nodes)
  const ready: number[] = [];
  for (let i = 0; i < n; i++) {
    if (indeg[i] === 0) ready.push(i);
  }
  const byPriority = (a: number, b: number) =>
    (nodes[b]!.priority ?? 0) - (nodes[a]!.priority ?? 0) ||
    nodes[a]!.id.localeCompare(nodes[b]!.id);
  ready.sort(byPriority);

  const order: string[] = [];
  while (ready.length > 0) {
    const cur = ready.shift()!;
    order.push(nodes[cur]!.id);
    for (const nextIdx of dependents[cur]!) {
      indeg[nextIdx]!--;
      if (indeg[nextIdx] === 0) {
        ready.push(nextIdx);
        ready.sort(byPriority);
      }
    }
  }

  return { ok: true, order, engine: cycle.engine };
}

/**
 * Evaluates resource budgets using Blood WASM `orivelo_estimate_tokens` and
 * `orivelo_budget_pack`.
 */
export function evaluateResourceBudget(
  files: ReadonlyArray<{ path: string; content: string }>,
  budget: Partial<ExecutionBudget> = {},
): BudgetEvaluation {
  const limits: ExecutionBudget = { ...DEFAULT_EXECUTION_BUDGET, ...budget };
  const encoder = new TextEncoder();
  const violations: string[] = [];
  let totalBytes = 0;
  const costs: number[] = [];

  if (files.length > limits.maxFiles) {
    violations.push(`File count (${files.length}) exceeds limit (${limits.maxFiles}).`);
  }

  for (const f of files) {
    const bytes = encoder.encode(f.content);
    totalBytes += bytes.byteLength;
    if (bytes.byteLength > limits.maxFileBytes) {
      violations.push(`File "${f.path}" (${bytes.byteLength} B) exceeds limit (${limits.maxFileBytes} B).`);
    }
    costs.push(bloodEstimateTokens(bytes));
  }

  if (totalBytes > limits.maxTotalBytes) {
    violations.push(`Total size (${totalBytes} B) exceeds limit (${limits.maxTotalBytes} B).`);
  }

  const estimatedTokens = costs.reduce((sum, c) => sum + c, 0);
  if (estimatedTokens > limits.maxTokenBudget) {
    violations.push(`Estimated token budget (${estimatedTokens}) exceeds limit (${limits.maxTokenBudget}).`);
  }

  const packableCount = bloodBudgetPack(costs, limits.maxTokenBudget, limits.maxFiles);
  return {
    ok: violations.length === 0,
    filesCount: files.length,
    totalBytes,
    estimatedTokens,
    packableCount,
    violations,
  };
}

/**
 * Evaluates security policies across target files and module specifiers using
 * Blood WASM `orivelo_validate_text` and `orivelo_redact_scan`.
 */
export function evaluateSecurityPolicy(params: {
  projectId: string;
  files: ReadonlyArray<{ path: string; content: string; projectId?: string }>;
  specifiers?: ReadonlyArray<{ path: string; specifier: string }>;
  budget?: Partial<ExecutionBudget>;
}): ExecutionPolicyEvaluation {
  const limits: ExecutionBudget = { ...DEFAULT_EXECUTION_BUDGET, ...params.budget };
  const violations: SecurityPolicyViolation[] = [];
  let totalBytes = 0;

  for (const f of params.files) {
    if (f.projectId && f.projectId !== params.projectId) {
      violations.push({
        code: "cross_project",
        severity: "block",
        path: f.path,
        message: `Cross-project access blocked for "${f.path}".`,
      });
      continue;
    }
    const pCheck = validateEditorPath(f.path);
    if (!pCheck.ok) {
      violations.push({
        code: "invalid_path",
        severity: "block",
        path: f.path,
        message: pCheck.reason,
      });
      continue;
    }
    if (SENSITIVE_FILE_RE.test(pCheck.path)) {
      violations.push({
        code: "sensitive_file",
        severity: "block",
        path: pCheck.path,
        message: `Protected sensitive file "${pCheck.path}" is blocked from execution.`,
      });
      continue;
    }
    const val = bloodValidateText(f.content, limits.maxFileBytes, {
      rejectControlChars: true,
    });
    const fBytes = new TextEncoder().encode(f.content).byteLength;
    totalBytes += fBytes;
    if (val.tooLarge) {
      violations.push({
        code: "size_limit",
        severity: "block",
        path: pCheck.path,
        message: `File "${pCheck.path}" exceeds ${limits.maxFileBytes} byte limit.`,
      });
    }
    if (val.invalidUtf8) {
      violations.push({
        code: "invalid_utf8",
        severity: "block",
        path: pCheck.path,
        message: `File "${pCheck.path}" contains invalid UTF-8 sequences.`,
      });
    }
    if (val.hasControlChars) {
      violations.push({
        code: "control_chars",
        severity: "warn",
        path: pCheck.path,
        message: `File "${pCheck.path}" contains binary/control characters.`,
      });
    }
    if (bloodRedactScan(f.content) !== 0) {
      violations.push({
        code: "secret_detected",
        severity: "warn",
        path: pCheck.path,
        message: `Potential secret/token pattern detected in "${pCheck.path}"; output will be redacted.`,
      });
    }
  }

  if (totalBytes > limits.maxTotalBytes) {
    violations.push({
      code: "size_limit",
      severity: "block",
      message: `Combined project payload (${totalBytes} B) exceeds ${limits.maxTotalBytes} B limit.`,
    });
  }

  for (const s of params.specifiers ?? []) {
    const spec = s.specifier.trim();
    if (BLOCKED_SPEC_RE.test(spec) || (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/"))) {
      violations.push({
        code: "blocked_specifier",
        severity: "block",
        path: s.path,
        message: `Specifier "${spec}" is blocked in the zero-network sandbox.`,
      });
    }
  }

  return {
    ok: !violations.some((v) => v.severity === "block"),
    violations,
    engine: getBloodRuntimeStatus().engine,
  };
}

/**
 * Classifies and redacts an execution or compilation error using Blood WASM.
 */
export function classifyAndRedactError(
  rawMessage: string,
  sourceContent?: string,
): {
  category: BloodTaskErrorCode;
  message: string;
  delimiterHint?: string;
} {
  const safeMsg = scrubSecrets(rawMessage || "Execution failed.").slice(0, 1_000);
  const category = bloodClassifyTaskError(safeMsg);
  let delimiterHint: string | undefined;
  if (sourceContent && (category === "syntax_delimiter_error" || /unexpected|unterminated|brace|paren/i.test(safeMsg))) {
    const stats = bloodAnalyzeTokenStats(sourceContent);
    if (stats.braceBalance !== 0 || stats.parenBalance !== 0 || stats.bracketBalance !== 0) {
      delimiterHint = `Unbalanced delimiters (braces=${stats.braceBalance}, parens=${stats.parenBalance}, brackets=${stats.bracketBalance})`;
    }
  }
  return { category, message: safeMsg, delimiterHint };
}

/**
 * Evaluates a checkpoint recovery decision inside Blood WASM after verifying
 * cryptographic SHA-256 integrity via Web Crypto (never FNV-1a for security).
 */
export async function decideCheckpointRecovery(params: {
  expectedSha256: string;
  stepIndex: number;
  completedStepIds: ReadonlyArray<string>;
  hasMutations: boolean;
  payload: Record<string, unknown>;
  attempt: number;
  maxAttempts: number;
  leaseExpired: boolean;
}): Promise<{
  decision: BloodRecoveryDecisionCode;
  sha256Verified: boolean;
  engine: BloodRuntimeEngine;
}> {
  const sha256Verified = await verifyCheckpointSha256(
    params.expectedSha256,
    params.stepIndex,
    params.completedStepIds,
    params.hasMutations,
    params.payload,
  );
  const decision = bloodVerifyCheckpoint({
    expectedChecksumHex: "00000001",
    actualChecksumHex: sha256Verified ? "00000001" : "00000002",
    attempt: params.attempt,
    maxAttempts: params.maxAttempts,
    hasMutations: params.hasMutations,
    completedSteps: params.completedStepIds.length,
    leaseExpired: params.leaseExpired,
  });
  return {
    decision,
    sha256Verified,
    engine: getBloodRuntimeStatus().engine,
  };
}

/**
 * Validates and sanitizes an execution result, ensuring static-only checks
 * can never masquerade as real executed output and truncating/redacting streams.
 */
export function validateExecutionResult(
  raw: StructuredExecutionOutput,
  budget: Partial<ExecutionBudget> = {},
): StructuredExecutionOutput {
  const limits: ExecutionBudget = { ...DEFAULT_EXECUTION_BUDGET, ...budget };
  const sanitizeLines = (lines: string[]) =>
    lines
      .slice(0, limits.maxOutputLines)
      .map((line) => scrubSecrets(String(line ?? "")).slice(0, limits.maxOutputChars));

  const stdout = sanitizeLines(raw.stdout);
  const stderr = sanitizeLines(raw.stderr);

  // Enforce strict honesty invariant: static-preflight or unsupported NEVER reports compilerExecuted=true
  const compilerExecuted =
    raw.executionMode === "executed" ? Boolean(raw.compilerExecuted) : false;

  const stdoutCheck = bloodValidateText(stdout.join("\n"), limits.maxOutputLines * limits.maxOutputChars);
  const warnings = [...raw.warnings];
  if (stdoutCheck.tooLarge) {
    warnings.push("Standard output exceeded display limit and was truncated.");
  }

  return {
    ...raw,
    compilerExecuted,
    stdout,
    stderr,
    warnings,
    exitCode: raw.ok && !raw.timedOut && !raw.cancelled ? 0 : Math.max(1, raw.exitCode || 1),
    engine: getBloodRuntimeStatus().engine,
  };
}

/**
 * Computes a fast non-cryptographic idempotency key (deduplication only, never security).
 */
export function computeExecutionIdempotencyKey(
  projectId: string,
  entryPath: string,
  files: ReadonlyArray<{ path: string; content: string }>,
): string {
  const canonical = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((f) => `${f.path}:${bloodFnv1a32(f.content)}`)
    .join("|");
  return `${bloodFnv1a32(`${projectId}|${entryPath}|${canonical}`).toString(16).padStart(8, "0")}`;
}

export interface ExecutionTelemetrySnapshot {
  totalScheduled: number;
  totalCompleted: number;
  totalFailed: number;
  totalCancelled: number;
  totalTimedOut: number;
  totalRolledBack: number;
  totalDuplicatesBlocked: number;
  totalPolicyBlocks: number;
  activeRuns: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  bloodEngine: BloodRuntimeEngine;
  bloodAbiVersion: number | null;
  bloodCalls: number;
  bloodFallbacks: number;
}

/**
 * Stateful, concurrency-bounded Blood Execution Controller.
 * Prevents duplicate in-flight runs, enforces AbortSignal cancellation,
 * tracks private admin telemetry, and seals terminal states immutably.
 */
export class BloodExecutionEngine {
  private readonly maxConcurrent: number;
  private readonly tasks = new Map<string, ExecutionTaskRecord>();
  private readonly activeByIdempotency = new Map<string, string>();
  private readonly controllers = new Map<string, AbortController>();
  private activeCount = 0;
  private totalScheduled = 0;
  private totalCompleted = 0;
  private totalFailed = 0;
  private totalCancelled = 0;
  private totalTimedOut = 0;
  private totalRolledBack = 0;
  private totalDuplicatesBlocked = 0;
  private totalPolicyBlocks = 0;
  private totalLatencyMs = 0;
  private maxLatencyMs = 0;

  constructor(options?: { maxConcurrent?: number }) {
    this.maxConcurrent = Math.max(1, Math.min(8, options?.maxConcurrent ?? 4));
  }

  getTask(taskId: string): ExecutionTaskRecord | null {
    const rec = this.tasks.get(taskId);
    return rec ? { ...rec } : null;
  }

  cancel(taskId: string): boolean {
    const rec = this.tasks.get(taskId);
    if (!rec || TERMINAL_STATES.has(rec.state)) return false;
    rec.state = "cancelled";
    rec.finishedAtMs = Date.now();
    this.totalCancelled++;
    this.activeByIdempotency.delete(rec.idempotencyKey);
    const ctrl = this.controllers.get(taskId);
    ctrl?.abort();
    this.controllers.delete(taskId);
    return true;
  }

  recordPolicyBlock(): void {
    this.totalPolicyBlocks++;
  }

  recordRollback(taskId: string): void {
    const rec = this.tasks.get(taskId);
    if (!rec || rec.state === "rolled_back") return;
    rec.state = "rolled_back";
    rec.finishedAtMs = Date.now();
    this.totalRolledBack++;
  }

  async schedule<T>(params: {
    projectId: string;
    idempotencyKey: string;
    priority?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    budget?: Partial<ExecutionBudget>;
    run: (ctx: { taskId: string; signal: AbortSignal }) => Promise<T>;
  }): Promise<
    | { ok: true; taskId: string; value: T; durationMs: number }
    | {
        ok: false;
        taskId: string;
        state: "cancelled" | "timed_out" | "failed";
        duplicate?: boolean;
        error: string;
        errorCategory: BloodTaskErrorCode;
        durationMs: number;
      }
  > {
    const limits: ExecutionBudget = { ...DEFAULT_EXECUTION_BUDGET, ...params.budget };
    const timeoutMs = Math.max(100, Math.min(params.timeoutMs ?? limits.maxTimeoutMs, 10_000));

    // Prevent duplicate concurrent execution of the exact same task snapshot
    if (this.activeByIdempotency.has(params.idempotencyKey)) {
      this.totalDuplicatesBlocked++;
      const existingId = this.activeByIdempotency.get(params.idempotencyKey)!;
      return {
        ok: false,
        taskId: existingId,
        state: "failed",
        duplicate: true,
        error: "Duplicate execution already in progress for this exact snapshot.",
        errorCategory: "duplicate_attempt",
        durationMs: 0,
      };
    }

    if (this.activeCount >= this.maxConcurrent) {
      return {
        ok: false,
        taskId: "capacity",
        state: "failed",
        error: `Execution capacity reached (${this.maxConcurrent} concurrent runs).`,
        errorCategory: "network_transient",
        durationMs: 0,
      };
    }

    const taskId = crypto.randomUUID();
    const ctrl = new AbortController();
    const onExternalAbort = () => this.cancel(taskId);
    if (params.signal) {
      if (params.signal.aborted) {
        this.totalCancelled++;
        return {
          ok: false,
          taskId,
          state: "cancelled",
          error: "Execution cancelled before start.",
          errorCategory: "unknown_error",
          durationMs: 0,
        };
      }
      params.signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const rec: ExecutionTaskRecord = {
      id: taskId,
      projectId: params.projectId,
      idempotencyKey: params.idempotencyKey,
      state: "queued",
      priority: params.priority ?? 0,
      createdAtMs: Date.now(),
    };
    this.tasks.set(taskId, rec);
    this.activeByIdempotency.set(params.idempotencyKey, taskId);
    this.controllers.set(taskId, ctrl);
    this.totalScheduled++;
    this.activeCount++;

    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      rec.state = "running";
      rec.startedAtMs = Date.now();

      const value = await Promise.race([
        params.run({ taskId, signal: ctrl.signal }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            if (!TERMINAL_STATES.has(rec.state)) {
              rec.state = "timed_out";
              this.totalTimedOut++;
              ctrl.abort();
            }
            reject(new Error(`Execution timed out after ${timeoutMs}ms.`));
          }, timeoutMs);
        }),
        new Promise<never>((_, reject) => {
          ctrl.signal.addEventListener(
            "abort",
            () => reject(new Error(rec.state === "timed_out" ? `Execution timed out after ${timeoutMs}ms.` : "Execution cancelled.")),
            { once: true },
          );
        }),
      ]);

      const durationMs = +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2);
      this.totalLatencyMs += durationMs;
      if (durationMs > this.maxLatencyMs) this.maxLatencyMs = durationMs;

      if (!TERMINAL_STATES.has(rec.state)) {
        rec.state = "completed";
        rec.finishedAtMs = Date.now();
        this.totalCompleted++;
      }
      return { ok: true, taskId, value, durationMs };
    } catch (err) {
      const durationMs = +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2);
      const rawMsg = err instanceof Error ? err.message : String(err ?? "Execution failed.");
      const classified = classifyAndRedactError(rawMsg);
      rec.finishedAtMs = Date.now();
      rec.error = classified.message;
      rec.errorCategory = classified.category;

      if (rec.state === "cancelled") {
        return {
          ok: false,
          taskId,
          state: "cancelled",
          error: "Execution cancelled.",
          errorCategory: classified.category,
          durationMs,
        };
      }
      if (rec.state === "timed_out") {
        return {
          ok: false,
          taskId,
          state: "timed_out",
          error: classified.message,
          errorCategory: "runtime_timeout",
          durationMs,
        };
      }
      rec.state = "failed";
      this.totalFailed++;
      return {
        ok: false,
        taskId,
        state: "failed",
        error: classified.message,
        errorCategory: classified.category,
        durationMs,
      };
    } finally {
      if (timer) clearTimeout(timer);
      params.signal?.removeEventListener("abort", onExternalAbort);
      this.controllers.delete(taskId);
      this.activeByIdempotency.delete(params.idempotencyKey);
      this.activeCount = Math.max(0, this.activeCount - 1);
      // Keep bounded recent task history (last 100 entries)
      if (this.tasks.size > 100) {
        const oldest = this.tasks.keys().next().value;
        if (oldest) this.tasks.delete(oldest);
      }
    }
  }

  /**
   * Computes a SHA-256 integrity checkpoint snapshot using Web Crypto.
   */
  async createCheckpointDigest(
    stepIndex: number,
    completedStepIds: ReadonlyArray<string>,
    hasMutations: boolean,
    payload: Record<string, unknown>,
  ): Promise<string> {
    return computeCheckpointSha256(stepIndex, completedStepIds, hasMutations, payload);
  }

  /**
   * Private telemetry snapshot (strictly for authorized `/api/admin` monitoring).
   */
  getTelemetry(): ExecutionTelemetrySnapshot {
    const status = getBloodRuntimeStatus();
    const finished = this.totalCompleted + this.totalFailed + this.totalTimedOut;
    return {
      totalScheduled: this.totalScheduled,
      totalCompleted: this.totalCompleted,
      totalFailed: this.totalFailed,
      totalCancelled: this.totalCancelled,
      totalTimedOut: this.totalTimedOut,
      totalRolledBack: this.totalRolledBack,
      totalDuplicatesBlocked: this.totalDuplicatesBlocked,
      totalPolicyBlocks: this.totalPolicyBlocks,
      activeRuns: this.activeCount,
      avgLatencyMs: finished > 0 ? +(this.totalLatencyMs / finished).toFixed(2) : 0,
      maxLatencyMs: +this.maxLatencyMs.toFixed(2),
      bloodEngine: status.engine,
      bloodAbiVersion: status.abiVersion,
      bloodCalls: status.calls,
      bloodFallbacks: status.fallbacks,
    };
  }
}

export const defaultExecutionEngine = new BloodExecutionEngine({ maxConcurrent: 4 });
