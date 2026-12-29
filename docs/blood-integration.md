# Orivelo AI — Blood Programming Language Integration

**Status:** Integrated & Verified (Pre-alpha `v0.0.26`, feature-flagged with automatic TypeScript fallback)  
**Pinned Compiler:** `anomalyco/blood` `v0.0.26` (`5e39bf1df33b6f948a10ad29dc8060682bf0233d`)  
**Artifact:** `src/lib/blood/orivelo-core.wasm` (`6,402 B`, SHA-256 `78988f4b09274eb94f5fe1cd5cacbbbe1d82befbe472dff7345f35e4e23ff347`, 0 host imports, ABI `10001`)

---

## 1. Architecture Overview

Orivelo treats **Blood** as a first-class, isolated systems language alongside TypeScript:

1. **Pinned Freestanding WASM Kernel (`blood/orivelo_core/`)**
   - Zero capabilities (`caps: []`, `test_caps: []`), zero host imports, zero `std.Unsafe`, zero unaudited Blood crypto/TLS.
   - Exports:
     - `orivelo_core_version()` — ABI guard (`10001`)
     - `orivelo_pages(rows)` — overflow-safe ceiling pagination
     - `orivelo_fnv1a32(data)` — non-cryptographic FNV-1a 32-bit digest matching CodeGraph `quickHash` (`@overflow(wrap)`)
     - `orivelo_count_lines(data)` — fast newline counter for CodeGraph
     - `orivelo_line_at(data, offset)` — 1-based byte-offset line lookup
     - `orivelo_token_stats(data, out)` — single-pass delimiter balance (`{}`/`()`/`[]`), quotes, comment lines, and max brace depth analyzer
     - `orivelo_cycle_check(adj, node_count, scratch)` — iterative zero-allocation Kahn's topological dependency cycle detector (bounded to `MAX_GRAPH_NODES = 512`)
   - Compiled artifact (`src/lib/blood/orivelo-core.wasm`) and metadata (`src/lib/blood/orivelo-core.meta.json`) are checked in and verified on every CI run via `node scripts/build-blood.mjs --verify-only`.

2. **Fixed Native Benchmark (`blood/orivelo_bench_native/`)**
   - Resolved the earlier evaluation blocker by configuring `entry: "main.main"` in `package.blood`.
   - Builds (`0.99s` wall, `107,936 B` ELF) and runs all 4 workloads natively (`13.90 ms` median wall time, `1,988 KB` peak RSS).

3. **Secure Typed Runtime Bridge (`src/lib/blood/runtime.ts`)**
   - Cloudflare Workers loads `orivelo-core.wasm` statically via `cloudflare/worker.mjs` (`import bloodCoreWasm from "../src/lib/blood/orivelo-core.wasm"`), avoiding runtime WebAssembly codegen restrictions.
   - Strict safeguards: zero-import check, required export check, ABI version match, FNV-1a/pagination self-test on load, `2 MiB` input cap, `512`-node graph cap, linear-memory bounds assertions, and guaranteed `blood_free` in `finally`.
   - **Feature flag & instant rollback:** Set `ORIVELO_BLOOD_WASM=0` (or `false`) to immediately switch back to bit-identical TypeScript fallbacks with zero rebuild or data migration. Any runtime trap opens the circuit breaker and falls back cleanly.

4. **Model-Agnostic Intelligence & Editor Support**
   - `src/lib/blood/knowledge.ts`: Compact, verified Blood `v0.0.26` language rules, `std` inventory, CLI commands, and WASM FFI idioms. Automatically injected into `buildOriveloSystemPrompt` (`src/lib/system-context.ts`) **only** when a prompt or connected editor file involves Blood (zero token bloat for non-Blood conversations). Works identically across Assistant and Agent modes regardless of model provider.
   - `src/lib/blood/diagnostics.ts`: Parses real Blood compiler errors (`[load] rejected ...`, `--> file:line:col`) with actionable fixes (`let mut` → `let`, no `use`, `copy struct`, `region`, `std.os.print`/`exit`) and runs static + Blood WASM `token_stats` preflight checks.
   - `src/lib/editor/types.ts`, `src/lib/editor/paths.ts`, `src/lib/code-highlight.ts`: First-class `.blood` language detection, display label (`Blood`), and keyword highlighting.
   - `src/lib/editor/codegraph.ts`: Wires `quickHash`, `lineCount`, `lineNumberAt`, and cycle pre-screening to Blood WASM (with TS fallback), adds `parseBlood()`, and surfaces `blood_diagnostic` issues for `.blood` files.
   - `src/app/api/health/route.ts`: Adds privacy-safe `checks.bloodRuntime` (`"wasm" | "fallback" | "disabled"`).

5. **Intentionally Excluded Components**
   - **Blood Browser (`v0.1.12`)** is **NOT** integrated: it is a 27.6 MB native Linux x86_64 glibc ELF binary, incompatible with Cloudflare Workers and unaudited for untrusted web navigation. Orivelo preserves `@cloudflare/puppeteer` + `src/server/browser-security.ts`.
   - **Blood crypto/TLS** (`std.crypto`, BLAKE3, `pkg/tls`) are **NOT** used (upstream marks them unaudited).

---

## 2. Measured Performance (Before vs After Integration)

Measured in GitHub Actions `ubuntu-24.04` (Node.js `v22.23.5`, V8 `12.4.254.21-node.57`, run `52579271252`):

| Workload | TypeScript Baseline (median) | Blood WASM (median) | Result |
| --- | --- | --- | --- |
| `count_lines_256k` (256 KiB source) | `0.279 ms` | `0.068 ms` (w/ copy) / `0.066 ms` (no-copy) | **4.10×–4.23× faster** |
| `cycle_check_64n` (64-node dep graph) | `0.082 ms` | `0.008 ms` (no-copy) | **10.25× faster** |
| `fnv1a32_256k` (256 KiB source) | `0.263 ms` | `0.270 ms` (w/ copy) / `0.259 ms` (no-copy) | **~1.00× parity** (copy offsets loop) |
| `token_stats_256k` (256 KiB source) | — | `0.439 ms` (no-copy) | Single-pass structural analysis |
| `orivelo_bench_native` (all 4 workloads) | `37.35 ms` JS total (`2.49 + 9.34 + 25.52`) | **`13.90 ms`** (incl. process spawn) | **2.69× faster**, `1,988 KB` peak RSS |

**Artifact & build overhead:**
- `orivelo-core.wasm`: `6,402 B` (zero imports, `0.36 ms` compile, `0.12 ms` instantiate; verified live in `workerd 2026-12-16` with `{"ok":true,"ver":10001,"h":1182584191,"lines":1,"pages26":2}`)
- Cold WASM compile (first sysroot): `7.96s` (`1,246,344 KB` RSS); warm rebuild: `0.00s` (`24,636 KB` RSS)

---

## 3. Reproducible Build & CI Verification

- **Verify artifact integrity (no Blood compiler needed):**
  ```sh
  node scripts/build-blood.mjs --verify-only
  ```
- **Rebuild from pinned Blood `v0.0.26` source (Linux x86_64):**
  ```sh
  BLOOD_BIN=/path/to/blood node scripts/build-blood.mjs --build
  ```
- **GitHub Actions:**
  - `.github/workflows/blood-evaluation.yml` compiles `blood/orivelo_core`, runs `blood test`/`check`/`lint`, builds & executes `blood/orivelo_bench_native`, runs Node.js parity/benchmarks, and verifies inside local Cloudflare `workerd`.
  - `.github/workflows/ci.yml` runs `node scripts/build-blood.mjs --verify-only`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, `opennextjs-cloudflare build`, and `wrangler deploy --dry-run`.

---

## 4. Rollback & Remaining Limitations

- **Instant rollback:** Set `ORIVELO_BLOOD_WASM=0` in Cloudflare Workers env vars (or `.env`) to disable Blood WASM immediately without redeploying code.
- **Limitations:**
  - Blood remains **pre-alpha (`0.0.26`)** with no backwards-compatibility guarantee before 1.0.
  - `fnv1a32` with per-call UTF-8 encode + copy is at parity with V8 (`0.270 ms` vs `0.263 ms`); the biggest real wins are `count_lines` (**4.1×**) and `cycle_check` (**10.25×**).
  - Prebuilt Blood compiler binaries are x86_64/arm64 Linux & macOS only; Android/Termux environments use the checked-in, SHA-256-verified `.wasm` artifact and pure TypeScript fallback.
  - `blood/orivelo_core` runs synchronously in-process and does not add a general-purpose user Blood sandbox/execution environment.
