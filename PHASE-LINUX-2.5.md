# Orivelo Linux Engine 2.5 — Adaptive Runtime & Intelligent Dependency Engine

## Summary of Changes

1. **Intelligent Dependency Detection** ([dependency-detector.ts](file:///data/user/0/ai.antigem/files/home/projects/forge-ai-web/src/lib/linux-engine/dependency-detector.ts))
   - Analyzes user prompts, project files, manifests (`package.json`, `requirements.txt`, `pyproject.toml`, `Makefile`, `CMakeLists.txt`), lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`), and source imports (JS/TS, Python, C/C++ headers).
   - Separates stdlib/built-in modules from third-party dependencies so unnecessary packages are never installed.
   - Maps static HTML/CSS/JS projects to `lightweight-preview` without unnecessary Linux or Alpine toolchain installs.

2. **Adaptive Runtime Engine & Memory-Aware Scheduler** ([adaptive-runtime.ts](file:///data/user/0/ai.antigem/files/home/projects/forge-ai-web/src/lib/linux-engine/adaptive-runtime.ts))
   - Selects the lightest compatible runtime (`lightweight-preview`, `lightweight-js`, `linux-shell`, `linux-alpine`).
   - Reuses warm active Linux sessions instead of restarting.
   - Enforces Android/low-memory RAM caps, download concurrency throttling, install budget limits, and cooperative event-loop yielding.

3. **Autonomous Dependency Resolver & Account-Scoped Content-Addressed Cache** ([dependency-resolver.ts](file:///data/user/0/ai.antigem/files/home/projects/forge-ai-web/src/lib/linux-engine/dependency-resolver.ts))
   - Account-scoped (`userId`) SHA-256 content-addressed artifact cache supporting cross-project reuse while keeping installed dependency sets isolated per project (`userId + projectId`).
   - Concurrent in-flight request deduplication.
   - Bounded exponential backoff retry for transient failures only (never retries integrity/policy/conflict failures).
   - Atomic install recovery journal with rollback for interrupted or failed installations.
   - Version conflict detection for incompatible major or pinned versions.
   - Missing command, Node module, Python module, and C/C++ header diagnostics from real command output.
   - Strict package name validation blocking shell injection and path traversal.

4. **Incremental Persistence Upgrade** ([disk.ts](file:///data/user/0/ai.antigem/files/home/projects/forge-ai-web/src/lib/linux-engine/disk.ts))
   - Preserves Phase 2.4 `DiskManifest` v2 format, legacy 64 MiB single-record migration, atomic manifest CAS, SHA-256 integrity checks, and optional encrypted Google Drive backup compatibility.
   - Adds chunk-level SHA-256 deduplication against the previous committed generation (`getLastCheckpointStats()`), tracking `reusedChunks`, `writtenChunks`, `reusedBytes`, `writtenBytes`, and `durationMs`.
   - Adds optional cooperative `yieldMs` between chunks to keep Android UI responsive during large checkpoints.

5. **Chat & Agent Integration** ([linux-chat-agent.ts](file:///data/user/0/ai.antigem/files/home/projects/forge-ai-web/src/lib/linux-chat-agent.ts))
   - Runs `selectAdaptiveRuntime()` before preparing the environment and only installs detected Alpine toolchains when genuinely required.
   - Emits concise, real-time chat progress stages: `Analyzing project`, `Preparing environment`, `Installing required dependencies`, `Running project`, `Testing changes`.
   - Automatically recovers missing approved Alpine commands detected from real stderr/stdout and retries once.

## Preserved Contracts & Known Notes
- Daytona was already removed prior to Phase 2.5 in PR #9 (`6df6513`); this branch preserves the Orivelo Linux-only architecture.
- Optional encrypted Google Drive backup remains untouched and gated behind verified OAuth configuration (`NEXT_PUBLIC_GOOGLE_DRIVE_CLIENT_ID`).
- Zero new npm dependencies or paid external services introduced.
