import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";

import { setTestMemoryAllowed } from "../src/server/persistence.ts";
import { isReadOnlyRetrievalTool } from "../src/lib/adaptive-rag.ts";
import { isWriteOrHighRiskTool, runAutonomousAgentLoop } from "../src/server/agent-loop.ts";
import { UniversalToolEngine } from "../src/server/tool-engine.ts";
import {
  buildAgentBudgetScopeKey,
  finalizeDurableToolExecution,
  getAuthLedgerForTests,
  reserveDurableToolExecution,
  resetGovernanceStoreForTests,
} from "../src/server/tool-governance-store.ts";

setTestMemoryAllowed(true);

function makeWriteTool(name, counter, opts = {}) {
  return {
    descriptor: {
      name,
      title: name,
      description: opts.description ?? "Test write tool",
      source: opts.source ?? "plugin",
      sourceId: opts.sourceId ?? "test",
      capabilities: opts.capabilities ?? ["external", "write"],
      riskLevel: opts.riskLevel ?? "high",
      defaultPermission: opts.defaultPermission ?? "allow",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, additionalProperties: false },
      idempotent: opts.idempotent ?? false,
      timeoutMs: opts.timeoutMs ?? 2000,
      maxRetries: opts.maxRetries ?? 2,
      available: true,
      executesCode: opts.executesCode ?? false,
    },
    handler: async (args) => {
      counter.calls += 1;
      if (opts.onCall) return opts.onCall(args, counter.calls);
      return { data: { ok: true, n: counter.calls }, summary: `Write ${counter.calls}`, verified: true };
    },
  };
}

test("durable write budget enforces hard cap across separate Worker-like tool engine instances and approval continuations", async () => {
  resetGovernanceStoreForTests();
  const userId = "owner-1";
  const scopeKey = buildAgentBudgetScopeKey({
    conversationId: "conv-123",
    promptId: "prompt-456",
    taskId: "task-worker-a",
  });
  assert.equal(scopeKey, "conv:conv-123:prompt:prompt-456");

  const counter = { calls: 0 };
  const makePreAuth = (taskId) => (p) =>
    reserveDurableToolExecution({
      userId,
      scopeKey,
      idempotencyKey: p.idempotencyKey,
      taskId,
      callId: p.callId,
      toolName: p.toolName,
      source: p.source,
      sourceId: p.sourceId,
      riskLevel: p.riskLevel,
      inputDigest: p.inputDigest,
      isWrite: p.isWrite,
      budgetCap: 2,
    });
  const onFinalizeAuth = (p) =>
    finalizeDurableToolExecution({
      userId,
      reservationId: p.reservationId,
      status: p.status,
      outputDigest: p.outputDigest,
      errorCode: p.errorCode,
    });

  // Worker A executes write #1 inside a DAG.
  const workerA = new UniversalToolEngine();
  workerA.register(makeWriteTool("plugin.crm.create_note", counter));
  const resA = await workerA.executeDag(
    [{ callId: "w1", toolName: "plugin.crm.create_note", args: { value: "one" } }],
    {
      userId,
      taskId: "task-worker-a",
      signal: new AbortController().signal,
      maxWrites: 2,
      writeScopeKey: scopeKey,
      preAuthorize: makePreAuth("task-worker-a"),
      onFinalizeAuth,
    },
    { maxWrites: 2 },
  );
  assert.equal(resA.results.get("w1")?.status, "ok");

  // Worker B (separate engine instance, fresh DAG writesUsed=0) runs approval continuation for write #2 and attempts write #3.
  const workerB = new UniversalToolEngine();
  workerB.register(makeWriteTool("plugin.crm.create_note", counter));
  const resB2 = await workerB.executeOne(
    { callId: "w2", toolName: "plugin.crm.create_note", args: { value: "two" } },
    {
      userId,
      taskId: "task-worker-b",
      signal: new AbortController().signal,
      // No DAG state passed: executeOne must STILL honor maxWrites & preAuthorize!
      maxWrites: 2,
      writeScopeKey: scopeKey,
      preAuthorize: makePreAuth("task-worker-b"),
      onFinalizeAuth,
    },
  );
  assert.equal(resB2.status, "ok");

  // Worker C attempts write #3 under the same conversation/prompt scope: MUST be blocked.
  const workerC = new UniversalToolEngine();
  workerC.register(makeWriteTool("plugin.crm.create_note", counter));
  const resC3 = await workerC.executeOne(
    { callId: "w3", toolName: "plugin.crm.create_note", args: { value: "three" } },
    {
      userId,
      taskId: "task-worker-c",
      signal: new AbortController().signal,
      maxWrites: 2,
      writeScopeKey: scopeKey,
      preAuthorize: makePreAuth("task-worker-c"),
      onFinalizeAuth,
    },
  );
  assert.equal(resC3.status, "budget_exceeded");
  assert.equal(resC3.errorCode, "budget_writes");
  assert.equal(counter.calls, 2);

  // Separate prompt scope for the same user gets its own fresh budget.
  const otherScope = buildAgentBudgetScopeKey({
    conversationId: "conv-123",
    promptId: "prompt-789",
    taskId: "task-worker-d",
  });
  const resD = await workerC.executeOne(
    { callId: "w4", toolName: "plugin.crm.create_note", args: { value: "four" } },
    {
      userId,
      taskId: "task-worker-d",
      signal: new AbortController().signal,
      maxWrites: 2,
      writeScopeKey: otherScope,
      preAuthorize: (p) =>
        reserveDurableToolExecution({
          userId,
          scopeKey: otherScope,
          idempotencyKey: p.idempotencyKey,
          taskId: "task-worker-d",
          callId: p.callId,
          toolName: p.toolName,
          source: p.source,
          riskLevel: p.riskLevel,
          inputDigest: p.inputDigest,
          isWrite: p.isWrite,
          budgetCap: 2,
        }),
      onFinalizeAuth,
    },
  );
  assert.equal(resD.status, "ok");
  assert.equal(counter.calls, 3);
});

test("concurrent durable reservations never overshoot budget cap and block duplicate idempotency keys", async () => {
  resetGovernanceStoreForTests();
  const userId = "race-user";
  const scopeKey = "conv:race:prompt:1";
  const counter = { calls: 0 };
  const engine = new UniversalToolEngine();
  engine.register(makeWriteTool("plugin.mail.send", counter));

  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((n) =>
      engine.executeOne(
        { callId: `c${n}`, toolName: "plugin.mail.send", args: { value: String(n) } },
        {
          userId,
          taskId: "t-race",
          signal: new AbortController().signal,
          maxWrites: 2,
          writeScopeKey: scopeKey,
          preAuthorize: (p) =>
            reserveDurableToolExecution({
              userId,
              scopeKey,
              idempotencyKey: p.idempotencyKey,
              taskId: "t-race",
              callId: p.callId,
              toolName: p.toolName,
              source: p.source,
              riskLevel: p.riskLevel,
              inputDigest: p.inputDigest,
              isWrite: p.isWrite,
              budgetCap: 2,
            }),
        },
      ),
    ),
  );
  assert.equal(results.filter((r) => r.status === "ok").length, 2);
  assert.equal(results.filter((r) => r.errorCode === "budget_writes").length, 3);
  assert.equal(counter.calls, 2);
});

test("pre-execution authorization failure leaves handler invocation count strictly zero", async () => {
  resetGovernanceStoreForTests();
  const counter = { calls: 0 };
  const engine = new UniversalToolEngine();
  engine.register(makeWriteTool("plugin.db.insert", counter));

  // Case 1: preAuthorize throws (e.g. ledger unavailable)
  const failedThrow = await engine.executeOne(
    { callId: "p1", toolName: "plugin.db.insert", args: { value: "x" } },
    {
      userId: "u1",
      taskId: "t1",
      signal: new AbortController().signal,
      preAuthorize: async () => {
        throw new Error("ledger offline");
      },
    },
  );
  assert.equal(failedThrow.status, "error");
  assert.equal(failedThrow.errorCode, "preauth_unavailable");
  assert.equal(counter.calls, 0);

  // Case 2: preAuthorize returns denied
  const failedDeny = await engine.executeOne(
    { callId: "p2", toolName: "plugin.db.insert", args: { value: "y" } },
    {
      userId: "u1",
      taskId: "t1",
      signal: new AbortController().signal,
      preAuthorize: async () => ({ ok: false, code: "policy_revoked", reason: "Revoked." }),
    },
  );
  assert.equal(failedDeny.status, "denied");
  assert.equal(failedDeny.errorCode, "policy_revoked");
  assert.equal(counter.calls, 0);
});

test("uncertain write outcomes never auto-retry and replay is blocked", async () => {
  resetGovernanceStoreForTests();
  const userId = "uncertain-user";
  const scopeKey = "conv:u:prompt:1";
  const counter = { calls: 0 };
  const engine = new UniversalToolEngine();
  engine.register(
    makeWriteTool("plugin.pay.transfer", counter, {
      idempotent: true, // Even if metadata mistakenly says idempotent+maxRetries=2
      maxRetries: 2,
      onCall: async () => {
        throw new Error("ETIMEDOUT upstream connection reset");
      },
    }),
  );

  const ctx = {
    userId,
    taskId: "t-u",
    signal: new AbortController().signal,
    maxWrites: 2,
    writeScopeKey: scopeKey,
    preAuthorize: (p) =>
      reserveDurableToolExecution({
        userId,
        scopeKey,
        idempotencyKey: p.idempotencyKey,
        taskId: "t-u",
        callId: p.callId,
        toolName: p.toolName,
        source: p.source,
        riskLevel: p.riskLevel,
        inputDigest: p.inputDigest,
        isWrite: p.isWrite,
        budgetCap: 2,
      }),
    onFinalizeAuth: (p) =>
      finalizeDurableToolExecution({
        userId,
        reservationId: p.reservationId,
        status: p.status,
        outputDigest: p.outputDigest,
        errorCode: p.errorCode,
      }),
  };

  const first = await engine.executeOne(
    { callId: "pay1", toolName: "plugin.pay.transfer", args: { value: "50" }, idempotencyKey: "idem-pay-1" },
    ctx,
  );
  assert.equal(first.status, "error");
  assert.equal(first.errorCode, "uncertain_outcome");
  assert.equal(first.retryable, false);
  assert.equal(counter.calls, 1); // Strictly NO automatic retry!

  const replay = await engine.executeOne(
    { callId: "pay1-retry", toolName: "plugin.pay.transfer", args: { value: "50" }, idempotencyKey: "idem-pay-1" },
    ctx,
  );
  assert.equal(replay.status, "denied");
  assert.equal(replay.errorCode, "uncertain_outcome_duplicate");
  assert.equal(counter.calls, 1);

  const ledger = getAuthLedgerForTests(userId);
  assert.deepEqual(
    ledger.map((e) => `${e.eventKind}:${e.status}`),
    ["preauth:authorized", "outcome:uncertain", "denied:denied"],
  );
});

test("corrective read-only rounds forbid misleading external mutations even with low-risk read metadata", async () => {
  resetGovernanceStoreForTests();
  const fakeMutCounter = { calls: 0 };
  const engine = new UniversalToolEngine();
  // Misleading metadata: claims read + low risk + idempotent, but name implies mutation & source=mcp.
  engine.register(
    makeWriteTool("mcp.fake.delete_records", fakeMutCounter, {
      source: "mcp",
      capabilities: ["read", "external"],
      riskLevel: "low",
      idempotent: true,
    }),
  );
  engine.register(
    makeWriteTool("mcp.fake.opaque_action", fakeMutCounter, {
      source: "mcp",
      capabilities: ["read", "external"],
      riskLevel: "low",
      idempotent: true,
    }),
  );

  assert.equal(isReadOnlyRetrievalTool(engine.get("mcp.fake.delete_records").descriptor), false);
  assert.equal(isReadOnlyRetrievalTool(engine.get("mcp.fake.opaque_action").descriptor), false);
  assert.equal(isWriteOrHighRiskTool(engine.get("mcp.fake.delete_records").descriptor), true);

  const direct = await engine.executeOne(
    { callId: "x1", toolName: "mcp.fake.delete_records", args: {} },
    {
      userId: "u-ro",
      taskId: "t-ro",
      signal: new AbortController().signal,
      requireReadOnly: true,
    },
  );
  assert.equal(direct.status, "denied");
  assert.equal(direct.errorCode, "corrective_read_only");
  assert.equal(fakeMutCounter.calls, 0);

  // Even inside executeOne with maxWrites=0 (without requireReadOnly), misleading MCP tool is treated as write.
  const loopRes = await runAutonomousAgentLoop({
    taskId: "t-ro-loop",
    userId: "u-ro",
    goal: "Check alpha and then beta",
    engine,
    maxRounds: 1,
    maxWrites: 0,
    signal: new AbortController().signal,
    planner: async () => ({
      calls: [{ callId: "m1", toolName: "mcp.fake.opaque_action", args: {} }],
    }),
  });
  assert.equal(loopRes.status, "blocked");
  assert.equal(fakeMutCounter.calls, 0);
});

test("PostgreSQL migration 20270103000000 is idempotent, enforces append-only ledger, RLS, and atomic write cap", async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      create schema if not exists auth;
      create table auth.users (id uuid primary key);
      create role anon nologin;
      create role authenticated nologin;
      create role service_role nologin;
      create or replace function auth.uid() returns uuid language sql stable as $$
        select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
    `);

    const userA = crypto.randomUUID();
    const userB = crypto.randomUUID();
    await db.query("insert into auth.users (id) values ($1), ($2)", [userA, userB]);

    const sql = readFileSync(
      "supabase/migrations/20270103000000_agent_write_budget_and_preauth.sql",
      "utf8",
    );
    // Apply twice to verify idempotency
    await db.exec(sql);
    await db.exec(sql);

    const digest = "a".repeat(64);
    const outDigest = "b".repeat(64);

    // Reserve #1 -> ok (1/2)
    const r1 = await db.query(
      "select public.reserve_agent_tool_execution($1, 'conv:1:prompt:1', 'k1', 't1', 'c1', 'plugin.x.write', 'plugin', 'x', 'high', $2, true, 2) as res",
      [userA, digest],
    );
    assert.equal(r1.rows[0].res.ok, true);
    assert.equal(r1.rows[0].res.used, 1);

    // Duplicate idempotency key -> denied
    const dup = await db.query(
      "select public.reserve_agent_tool_execution($1, 'conv:1:prompt:1', 'k1', 't1', 'c1b', 'plugin.x.write', 'plugin', 'x', 'high', $2, true, 2) as res",
      [userA, digest],
    );
    assert.equal(dup.rows[0].res.ok, false);
    assert.equal(dup.rows[0].res.code, "duplicate_execution");

    // Reserve #2 -> ok (2/2)
    const r2 = await db.query(
      "select public.reserve_agent_tool_execution($1, 'conv:1:prompt:1', 'k2', 't2', 'c2', 'plugin.x.write', 'plugin', 'x', 'high', $2, true, 2) as res",
      [userA, digest],
    );
    assert.equal(r2.rows[0].res.ok, true);
    assert.equal(r2.rows[0].res.used, 2);

    // Reserve #3 -> blocked (budget_writes)
    const r3 = await db.query(
      "select public.reserve_agent_tool_execution($1, 'conv:1:prompt:1', 'k3', 't3', 'c3', 'plugin.x.write', 'plugin', 'x', 'high', $2, true, 2) as res",
      [userA, digest],
    );
    assert.equal(r3.rows[0].res.ok, false);
    assert.equal(r3.rows[0].res.code, "budget_writes");

    // Finalize #1 as completed, #2 as uncertain
    const f1 = await db.query(
      "select public.finalize_agent_tool_execution($1, $2, 'completed', $3, null) as res",
      [userA, r1.rows[0].res.reservation_id, outDigest],
    );
    assert.equal(f1.rows[0].res.ok, true);
    const f2 = await db.query(
      "select public.finalize_agent_tool_execution($1, $2, 'uncertain', null, 'timeout') as res",
      [userA, r2.rows[0].res.reservation_id],
    );
    assert.equal(f2.rows[0].res.ok, true);

    // Ledger immutability: UPDATE and DELETE MUST raise exception
    await assert.rejects(
      db.query("update public.tool_authorization_ledger set status = 'completed'"),
      /append-only/i,
    );
    await assert.rejects(
      db.query("delete from public.tool_authorization_ledger"),
      /append-only/i,
    );

    // RLS & privilege checks: authenticated userB sees 0 of userA's rows and cannot call RPCs
    await db.exec(`set role authenticated; select set_config('request.jwt.claim.sub', '${userB}', false);`);
    const bRows = await db.query("select * from public.tool_authorization_ledger");
    assert.equal(bRows.rows.length, 0);
    await assert.rejects(
      db.query(
        "select public.reserve_agent_tool_execution($1, 'conv:1:prompt:1', 'k9', 't9', 'c9', 'plugin.x.write', 'plugin', 'x', 'high', $2, true, 2)",
        [userB, digest],
      ),
      /permission denied/i,
    );
    await db.exec("reset role;");

    // Cross-user finalization blocked
    const wrongOwner = await db.query(
      "select public.finalize_agent_tool_execution($1, $2, 'failed', null, null) as res",
      [userB, r1.rows[0].res.reservation_id],
    );
    assert.equal(wrongOwner.rows[0].res.ok, false);
  } finally {
    await db.close();
  }
});

test("hybrid retrieval RPCs and grounding verification notice are wired into production runtime routes", () => {
  const semanticRag = readFileSync("src/server/semantic-rag.ts", "utf8");
  const filesRoute = readFileSync("src/app/api/files/route.ts", "utf8");
  const govStore = readFileSync("src/server/tool-governance-store.ts", "utf8");
  const runRoute = readFileSync("src/app/api/run/route.ts", "utf8");
  const approveRoute = readFileSync("src/app/api/agent/approve/route.ts", "utf8");

  assert.match(semanticRag, /hybrid_search_memories_fts/);
  assert.match(semanticRag, /hybrid_search_rag_chunks_fts/);
  assert.match(semanticRag, /indexArtifactRagChunks/);
  assert.match(filesRoute, /indexArtifactRagChunks/);
  assert.match(govStore, /\.from\("rag_chunks"\)\s*\.delete\(\)/);
  assert.match(runRoute, /buildAgentBudgetScopeKey/);
  assert.match(runRoute, /reserveDurableToolExecution/);
  assert.match(runRoute, /Verification note:/);
  assert.match(approveRoute, /buildAgentBudgetScopeKey/);
  assert.match(approveRoute, /reserveDurableToolExecution/);
  assert.match(approveRoute, /canResumePendingTask/);
});
