/**
 * Orivelo AI — Secure Blood v0.0.26 WebAssembly Runtime Bridge
 *
 * Designed for Cloudflare Workers + Node.js:
 * - Zero dynamic WebAssembly codegen: accepts pre-compiled `WebAssembly.Module`
 *   registered by `cloudflare/worker.mjs` on `globalThis.__ORIVELO_BLOOD_WASM_MODULE__`.
 * - Enforces zero host imports, ABI version match, hard input size limits,
 *   linear-memory bounds checks, and guaranteed `blood_free` cleanup.
 * - Feature flag & instant rollback: set `ORIVELO_BLOOD_WASM=0` (or `false`) to
 *   force exact bit-identical TypeScript fallback with zero rebuild or data migration.
 * - Automatic circuit breaker trips to TS fallback on any trap or validation error.
 */

import {
  BLOOD_CORE_ABI_VERSION,
  BLOOD_MAX_GRAPH_NODES,
  BLOOD_MAX_INPUT_BYTES,
  type BloodCodeStats,
  type BloodCoreExports,
  type BloodRuntimeEngine,
  type BloodRuntimeStatus,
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
];

let cachedExports: BloodCoreExports | null = null;
let cachedWasmBytes: number | null = null;
let cachedInitMs: number | null = null;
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

/**
 * Registers a pre-compiled `WebAssembly.Module` (e.g. from static ES import in `cloudflare/worker.mjs`
 * or `new WebAssembly.Module(bytes)` in Node.js tests/tools).
 * Validates zero host imports, required exports, and ABI version before activating.
 */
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
    // Lightweight self-check ensuring runtime arithmetic and memory bounds match contract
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
    } finally {
      exports.blood_free(ptr, probe.byteLength);
    }

    cachedExports = exports;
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

/**
 * Forces fallback to pure TypeScript (rollback / kill-switch / circuit breaker).
 */
export function disableBloodWasm(reason = "manual_rollback"): void {
  cachedExports = null;
  circuitOpen = true;
  fallbackReason = reason;
}

/**
 * Resets circuit breaker and clears cached module (primarily for tests).
 */
export function resetBloodRuntime(): void {
  cachedExports = null;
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

// ---------------------------------------------------------------------------
// Exact bit-identical TypeScript fallback implementations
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
  for (let i = 0; i < bytes.byteLength; i++) {
    if (bytes[i] === 10) lines++;
  }
  return lines;
}

export function lineAtBytesFallback(bytes: Uint8Array, offset: number): number {
  const limit = Math.min(Math.max(0, Math.floor(offset)), bytes.byteLength);
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (bytes[i] === 10) line++;
  }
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
      if (escaped) {
        escaped = false;
      } else if (b === 92) {
        escaped = true;
      } else if (b === inStr) {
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
    } else if (b === 125) {
      brace--;
    } else if (b === 40) {
      paren++;
    } else if (b === 41) {
      paren--;
    } else if (b === 91) {
      bracket++;
    } else if (b === 93) {
      bracket--;
    }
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
    for (let v = 0; v < nodeCount; v++) {
      if (adj[row + v] !== 0) indeg[v]++;
    }
  }
  const queue = new Uint32Array(nodeCount);
  let head = 0;
  let tail = 0;
  for (let i = 0; i < nodeCount; i++) {
    if (indeg[i] === 0) queue[tail++] = i;
  }
  let visited = 0;
  while (head < tail) {
    const cur = queue[head++];
    visited++;
    const row = cur * nodeCount;
    for (let nxt = 0; nxt < nodeCount; nxt++) {
      if (adj[row + nxt] !== 0) {
        indeg[nxt]--;
        if (indeg[nxt] === 0) queue[tail++] = nxt;
      }
    }
  }
  return visited < nodeCount;
}

// ---------------------------------------------------------------------------
// Public guarded API (Blood WASM with automatic TypeScript fallback)
// ---------------------------------------------------------------------------

export function getBloodRuntimeStatus(): BloodRuntimeStatus {
  const flagEnabled = readFlagEnabled();
  const active = flagEnabled && !circuitOpen && cachedExports !== null;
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
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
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
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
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
  const bytes = typeof input === "string" ? TEXT_ENCODER.encode(input) : input;
  const e = getActiveExports();
  if (e && bytes.byteLength <= BLOOD_MAX_INPUT_BYTES) {
    try {
      const outPtr = e.blood_alloc(8 * 4, 4) >>> 0;
      if (outPtr === 0) throw new Error("blood_alloc failed for stats output");
      assertSliceBounds(e.memory, outPtr, 32);
      try {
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
      } finally {
        e.blood_free(outPtr, 32);
      }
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
