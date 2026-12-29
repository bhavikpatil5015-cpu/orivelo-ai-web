/**
 * Orivelo AI — Blood Core Runtime Typed Contracts (ABI 10002)
 *
 * Strict, model-agnostic interfaces for the Blood v0.0.26 WASM kernel
 * with automatic TypeScript fallback, ABI validation, and hard memory bounds.
 */

export const BLOOD_CORE_ABI_VERSION = 10002;
export const BLOOD_MAX_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap per call
export const BLOOD_MAX_GRAPH_NODES = 512; // max 512x512 = 256 KiB adjacency matrix

export interface BloodCoreExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  __blood_last_trap_ptr?: () => number;
  orivelo_core_version: () => number;
  orivelo_pages: (rows: number) => number;
  orivelo_fnv1a32: (ptr: number, len: number) => number;
  orivelo_count_lines: (ptr: number, len: number) => number;
  orivelo_line_at: (ptr: number, len: number, offset: number) => number;
  orivelo_token_stats: (
    dataPtr: number,
    dataLen: number,
    outPtr: number,
    outLen: number,
  ) => number;
  orivelo_cycle_check: (
    adjPtr: number,
    adjLen: number,
    nodeCount: number,
    scratchPtr: number,
    scratchLen: number,
  ) => number;
  orivelo_estimate_tokens: (dataPtr: number, dataLen: number) => number;
  orivelo_validate_text: (
    dataPtr: number,
    dataLen: number,
    maxBytes: number,
    flags: number,
  ) => number;
  orivelo_prompt_score: (
    dataPtr: number,
    dataLen: number,
    keywordsPtr: number,
    keywordsLen: number,
  ) => number;
  orivelo_redact_scan: (dataPtr: number, dataLen: number) => number;
  orivelo_classify_task_error: (dataPtr: number, dataLen: number) => number;
  orivelo_budget_pack: (
    costsPtr: number,
    costsLen: number,
    budget: number,
    maxItems: number,
  ) => number;
  orivelo_checkpoint_verify: (
    expectedChecksum: number,
    actualChecksum: number,
    attempt: number,
    maxAttempts: number,
    hasMutations: number,
    completedSteps: number,
    leaseExpired: number,
  ) => number;
}

export type BloodRuntimeEngine = "blood-wasm" | "typescript-fallback";

export interface BloodCoreMeta {
  schema: number;
  bloodVersion: string;
  bloodCommit: string;
  abiVersion: number;
  wasmBytes: number;
  wasmSha256: string;
  imports: string[];
  exports: string[];
  builtAt: string;
}

export interface BloodCodeStats {
  lines: number;
  nonWsBytes: number;
  braceBalance: number;
  parenBalance: number;
  bracketBalance: number;
  quoteCount: number;
  commentLines: number;
  maxBraceDepth: number;
  engine: BloodRuntimeEngine;
}

export interface BloodTextValidationResult {
  ok: boolean;
  mask: number;
  tooLarge: boolean;
  empty: boolean;
  hasControlChars: boolean;
  invalidUtf8: boolean;
  unbalancedDelimiters: boolean;
  engine: BloodRuntimeEngine;
}

export type BloodTaskErrorCode =
  | "unknown_error"
  | "patch_mismatch"
  | "syntax_delimiter_error"
  | "blood_diagnostic"
  | "dependency_cycle"
  | "module_resolution_error"
  | "runtime_timeout"
  | "conflict_stale"
  | "duplicate_attempt"
  | "network_transient";

export type BloodRecoveryDecisionCode =
  | "skip"
  | "resume_clean"
  | "resume_from_checkpoint"
  | "rollback_partial"
  | "quarantine_corrupt"
  | "quarantine_exhausted";

export interface BloodRuntimeStatus {
  enabled: boolean;
  engine: BloodRuntimeEngine;
  abiVersion: number | null;
  expectedAbiVersion: number;
  wasmBytes: number | null;
  initMs: number | null;
  circuitOpen: boolean;
  fallbackReason: string | null;
  calls: number;
  fallbacks: number;
  lastError: string | null;
}

export interface BloodDiagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  file?: string;
  line?: number;
  column?: number;
  hint?: string;
  suggestedFix?: string;
  source: "compiler" | "static-preflight" | "token-stats";
}
