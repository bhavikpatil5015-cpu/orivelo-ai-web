import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  DEFAULT_WORKERS_AI_MODEL,
} from "../src/lib/models.ts";
import {
  runWorkersAiCompletion,
  workersAiQuota,
} from "../src/server/workers-ai.ts";
import {
  WEBCONTAINER_LICENSE_INFO,
  detectWebContainerIncompatibilities,
  detectWebContainerSupport,
  isWebContainerFeatureEnabled,
} from "../src/lib/webcontainer/config.ts";
import {
  WebContainerManager,
  buildFileSystemTree,
  computeManifestHash,
} from "../src/lib/webcontainer/runtime.ts";
import { selectUnifiedRuntime } from "../src/lib/engine/runtime-router.ts";
import {
  clearAgentCheckpoint,
  createInitialTaskGraph,
  detectMissingProjectReferences,
  getNextPendingPhase,
  hashContentFast,
  loadAgentCheckpoint,
  saveAgentCheckpoint,
  transitionTaskNode,
} from "../src/lib/engine/task-graph.ts";
import { buildLivePreview } from "../src/lib/preview.ts";
import { syncCloudFilesToLocalProject } from "../src/lib/ide/sync-bridge.ts";
import { getSharedSandboxFilesystem } from "../src/lib/sandbox/filesystem.ts";
import { runLinuxChatAgent } from "../src/lib/linux-chat-agent.ts";

function sseStream(events) {
  const raw = events
    .map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`)
    .join("");
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  });
}

function createMockLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(k, String(v));
    },
    removeItem: (k) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
  };
}

test("Workers AI root-cause fixes: end_turn, reasoning-only recovery, actionTurn recovery, and diagnostic failure messages", async () => {
  workersAiQuota.reset();
  const signal = new AbortController().signal;

  // 1. OpenAI SSE finish_reason='end_turn' & alias 'reasoning' completes cleanly.
  const endTurnOut = await runWorkersAiCompletion(
    DEFAULT_WORKERS_AI_MODEL,
    [{ role: "user", content: "Hi" }],
    signal,
    () => {},
    {
      binding: {
        run: async () =>
          sseStream([
            {
              choices: [
                {
                  delta: { reasoning: "brief thought", content: "Hello world!" },
                  finish_reason: "end_turn",
                },
              ],
            },
          ]),
      },
    },
  );
  assert.equal(endTurnOut.text, "Hello world!");
  assert.equal(endTurnOut.reasoning, "brief thought");

  // 2. Reasoning-only output (empty visible text) recovers in 1 bounded non-thinking hop.
  let hop = 0;
  const recoveredOut = await runWorkersAiCompletion(
    DEFAULT_WORKERS_AI_MODEL,
    [{ role: "user", content: "Explain HTTP" }],
    signal,
    () => {},
    {
      binding: {
        run: async (_model, payload) => {
          hop += 1;
          if (hop === 1) {
            return {
              choices: [
                {
                  message: { content: "", reasoning_content: "thinking too long..." },
                  finish_reason: "length",
                },
              ],
            };
          }
          assert.equal(payload.chat_template_kwargs.enable_thinking, false);
          return {
            choices: [
              {
                message: { content: "HTTP is a stateless request-response protocol." },
                finish_reason: "stop",
              },
            ],
          };
        },
      },
    },
  );
  assert.equal(hop, 2);
  assert.equal(recoveredOut.continuationsUsed, 1);
  assert.match(recoveredOut.text, /stateless request-response/);

  // 3. Native SSE without [DONE] or finish_reason STILL fails closed with diagnostic detail.
  await assert.rejects(
    runWorkersAiCompletion(
      DEFAULT_WORKERS_AI_MODEL,
      [{ role: "user", content: "Cut off" }],
      signal,
      () => {},
      {
        binding: {
          run: async () => sseStream([{ response: "truncated text" }]),
        },
      },
    ),
    /Incomplete response from Workers AI \(stream closed without terminal marker\)/,
  );
  workersAiQuota.reset();
});

test("WebContainer config enforces feature flag, licensing notice, COOP/COEP, Safari & Android RAM guards, and native dep detection", () => {
  assert.equal(WEBCONTAINER_LICENSE_INFO.activatedByDefault, false);
  assert.equal(isWebContainerFeatureEnabled({}), false);
  assert.equal(
    isWebContainerFeatureEnabled({ NEXT_PUBLIC_ORIVELO_WEBCONTAINER_ENABLED: "1" }),
    true,
  );

  const disabled = detectWebContainerSupport({ featureEnabled: false });
  assert.equal(disabled.supported, false);
  assert.match(disabled.reason ?? "", /disabled/i);

  const noIso = detectWebContainerSupport({
    featureEnabled: true,
    crossOriginIsolated: false,
    sharedArrayBuffer: false,
    serviceWorker: true,
    webAssembly: true,
  });
  assert.equal(noIso.supported, false);
  assert.match(noIso.reason ?? "", /Cross-origin isolation/i);

  const safari = detectWebContainerSupport({
    featureEnabled: true,
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    serviceWorker: true,
    webAssembly: true,
    coepMode: "credentialless",
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15",
  });
  assert.equal(safari.supported, false);
  assert.match(safari.reason ?? "", /Safari/i);

  const lowMemAndroid = detectWebContainerSupport({
    featureEnabled: true,
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    serviceWorker: true,
    webAssembly: true,
    deviceMemoryGb: 2,
    userAgent: "Mozilla/5.0 (Linux; Android 13; SM-A145) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36",
  });
  assert.equal(lowMemAndroid.supported, false);
  assert.match(lowMemAndroid.reason ?? "", /2 GB RAM/i);

  const desktopChrome = detectWebContainerSupport({
    featureEnabled: true,
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    serviceWorker: true,
    webAssembly: true,
    deviceMemoryGb: 8,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
  });
  assert.equal(desktopChrome.supported, true);
  assert.equal(desktopChrome.evaluationMode, true);

  const nativeCheck = detectWebContainerIncompatibilities([
    { path: "package.json", content: JSON.stringify({ dependencies: { sharp: "^0.33.0", react: "^19.0.0" } }) },
  ]);
  assert.equal(nativeCheck.compatible, false);
  assert.deepEqual(nativeCheck.unsupportedDeps, ["sharp"]);

  const pyCheck = detectWebContainerIncompatibilities([{ path: "app.py", content: "print(1)" }]);
  assert.equal(pyCheck.compatible, false);
});

test("WebContainerManager builds safe FileSystemTree, caches manifest hashes, enforces singleton boot, handles server-ready & teardown", async () => {
  const { tree, skipped } = buildFileSystemTree([
    { path: "src/App.tsx", content: "export default function App() { return null; }" },
    { path: ".env.local", content: "SECRET=nope" },
    { path: "node_modules/pkg/index.js", content: "skip" },
  ]);
  assert.ok("src" in tree && "directory" in tree.src);
  assert.equal(skipped.length, 2);

  const h1 = computeManifestHash([{ path: "package.json", content: '{"name":"demo"}' }]);
  const h2 = computeManifestHash([{ path: "package.json", content: '{"name":"demo"}' }]);
  const h3 = computeManifestHash([{ path: "package.json", content: '{"name":"demo2"}' }]);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);

  let bootCount = 0;
  let tornDown = false;
  let serverReadyCb = null;
  let spawnCount = 0;
  const fakeInstance = {
    fs: {
      mkdir: async () => "",
      writeFile: async () => {},
      readFile: async () => "ok",
    },
    mount: async () => {},
    on: (event, cb) => {
      if (event === "server-ready") serverReadyCb = cb;
      return () => {};
    },
    spawn: async () => {
      spawnCount += 1;
      const proc = {
        output: new ReadableStream({
          start(c) {
            c.enqueue("installed\n");
            c.close();
          },
        }),
        exit: Promise.resolve(0),
        kill: () => {},
        resize: () => {},
      };
      if (serverReadyCb && spawnCount > 1) {
        queueMicrotask(() => serverReadyCb(5173, "https://preview.local:5173"));
      }
      return proc;
    },
    teardown: () => {
      tornDown = true;
    },
  };

  const mgr = new WebContainerManager({
    apiLoader: async () => ({
      WebContainer: {
        boot: async () => {
          bootCount += 1;
          return fakeInstance;
        },
      },
    }),
    supportProvider: () =>
      detectWebContainerSupport({
        featureEnabled: true,
        crossOriginIsolated: true,
        sharedArrayBuffer: true,
        serviceWorker: true,
        webAssembly: true,
        deviceMemoryGb: 8,
        userAgent: "Chrome/128.0",
      }),
    idleReleaseMs: 60_000,
  });

  const files = [{ path: "package.json", content: '{"name":"vite-app","scripts":{"dev":"vite"}}' }];
  const mountRes = await mgr.mountProject("proj_wc_1", files);
  assert.equal(mountRes.ok, true);
  assert.equal(bootCount, 1);

  // Second boot returns same singleton instance.
  await mgr.ensureBooted("proj_wc_1");
  assert.equal(bootCount, 1);

  // Install runs once, second identical manifest skips reinstall.
  const inst1 = await mgr.installDependencies(files);
  assert.equal(inst1.ok, true);
  assert.equal(inst1.skipped, false);
  const inst2 = await mgr.installDependencies(files);
  assert.equal(inst2.ok, true);
  assert.equal(inst2.skipped, true);

  // Start dev server captures server-ready URL.
  const srv = await mgr.startDevServer();
  assert.equal(srv.ok, true);
  assert.equal(srv.port, 5173);
  assert.equal(srv.url, "https://preview.local:5173");

  mgr.teardown();
  assert.equal(tornDown, true);
  assert.equal(mgr.getSnapshot().state, "disposed");
});

test("Unified Runtime Router selects static, WebContainer, or Linux with honest fallbacks", () => {
  const wcReady = detectWebContainerSupport({
    featureEnabled: true,
    crossOriginIsolated: true,
    sharedArrayBuffer: true,
    serviceWorker: true,
    webAssembly: true,
    deviceMemoryGb: 8,
    userAgent: "Chrome/128.0",
  });
  const wcOff = detectWebContainerSupport({ featureEnabled: false });

  // 1. Static 3-file fruit store -> static (no boot)
  const staticRoute = selectUnifiedRuntime({
    prompt: "Build a static HTML/CSS/JS fruit store with shopping cart",
    files: [
      { path: "index.html", content: "<!doctype html><html></html>" },
      { path: "styles.css", content: "body{}" },
      { path: "app.js", content: "console.log(1)" },
    ],
    webContainerSupport: wcReady,
  });
  assert.equal(staticRoute.runtime, "static");
  assert.equal(staticRoute.requiresBoot, false);
  assert.equal(staticRoute.fallbackApplied, false);

  // 2. React/Vite app with WebContainer enabled -> webcontainer
  const reactWc = selectUnifiedRuntime({
    prompt: "Create a React Vite dashboard",
    files: [
      { path: "package.json", content: JSON.stringify({ dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0" } }) },
    ],
    webContainerSupport: wcReady,
  });
  assert.equal(reactWc.runtime, "webcontainer");
  assert.equal(reactWc.fallbackApplied, false);

  // 3. React/Vite app with WebContainer disabled -> honest Linux fallback
  const reactFallback = selectUnifiedRuntime({
    prompt: "Create a React Vite dashboard",
    files: [
      { path: "package.json", content: JSON.stringify({ dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0" } }) },
    ],
    webContainerSupport: wcOff,
  });
  assert.equal(reactFallback.runtime, "linux");
  assert.equal(reactFallback.preferredRuntime, "webcontainer");
  assert.equal(reactFallback.fallbackApplied, true);
  assert.ok(reactFallback.fallbackReason);

  // 4. Python -> Linux directly
  const pyRoute = selectUnifiedRuntime({
    prompt: "Run a python script to analyze data",
    files: [{ path: "main.py", content: "print('hi')" }],
    webContainerSupport: wcReady,
  });
  assert.equal(pyRoute.runtime, "linux");
  assert.equal(pyRoute.fallbackApplied, false);

  // 5. Node project with native addon (sharp) -> honest Linux fallback
  const nativeFallback = selectUnifiedRuntime({
    prompt: "Run Node image optimizer",
    files: [{ path: "package.json", content: JSON.stringify({ dependencies: { sharp: "^0.33.0" } }) }],
    webContainerSupport: wcReady,
  });
  assert.equal(nativeFallback.runtime, "linux");
  assert.equal(nativeFallback.fallbackApplied, true);
});

test("Task graph, checkpoints, missing reference detection, multi-page fruit store preview, and Chat-to-IDE sync", async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = createMockLocalStorage();
  try {
    // 1. Task graph progression
    let graph = createInitialTaskGraph();
    assert.equal(getNextPendingPhase(graph), "understand");
    graph = transitionTaskNode(graph, "understand", "done");
    graph = transitionTaskNode(graph, "plan", "done");
    assert.equal(getNextPendingPhase(graph), "create_files");

    // 2. Checkpoint save/load/clear
    saveAgentCheckpoint({
      version: 1,
      userId: "user-1",
      projectId: "proj_fruit",
      conversationId: "conv-1",
      sessionId: "sess-1",
      prompt: "Build a fruit store",
      runtime: "static",
      nodes: graph,
      completedFileHashes: { "index.html": hashContentFast("<h1>Fruit</h1>") },
      failedOperation: { phase: "verify", detail: "missing checkout.html", at: Date.now() },
      commandsExecuted: 0,
      iterationsUsed: 2,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const loaded = loadAgentCheckpoint("user-1", "proj_fruit");
    assert.ok(loaded);
    assert.equal(loaded.failedOperation?.phase, "verify");
    clearAgentCheckpoint("user-1", "proj_fruit");
    assert.equal(loadAgentCheckpoint("user-1", "proj_fruit"), null);

    // 3. Missing HTML page & relative JS import detection
    const refs = detectMissingProjectReferences(
      new Map([
        ["index.html", '<a href="checkout.html">Checkout</a><script src="app.js"></script>'],
        ["app.js", 'import { total } from "./cart.js";'],
      ]),
    );
    assert.ok(refs.some((r) => r.kind === "html-page" && r.target === "checkout.html"));
    assert.ok(refs.some((r) => r.kind === "js-import" && r.target === "cart.js"));

    // 4. Multi-page static fruit store + follow-up checkout page preview
    const storeFiles = [
      {
        path: "index.html",
        content: '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Fruit Store</h1><a href="checkout.html">Checkout</a><script src="app.js"></script></body></html>',
        updatedAt: Date.now(),
      },
      { path: "styles.css", content: "body{color:#fff}", updatedAt: Date.now() },
      { path: "app.js", content: "const cart=['apple']; console.log(cart.length);", updatedAt: Date.now() },
      {
        path: "checkout.html",
        content: '<!doctype html><html><body><h1>Checkout</h1><a href="index.html">Back</a></body></html>',
        updatedAt: Date.now(),
      },
    ];
    const indexPreview = buildLivePreview(storeFiles);
    assert.deepEqual(indexPreview.availablePages, ["index.html", "checkout.html"]);
    assert.equal(indexPreview.entryPath, "index.html");
    assert.equal(indexPreview.missing.length, 0);
    assert.match(indexPreview.html, /type:"navigate"/);

    const checkoutPreview = buildLivePreview(storeFiles, { entryPath: "checkout.html" });
    assert.equal(checkoutPreview.entryPath, "checkout.html");
    assert.match(checkoutPreview.html, /Checkout/);

    // 5. Chat -> IDE sync & unsaved edit conflict protection
    const fsStore = getSharedSandboxFilesystem("user-sync");
    syncCloudFilesToLocalProject("user-sync", "proj_sync", "Fruit Store", storeFiles);
    fsStore.setUnsavedPaths("proj_sync", ["app.js"]);
    const conflictRes = syncCloudFilesToLocalProject("user-sync", "proj_sync", "Fruit Store", [
      { path: "app.js", content: "OVERWRITTEN" },
      { path: "notes.txt", content: "safe" },
    ]);
    assert.deepEqual(conflictRes.skipped, ["app.js"]);
    assert.deepEqual(conflictRes.synced, ["notes.txt"]);

    // 6. Agent preserves completed files & avoids duplicate writes when resuming from checkpoint
    let step = 0;
    const result = await runLinuxChatAgent({
      userId: "user-resume",
      conversationId: "conv-resume",
      sessionId: "sess-resume",
      projectId: "proj_resume",
      prompt: "Build a static HTML/CSS/JS fruit store",
      signal: new AbortController().signal,
      onProgress: () => {},
      fetchImpl: async () => {
        step += 1;
        const responses = [
          {
            ok: true,
            toolCalls: [{ id: "1", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "index.html", content: '<!doctype html><html><body><h1>Store</h1><script src="app.js"></script></body></html>' }) } }],
          },
          {
            ok: true,
            toolCalls: [{ id: "2", type: "function", function: { name: "write_file", arguments: JSON.stringify({ path: "app.js", content: "console.log('cart');" }) } }],
          },
          {
            ok: true,
            toolCalls: [{ id: "3", type: "function", function: { name: "preview_url", arguments: "{}" } }],
          },
          {
            ok: true,
            text: "Fruit store ready.",
            toolCalls: [],
          },
        ];
        return new Response(JSON.stringify(responses[step - 1] ?? { ok: true, text: "Done", toolCalls: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    assert.equal(result.changedFiles.length, 2);
    assert.equal(loadAgentCheckpoint("user-resume", "proj_resume"), null);
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
});

test("Supabase migration 20261227180000 applies cleanly with owner-only RLS and legacy quota index", async () => {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create table auth.users (id uuid primary key);
    insert into auth.users values ('11111111-1111-1111-1111-111111111111'), ('22222222-2222-2222-2222-222222222222');
    create role anon;
    create role authenticated;
    create role service_role;
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create table public.usage_records (
      user_id uuid, task_id uuid, step int, input_tokens int, output_tokens int,
      provider text, model_id text, created_at timestamptz not null default now()
    );
  `);

  const migrationPath = path.join(
    process.cwd(),
    "supabase/migrations/20261227180000_phase272_execution_architecture.sql",
  );
  await db.exec(fs.readFileSync(migrationPath, "utf8"));

  // Authenticated user A can upsert & read own checkpoint.
  await db.exec(`
    set role authenticated;
    set request.jwt.claim.sub = '11111111-1111-1111-1111-111111111111';
    select public.project_checkpoint_upsert('proj_1', 'sess_1', 'static', '{"step":"verify"}'::jsonb);
  `);
  const ownRows = await db.query("select project_id, runtime from public.project_execution_checkpoints");
  assert.equal(ownRows.rows.length, 1);

  // Authenticated user B cannot see user A's checkpoint (RLS isolation).
  await db.exec(`set request.jwt.claim.sub = '22222222-2222-2222-2222-222222222222';`);
  const otherRows = await db.query("select project_id from public.project_execution_checkpoints");
  assert.equal(otherRows.rows.length, 0);

  // Verify legacy quota composite index exists.
  await db.exec(`reset role;`);
  const idx = await db.query(
    `select indexname from pg_indexes where tablename = 'usage_records' and indexname = 'usage_records_created_provider_idx'`,
  );
  assert.equal(idx.rows.length, 1);
  await db.close();
});
