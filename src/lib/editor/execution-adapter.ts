/**
 * Orivelo AI — Multi-Runtime Isolated Execution Adapter (Phase 7.5)
 *
 * Connects the Blood Execution Engine to real isolated runtimes without
 * activating paid infrastructure or faking unsupported capabilities:
 * - JavaScript (`.js`, `.mjs`, `.cjs`): REAL isolated execution
 * - TypeScript (`.ts`, `.mts`, `.cts`): REAL zero-dep transpilation + isolated execution
 * - Blood (`.blood`): HONEST `static-preflight-only` (`compilerExecuted: false`)
 * - Python (`.py`): HONEST `unsupported` (`python-unavailable`, zero fake output)
 */

import { analyzeBloodSource } from "../blood/diagnostics.ts";
import {
  BloodExecutionEngine,
  classifyAndRedactError,
  computeExecutionIdempotencyKey,
  DEFAULT_EXECUTION_BUDGET,
  defaultExecutionEngine,
  evaluateResourceBudget,
  evaluateSecurityPolicy,
  validateExecutionResult,
  type ExecutionBudget,
  type StructuredExecutionOutput,
  type SupportedRuntimeId,
} from "../blood/execution-engine.ts";
import { bloodAnalyzeTokenStats, getBloodRuntimeStatus } from "../blood/runtime.ts";
import { bundleMultiFileModules } from "./module-runtime.ts";
import type { IsolatedScriptExecutor } from "./regression-runner.ts";
import type { EditorFileEntry } from "./types.ts";

export interface RuntimeCapability {
  id: SupportedRuntimeId;
  available: boolean;
  executionMode: StructuredExecutionOutput["executionMode"];
  compilerExecuted: boolean;
  zeroCost: boolean;
  reason: string;
}

export interface ExtendedScriptExecutorResult {
  ok: boolean;
  error?: string;
  logs?: string[];
  stdout?: string[];
  stderr?: string[];
}

export type ExecutionScriptExecutor = (
  bundledSource: string,
  timeoutMs: number,
  signal?: AbortSignal,
) => Promise<ExtendedScriptExecutorResult>;

/**
 * Honestly evaluates available execution runtimes under the zero-paid-infra constraint.
 */
export function evaluateRuntimeCapabilities(): RuntimeCapability[] {
  return [
    {
      id: "javascript",
      available: true,
      executionMode: "executed",
      compilerExecuted: true,
      zeroCost: true,
      reason: "Isolated zero-network Web Worker (browser) or Node vm harness (test/CI) with strict CSP and hard timeout.",
    },
    {
      id: "typescript",
      available: true,
      executionMode: "executed",
      compilerExecuted: true,
      zeroCost: true,
      reason: "Zero-dependency TypeScript transpiler (type stripping + simple enums) followed by isolated JS execution.",
    },
    {
      id: "blood-static",
      available: false,
      executionMode: "static-preflight-only",
      compilerExecuted: false,
      zeroCost: true,
      reason: "The Blood v0.0.26 compiler is a Linux x86_64 native ELF binary unavailable in browsers/Cloudflare Workers. Static diagnostics run in-app; run `blood test` in CI for compiler-verified execution.",
    },
    {
      id: "python-unavailable",
      available: false,
      executionMode: "unsupported",
      compilerExecuted: false,
      zeroCost: true,
      reason: "No zero-cost, zero-egress Python runtime is bundled inside Cloudflare Workers (Pyodide adds ~15-30 MiB download and exceeds free Worker startup/memory budgets). Python execution is honestly reported as unsupported.",
    },
  ];
}

export function detectRuntimeForPath(entryPath: string): SupportedRuntimeId {
  if (/\.(?:m?ts|cts)$/i.test(entryPath)) return "typescript";
  if (/\.(?:m?js|cjs)$/i.test(entryPath)) return "javascript";
  if (/\.blood$/i.test(entryPath)) return "blood-static";
  if (/\.py$/i.test(entryPath)) return "python-unavailable";
  return "javascript";
}

/**
 * Executes a project entry file (JS/TS multi-file, Blood static preflight, or honest
 * Python unsupported report) under Blood Execution Engine scheduling, policy, budget,
 * cancellation, redaction, and result-validation controls.
 */
export async function executeProjectEntry(params: {
  projectId: string;
  entryPath: string;
  files: ReadonlyArray<
    Pick<EditorFileEntry, "path" | "content" | "kind" | "projectId"> |
    { path: string; content: string; kind?: "file" | "folder"; projectId?: string }
  >;
  executeJs?: ExecutionScriptExecutor | IsolatedScriptExecutor;
  budget?: Partial<ExecutionBudget>;
  signal?: AbortSignal;
  rejectCycles?: boolean;
  engine?: BloodExecutionEngine;
}): Promise<StructuredExecutionOutput> {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const engine = params.engine ?? defaultExecutionEngine;
  const limits: ExecutionBudget = { ...DEFAULT_EXECUTION_BUDGET, ...params.budget };
  const runtime = detectRuntimeForPath(params.entryPath);
  const projectFiles = params.files.filter(
    (f) => (!("kind" in f) || !f.kind || f.kind === "file"),
  );

  // 1. Security policy evaluation (Blood WASM validate_text + redact_scan + path checks)
  const policy = evaluateSecurityPolicy({
    projectId: params.projectId,
    files: projectFiles,
    budget: limits,
  });
  if (!policy.ok) {
    engine.recordPolicyBlock();
    return validateExecutionResult(
      {
        ok: false,
        runtime,
        executionMode: runtime === "blood-static" ? "static-preflight-only" : runtime === "python-unavailable" ? "unsupported" : "executed",
        compilerExecuted: false,
        exitCode: 1,
        stdout: [],
        stderr: policy.violations.filter((v) => v.severity === "block").map((v) => v.message),
        timedOut: false,
        cancelled: false,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
        modules: [],
        warnings: policy.violations.filter((v) => v.severity === "warn").map((v) => v.message),
        policyViolations: policy.violations,
        errorCategory: "module_resolution_error",
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  // 2. Honest Blood static-preflight path (never claims compiler execution!)
  if (runtime === "blood-static") {
    const entry = projectFiles.find((f) => f.path === params.entryPath);
    if (!entry) {
      return validateExecutionResult(
        {
          ok: false,
          runtime: "blood-static",
          executionMode: "static-preflight-only",
          compilerExecuted: false,
          exitCode: 1,
          stdout: [],
          stderr: [`Blood file "${params.entryPath}" was not found.`],
          timedOut: false,
          cancelled: false,
          durationMs: 0,
          modules: [],
          warnings: [],
          policyViolations: policy.violations,
          errorCategory: "module_resolution_error",
          engine: getBloodRuntimeStatus().engine,
        },
        limits,
      );
    }
    const diagnostics = analyzeBloodSource(entry.content, entry.path);
    const stats = bloodAnalyzeTokenStats(entry.content);
    const errors = diagnostics.filter((d) => d.severity === "error");
    const warnings = [
      "Static preflight only — Blood compiler was NOT executed in this environment.",
      ...diagnostics.filter((d) => d.severity !== "error").map((d) => `[${d.code}] ${d.message}`),
    ];
    return validateExecutionResult(
      {
        ok: errors.length === 0,
        runtime: "blood-static",
        executionMode: "static-preflight-only",
        compilerExecuted: false,
        exitCode: errors.length === 0 ? 0 : 1,
        stdout: [
          `Static preflight analyzed ${stats.lines} line(s) (braces=${stats.braceBalance}, parens=${stats.parenBalance}, brackets=${stats.bracketBalance}).`,
          "Compiler execution requires Linux x86_64 `blood test` in CI.",
        ],
        stderr: errors.map((e) => `[${e.code}] ${e.message}`),
        timedOut: false,
        cancelled: false,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
        modules: [entry.path],
        warnings,
        policyViolations: policy.violations,
        errorCategory: errors.length > 0 ? "blood_diagnostic" : undefined,
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  // 3. Honest Python unsupported path (no paid infra, no fake output!)
  if (runtime === "python-unavailable") {
    return validateExecutionResult(
      {
        ok: false,
        runtime: "python-unavailable",
        executionMode: "unsupported",
        compilerExecuted: false,
        exitCode: 1,
        stdout: [],
        stderr: [
          "Python execution is not available in the zero-cost isolated runtime (no Python interpreter or Pyodide bundle is activated). Run Python locally or configure an isolated runner separately.",
        ],
        timedOut: false,
        cancelled: false,
        durationMs: 0,
        modules: [],
        warnings: ["Execution skipped honestly — no static analysis was misrepresented as Python execution."],
        policyViolations: policy.violations,
        errorCategory: "module_resolution_error",
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  // 4. Resource budget evaluation (Blood WASM estimate_tokens + budget_pack)
  const budgetEval = evaluateResourceBudget(projectFiles, limits);
  if (!budgetEval.ok) {
    return validateExecutionResult(
      {
        ok: false,
        runtime,
        executionMode: "executed",
        compilerExecuted: false,
        exitCode: 1,
        stdout: [],
        stderr: budgetEval.violations,
        timedOut: false,
        cancelled: false,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
        modules: [],
        warnings: [],
        policyViolations: policy.violations,
        errorCategory: "unknown_error",
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  // 5. Multi-file ES module resolution, TypeScript transpilation & Blood cycle detection
  const bundled = bundleMultiFileModules(params.entryPath, projectFiles, {
    maxModules: limits.maxFiles,
    maxTotalBytes: limits.maxTotalBytes,
    rejectCycles: params.rejectCycles,
  });
  if (!bundled.ok) {
    const classified = classifyAndRedactError(bundled.message);
    return validateExecutionResult(
      {
        ok: false,
        runtime,
        executionMode: "executed",
        compilerExecuted: false,
        exitCode: 1,
        stdout: [],
        stderr: [classified.message],
        timedOut: false,
        cancelled: false,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
        modules: bundled.path ? [bundled.path] : [],
        warnings: [],
        policyViolations: policy.violations,
        errorCategory:
          bundled.code === "circular_dependency"
            ? "dependency_cycle"
            : bundled.code === "transpile_error"
              ? "syntax_delimiter_error"
              : "module_resolution_error",
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  if (!params.executeJs) {
    return validateExecutionResult(
      {
        ok: false,
        runtime,
        executionMode: "unsupported",
        compilerExecuted: false,
        exitCode: 1,
        stdout: [],
        stderr: ["No isolated JavaScript executor is attached in this environment."],
        timedOut: false,
        cancelled: false,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
        modules: bundled.modules,
        warnings: bundled.warnings,
        policyViolations: policy.violations,
        errorCategory: "unknown_error",
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  // 6. Execute inside Blood Execution Engine scheduler (dedup + timeout + AbortSignal)
  const idempotencyKey = computeExecutionIdempotencyKey(
    params.projectId,
    params.entryPath,
    projectFiles.filter((f) => bundled.modules.includes(f.path)),
  );
  const warnings = [...bundled.warnings, ...policy.violations.filter((v) => v.severity === "warn").map((v) => v.message)];
  if (bundled.transpiledModules.length > 0) {
    warnings.push(`Transpiled TypeScript module(s): ${bundled.transpiledModules.join(", ")}`);
  }

  const scheduled = await engine.schedule({
    projectId: params.projectId,
    idempotencyKey,
    timeoutMs: limits.maxTimeoutMs,
    signal: params.signal,
    budget: limits,
    run: async ({ signal }) => {
      const execFn = params.executeJs as ExecutionScriptExecutor;
      return execFn(bundled.bundleSource, limits.maxTimeoutMs, signal);
    },
  });

  if (!scheduled.ok) {
    return validateExecutionResult(
      {
        ok: false,
        runtime,
        executionMode: "executed",
        compilerExecuted: scheduled.state !== "cancelled" && !scheduled.duplicate,
        exitCode: 1,
        stdout: [],
        stderr: [scheduled.error],
        timedOut: scheduled.state === "timed_out",
        cancelled: scheduled.state === "cancelled",
        durationMs: scheduled.durationMs,
        modules: bundled.modules,
        warnings,
        policyViolations: policy.violations,
        errorCategory: scheduled.errorCategory,
        engine: getBloodRuntimeStatus().engine,
      },
      limits,
    );
  }

  const rawRes = scheduled.value as ExtendedScriptExecutorResult;
  const stdout = rawRes.stdout ?? (rawRes.ok ? (rawRes.logs ?? []) : []);
  const stderr = rawRes.stderr ?? (rawRes.ok ? [] : [rawRes.error ?? "Execution failed."]);
  const timedOut = !rawRes.ok && /timed?\s*out/i.test(rawRes.error ?? "");
  const classified = !rawRes.ok ? classifyAndRedactError(rawRes.error ?? stderr.join("\n")) : undefined;

  return validateExecutionResult(
    {
      ok: rawRes.ok,
      runtime,
      executionMode: "executed",
      compilerExecuted: true,
      exitCode: rawRes.ok ? 0 : 1,
      stdout,
      stderr,
      timedOut,
      cancelled: false,
      durationMs: scheduled.durationMs,
      modules: bundled.modules,
      warnings,
      policyViolations: policy.violations,
      errorCategory: classified?.category,
      engine: getBloodRuntimeStatus().engine,
    },
    limits,
  );
}
