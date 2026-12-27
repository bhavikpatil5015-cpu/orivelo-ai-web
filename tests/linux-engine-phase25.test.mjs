import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";

import { analyzeProjectDependencies } from "../src/lib/linux-engine/dependency-detector.ts";
import { selectAdaptiveRuntime, yieldToEventLoop } from "../src/lib/linux-engine/adaptive-runtime.ts";
import {
  AccountScopedPackageCache,
  detectMissingDependenciesFromOutput,
  detectVersionConflicts,
  retryWithBoundedBackoff,
} from "../src/lib/linux-engine/dependency-resolver.ts";
import { AlpineDiskStore, DISK_CHUNK_BYTES } from "../src/lib/linux-engine/disk.ts";
import { runLinuxChatAgent } from "../src/lib/linux-chat-agent.ts";

// 1. JavaScript / React / Next.js / Vite / Static detection
test("1. dependency detector selects minimal runtime for JS, React, Next.js, Vite, C/C++ and static HTML", () => {
  const staticSite = analyzeProjectDependencies({
    prompt: "Build a static HTML/CSS/JS landing page",
    files: [
      { path: "index.html", content: "<!doctype html><html><body>Hi</body></html>" },
      { path: "styles.css", content: "body { color: #111; }" },
      { path: "app.js", content: "console.log('ready');" },
    ],
  });
  assert.equal(staticSite.projectKind, "static-web");
  assert.equal(staticSite.recommendedRuntime, "lightweight-preview");
  assert.equal(staticSite.needsLinux, false);
  assert.equal(staticSite.needsAlpine, false);
  assert.deepEqual(staticSite.requiredAlpinePackages, []);

  const coldCounter = analyzeProjectDependencies({ prompt: "Build a NEW tiny static counter website using exactly three files index.html, styles.css, app.js. No dependencies or Linux." });
  assert.equal(coldCounter.projectKind, "static-web");
  assert.equal(coldCounter.needsLinux, false);

  const viteReact = analyzeProjectDependencies({
    prompt: "Add a dark mode toggle",
    files: [
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
          devDependencies: { vite: "^6.0.0" },
        }),
      },
      { path: "pnpm-lock.yaml", content: "lockfileVersion: '9.0'\n" },
    ],
  });
  assert.equal(viteReact.projectKind, "vite");
  assert.equal(viteReact.packageManager, "pnpm");
  assert.equal(viteReact.lockfile, "pnpm-lock.yaml");
  assert.equal(viteReact.recommendedRuntime, "linux-alpine");
  assert.ok(viteReact.requiredAlpinePackages.includes("nodejs"));
  assert.ok(viteReact.requiredAlpinePackages.includes("npm"));

  const cProj = analyzeProjectDependencies({
    prompt: "Compile this C program",
    files: [
      { path: "main.c", content: "#include <sqlite3.h>\nint main(){return 0;}" },
      { path: "Makefile", content: "all:\n\tgcc main.c -lsqlite3" },
    ],
  });
  assert.equal(cProj.projectKind, "c-cpp");
  assert.ok(cProj.requiredAlpinePackages.includes("gcc"));
  assert.ok(cProj.requiredAlpinePackages.includes("make"));
  assert.ok(cProj.requiredAlpinePackages.includes("sqlite"));
});

// 2. Python project independent dependency resolution
test("2. Python project detects stdlib vs third-party imports independently", () => {
  const stdlibOnly = analyzeProjectDependencies({
    prompt: "Run this python script",
    files: [{ path: "script.py", content: "import json\nfrom pathlib import Path\nprint(json.dumps({'ok': True}))" }],
  });
  assert.equal(stdlibOnly.projectKind, "python");
  assert.deepEqual(stdlibOnly.requiredAlpinePackages, ["python3"]);
  assert.equal(stdlibOnly.requiredProjectDeps.length, 0);

  const thirdParty = analyzeProjectDependencies({
    prompt: "Run the flask API",
    files: [
      { path: "requirements.txt", content: "flask==3.0.3\nrequests>=2.31.0\n# comment\n" },
      { path: "app.py", content: "import os\nfrom flask import Flask\nimport requests\n" },
    ],
  });
  assert.equal(thirdParty.projectKind, "python");
  assert.equal(thirdParty.packageManager, "pip");
  assert.ok(thirdParty.requiredAlpinePackages.includes("python3"));
  assert.ok(thirdParty.requiredAlpinePackages.includes("py3-pip"));
  assert.ok(thirdParty.requiredProjectDeps.some((d) => d.name === "flask" && d.versionRange === "==3.0.3"));
  assert.ok(thirdParty.requiredProjectDeps.some((d) => d.name === "requests" && d.versionRange === ">=2.31.0"));
  // stdlib `os` must NOT be treated as a third-party dependency
  assert.ok(!thirdParty.requiredProjectDeps.some((d) => d.name === "os"));
});

// 3 & 4. Install once, account-scoped content-addressed reuse across compatible projects, and concurrent dedup
test("3 & 4. AccountScopedPackageCache reuses content-addressed artifacts across projects and deduplicates in-flight fetches", async () => {
  const cache = new AccountScopedPackageCache();
  let fetchCount = 0;
  const payload = new TextEncoder().encode("fake-verified-apk-bytes-v1").buffer;

  // Concurrent requests in project A trigger exactly 1 fetch.
  const [r1, r2] = await Promise.all([
    cache.resolveArtifact({
      accountId: "user-1",
      projectId: "proj-a",
      packageName: "nodejs",
      version: "22.11.0",
      ecosystem: "alpine",
      fetcher: async () => {
        fetchCount += 1;
        await yieldToEventLoop(10);
        return payload;
      },
    }),
    cache.resolveArtifact({
      accountId: "user-1",
      projectId: "proj-a",
      packageName: "nodejs",
      version: "22.11.0",
      ecosystem: "alpine",
      fetcher: async () => {
        fetchCount += 1;
        return payload;
      },
    }),
  ]);
  assert.equal(fetchCount, 1);
  assert.equal(r1.cacheHit, false);
  assert.equal(r2.cacheHit, true);

  cache.commitInstall("user-1", "proj-a", [
    { ecosystem: "alpine", packageName: "nodejs", version: "22.11.0", contentHash: r1.entry.contentHash },
  ]);

  // Compatible second project B under same account reuses cached download without network fetch.
  const r3 = await cache.resolveArtifact({
    accountId: "user-1",
    projectId: "proj-b",
    packageName: "nodejs",
    version: "22.11.0",
    ecosystem: "alpine",
    fetcher: async () => {
      fetchCount += 1;
      return payload;
    },
  });
  assert.equal(fetchCount, 1);
  assert.equal(r3.cacheHit, true);
  assert.equal(r3.crossProjectReuse, true);

  // Different account user-2 MUST NOT share user-1's cache namespace.
  const r4 = await cache.resolveArtifact({
    accountId: "user-2",
    projectId: "proj-x",
    packageName: "nodejs",
    version: "22.11.0",
    ecosystem: "alpine",
    fetcher: async () => {
      fetchCount += 1;
      return payload;
    },
  });
  assert.equal(fetchCount, 2);
  assert.equal(r4.cacheHit, false);

  const metrics = cache.getMetrics();
  assert.equal(metrics.deduplicatedInFlight, 1);
  assert.equal(metrics.crossProjectReuses, 1);
});

// 5. Incompatible dependency versions & project isolation
test("5. detects incompatible dependency versions while keeping projects isolated", () => {
  const conflicts = detectVersionConflicts(
    [
      { ecosystem: "npm", packageName: "react", version: "^19.0.0" },
      { ecosystem: "npm", packageName: "lodash", version: "4.17.21" },
    ],
    [
      { accountId: "u1", projectId: "p1", ecosystem: "npm", packageName: "react", version: "^18.2.0", contentHash: "a", installedAt: 1 },
      { accountId: "u1", projectId: "p1", ecosystem: "npm", packageName: "lodash", version: "4.17.20", contentHash: "b", installedAt: 1 },
    ],
  );
  assert.equal(conflicts.length, 2);
  assert.match(conflicts[0].reason, /major version/i);
  assert.match(conflicts[1].reason, /Pinned version mismatch/i);

  const cache = new AccountScopedPackageCache();
  cache.commitInstall("u1", "proj-react-18", [
    { ecosystem: "npm", packageName: "react", version: "18.2.0", contentHash: "h18" },
  ]);
  cache.commitInstall("u1", "proj-react-19", [
    { ecosystem: "npm", packageName: "react", version: "19.0.0", contentHash: "h19" },
  ]);
  assert.equal(cache.getProjectDependencies("u1", "proj-react-18")[0].version, "18.2.0");
  assert.equal(cache.getProjectDependencies("u1", "proj-react-19")[0].version, "19.0.0");
});

// 6. Interrupted installation recovery & rollback + bounded backoff retry
test("6. interrupted installation rolls back cleanly and transient errors retry with bounded backoff", async () => {
  const cache = new AccountScopedPackageCache();
  cache.commitInstall("u1", "p-recover", [
    { ecosystem: "alpine", packageName: "bash", version: "5.2.0", contentHash: "hash-bash" },
  ]);

  const { journal } = cache.beginInstall({
    accountId: "u1",
    projectId: "p-recover",
    ecosystem: "alpine",
    packages: [{ packageName: "nodejs", version: "22.11.0" }],
  });
  assert.equal(journal.status, "in-progress");
  assert.ok(cache.getInterruptedInstall("u1", "p-recover"));

  const recovered = cache.recoverInterruptedInstall("u1", "p-recover");
  assert.equal(recovered, true);
  assert.equal(cache.getInterruptedInstall("u1", "p-recover"), null);
  const deps = cache.getProjectDependencies("u1", "p-recover");
  assert.equal(deps.length, 1);
  assert.equal(deps[0].packageName, "bash");

  let attempts = 0;
  const retried = await retryWithBoundedBackoff(
    async () => {
      attempts += 1;
      if (attempts < 3) throw new Error("network timeout");
      return "ok";
    },
    { maxAttempts: 4, baseDelayMs: 10, maxDelayMs: 40 },
  );
  assert.equal(retried.value, "ok");
  assert.equal(retried.attempts, 3);

  await assert.rejects(
    () =>
      retryWithBoundedBackoff(
        async () => {
          throw new Error("SHA-256 integrity mismatch");
        },
        { maxAttempts: 3, baseDelayMs: 10 },
      ),
    /integrity mismatch/i,
  );
});

// 7. Incremental persistence chunk deduplication & filesystem integrity
test("7. AlpineDiskStore incrementally reuses unchanged chunks and preserves integrity", async () => {
  const store = new AlpineDiskStore("phase25-qa", "incremental-proj");
  const totalBytes = 3 * DISK_CHUNK_BYTES;
  const chunk0 = new Uint8Array(DISK_CHUNK_BYTES).fill(0x11).buffer;
  const chunk1 = new Uint8Array(DISK_CHUNK_BYTES).fill(0x22).buffer;
  const chunk2v1 = new Uint8Array(DISK_CHUNK_BYTES).fill(0x33).buffer;
  const chunk2v2 = new Uint8Array(DISK_CHUNK_BYTES).fill(0x44).buffer;

  await store.saveChunks(totalBytes, async (offset) => {
    if (offset === 0) return chunk0;
    if (offset === DISK_CHUNK_BYTES) return chunk1;
    return chunk2v1;
  });
  const stats1 = store.getLastCheckpointStats();
  assert.ok(stats1);
  assert.equal(stats1.totalChunks, 3);
  assert.equal(stats1.reusedChunks, 0);
  assert.equal(stats1.writtenChunks, 3);

  // Save a modified checkpoint where only chunk 2 changed.
  await store.saveChunks(totalBytes, async (offset) => {
    if (offset === 0) return chunk0;
    if (offset === DISK_CHUNK_BYTES) return chunk1;
    return chunk2v2;
  }, undefined, 1);
  const stats2 = store.getLastCheckpointStats();
  assert.ok(stats2);
  assert.equal(stats2.totalChunks, 3);
  assert.equal(stats2.reusedChunks, 2);
  assert.equal(stats2.writtenChunks, 1);

  const snap = await store.snapshot();
  assert.ok(snap);
  assert.equal(snap.bytes, totalBytes);
  const seen = [];
  for await (const c of snap.chunks()) seen.push(new Uint8Array(c)[0]);
  assert.deepEqual(seen, [0x11, 0x22, 0x44]);
});

// 8. Low-memory Android scheduling
test("8. selectAdaptiveRuntime enforces low-memory Android scheduling and warm session reuse", () => {
  const decision = selectAdaptiveRuntime({
    prompt: "Build a Python Flask server",
    memoryPressureOverride: "critical",
    existingSnapshot: {
      state: "ready",
      metrics: {
        bootTimeMs: 1200,
        assetDownloadBytes: 0,
        assetCacheHits: 5,
        allocatedMemoryMb: 48,
        lastCommandLatencyMs: 25,
        commandCount: 2,
        recoveryCount: 0,
        jsHeapUsedMb: 900,
        jsHeapLimitMb: 1000,
        memoryPressure: "critical",
      },
    },
  });
  assert.equal(decision.target, "linux-alpine");
  assert.equal(decision.reuseExistingSession, true);
  assert.equal(decision.shouldBootLinux, false);
  assert.equal(decision.shouldPrewarmAssets, false);
  assert.equal(decision.maxConcurrentDownloads, 1);
  assert.ok(decision.checkpointYieldMs >= 16);
  assert.equal(decision.installBudgetBytes, 32 * 1024 * 1024);
});

// 9. Chat -> Agent -> Adaptive Runtime -> Autonomous missing-command recovery integration
test("9. runLinuxChatAgent analyzes project, auto-recovers missing command, and emits concise stages", async () => {
  const files = new Map();
  const execCalls = [];
  let nodeInstalled = false;
  const fakeRuntime = {
    getSnapshot: () => ({
      state: "ready",
      storageBackend: "opfs",
      metrics: { allocatedMemoryMb: 64 },
      error: null,
    }),
    start: async () => ({ ok: true }),
    syncFilesToGuest: async (entries) => {
      const synced = [];
      for (const e of entries) {
        files.set(e.path, e.content);
        synced.push(e.path);
      }
      return { ok: true, synced, skipped: [] };
    },
    readFileFromGuest: async (p) =>
      files.has(p) ? { ok: true, content: files.get(p) } : { ok: false, error: "not found" },
    exec: async (cmd) => {
      execCalls.push(cmd);
      if (cmd.startsWith("alpine add ") && cmd.includes("nodejs")) {
        nodeInstalled = true;
        return {
          ok: true,
          exitCode: 0,
          stdout: "OK: installed nodejs\n",
          stderr: "",
          durationMs: 15,
          cwd: "/workspace",
          interrupted: false,
          timedOut: false,
          truncated: false,
        };
      }
      if (cmd === "node app.js" && !nodeInstalled) {
        return {
          ok: true,
          exitCode: 127,
          stdout: "",
          stderr: "sh: node: not found\n",
          durationMs: 5,
          cwd: "/workspace",
          interrupted: false,
          timedOut: false,
          truncated: false,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: "hello from node\n",
        stderr: "",
        durationMs: 8,
        cwd: "/workspace",
        interrupted: false,
        timedOut: false,
        truncated: false,
      };
    },
  };

  let turn = 0;
  const fakeFetch = async () => {
    turn += 1;
    if (turn === 1) {
      return new Response(
        JSON.stringify({
          ok: true,
          modelUsed: "test-model",
          text: "Creating app.js",
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "app.js", content: "console.log('hello from node');" }),
              },
            },
            {
              id: "c2",
              type: "function",
              function: {
                name: "exec",
                arguments: JSON.stringify({ command: "node app.js" }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ ok: true, modelUsed: "test-model", text: "Done.", toolCalls: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const stages = [];
  const res = await runLinuxChatAgent({
    userId: "u25",
    conversationId: "conv25",
    sessionId: "00000000-0000-4000-8000-000000000025",
    prompt: "Create a quick script",
    signal: new AbortController().signal,
    onProgress: (p) => stages.push(p.stage),
    fetchImpl: fakeFetch,
    runtimeOverride: fakeRuntime,
  });

  assert.equal(nodeInstalled, true);
  assert.ok(execCalls.includes("alpine add nodejs"));
  assert.equal(execCalls.filter((c) => c === "node app.js").length, 2);
  assert.ok(stages.includes("Analyzing project"));
  assert.ok(stages.includes("Preparing environment"));
  assert.ok(stages.includes("Orivelo Linux ready"));
  assert.ok(stages.includes("Installing required dependencies"));
  assert.ok(stages.includes("Running project"));
  assert.equal(res.commandsExecuted, 1);
});

// 10. Security validation & missing dependency diagnostics
test("10. blocks injection package names and accurately diagnoses missing commands/modules/headers", async () => {
  const cache = new AccountScopedPackageCache();
  await assert.rejects(
    () =>
      cache.resolveArtifact({
        accountId: "u1",
        projectId: "p1",
        packageName: "lodash; rm -rf /",
        version: "1.0.0",
        ecosystem: "npm",
        fetcher: async () => new ArrayBuffer(4),
      }),
    /Rejected invalid package name/,
  );

  const signals = detectMissingDependenciesFromOutput(`
sh: python3: command not found
Error: Cannot find module 'zod'
ModuleNotFoundError: No module named 'flask'
fatal error: sqlite3.h: No such file or directory
`);
  assert.equal(signals.length, 4);
  assert.deepEqual(signals.map((s) => s.kind), ["command", "node-module", "python-module", "c-header"]);
  assert.deepEqual(signals[0].suggestedPackages, ["python3"]);
  assert.deepEqual(signals[1].suggestedPackages, ["zod"]);
  assert.deepEqual(signals[2].suggestedPackages, ["flask"]);
  assert.deepEqual(signals[3].suggestedPackages, ["sqlite"]);
});
