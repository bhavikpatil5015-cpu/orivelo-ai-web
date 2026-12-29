# Orivelo AI — Blood v0.0.26 & Blood Browser v0.1.12 Evaluation Report

**Date:** 2026-12-29  
**Branch:** `experiment/blood-evaluation` (never merged to `main`, no production deployment)  
**Evaluation Status:** Completed with verified GitHub Actions evidence  
**Recommendation:** **Defer adoption for Orivelo production**; optionally revisit **selective, isolated pure-WASM offload** and **AI agent-skill reference ideas** after Blood exits pre-alpha and Blood Browser receives an independent security audit.

---

## 1. Scope & Safety Controls

- **Isolated environment:** All builds, tests, benchmarks, and binary executions ran in ephemeral GitHub Actions `ubuntu-24.04` runners (`$RUNNER_TEMP`), with `permissions: contents: read`, `BLOOD_BROWSER_NO_UPDATE_NOTIFIER=1`, synthetic HTML/data only, and zero production credentials or deployments.
- **No modifications to Orivelo production:** Orivelo's `main` branch, authentication, Supabase database, model-agnostic intelligence layer, Assistant/Agent modes, and Cloudflare Workers configuration (`wrangler.jsonc`) were preserved untouched.
- **Local repo safety:** Existing uncommitted local changes on `main` were left untouched by running all evaluation branch updates in an isolated Git worktree.

---

## 2. Pinned Upstream Identities & Workflow Status

### Pinned Repositories & Release Artifacts

| Component | Version | Pinned Commit / SHA-256 | Integrity Check |
| --- | --- | --- | --- |
| `anomalyco/blood` | `v0.0.26` | Commit `5e39bf1df33b6f948a10ad29dc8060682bf0233d` | `git fsck --no-dangling` passed |
| `blood-0.0.26-linux-x86_64.tar.gz` | `v0.0.26` | `48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6` | `sha256sum -c` passed |
| `skills/blood/SKILL.md` (source) | `v0.0.26` | `60e02e110c024d3dc91d64c82056d957eefbf4d9949efaff9ebc2969b7471402` | **Mismatch** vs shipped `share/skill/SKILL.md` |
| `context-dot-dev/blood-browser` | `v0.1.12` | Commit `a14972a33970b607dfe22ae0657918fe6bc9c643` | `git fsck --no-dangling` passed |
| `blood-browser-linux-x64.gz` | `v0.1.12` | `8671c280575f8b568869f02c2dc51c84338bcbe4a8cd6ff359641ea9d3a6fd2c` | `sha256sum -c` passed (pinned + upstream `SHA256SUMS`) |
| `browser-source/workspace.blood` | `v0.1.12` | `25b04052ddeafc54268caa13a993030741622414955d6b764886d3c7d39cf33e` | Declares `toolchain: "0.0.21"` (vs evaluated `0.0.26`) |

**Source tree counts (`anomalyco/blood` v0.0.26):** `compiler/`: 2,389 files · `std/`: 677 files (674 `.blood` files) · `skills/blood/`: 21 files.  
**Runner toolchain:** `Ubuntu clang 18.1.3`, `glibc 2.39`, standalone `wasm-ld` absent (Blood bundles/handles WASM linking directly).

### GitHub Actions Workflow Runs (`experiment/blood-evaluation`)

| Run ID | Commit | Status | Notes |
| --- | --- | --- | --- |
| `52576198338` | `5ed7c4b` | Failed | Initial run: standalone `wasm-ld` absent check and missing `PROBE_DIR` path in LSP step. |
| `52576484512` | `ffc8d7b` | **Success** (48s) | Verified source checkout, SHA-256 digests, Linux compile/test/negative-shrinking test, freestanding WASM + Node.js execution, LSP handshake, `blood map`, Blood Browser (`text`, `eval`, `screenshot`, `--actions`), and local `workerd` integration. |
| `52577386332` | `7631944` | Partial failure | Steps 1–8 and artifact upload succeeded (`audit.json` captured). Step 9 rejected `let mut` and `use bench;` syntax; step 10 skipped `bench.wasm` accordingly. |
| `52577840146` | `24169d2` | **Success** (all 12 steps) | Fixed Blood v0.0.26 syntax; produced complete `benchmarks.json`, `workerd-bench.json`, `audit.json`, and `workerd-version.txt` in downloadable artifact `blood-evaluation-evidence`. |

---

## 3. Verification Results

### 3.1 Blood v0.0.26 Compiler, Tests & Tooling (Run `52576484512`)
- **Compiler version:** `blood 0.0.26 (#9278c48e, store vintage #33f2e756)`
- **Scaffold & native build:** `blood new orivelo_blood_probe` generated `package.blood`, `main.blood`, `AGENTS.md`, `.gitignore`, `.gitattributes`.
- **Property testing & shrinking:** Added `all rows fit (seed: u64, mut random: std.Tape)`. When intentionally broken (`(rows + 24) / 25` → `rows / 25`), `blood test` failed with `assertion_failed: 525 < 535`, shrunk over `14/192 probes` to minimal counterexample `bt1_32_orivelo_blood_probe.all rows fit_0_1`, and printed an exact replay command (`blood test --replay ... --engine vm`).
- **LSP & symbol search:** `blood lsp` responded cleanly to `initialize`, `didOpen`, `documentSymbol` (returning `greet`, `main`, `greets`, `pages`, and both tests), `shutdown`, and `exit`. `blood map '*pages*'` located both user and `std` symbols. `bgrep` was **not** shipped in the compiler archive.
- **Native executable (`probe-native`):** `86,776` bytes stripped x86_64 ELF, linking only `libc.so.6`.

### 3.2 Freestanding WebAssembly & Cloudflare `workerd`
- `blood build probe.root --target wasm32-unknown-unknown --emit cdylib -o probe.wasm` succeeded with **zero host imports**:
  - `probe.wasm`: `2,593` bytes
  - `bench.wasm`: `3,076` bytes
  - Exports: `memory`, `__wasm_call_ctors`, `blood_alloc`, `blood_free`, `__blood_last_trap_ptr`, plus `@export(...)` user functions.
- **Node.js `v22.23.5` (V8 `12.4.254.21-node.57`):** 1,000/1,000 assertions passed (`orivelo_pages`).
- **Cloudflare `workerd` (`2026-12-16`, V8 `16.0.141.12`):** 1,000/1,000 assertions passed with `compatibilityDate = "2026-12-01"`, plus exact output matches on all three benchmark workloads (`pages`, `xorshift`, `fib`).

### 3.3 Blood Browser v0.1.12 (Synthetic HTML Only)
- Single stripped Linux x86_64 ELF: **`27,577,800` bytes** (`13,585,295` bytes gzipped), dynamic deps limited to `libm`, `libdl`, `libpthread`, `libc` (no Chromium).
- Verified commands: `version`, `text --html` (DOM script execution `Draft` → `Final`), `eval --html --script` (form input + button click → `Orivelo`), `screenshot --viewport 640x360` (valid 640×360 PNG verified via header & IHDR), and `text --actions '[{"type":"#query","text":"Ready"},{"click":"#go"}]'`.

---

## 4. Measured Benchmarks

> [!NOTE]
> All benchmarks were executed on GitHub Actions `ubuntu-24.04` runners against identical JS/TS algorithms producing **verified bit-exact outputs**. `workerd` clamps `performance.now()` to 1 ms granularity (Spectre mitigation).

### 4.1 Compilation, Build & Resource Usage

| Operation | Wall Time | Peak RSS | Artifact Size |
| --- | --- | --- | --- |
| `blood test` cold (3 tests, 8 property cases) | `3.77s` | `268,120 KB` (~261.8 MB) | — |
| `blood test` warm (`cached=3`) | `0.00s` | `19,740 KB` (~19.3 MB) | — |
| `blood check` | `0.02s` | `42,776 KB` (~41.8 MB) | — |
| `blood build` native (`orivelo_blood_probe`) | `1.54s` | `223,408 KB` (~218.2 MB) | `86,776 B` |
| `blood build` WASM first-time (`probe.wasm`) | `11.30s` | `1,246,276 KB` (~1.19 GB) | `2,593 B` |
| `blood build` WASM cold (`bench.wasm`, warm sysroot) | `0.31s` | `114,396 KB` (~111.7 MB) | `3,076 B` |
| `blood build` WASM warm (`bench.wasm`) | `0.00s` | `25,200 KB` (~24.6 MB) | `3,076 B` |
| Node.js `WebAssembly.Module` compile (`bench.wasm`) | `0.359 ms` | `56,107,008 B` process RSS | `3,076 B` |
| Node.js `WebAssembly.Instance` instantiate | `0.118 ms` | — | — |
| `workerd` WASM instantiate (`bench.wasm`) | `0 ms` (below 1 ms floor) | — | `3,076 B` |
| `blood` compiler binary / release archive | — | — | `53.07 MB` / `144.21 MB` |
| `blood-browser` binary / gzip archive | — | — | `27.58 MB` / `13.59 MB` |

*Gap noted transparently:* `bench_native` (combined native 3-workload binary) failed to build in run `52577840146` (`exit 1`, `0.03s`, `64,768 KB` RSS) because `main.main` was not configured as the package entry in that temporary manifest. Native execution speed for the combined benchmark was therefore **not measured** and is not estimated here.

### 4.2 Execution Speed — Blood WASM vs JavaScript

**Node.js `v22.23.5` (V8 `12.4.254.21-node.57`), median of 7 runs (after 1 warmup):**

| Workload | Exact Result | JS Median (min–max) | Blood WASM Median (min–max) | Speedup (WASM / JS) |
| --- | --- | --- | --- | --- |
| `pages_2m` (div + XOR, 2M iters) | `0` | `2.490 ms` (2.483–2.496) | `1.175 ms` (1.168–1.216) | **2.12x faster** |
| `xorshift_5m` (bitwise PRNG, 5M iters) | `4135555716` | `9.338 ms` (9.316–9.452) | `9.319 ms` (9.312–9.340) | **1.00x (parity)** |
| `fib_32` (recursive calls/branch) | `2178309` | `25.524 ms` (25.356–26.113) | `17.183 ms` (17.142–17.476) | **1.49x faster** |

**Cloudflare `workerd` (`2026-12-16`, V8 `16.0.141.12`), median of 5 runs (after 1 warmup, 1 ms timer):**

| Workload | Exact Result | JS Median (runs) | Blood WASM Median (runs) | Speedup (WASM / JS) |
| --- | --- | --- | --- | --- |
| `pages_1m` | `0` | `1 ms` (`[1,1,1,1,1]`) | `1 ms` (`[0,0,1,1,1]`) | **≥1x (1 ms timer floor)** |
| `xorshift_2m` | `2689770536` | `4 ms` (`[3,3,4,4,4]`) | `4 ms` (`[3,4,4,4,4]`) | **1.00x (parity)** |
| `fib_30` | `832040` | `9 ms` (`[9,9,9,9,10]`) | `3 ms` (`[3,3,3,3,4]`) | **3.00x faster** |

### 4.3 Blood Browser Startup & Memory (Run `52576484512` & `52577840146`)

| Action | Latency | Peak RSS |
| --- | --- | --- |
| `text --html` (5 runs, `execFileSync`) | **6.325 ms median** (min `6.256 ms`, max `10.004 ms`) | `17,504 KB` (~17.1 MB) |
| `screenshot --viewport 640x360` | `0.01s` | `22,288 KB` (~21.8 MB) |
| `text --actions` (`type` + `click`) | `0.04s` | `23,152 KB` (~22.6 MB) |

---

## 5. Compatibility, Licensing & Security Assessment

### 5.1 Cloudflare Workers & Orivelo Architecture Fit
- **Blood freestanding WASM:** **Compatible** with Cloudflare Workers (`workerd 2026-12-16`). Tiny artifact size (2.6–3.1 KB) and zero host imports avoid Workers bundle bloat and cold-start penalties.
- **Blood Browser:** **Incompatible** with Cloudflare Workers. It is a 27.6 MB native Linux x86_64 glibc ELF binary. Orivelo's production browser automation runs on Cloudflare Browser Rendering (`ORIVELO_BROWSER` binding + `@cloudflare/puppeteer` + `src/server/browser-security.ts`). Replacing it with Blood Browser would require introducing a separate native Linux container/service outside Workers.
- **Orivelo `src/lib/editor/codegraph.ts`:** Pure zero-dependency TypeScript runs directly in both browser and Workers. Current CPU savings from Blood WASM (1.0x–3.0x on tight integer loops) do not justify adding a second language toolchain, cross-language serialization, and pre-alpha compiler maintenance for CodeGraph today.

### 5.2 Licensing
- **Blood v0.0.26:** **MIT License** (`Copyright (c) 2026 Anomaly`). `THIRD-PARTY-NOTICES.md` (570 lines) properly attributes embedded/derived works:
  - **Unicode License V3** (character tables in `std/unicode*`, `std/url/idna`, `pkg/regex`)
  - **Apache 2.0** (notcurses octant table; Project Wycheproof crypto test vectors)
  - **BSD License** (Zstandard optimal parser re-implementation in `std/compress/deflate`)
- **Blood Browser v0.1.12:** **MIT License** (`Copyright (c) 2026 Context.dev and Blood Browser contributors`).
- No GPL/AGPL copyleft obligations found in the inspected top-level licenses.

### 5.3 Security Risks & Pre-Alpha Concerns
1. **Pre-alpha language churn:** Even minor syntax changes break LLM/human code immediately (`let mut` and `use` rejected in `v0.0.26`). `blood-browser` `v0.1.12` pins `toolchain: "0.0.21"`, already 5 minor releases behind `v0.0.26`.
2. **Skill drift:** `skills/blood/SKILL.md` in the `v0.0.26` source repo does **not** match the shipped `share/skill/SKILL.md` in the `v0.0.26` release tarball (`shipped_skill_matches_source: false`).
3. **Unaudited browser binary surface:** Static scan of `blood-browser` source (`*.blood`, `workspace.blood`) found:
   - `env_access`: 82 matches (reads `HOME`, `TZ`, `BLOOD_CC`, `BLOOD_BROWSER_TOKEN`, `OLLAMA_API_KEY`, `LLAMA_CPP_API_KEY`).
   - `fs_access`: 470 matches (downloads, signals, polling).
   - `network_or_ssrf`: 492 matches (includes `--allow-private-networks`, `allow_private` flag, default `max_body: 8388608`, `allow_file: false`).
   - `exec_or_shell`: 650 matches (includes process spawning/wait, MCP, CDP, BiDi, and an embedded `agent` subsystem).
   - Positive design note: Blood Browser uses Blood's explicit capability manifests (`caps: [.Clock, .Fs, .Net, .Process, .Env, .Random, .Scheduler, .Stdio]`) and prompt-injection policy strings (`AGENT_POLICY`), **but** it lacks an independent security audit and cannot match Orivelo's existing audited SSRF/DNS-rebinding/URL-allowlist guardrails (`src/server/browser-security.ts`, `src/server/browser.ts`) without dedicated wrapping and fuzzing.
4. **Heavy first-time WASM compile:** Initial WASM sysroot build peaked at **~1.19 GB RSS** (`11.30s`), which is significant in constrained CI/Termux environments.

---

## 6. Value by Area

| Area | Assessment |
| --- | --- |
| **Software development** | Strong built-in property testing with shrinking/replay and clean compiler diagnostics, but pre-alpha syntax churn makes it premature for core Orivelo app code. |
| **Advanced debugging** | Built-in `blood lsp`, `blood map`, and deterministic VM test replay are genuinely impressive; `bgrep` is not bundled in the compiler archive. |
| **Backend optimization** | Freestanding WASM yields 1.0x–3.0x speedups on pure integer/recursive loops with tiny 3 KB binaries and zero imports on `workerd`, though JS/V8 parity on bitwise loops (`xorshift`) shows benefits are workload-dependent. |
| **Agent intelligence** | `skills/blood/SKILL.md` (17.9 KB, 216 lines) is a compact, well-structured agent reference pattern (especially the `## Already Exists` and `## Pitfalls` sections). Useful as design inspiration for Orivelo's coding-agent prompts without adopting Blood itself. |
| **Browser automation** | Impressive speed (`6.3 ms` median `text --html`) and tiny footprint (`27.6 MB` ELF, ~17–23 MB RSS), but incompatible with Cloudflare Workers and unaudited for untrusted web navigation. |

---

## 7. Remaining Blockers & Recommendation

### Remaining Blockers (for any future adoption)
1. **Stability:** Blood must reach a stable 1.x / non-breaking syntax milestone (no `0.0.21` vs `0.0.26` drift or `SKILL.md` archive/source mismatch).
2. **Security audit:** Blood Browser needs independent fuzzing and SSRF/sandbox verification before handling untrusted URLs.
3. **Architecture:** Cloudflare Workers cannot host native Linux binaries; any Blood Browser use would require a separate, sandboxed Linux runner with billing/latency tradeoffs.
4. **Benchmark completeness:** A future follow-up can measure native `bench_native` execution and a realistic Orivelo workload (e.g., CodeGraph AST/token scanning or HTML text extraction) once Blood's API stabilizes.

### Clear Recommendation: **DEFER**
- **Do NOT adopt Blood or Blood Browser in Orivelo production.**
- **Do NOT merge `experiment/blood-evaluation` into `main`.**
- Keep Orivelo on TypeScript + Next.js + Cloudflare Workers (`@cloudflare/puppeteer` + `src/server/browser-security.ts`).
- **Low-risk takeaway to consider separately later:** Adopt the compact `SKILL.md` / explicit-capability-manifest ideas as inspiration for Orivelo's internal coding-agent prompts, and re-evaluate Blood freestanding WASM only if a concrete CPU bottleneck emerges inside Workers that cannot be solved in TypeScript.
