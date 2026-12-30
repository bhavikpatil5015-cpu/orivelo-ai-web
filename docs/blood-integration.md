# Orivelo AI — Blood Programming Language Integration (ABI 10002)

**Status:** Live in Production on Cloudflare Workers (Pre-alpha Blood `v0.0.26`, feature-flagged with automatic TypeScript fallback)  
**Pinned Compiler:** `anomalyco/blood` `v0.0.26` (`5e39bf1df33b6f948a10ad29dc8060682bf0233d`)  
**Artifact:** `src/lib/blood/orivelo-core.wasm` (`28,129 B`, SHA-256 `b7c8b6f05fa365a10c27d3f8fa8a573f95b6f13b0ce97dbde24be62e5eeaa688`, **0 host imports**, **19 exports**, ABI `10002`)

---

## 1. Blood WASM vs TypeScript Host Responsibility Matrix

| Backend Domain | Executes in Blood WASM (`orivelo-core.wasm`) | Stays in TypeScript Host Bridge |
| --- | --- | --- |
| **Request processing & validation** | `orivelo_validate_text` (UTF-8, size, control chars, empty, balanced `{}`/`[]`) in `src/app/api/run/route.ts` | HTTP parsing, Zod schema decoding, CSRF/origin checks |
| **Assistant & Agent processing** | `orivelo_prompt_score`, `orivelo_validate_text`, `orivelo_fnv1a32` | Model inference (`env.AI`), SSE streaming, tool-call I/O |
| **Context & conversation processing** | `orivelo_estimate_tokens`, `orivelo_budget_pack`, `orivelo_prompt_score` in `src/lib/conversation-budget.ts` & `src/server/intelligence.ts` | Multilingual anchor extraction, Supabase turn fetching |
| **Code analysis & multi-file patches** | `orivelo_fnv1a32`, `orivelo_count_lines`, `orivelo_line_at`, `orivelo_token_stats`, `orivelo_cycle_check` in `codegraph.ts` & `patch-engine.ts` | Diff/hunk rewriting, IndexedDB/Supabase persistence |
| **Dependency & module resolution** | `orivelo_cycle_check` in `src/lib/editor/module-runtime.ts` & `codegraph.ts` | Relative path lookup & JS AST/comment stripping |
| **Interrupted task recovery** | `orivelo_fnv1a32`, `orivelo_checkpoint_verify` state machine in `src/lib/editor/task-recovery.ts` | Storage adapter (`TaskRecoveryStore`), timers/leases |
| **Regression testing & result analysis** | `orivelo_fnv1a32`, `orivelo_token_stats`, `orivelo_cycle_check` in `src/lib/editor/regression-runner.ts` | Sandboxed Web Worker / VM execution |
| **Failed fix analysis & rollback** | `orivelo_classify_task_error`, `orivelo_token_stats`, `orivelo_fnv1a32` in `src/lib/editor/fix-recovery.ts` | Reverse-order file restoration & retry orchestration |
| **Error processing & redaction** | `orivelo_redact_scan` fast-path pre-screen & `orivelo_classify_task_error` in `src/server/diagnostics.ts` | Targeted regex value redaction, console log emission |
| **Auth, DB, Networking, Browser** | — | Supabase Auth/RLS, `fetch`, `@cloudflare/puppeteer` + SSRF layer |

---

## 2. Measured Performance (ABI 10002, Run `52585998856`)

| Workload (`ubuntu-24.04`, Node.js `v22.23.5`) | TypeScript Baseline (median) | Blood WASM (median) | Notes |
| --- | --- | --- | --- |
| `count_lines_256k` (256 KiB source) | `0.525 ms` | `0.190 ms` (w/ copy) / `0.178 ms` (no-copy) | **2.76×–2.95× faster** |
| `cycle_check_64n` (64-node graph) | `0.074 ms` | `0.009 ms` (no-copy) | **8.22× faster** |
| `fnv1a32_256k` (256 KiB source) | `0.325 ms` | `0.337 ms` (w/ copy) / `0.325 ms` (no-copy) | **~1.00× parity** |
| `token_stats_256k` (256 KiB source) | — | `0.910 ms` (no-copy) | Single-pass structural analysis |
| `validate_text_256k` (256 KiB) | — | `0.551 ms` (w/ copy) | UTF-8 + size + control chars + empty |
| `prompt_score_256k` (5 terms, 256 KiB) | — | `0.692 ms` (w/ copy) | Case-insensitive ASCII multi-term score |
| `redact_scan_256k` (256 KiB) | — | `3.333 ms` (w/ copy) | 10-pass scan; fast on <2 KiB logs (candidate for future single-pass DFA) |
| `orivelo_bench_native` (all 4 workloads) | — | `23.09 ms` (`1,924 KB` RSS) | `107,936 B` stripped ELF (`entry: "main.main"`) |

---

## 3. Safeguards, Telemetry & Instant Rollback

- **Confidential Telemetry (`/api/admin`):** Detailed runtime & execution engine telemetry (`engine`, `abiVersion`, `enabled`, `circuitOpen`, `calls`, `fallbacks`, `execution`) is strictly gated behind authorized administrator `GET /api/admin`. Public unauthenticated `/api/health` exposes zero internal Blood architecture or runtime identifiers.
- **Static Cloudflare Workers Binding:** `cloudflare/worker.mjs` statically imports `../src/lib/blood/orivelo-core.wasm` (zero runtime WASM codegen).
- **Instant Kill-Switch Rollback:** Set `ORIVELO_BLOOD_WASM=0` in Cloudflare Workers env vars to immediately switch all 14 functions back to bit-identical TypeScript fallbacks with zero redeploy or data migration.
- **Circuit Breaker & Bounds:** Enforces 0 host imports, ABI `10002` match, startup self-tests, `2 MiB` input cap, `512`-node graph cap, linear-memory bounds assertions, and guaranteed `blood_free` cleanup.
- **Exclusions:** Native `blood-browser` (`v0.1.12`) and Blood unaudited crypto/TLS (`std.crypto`, BLAKE3, `pkg/tls`) remain strictly excluded.

---

## 4. Reproducible Build & Verification

- Verify checked-in artifact integrity: `node scripts/build-blood.mjs --verify-only`
- Rebuild from pinned Blood `v0.0.26` (Linux x86_64): `BLOOD_BIN=/path/to/blood node scripts/build-blood.mjs --build`
