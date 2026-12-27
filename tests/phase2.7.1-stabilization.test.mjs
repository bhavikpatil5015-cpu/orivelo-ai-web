import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { IDBFactory } from "fake-indexeddb";
import { classifyPrompt } from "../src/lib/route-engine.ts";
import { runLinuxChatAgent } from "../src/lib/linux-chat-agent.ts";
import {
  clearUserLinuxRuntimeLocal,
  clearUserLocalCacheLocal,
} from "../src/lib/data-controls.ts";
import { readModelTurn, streamModelTurn, MODEL_TURN_STREAM } from "../src/lib/model-turn-stream.ts";
import { api } from "../src/lib/cloud.ts";
import {
  InferenceRouter,
  cloudflareWorkersAiAdapter,
  estimateCostUsd,
} from "../src/server/inference.ts";
import { logDiagnosticEvent } from "../src/server/diagnostics.ts";
import { DEFAULT_WORKERS_AI_MODEL } from "../src/lib/models.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return [...map.keys()][i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(String(k), String(v));
    },
    removeItem(k) {
      map.delete(String(k));
    },
    clear() {
      map.clear();
    },
  };
}

test("Phase 2.7.1 migration: separates requests vs iterations, per-user limits, heartbeat recovery, idempotent usage, RLS initplan", async () => {
  const db = new PGlite();
  try {
    const a = crypto.randomUUID();
    const b = crypto.randomUUID();
    await db.exec(`
      create role anon; create role authenticated; create role service_role bypassrls;
      create schema auth; create schema storage;
      create table auth.users(id uuid primary key);
      insert into auth.users values('${a}'),('${b}');
      create function auth.uid() returns uuid language sql as $$select current_setting('test.uid')::uuid$$;
      grant usage on schema auth to authenticated;
      create table storage.buckets(id text,name text,public boolean,file_size_limit int,allowed_mime_types text[]);
      create table storage.objects(bucket_id text,name text);
      alter table storage.objects enable row level security;
      grant usage on schema storage to authenticated;
      grant select on storage.objects to authenticated;
    `);
    for (const file of readdirSync("supabase/migrations").sort()) {
      await db.exec(readFileSync("supabase/migrations/" + file, "utf8"));
    }
    const scalar = async (sql, ...params) =>
      Object.values((await db.query(sql, params)).rows[0])[0];

    await db.exec("set role service_role");

    // 1. Parent request + 10 sequential agent_turn iterations count separately.
    const parentId = crypto.randomUUID();
    assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'agent',null)", a, parentId), "ok");
    for (let i = 0; i < 10; i++) {
      const turnId = crypto.randomUUID();
      assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'agent_turn',$3)", a, turnId, parentId), "ok");
      // Duplicate retry of the same turnId returns 'duplicate'.
      assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'agent_turn',$3)", a, turnId, parentId), "duplicate");
      await db.query("update public.agent_tasks set status='done' where user_id=$1 and id=$2", [a, turnId]);
      await scalar("select public.forge_record_usage($1,$2,0,100,200,'cloudflare-workers-ai',$3)", a, turnId, DEFAULT_WORKERS_AI_MODEL);
    }

    // Reconciling same usage row is idempotent and keeps the higher token count.
    await scalar("select public.forge_record_usage($1,$2,0,150,250,'cloudflare-workers-ai',$3)", a, parentId, DEFAULT_WORKERS_AI_MODEL);
    await scalar("select public.forge_record_usage($1,$2,0,50,50,'cloudflare-workers-ai',$3)", a, parentId, DEFAULT_WORKERS_AI_MODEL);
    const parentTokens = await db.query(
      "select input_tokens, output_tokens from public.usage_records where user_id=$1 and task_id=$2 and step=0",
      [a, parentId],
    );
    assert.equal(parentTokens.rows[0].input_tokens, 150);
    assert.equal(parentTokens.rows[0].output_tokens, 250);

    // 2. Heartbeat prevents stale reaping on an active task older than 3 minutes created_at.
    await db.query(
      "update public.agent_tasks set created_at = now() - interval '4 minutes', updated_at = now() - interval '4 minutes' where user_id=$1 and id=$2",
      [a, parentId],
    );
    assert.equal(await scalar("select public.forge_heartbeat($1,$2)", a, parentId), true);

    const statusBeforeReap = await scalar("select public.forge_quota_status($1)", a);
    assert.equal(statusBeforeReap.dailyUsed, 1);
    assert.equal(statusBeforeReap.iterationsDailyUsed, 10);
    assert.equal(statusBeforeReap.concurrentUsed, 1);
    assert.equal(statusBeforeReap.completed24h, 10);
    assert.equal(statusBeforeReap.providerCalls24h, 11);
    assert.equal(Number(statusBeforeReap.reportedTokens24h), 3400);
    assert.equal(statusBeforeReap.limitScope, "global-default");

    // 3. Stale task without heartbeat (> 3 min) is reaped and releases concurrency slot.
    const staleId = crypto.randomUUID();
    assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'assistant',null)", a, staleId), "ok");
    await db.query(
      "update public.agent_tasks set created_at = now() - interval '5 minutes', updated_at = now() - interval '5 minutes' where user_id=$1 and id=$2",
      [a, staleId],
    );
    const beforeReap = await scalar("select public.forge_quota_status($1)", a);
    assert.equal(beforeReap.staleRunning, 1);

    const freshId = crypto.randomUUID();
    assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'assistant',null)", a, freshId), "ok");
    const staleRow = await db.query("select status from public.agent_tasks where user_id=$1 and id=$2", [a, staleId]);
    assert.equal(staleRow.rows[0].status, "failed");
    const parentRow = await db.query("select status from public.agent_tasks where user_id=$1 and id=$2", [a, parentId]);
    assert.equal(parentRow.rows[0].status, "running");

    // 4. Configurable per-user limits override global defaults cleanly.
    await db.query(
      "insert into public.user_usage_limits(user_id, daily_requests, daily_iterations, concurrent) values($1, 2, 10, 3)",
      [a],
    );
    const customStatus = await scalar("select public.forge_quota_status($1)", a);
    assert.equal(customStatus.dailyLimit, 2);
    assert.equal(customStatus.iterationsDailyLimit, 10);
    assert.equal(customStatus.concurrentLimit, 3);
    assert.equal(customStatus.limitScope, "per-user");
    assert.equal(await scalar("select public.forge_reserve_v2($1,$2,'assistant',null)", a, crypto.randomUUID()), "limited");
    // User B still has global default limits.
    const userBStatus = await scalar("select public.forge_quota_status($1)", b);
    assert.equal(userBStatus.dailyLimit, 200);
    assert.equal(userBStatus.limitScope, "global-default");

    // 5. Security: authenticated role cannot invoke privileged RPCs or read user B's limits.
    await db.exec(`set role authenticated; set test.uid='${b}'`);
    assert.equal(await scalar("select count(*)::int from public.user_usage_limits"), 0);
    await assert.rejects(() => db.query("select public.forge_reserve_v2($1,$2,'agent',null)", [b, crypto.randomUUID()]), /permission denied/);
    await assert.rejects(() => db.query("select public.forge_heartbeat($1,$2)", [b, parentId]), /permission denied/);
    await assert.rejects(() => db.query("select public.forge_record_usage($1,$2,0,1,1,'x','y')", [b, parentId]), /permission denied/);

    // 6. Verify RLS initplan optimization on runtime_* and cloud_* policies (no bare auth.uid()).
    await db.exec("set role service_role");
    const policies = await db.query(`
      select tablename, policyname, qual, with_check
      from pg_policies
      where schemaname = 'public'
        and tablename in (
          'runtime_sessions', 'runtime_events',
          'cloud_sandboxes', 'cloud_usage_ledger', 'cloud_checkpoints',
          'cloud_artifacts', 'cloud_audit_log', 'user_usage_limits'
        )
    `);
    assert.ok(policies.rows.length >= 8);
    for (const p of policies.rows) {
      for (const expr of [p.qual, p.with_check].filter(Boolean)) {
        const stripped = String(expr).replace(/\(\s*select\s+auth\.uid\(\)(?:\s+as\s+\w+)?\s*\)/gi, "");
        assert.doesNotMatch(
          stripped,
          /auth\.uid\(\)/i,
          `Bare auth.uid() found in policy ${p.tablename}.${p.policyname}: ${expr}`,
        );
      }
    }
  } finally {
    await db.close();
  }
});

test("Inference interface strictly keeps Qwen free-only and blocks paid/unknown providers", async () => {
  const router = new InferenceRouter([cloudflareWorkersAiAdapter]);
  const resolved = router.resolve({
    model: DEFAULT_WORKERS_AI_MODEL,
    structured: true,
    tools: [],
    freeOnly: true,
  });
  assert.equal(resolved.provider.id, "cloudflare-workers-ai");
  assert.equal(resolved.descriptor.pricing.tier, "free");

  assert.throws(
    () => router.resolve({ model: "velona/paid-model", freeOnly: true }),
    (err) => err.code === "unconfigured" && err.status === 403,
  );

  const mockPaidRouter = new InferenceRouter([
    {
      id: "future-paid-mock",
      tier: "paid",
      supportsModel: (m) => m === "mock/paid-1",
      getModelDescriptor: () => ({
        id: "mock/paid-1",
        provider: "future-paid-mock",
        capabilities: {
          streaming: true,
          structuredOutputs: false,
          toolCalling: false,
          vision: false,
          reasoning: false,
          maxInputTokens: 32000,
          maxOutputTokens: 4096,
        },
        pricing: {
          tier: "paid",
          inputCostPerMillionUsd: 1,
          outputCostPerMillionUsd: 2,
          dailySpendLimitUsd: 5,
        },
      }),
      complete: async () => {
        throw new Error("Should never execute in free-only mode");
      },
    },
  ]);

  assert.throws(
    () => mockPaidRouter.resolve({ model: "mock/paid-1", freeOnly: true }),
    (err) => err.code === "spend_limit" && err.status === 403,
  );
  assert.throws(
    () => mockPaidRouter.resolve({ model: "mock/paid-1", structured: true, freeOnly: false }),
    (err) => err.code === "unsupported_capability" && err.status === 400,
  );
  assert.equal(
    estimateCostUsd(
      { inputTokens: 1_000_000, outputTokens: 500_000, estimatedInputTokens: 0, estimatedOutputTokens: 0 },
      { tier: "paid", inputCostPerMillionUsd: 1, outputCostPerMillionUsd: 2 },
    ),
    2,
  );
  assert.equal(
    estimateCostUsd(
      { inputTokens: 1_000_000, outputTokens: 500_000, estimatedInputTokens: 0, estimatedOutputTokens: 0 },
      { tier: "free", inputCostPerMillionUsd: 10, outputCostPerMillionUsd: 10 },
    ),
    0,
  );
});

test("Structured diagnostics redact secrets", () => {
  const captured = [];
  const orig = console.info;
  console.info = (msg) => captured.push(String(msg));
  try {
    logDiagnosticEvent("info", {
      scope: "inference",
      event: "test_call",
      requestId: "req-123",
      errorCategory: "Bearer supersecret sk-abcdef123456 sb_secret_xyz",
      durationMs: 42.349,
      inputTokens: 120,
      outputTokens: 60,
    });
  } finally {
    console.info = orig;
  }
  assert.equal(captured.length, 1);
  assert.doesNotMatch(captured[0], /supersecret|sk-abcdef|sb_secret_xyz/);
  assert.match(captured[0], /\[REDACTED\]/);
  assert.match(captured[0], /"durationMs":42\.35/);
});

test("SSE and HTTP error handling: HTML 502/504, 429 metadata, corrupted SSE, and idempotent GET retries", async () => {
  // HTML 502 response must NOT throw SyntaxError.
  const html502 = new Response("<html>502 Bad Gateway</html>", {
    status: 502,
    headers: { "Content-Type": "text/html" },
  });
  await assert.rejects(
    () => readModelTurn(html502, new AbortController().signal),
    (err) => err.status === 502 && /HTTP 502/.test(err.message),
  );

  // 429 structured metadata preserved.
  const rate429 = new Response(
    JSON.stringify({
      error: "Workers AI daily free allocation exhausted",
      code: "provider_exhausted",
      scope: "provider_exhaustion",
      resetsAt: "2026-12-28T00:00:00.000Z",
    }),
    { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "120" } },
  );
  await assert.rejects(
    () => readModelTurn(rate429, new AbortController().signal),
    (err) =>
      err.status === 429 &&
      err.code === "provider_exhausted" &&
      err.scope === "provider_exhaustion" &&
      err.retryAfterSeconds === 120,
  );

  // Corrupted SSE frame produces clean error.
  const badStream = new Response("data: {not-json}\n\n", {
    status: 200,
    headers: { "Content-Type": MODEL_TURN_STREAM },
  });
  await assert.rejects(
    () => readModelTurn(badStream, new AbortController().signal),
    (err) => err.code === "invalid_output",
  );

  // Stream cancel exits cleanly without unhandled errors.
  const res = streamModelTurn(
    new AbortController().signal,
    async (sig) => {
      await new Promise((r) => setTimeout(r, 80));
      sig.throwIfAborted();
      return { ok: true };
    },
    () => ({ error: "aborted", status: 499 }),
    20,
  );
  await res.body.cancel();

  // cloud.ts api() retries transient 503 for GET, NEVER for POST.
  const origFetch = globalThis.fetch;
  try {
    let getCalls = 0;
    globalThis.fetch = async () => {
      getCalls += 1;
      return getCalls === 1
        ? new Response("<html>503</html>", { status: 503 })
        : new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const ok = await api("u1", "usage", "GET", undefined, {}, { redirectOnAuthError: false });
    assert.equal(ok.ok, true);
    assert.equal(getCalls, 2);

    let postCalls = 0;
    globalThis.fetch = async () => {
      postCalls += 1;
      return new Response("<html>502</html>", { status: 502 });
    };
    await assert.rejects(
      () => api("u1", "records", "POST", { x: 1 }, {}, { redirectOnAuthError: false }),
      (err) => err.status === 502,
    );
    assert.equal(postCalls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Route Engine handles all 4 mandatory Phase 2.7.1 prompts accurately", () => {
  const p1 = classifyPrompt({ prompt: "Explain artificial intelligence in simple words." });
  assert.equal(p1.pipeline, "assistant");
  assert.equal(p1.category, "conversation");

  const p2 = classifyPrompt({ prompt: "Build a modern fruit store website with a working shopping cart." });
  assert.equal(p2.pipeline, "agent");
  assert.equal(p2.category, "software_development");

  const p3 = classifyPrompt({
    prompt: "Improve the existing website and add a checkout page.",
    hasActiveProject: true,
    projectFileCount: 3,
  });
  assert.equal(p3.pipeline, "agent");
  assert.equal(p3.category, "project_modification");

  const p3b = classifyPrompt({
    prompt: "Improve the existing website.",
    hasActiveProject: true,
    projectFileCount: 3,
  });
  assert.equal(p3b.pipeline, "agent");
  assert.equal(p3b.category, "project_modification");

  const p4 = classifyPrompt({
    prompt: "Fix all errors in the current project.",
    hasActiveProject: true,
    projectFileCount: 4,
  });
  assert.equal(p4.pipeline, "agent");
  assert.equal(p4.category, "debugging");
});

test("runLinuxChatAgent sends idempotent turnId across retries and checks missing checkout.html link", async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();
  try {
    const turnIds = [];
    let sawMissingPageHint = false;
    const never = async () => {
      throw new Error("Unexpected Linux boot for static store");
    };
    const runtime = {
      getSnapshot: () => ({
        state: "uninitialized",
        storageBackend: "opfs",
        metrics: { allocatedMemoryMb: 64 },
      }),
      start: never,
      exec: never,
      syncFilesToGuest: never,
      readFileFromGuest: never,
    };
    const script = [
      { path: "index.html", content: '<!doctype html><html><body><h1>Fruit Store</h1><a href="checkout.html">Checkout</a><script src="app.js"></script></body></html>' },
      { path: "app.js", content: "const cart = []; console.log(cart.length);" },
      { path: "checkout.html", content: "<!doctype html><html><body><h1>Checkout</h1></body></html>" },
    ];
    let fileIdx = 0;
    let firstAttempt = true;
    const result = await runLinuxChatAgent({
      userId: "store-271",
      conversationId: "conv-271",
      sessionId: "00000000-0000-4000-8000-000000000271",
      prompt: "Build a modern fruit store website with a working shopping cart and checkout page.",
      signal: new AbortController().signal,
      onProgress: () => {},
      runtimeOverride: runtime,
      fetchImpl: async (_url, init) => {
        const payload = JSON.parse(String(init.body));
        turnIds.push(payload.turnId);
        if (String(init.body).includes("Linked HTML page(s) are missing: checkout.html")) {
          sawMissingPageHint = true;
        }
        if (firstAttempt) {
          firstAttempt = false;
          return new Response("<html>502 Bad Gateway</html>", { status: 502 });
        }
        const f = script[fileIdx++];
        return new Response(
          JSON.stringify({
            ok: true,
            text: f ? "" : "Built fruit store and checkout page.",
            toolCalls: f
              ? [{ id: f.path, type: "function", function: { name: "write_file", arguments: JSON.stringify(f) } }]
              : [],
          }),
        );
      },
    });
    assert.ok(turnIds[0]);
    assert.equal(turnIds[0], turnIds[1], "Retry must reuse the same idempotent turnId");
    assert.equal(sawMissingPageHint, true);
    assert.equal(result.commandsExecuted, 0);
    assert.equal(result.changedFiles.length, 3);
    assert.ok(result.artifacts.some((a) => a.kind === "preview" && a.status === "ready"));
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test("Data Controls isolate short user IDs cleanly between cache and Linux runtime clears", async () => {
  const prevStorage = globalThis.localStorage;
  const prevIdb = globalThis.indexedDB;
  globalThis.localStorage = createMemoryStorage();
  globalThis.indexedDB = new IDBFactory();
  try {
    localStorage.setItem("forge:offline:u1", '{"a":1}');
    localStorage.setItem("forge:offline:u10", '{"b":2}');
    localStorage.setItem("orivelo:runtime:u1", '{"s":1}');
    localStorage.setItem("orivelo:runtime:u10", '{"s":2}');

    await clearUserLocalCacheLocal("u1");
    assert.equal(localStorage.getItem("forge:offline:u1"), null);
    assert.equal(localStorage.getItem("forge:offline:u10"), '{"b":2}');
    // Linux runtime state stays intact when only clearing local cache.
    assert.equal(localStorage.getItem("orivelo:runtime:u1"), '{"s":1}');

    await clearUserLinuxRuntimeLocal("u1");
    assert.equal(localStorage.getItem("orivelo:runtime:u1"), null);
    assert.equal(localStorage.getItem("orivelo:runtime:u10"), '{"s":2}');
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.indexedDB = prevIdb;
  }
});
