/**
 * Orivelo AI — Secure Blood v0.0.26 WebAssembly Runtime Bridge (ABI 10002)
 *
 * Powers production backend paths directly inside Cloudflare Workers + Node.js:
 * - Request & response validation (`bloodValidateText`)
 * - Assistant & Agent context scoring & packing (`bloodPromptScore`, `bloodEstimateTokens`, `bloodBudgetPack`)
 * - Error secret pre-screening & failure classification (`bloodRedactScan`, `bloodClassifyTaskError`)
 * - Code analysis, patch validation, module cycle detection (`bloodFnv1a32`, `bloodCountLines`,
 *   `bloodLineAt`, `bloodAnalyzeTokenStats`, `bloodHasDependencyCycle`)
 * - Interrupted task recovery state machine (`bloodVerifyCheckpoint`)
 *
 * Enforces zero host imports, ABI check, hard memory bounds, `blood_free` cleanup,
 * automatic circuit breaker, and instant `ORIVELO_BLOOD_WASM=0` rollback.
 */

import {
  BLOOD_CORE_ABI_VERSION,
  BLOOD_MAX_GRAPH_NODES,
  BLOOD_MAX_INPUT_BYTES,
  type BloodCodeStats,
  type BloodCoreExports,
  type BloodRecoveryDecisionCode,
  type BloodRuntimeEngine,
  type BloodRuntimeStatus,
  type BloodTaskErrorCode,
  type BloodTextValidationResult,
} from "./types.ts";

const GLOBAL_KEY = "__ORIVELO_BLOOD_WASM_MODULE__";
const TEXT_ENCODER = new TextEncoder();

interface GlobalWithBlood {
  __ORIVELO_BLOOD_WASM_MODULE__?: WebAssembly.Module | null;
  __ORIVELO_BLOOD_WASM_DISABLED__?: boolean;
}

const REQUIRED_EXPORTS: ReadonlyArray<keyof BloodCoreExports> = [
  "memory",
  "blood_alloc",
  "blood_free",
  "orivelo_core_version",
  "orivelo_pages",
  "orivelo_fnv1a32",
  "orivelo_count_lines",
  "orivelo_line_at",
  "orivelo_token_stats",
  "orivelo_cycle_check",
  "orivelo_estimate_tokens",
  "orivelo_validate_text",
  "orivelo_prompt_score",
  "orivelo_redact_scan",
  "orivelo_classify_task_error",
  "orivelo_budget_pack",
  "orivelo_checkpoint_verify",
];

const ERROR_CODE_MAP: ReadonlyArray<BloodTaskErrorCode> = [
  "unknown_error",
  "patch_mismatch",
  "syntax_delimiter_error",
  "blood_diagnostic",
  "dependency_cycle",
  "module_resolution_error",
  "runtime_timeout",
  "conflict_stale",
  "duplicate_attempt",
  "network_transient",
];

const RECOVERY_CODE_MAP: ReadonlyArray<BloodRecoveryDecisionCode> = [
  "skip",
  "resume_clean",
  "resume_from_checkpoint",
  "rollback_partial",
  "quarantine_corrupt",
  "quarantine_exhausted",
];

let cachedExports: BloodCoreExports | null = null;
let cachedWasmBytes: number | null = null;
let cachedInitMs: number | null = null;
// Reusable 64 KiB linear-memory scratch region + cached stats output slot to
// avoid per-call blood_alloc/blood_free and intermediate JS Uint8Array churn.
const WASM_SCRATCH_CAPACITY = 64 * 1024;
let scratchPtr = 0;
let scratchBuffer: ArrayBufferLike | null = null;
let scratchView: Uint8Array | null = null;
let statsOutPtr = 0;
let circuitOpen = false;
let fallbackReason: string | null = null;
let lastError: string | null = null;
let totalCalls = 0;
let totalFallbacks = 0;

function readFlagEnabled(): boolean {
  if ((globalThis as GlobalWithBlood).__ORIVELO_BLOOD_WASM_DISABLED__ === true) {
    return false;
  }
  const raw =
    typeof process !== "undefined" && process?.env
      ? process.env.ORIVELO_BLOOD_WASM
      : undefined;
  if (raw === undefined || raw === "") return true;
  const norm = String(raw).trim().toLowerCase();
  return norm !== "0" && norm !== "false" && norm !== "off" && norm !== "no";
}

function redactError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "unknown_error");
  return raw.replace(/[\r\n]+/g, " ").slice(0, 180);
}

export function registerBloodWasmModule(
  mod: WebAssembly.Module,
  options?: { byteLength?: number },
): { ok: true; abiVersion: number; initMs: number } | { ok: false; reason: string } {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  try {
    const imports = WebAssembly.Module.imports(mod);
    if (imports.length !== 0) {
      throw new Error(`Expected 0 host imports, found ${imports.length}`);
    }
    const exportNames = new Set(WebAssembly.Module.exports(mod).map((x) => x.name));
    for (const name of REQUIRED_EXPORTS) {
      if (!exportNames.has(name)) {
        throw new Error(`Missing required export "${name}"`);
      }
    }
    const inst = new WebAssembly.Instance(mod, {});
    const exports = inst.exports as unknown as BloodCoreExports;
    exports.__wasm_call_ctors?.();
    const abi = exports.orivelo_core_version() >>> 0;
    if (abi !== BLOOD_CORE_ABI_VERSION) {
      throw new Error(`ABI mismatch: expected ${BLOOD_CORE_ABI_VERSION}, got ${abi}`);
    }
    if ((exports.orivelo_pages(26) >>> 0) !== 2) {
      throw new Error("Self-check failed: orivelo_pages(26) !== 2");
    }
    const probe = TEXT_ENCODER.encode("orivelo");
    const ptr = exports.blood_alloc(probe.byteLength, 1) >>> 0;
    if (!ptr || ptr + probe.byteLength > exports.memory.buffer.byteLength) {
      throw new Error("Self-check failed: blood_alloc out of bounds");
    }
    try {
      new Uint8Array(exports.memory.buffer, ptr, probe.byteLength).set(probe);
      if ((exports.orivelo_fnv1a32(ptr, probe.byteLength) >>> 0) !== 1182584191) {
        throw new Error("Self-check failed: FNV-1a vector mismatch");
      }
      if ((exports.orivelo_estimate_tokens(ptr, probe.byteLength) >>> 0) !== 2) {
        throw new Error("Self-check failed: orivelo_estimate_tokens mismatch");
      }
    } finally {
      exports.blood_free(ptr, probe.byteLength);
    }

    cachedExports = exports;
    scratchPtr = 0;
    scratchBuffer = null;
    scratchView = null;
    statsOutPtr = 0;
    cachedWasmBytes = options?.byteLength ?? null;
    cachedInitMs = +(
      (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0
    ).toFixed(3);
    circuitOpen = false;
    fallbackReason = null;
    lastError = null;
    (globalThis as GlobalWithBlood)[GLOBAL_KEY] = mod;
    return { ok: true, abiVersion: abi, initMs: cachedInitMs };
  } catch (err) {
    const reason = redactError(err);
    cachedExports = null;
    circuitOpen = true;
    fallbackReason = `init_failed: ${reason}`;
    lastError = reason;
    return { ok: false, reason };
  }
}

export function disableBloodWasm(reason = "manual_rollback"): void {
  cachedExports = null;
  scratchPtr = 0;
  scratchBuffer = null;
  scratchView = null;
  statsOutPtr = 0;
  circuitOpen = true;
  fallbackReason = reason;
}

export function resetBloodRuntime(): void {
  cachedExports = null;
  scratchPtr = 0;
  scratchBuffer = null;
  scratchView = null;
  statsOutPtr = 0;
  cachedWasmBytes = null;
  cachedInitMs = null;
  circuitOpen = false;
  fallbackReason = null;
  lastError = null;
  totalCalls = 0;
  totalFallbacks = 0;
}

function getActiveExports(): BloodCoreExports | null {
  if (!readFlagEnabled()) {
    fallbackReason = "feature_flag_disabled";
    return null;
  }
  if (circuitOpen) return null;
  if (cachedExports) return cachedExports;
  const globalMod = (globalThis as GlobalWithBlood)[GLOBAL_KEY];
  if (globalMod instanceof WebAssembly.Module) {
    const res = registerBloodWasmModule(globalMod);
    if (res.ok) return cachedExports;
  }
  return null;
}

function tripCircuit(err: unknown): void {
  lastError = redactError(err);
  circuitOpen = true;
  fallbackReason = `runtime_trap: ${lastError}`;
  cachedExports = null;
  scratchPtr = 0;
  scratchBuffer = null;
  scratchView = null;
  statsOutPtr = 0;
}

function assertSliceBounds(memory: WebAssembly.Memory, ptr: number, bytes: number): void {
  if (
    !Number.isInteger(ptr) ||
    !Number.isInteger(bytes) ||
    ptr < 0 ||
    bytes < 0 ||
    ptr + bytes > memory.buffer.byteLength
  ) {
    throw new Error("WASM linear memory bounds violation");
  }
}

function ensureScratchView(exports: BloodCoreExports): Uint8Array | null {
  if (!scratchPtr) {
    const ptr = exports.blood_alloc(WASM_SCRATCH_CAPACITY, 1) >>> 0;
    if (ptr === 0) return null;
    assertSliceBounds(exports.memory, ptr, WASM_SCRATCH_CAPACITY);
    scratchPtr = ptr;
    scratchBuffer = null;
    scratchView = null;
  }
  if (!scratchView || scratchBuffer !== exports.memory.buffer) {
    assertSliceBounds(exports.memory, scratchPtr, WASM_SCRATCH_CAPACITY);
    scratchBuffer = exports.memory.buffer;
    scratchView = new Uint8Array(scratchBuffer, scratchPtr, WASM_SCRATCH_CAPACITY);
  }
  return scratchView;
}

function ensureStatsOutPtr(exports: BloodCoreExports): number {
  if (!statsOutPtr) {
    const ptr = exports.blood_alloc(8 * 4, 4) >>> 0;
    if (ptr === 0) throw new Error("blood_alloc failed for stats output");
    assertSliceBounds(exports.memory, ptr, 32);
    statsOutPtr = ptr;
  }
  assertSliceBounds(exports.memory, statsOutPtr, 32);
  return statsOutPtr;
}

function withWasmBytes<T>(
  exports: BloodCoreExports,
  bytes: Uint8Array,
  fn: (ptr: number, len: number) => T,
): T {
  const len = bytes.byteLength;
  if (len === 0) return fn(0, 0);
  if (len > BLOOD_MAX_INPUT_BYTES) {
    throw new Error(`Input exceeds ${BLOOD_MAX_INPUT_BYTES} byte limit`);
  }
  if (len <= WASM_SCRATCH_CAPACITY) {
    const view = ensureScratchView(exports);
    if (view) {
      view.set(bytes);
      return fn(scratchPtr, len);
    }
  }
  const ptr = exports.blood_alloc(len, 1) >>> 0;
  if (ptr === 0) throw new Error("blood_alloc returned null");
  assertSliceBounds(exports.memory, ptr, len);
  try {
    new Uint8Array(exports.memory.buffer, ptr, len).set(bytes);
    return fn(ptr, len);
  } finally {
    exports.blood_free(ptr, len);
  }
}

function withWasmInput<T>(
  exports: BloodCoreExports,
  input: string | Uint8Array,
  fn: (ptr: number, len: number) => T,
): T {
  if (typeof input !== "string") {
    return withWasmBytes(exports, input, fn);
  }
  const strLen = input.length;
  if (strLen === 0) return fn(0, 0);
  // Worst-case UTF-8 expansion is 3 bytes per UTF-16 code unit.
  if (strLen * 3 <= WASM_SCRATCH_CAPACITY) {
    const view = ensureScratchView(exports);
    if (view) {
      const encoded = TEXT_ENCODER.encodeInto(input, view);
      if (encoded.read === strLen) {
        return fn(scratchPtr, encoded.written);
      }
    }
  }
  return withWasmBytes(exports, TEXT_ENCODER.encode(input), fn);
}

// ---------------------------------------------------------------------------
// Exact bit-identical TypeScript fallbacks
// ---------------------------------------------------------------------------

export function pagesFallback(rows: number): number {
  const r = Math.max(0, Math.floor(rows)) >>> 0;
  if (r === 0) return 0;
  return (((r - 1) / 25) >>> 0) + 1;
}

export function fnv1a32BytesFallback(bytes: Uint8Array): number {
  let h = 2166136261;
  for (let i = 0; i < bytes.byteLength; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function countLinesBytesFallback(bytes: Uint8Array): number {
  if (bytes.byteLength === 0) return 0;
  let lines = 1;
  for (let i = 0; i < bytes.byteLength; i++) if (bytes[i] === 10) lines++;
  return lines;
}

export function lineAtBytesFallback(bytes: Uint8Array, offset: number): number {
  const limit = Math.min(Math.max(0, Math.floor(offset)), bytes.byteLength);
  let line = 1;
  for (let i = 0; i < limit; i++) if (bytes[i] === 10) line++;
  return line;
}

export function tokenStatsBytesFallback(bytes: Uint8Array): BloodCodeStats {
  const n = bytes.byteLength;
  let lines = n === 0 ? 0 : 1;
  let nonWsBytes = 0;
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let quoteCount = 0;
  let commentLines = 0;
  let maxBraceDepth = 0;
  let lineStart = true;
  let inStr = 0;
  let escaped = false;
  let inLineComment = false;

  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (b === 10) {
      lines++;
      lineStart = true;
      inLineComment = false;
      escaped = false;
      continue;
    }
    if (b !== 32 && b !== 9 && b !== 13) nonWsBytes++;
    if (inLineComment) continue;
    if (inStr !== 0) {
      if (escaped) escaped = false;
      else if (b === 92) escaped = true;
      else if (b === inStr) {
        inStr = 0;
        quoteCount++;
      }
      continue;
    }
    if (lineStart) {
      if (b === 32 || b === 9 || b === 13) continue;
      lineStart = false;
      if (b === 35 || (b === 47 && i + 1 < n && bytes[i + 1] === 47)) {
        commentLines++;
        inLineComment = true;
        continue;
      }
    }
    if (b === 47 && i + 1 < n && bytes[i + 1] === 47) {
      inLineComment = true;
      continue;
    }
    if (b === 34 || b === 39 || b === 96) {
      inStr = b;
      quoteCount++;
    } else if (b === 123) {
      brace++;
      if (brace > maxBraceDepth) maxBraceDepth = brace;
    } else if (b === 125) brace--;
    else if (b === 40) paren++;
    else if (b === 41) paren--;
    else if (b === 91) bracket++;
    else if (b === 93) bracket--;
  }

  return {
    lines,
    nonWsBytes,
    braceBalance: brace,
    parenBalance: paren,
    bracketBalance: bracket,
    quoteCount,
    commentLines,
    maxBraceDepth,
    engine: "typescript-fallback",
  };
}

export function cycleCheckFallback(adj: Uint8Array, nodeCount: number): boolean {
  if (nodeCount === 0) return false;
  if (nodeCount < 0 || nodeCount > BLOOD_MAX_GRAPH_NODES) {
    throw new Error(`Graph node count out of bounds: ${nodeCount}`);
  }
  if (adj.byteLength < nodeCount * nodeCount) {
    throw new Error("Adjacency matrix shorter than nodeCount^2");
  }
  const indeg = new Uint32Array(nodeCount);
  for (let u = 0; u < nodeCount; u++) {
    const row = u * nodeCount;
    for (let v = 0; v < nodeCount; v++) if (adj[row + v] !== 0) indeg[v]++;
  }
  const queue = new Uint32Array(nodeCount);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < nodeCount; i++) if (indeg[i] === 0) queue[tail++] = i;
  let visited = 0;
  while (head < tail) {
    const cur = queue[head++];
    visited++;
    const row = cur * nodeCount;
    for (let nxt = 0; nxt < nodeCount; nxt++) {
      if (adj[row + nxt] !== 0 && --indeg[nxt] === 0) queue[tail++] = nxt;
    }
  }
  return visited < nodeCount;
}

function validateTextFallback(
  bytes: Uint8Array,
  maxBytes: number,
  flags: number,
): BloodTextValidationResult {
  const n = bytes.byteLength;
  let mask = 0;
  if (maxBytes > 0 && n > maxBytes) mask |= 1;
  const rejectCtrl = (flags & 1) !== 0;
  const rejectEmpty = (flags & 2) !== 0;
  const checkDelim = (flags & 4) !== 0;

  let hasNonWs = false;
  let brace = 0;
  let bracket = 0;
  let inStr = false;
  let escaped = false;
  let utf8Cont = 0;

  for (let i = 0; i < n; i++) {
    const b = bytes[i];
    if (utf8Cont > 0) {
      if ((b & 192) !== 128) {
        mask |= 8;
        utf8Cont = 0;
      } else {
        utf8Cont--;
      }
    } else if (b >= 128) {
      if ((b & 224) === 192) utf8Cont = 1;
      else if ((b & 240) === 224) utf8Cont = 2;
      else if ((b & 248) === 240) utf8Cont = 3;
      else mask |= 8;
    }
    if (rejectCtrl && (b === 127 || (b < 32 && b !== 9 && b !== 10 && b !== 13))) mask |= 4;
    if (b !== 32 && b !== 9 && b !== 10 && b !== 13) hasNonWs = true;
    if (checkDelim) {
      if (inStr) {
        if (escaped) escaped = false;
        else if (b === 92) escaped = true;
        else if (b === 34) inStr = false;
      } else if (b === 34) inStr = true;
      else if (b === 123) brace++;
      else if (b === 125) {
        brace--;
        if (brace < 0) mask |= 16;
      } else if (b === 91) bracket++;
      else if (b === 93) {
        bracket--;
        if (bracket < 0) mask |= 16;
      }
    }
  }
  if (utf8Cont > 0) mask |= 8;
  if (rejectEmpty && !hasNonWs) mask |= 2;
  if (checkDelim && (inStr || brace !== 0 || bracket !== 0)) mask |= 16;
  return {
    ok: mask === 0,
    mask,
    tooLarge: (mask & 1) !== 0,
    empty: (mask & 2) !== 0,
    hasControlChars: (mask & 4) !== 0,
    invalidUtf8: (mask & 8) !== 0,
    unbalancedDelimiters: (mask & 16) !== 0,
    engine: "typescript-fallback",
  };
}

function redactScanFallback(text: string): number {
  const lower = text.toLowerCase();
  let mask = 0;
  if (lower.includes("bearer ")) mask |= 1;
  if (lower.includes("eyj")) mask |= 2;
  if (
    lower.includes("sk-") ||
    lower.includes("tvly-") ||
    lower.includes("sb_secret_") ||
    lower.includes("sb_publishable_")
  ) {
    mask |= 4;
  }
  if (
    lower.includes("token=") ||
    lower.includes("key=") ||
    lower.includes("secret=") ||
    lower.includes("code=")
  ) {
    mask |= 8;
  }
  return mask;
}

function classifyErrorFallback(text: string): BloodTaskErrorCode {
  const lower = text.toLowerCase();
  if (lower.includes("duplicate")) return "duplicate_attempt";
  if (
    lower.includes("let mut") ||
    lower.includes("[load] rejected") ||
    lower.includes("no `use`") ||
    lower.includes("assertion_failed")
  ) return "blood_diagnostic";
  if (lower.includes("unbalanced") || lower.includes("delimiter") || lower.includes("syntax")) {
    return "syntax_delimiter_error";
  }
  if (lower.includes("circular") || lower.includes("cycle")) return "dependency_cycle";
  if (lower.includes("timed out") || lower.includes("timeout")) return "runtime_timeout";
  if (lower.includes("blocked_specifier") || lower.includes("not found") || lower.includes("module")) {
    return "module_resolution_error";
  }
  if (lower.includes("concurrent") || lower.includes("unsaved") || lower.includes("revision")) {
    return "conflict_stale";
  }
  if (lower.includes("did not match") || lower.includes("multiple locations") || lower.includes("hunk")) {
    return "patch_mismatch";
  }
  if (
    lower.includes("econnreset") ||
    lower.includes("rate limit") ||
    lower.includes("fetch failed") ||
    lower.includes("503") ||
    lower.includes("502") ||
    lower.includes("429")
  ) return "network_transient";
  return "unknown_error";
}

// ---------------------------------------------------------------------------
// Public guarded API (Blood WASM with automatic TypeScript fallback)
// ---------------------------------------------------------------------------

export function getBloodRuntimeStatus(): BloodRuntimeStatus {
  const flagEnabled = readFlagEnabled();
  const active = flagEnabled && getActiveExports() !== null;
  return {
    enabled: flagEnabled,
    engine: active ? "blood-wasm" : "typescript-fallback",
    abiVersion: active ? BLOOD_CORE_ABI_VERSION : null,
    expectedAbiVersion: BLOOD_CORE_ABI_VERSION,
    wasmBytes: cachedWasmBytes,
    initMs: cachedInitMs,
    circuitOpen,
    fallbackReason: active
      ? null
      : fallbackReason ?? (flagEnabled ? "wasm_module_not_loaded" : "feature_flag_disabled"),
    calls: totalCalls,
    fallbacks: totalFallbacks,
    lastError,
  };
}

export function bloodPages(rows: number): number {
  totalCalls++;
  const r = Math.max(0, Math.floor(rows)) >>> 0;
  const e = getActiveExports();
  if (e) {
    try {
      return e.orivelo_pages(r) >>> 0;
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return pagesFallback(r);
}

export function bloodFnv1a32(input: string | Uint8Array): number {
  totalCalls++;
  const e = getActiveExports();
  if (e && (typeof input === "string" ? input.length * 3 <= WASM_SCRATCH_CAPACITY : input.byteLength <= BLOOD_MAX_INPUT_BYTES)) {
    try {
      return withWasmInput(e, input, (p, l) => e.orivelo_fnv1a32(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  if (e && !circuitOpen && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      return withWasmBytes(e, bytes, (p, l) => e.orivelo_fnv1a32(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return fnv1a32BytesFallback(bytes);
}

export function bloodCountLines(input: string | Uint8Array): number {
  totalCalls++;
  const e = getActiveExports();
  if (e && (typeof input === "string" ? input.length * 3 <= WASM_SCRATCH_CAPACITY : input.byteLength <= BLOOD_MAX_INPUT_BYTES)) {
    try {
      return withWasmInput(e, input, (p, l) => e.orivelo_count_lines(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  if (e && !circuitOpen && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      return withWasmBytes(e, bytes, (p, l) => e.orivelo_count_lines(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return countLinesBytesFallback(bytes);
}

export function bloodLineAt(input: string | Uint8Array, offset: number): number {
  totalCalls++;
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const off = Math.min(Math.max(0, Math.floor(offset)), bytes.byteLength) >>> 0;
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      return withWasmBytes(e, bytes, (p, l) => e.orivelo_line_at(p, l, off) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return lineAtBytesFallback(bytes, off);
}

export function bloodAnalyzeTokenStats(input: string | Uint8Array): BloodCodeStats {
  totalCalls++;
  const e = getActiveExports();
  if (e && (typeof input === "string" ? input.length * 3 <= WASM_SCRATCH_CAPACITY : input.byteLength <= BLOOD_MAX_INPUT_BYTES)) {
    try {
      const outPtr = ensureStatsOutPtr(e);
      const ok = withWasmInput(
        e,
        input,
        (p, l) => e.orivelo_token_stats(p, l, outPtr, 8) >>> 0,
      );
      if (ok !== 1) throw new Error("orivelo_token_stats returned error code 0");
      const view = new Int32Array(e.memory.buffer, outPtr, 8);
      return {
        lines: view[0] >>> 0,
        nonWsBytes: view[1] >>> 0,
        braceBalance: view[2],
        parenBalance: view[3],
        bracketBalance: view[4],
        quoteCount: view[5] >>> 0,
        commentLines: view[6] >>> 0,
        maxBraceDepth: view[7] >>> 0,
        engine: "blood-wasm" as BloodRuntimeEngine,
      };
    } catch (err) {
      tripCircuit(err);
    }
  }
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  if (e && !circuitOpen && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      const outPtr = ensureStatsOutPtr(e);
      const ok = withWasmBytes(
        e,
        bytes,
        (p, l) => e.orivelo_token_stats(p, l, outPtr, 8) >>> 0,
      );
      if (ok !== 1) throw new Error("orivelo_token_stats returned error code 0");
      const view = new Int32Array(e.memory.buffer, outPtr, 8);
      return {
        lines: view[0] >>> 0,
        nonWsBytes: view[1] >>> 0,
        braceBalance: view[2],
        parenBalance: view[3],
        bracketBalance: view[4],
        quoteCount: view[5] >>> 0,
        commentLines: view[6] >>> 0,
        maxBraceDepth: view[7] >>> 0,
        engine: "blood-wasm" as BloodRuntimeEngine,
      };
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return tokenStatsBytesFallback(bytes);
}

export function bloodHasDependencyCycle(
  adj: Uint8Array,
  nodeCount: number,
): { hasCycle: boolean; engine: BloodRuntimeEngine } {
  totalCalls++;
  if (nodeCount === 0) return { hasCycle: false, engine: getBloodRuntimeStatus().engine };
  if (nodeCount < 0 || nodeCount > BLOOD_MAX_GRAPH_NODES) {
    throw new Error(`Graph node count ${nodeCount} exceeds limit ${BLOOD_MAX_GRAPH_NODES}`);
  }
  if (adj.byteLength < nodeCount * nodeCount) {
    throw new Error("Adjacency matrix too short for nodeCount");
  }
  const e = getActiveExports();
  if (e) {
    try {
      const scratchBytes = nodeCount * 2 * 4;
      const scratchPtr = e.blood_alloc(scratchBytes, 4) >>> 0;
      if (scratchPtr === 0) throw new Error("blood_alloc failed for cycle scratch");
      assertSliceBounds(e.memory, scratchPtr, scratchBytes);
      try {
        const rc = withWasmBytes(
          e,
          adj,
          (p, l) => e.orivelo_cycle_check(p, l, nodeCount >>> 0, scratchPtr, nodeCount * 2) >>> 0,
        );
        if (rc === 2) throw new Error("orivelo_cycle_check rejected arguments");
        return { hasCycle: rc === 1, engine: "blood-wasm" };
      } finally {
        e.blood_free(scratchPtr, scratchBytes);
      }
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return { hasCycle: cycleCheckFallback(adj, nodeCount), engine: "typescript-fallback" };
}

export function bloodEstimateTokens(input: string | Uint8Array): number {
  totalCalls++;
  const e = getActiveExports();
  if (e && (typeof input === "string" ? input.length * 3 <= WASM_SCRATCH_CAPACITY : input.byteLength <= BLOOD_MAX_INPUT_BYTES)) {
    try {
      return withWasmInput(e, input, (p, l) => e.orivelo_estimate_tokens(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  if (e && !circuitOpen && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      return withWasmBytes(e, bytes, (p, l) => e.orivelo_estimate_tokens(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return Math.ceil(bytes.byteLength / 4);
}

export function bloodValidateText(
  input: string | Uint8Array,
  maxBytes: number,
  options?: {
    rejectControlChars?: boolean;
    rejectEmpty?: boolean;
    checkDelimiters?: boolean;
  },
): BloodTextValidationResult {
  totalCalls++;
  const flags =
    (options?.rejectControlChars ? 1 : 0) |
    (options?.rejectEmpty ? 2 : 0) |
    (options?.checkDelimiters ? 4 : 0);
  const e = getActiveExports();
  if (e && (typeof input === "string" ? input.length * 3 <= WASM_SCRATCH_CAPACITY : input.byteLength <= BLOOD_MAX_INPUT_BYTES)) {
    try {
      const mask = withWasmInput(
        e,
        input,
        (p, l) => e.orivelo_validate_text(p, l, maxBytes >>> 0, flags >>> 0) >>> 0,
      );
      return {
        ok: mask === 0,
        mask,
        tooLarge: (mask & 1) !== 0,
        empty: (mask & 2) !== 0,
        hasControlChars: (mask & 4) !== 0,
        invalidUtf8: (mask & 8) !== 0,
        unbalancedDelimiters: (mask & 16) !== 0,
        engine: "blood-wasm",
      };
    } catch (err) {
      tripCircuit(err);
    }
  }
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  if (e && !circuitOpen && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      const mask = withWasmBytes(
        e,
        bytes,
        (p, l) => e.orivelo_validate_text(p, l, maxBytes >>> 0, flags >>> 0) >>> 0,
      );
      return {
        ok: mask === 0,
        mask,
        tooLarge: (mask & 1) !== 0,
        empty: (mask & 2) !== 0,
        hasControlChars: (mask & 4) !== 0,
        invalidUtf8: (mask & 8) !== 0,
        unbalancedDelimiters: (mask & 16) !== 0,
        engine: "blood-wasm",
      };
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return validateTextFallback(bytes, maxBytes, flags);
}

export function bloodPromptScore(
  text: string,
  terms: ReadonlyArray<string>,
): number {
  totalCalls++;
  if (!text || terms.length === 0) return 0;
  const data = TEXT_ENCODER.encode(text);
  const kwBytes = TEXT_ENCODER.encode(terms.join("\n"));
  const e = getActiveExports();
  if (e && data.byteLength <= BLOOD_MAX_INPUT_BYTES && kwBytes.byteLength <= 65_536) {
    try {
      const kwPtr = e.blood_alloc(kwBytes.byteLength, 1) >>> 0;
      if (kwPtr === 0) throw new Error("blood_alloc failed for keywords");
      assertSliceBounds(e.memory, kwPtr, kwBytes.byteLength);
      try {
        new Uint8Array(e.memory.buffer, kwPtr, kwBytes.byteLength).set(kwBytes);
        return withWasmBytes(
          e,
          data,
          (p, l) => e.orivelo_prompt_score(p, l, kwPtr, kwBytes.byteLength) >>> 0,
        );
      } finally {
        e.blood_free(kwPtr, kwBytes.byteLength);
      }
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  const lower = text.toLowerCase();
  let score = 0;
  for (const t of terms) if (t && lower.includes(t.toLowerCase())) score++;
  return score;
}

export function bloodRedactScan(text: string): number {
  totalCalls++;
  if (text.length < 3) return 0;
  const bytes = TEXT_ENCODER.encode(text);
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      return withWasmBytes(e, bytes, (p, l) => e.orivelo_redact_scan(p, l) >>> 0);
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return redactScanFallback(text);
}

export function bloodClassifyTaskError(message: string): BloodTaskErrorCode {
  totalCalls++;
  if (!message) return "unknown_error";
  const bytes = TEXT_ENCODER.encode(message);
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      const code = withWasmBytes(
        e,
        bytes,
        (p, l) => e.orivelo_classify_task_error(p, l) >>> 0,
      );
      return ERROR_CODE_MAP[code] ?? "unknown_error";
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  return classifyErrorFallback(message);
}

export function bloodBudgetPack(
  costs: ReadonlyArray<number>,
  budget: number,
  maxItems = 0,
): number {
  totalCalls++;
  const n = costs.length;
  if (n === 0) return 0;
  const e = getActiveExports();
  if (e && n <= 16_384) {
    try {
      const byteLen = n * 4;
      const ptr = e.blood_alloc(byteLen, 4) >>> 0;
      if (ptr === 0) throw new Error("blood_alloc failed for budget costs");
      assertSliceBounds(e.memory, ptr, byteLen);
      try {
        const view = new Uint32Array(e.memory.buffer, ptr, n);
        for (let i = 0; i < n; i++) view[i] = Math.max(0, Math.floor(costs[i]!)) >>> 0;
        return e.orivelo_budget_pack(ptr, n, Math.max(0, Math.floor(budget)) >>> 0, Math.max(0, Math.floor(maxItems)) >>> 0) >>> 0;
      } finally {
        e.blood_free(ptr, byteLen);
      }
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  const limit = maxItems > 0 ? Math.min(maxItems, n) : n;
  let used = 0;
  let kept = 0;
  while (kept < limit) {
    const c = Math.max(0, Math.floor(costs[n - 1 - kept]!));
    if (kept > 0 && used + c > budget) break;
    used += c;
    kept++;
  }
  return kept;
}

export function bloodVerifyCheckpoint(params: {
  expectedChecksumHex: string;
  actualChecksumHex: string;
  attempt: number;
  maxAttempts: number;
  hasMutations: boolean;
  completedSteps: number;
  leaseExpired: boolean;
}): BloodRecoveryDecisionCode {
  totalCalls++;
  const exp = Number.parseInt(params.expectedChecksumHex, 16) >>> 0;
  const act = Number.parseInt(params.actualChecksumHex, 16) >>> 0;
  const e = getActiveExports();
  if (e) {
    try {
      const code = e.orivelo_checkpoint_verify(
        exp,
        act,
        Math.max(0, params.attempt) >>> 0,
        Math.max(1, params.maxAttempts) >>> 0,
        params.hasMutations ? 1 : 0,
        Math.max(0, params.completedSteps) >>> 0,
        params.leaseExpired ? 1 : 0,
      ) >>> 0;
      return RECOVERY_CODE_MAP[code] ?? "quarantine_corrupt";
    } catch (err) {
      tripCircuit(err);
    }
  }
  totalFallbacks++;
  if (!params.leaseExpired) return "skip";
  if (exp !== act) return "quarantine_corrupt";
  if (params.attempt >= params.maxAttempts) return "quarantine_exhausted";
  if (params.hasMutations && params.completedSteps > 0) return "rollback_partial";
  if (params.completedSteps > 0) return "resume_from_checkpoint";
  return "resume_clean";
}
