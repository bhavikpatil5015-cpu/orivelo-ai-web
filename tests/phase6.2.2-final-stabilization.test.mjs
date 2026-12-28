import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import {
  claimBrowserTaskLease,
  consumeBrowserApproval,
  createBrowserTaskWithLease,
  requestCancelBrowserTaskPersisted,
  requestPauseBrowserTaskPersisted,
  resetBrowserStoreForTests,
  resumeBrowserTaskPersisted,
  saveBrowserTask,
} from "../src/server/browser-store.ts";
import {
  resetBrowserTasksForTests,
  resumePausedBrowserTask,
  runBrowserTask,
} from "../src/server/browser-agent.ts";
import {
  resetBrowserSessionStateForTests,
  createOrRestoreBrowserSession,
} from "../src/server/browser-session.ts";
import {
  estimateWorkersAiNeurons,
  runWorkersAiCompletion,
  workersAiQuota,
} from "../src/server/workers-ai.ts";

async function createMigratedDb() {
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create table if not exists auth.users (id uuid primary key);
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role bypassrls; end if;
    end $$;
  `);
  for (const file of [
    "20261228200000_browser_foundation.sql",
    "20261228220000_browser_phase62_hardening.sql",
    "20261228233000_browser_phase621_stabilization.sql",
    "20261228235500_browser_phase622_final_stabilization.sql",
  ]) {
    await db.exec(
      readFileSync(new URL(`../supabase/migrations/${file}`, import.meta.url), "utf8"),
    );
  }
  return db;
}

test("PostgreSQL Phase 6.2.2 migration fails closed on ALL malformed/missing/negative/expired approvals", async () => {
  const db = await createMigratedDb();
  try {
    const userA = "11111111-1111-4111-8111-111111111111";
    await db.exec(`insert into auth.users (id) values ('${userA}')`);
    await db.exec(`set role service_role;`);

    const badApprovals = [
      ["missing_exp", `{"id":"a1","action":{"type":"click","ref":"e1"}}`],
      ["null_exp", `{"id":"a2","action":{"type":"click","ref":"e1"},"expiresAt":null}`],
      ["string_exp", `{"id":"a3","action":{"type":"click","ref":"e1"},"expiresAt":"not-a-number"}`],
      ["string_digits_exp", `{"id":"a4","action":{"type":"click","ref":"e1"},"expiresAt":"9999999999999"}`],
      ["float_exp", `{"id":"a5","action":{"type":"click","ref":"e1"},"expiresAt":1799999999999.5}`],
      ["zero_exp", `{"id":"a6","action":{"type":"click","ref":"e1"},"expiresAt":0}`],
      ["negative_exp", `{"id":"a7","action":{"type":"click","ref":"e1"},"expiresAt":-1000}`],
      ["far_future_exp", `{"id":"a8","action":{"type":"click","ref":"e1"},"expiresAt":9999999999999}`],
      ["bool_exp", `{"id":"a9","action":{"type":"click","ref":"e1"},"expiresAt":true}`],
      ["bad_action", `{"id":"a10","action":{"notType":"click"},"expiresAt":${Date.now() + 60_000}}`],
      ["expired_exp", `{"id":"a11","action":{"type":"click","ref":"e1"},"expiresAt":${Date.now() - 5_000}}`],
    ];

    for (const [idx, [label, json]] of badApprovals.entries()) {
      const taskId = `t-bad-${idx}`;
      const apprId = `a${idx + 1}`;
      await db.query(
        `insert into public.browser_tasks (task_id, user_id, conversation_id, goal, status, pending_approval)
         values ($1, $2, 'c1', 'Bad approval test', 'awaiting_approval', $3::jsonb)`,
        [taskId, userA, json],
      );
      const res = await db.query(
        `select * from public.browser_consume_approval($1, $2, $3)`,
        [taskId, userA, apprId],
      );
      assert.equal(res.rows[0].consumed, false, `Expected rejected for ${label}`);
      const row = await db.query(
        `select status, pending_approval, pause_requested, checkpoint_revision from public.browser_tasks where task_id = $1`,
        [taskId],
      );
      assert.equal(row.rows[0].status, "paused", `Expected paused for ${label}`);
      assert.equal(row.rows[0].pending_approval, null, `Expected cleared pending_approval for ${label}`);
      assert.equal(row.rows[0].pause_requested, true);
      assert.ok(Number(row.rows[0].checkpoint_revision) >= 1);
    }

    // Valid future approval succeeds ONCE and blocks replay
    const validExp = Date.now() + 10 * 60_000;
    await db.query(
      `insert into public.browser_tasks (task_id, user_id, conversation_id, goal, status, pending_approval)
       values ('t-good-appr', $1, 'c1', 'Good', 'awaiting_approval', $2::jsonb)`,
      [userA, JSON.stringify({ id: "appr-ok", action: { type: "click", ref: "e1" }, expiresAt: validExp })],
    );
    const ok1 = await db.query(
      `select * from public.browser_consume_approval('t-good-appr', $1, 'appr-ok')`,
      [userA],
    );
    assert.equal(ok1.rows[0].consumed, true);
    assert.equal(ok1.rows[0].action_json.type, "click");

    const replay = await db.query(
      `select * from public.browser_consume_approval('t-good-appr', $1, 'appr-ok')`,
      [userA],
    );
    assert.equal(replay.rows[0].consumed, false);
  } finally {
    await db.close();
  }
});

test("PostgreSQL Phase 6.2.2 enforces atomic pause/resume lease handoff, rejects legacy bypass, and preserves terminal immutability", async () => {
  const db = await createMigratedDb();
  try {
    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    await db.exec(`insert into auth.users (id) values ('${userA}'), ('${userB}')`);
    await db.exec(`set role service_role;`);

    // Create task (token=1, rev=1)
    const created = await db.query(
      `select * from public.browser_create_task_with_lease('t-pr', $1, 'c1', 'Pause/resume test', 6, 't-pr', 'iso-1', 60)`,
      [userA],
    );
    assert.equal(created.rows[0].created, true);

    // Pause releases lease cleanly and bumps rev 1 -> 2
    const paused = await db.query(
      `select * from public.browser_request_pause('t-pr', $1)`,
      [userA],
    );
    assert.equal(paused.rows[0].applied, true);
    assert.equal(paused.rows[0].effective_status, "paused");
    assert.equal(Number(paused.rows[0].checkpoint_revision), 2);

    const afterPause = await db.query(
      `select lease_owner, lease_expires_at from public.browser_tasks where task_id = 't-pr'`,
    );
    assert.equal(afterPause.rows[0].lease_owner, null);
    assert.equal(afterPause.rows[0].lease_expires_at, null);

    // Stale iso-1 cannot write after pause
    const staleAfterPause = await db.query(
      `select * from public.browser_save_checkpoint_fenced(
        't-pr', $1, 'c1', null, null, 'Goal', '[]'::jsonb,
        'running', null, 1, 6, 'https://example.com/', 'Ex', '[]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null, '[]'::jsonb, null, null,
        false, false, 't-pr', 100, 'iso-1', 1, 1, 60
      )`,
      [userA],
    );
    assert.equal(staleAfterPause.rows[0].saved, false);

    // claim_task_lease_v2 refuses paused task (must use browser_resume_task)
    const grabPaused = await db.query(
      `select * from public.browser_claim_task_lease_v2('t-pr', $1, 'iso-2', 60)`,
      [userA],
    );
    assert.equal(grabPaused.rows[0].acquired, false);
    assert.equal(grabPaused.rows[0].conflict_reason, "paused");

    // Cross-user resume denied
    await assert.rejects(() =>
      db.query(`select * from public.browser_resume_task('t-pr', $1, 'iso-b', 60)`, [userB]),
    );

    // Atomic resume on isolate 2 succeeds, clears pause_requested, bumps token 1->2 & rev 2->3
    const resumed = await db.query(
      `select * from public.browser_resume_task('t-pr', $1, 'iso-2', 60)`,
      [userA],
    );
    assert.equal(resumed.rows[0].resumed, true);
    assert.equal(resumed.rows[0].current_status, "running");
    assert.equal(resumed.rows[0].pause_requested, false);
    assert.equal(Number(resumed.rows[0].fencing_token), 2);
    assert.equal(Number(resumed.rows[0].checkpoint_revision), 3);

    // Save checkpoint with new token/rev succeeds and advances rev 3->4
    const saved = await db.query(
      `select * from public.browser_save_checkpoint_fenced(
        't-pr', $1, 'c1', null, null, 'Goal', '[]'::jsonb,
        'running', null, 1, 6, 'https://example.com/', 'Ex', '[{"step":1}]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, null, '["appr-kept"]'::jsonb, null, null,
        false, false, 't-pr', 200, 'iso-2', 2, 3, 60
      )`,
      [userA],
    );
    assert.equal(saved.rows[0].saved, true);
    assert.equal(Number(saved.rows[0].checkpoint_revision), 4);

    // Cancel task -> cannot resume cancelled task
    const cancelled = await db.query(
      `select * from public.browser_request_cancel('t-pr', $1)`,
      [userA],
    );
    assert.equal(cancelled.rows[0].effective_status, "cancelled");

    const resumeCancelled = await db.query(
      `select * from public.browser_resume_task('t-pr', $1, 'iso-3', 60)`,
      [userA],
    );
    assert.equal(resumeCancelled.rows[0].resumed, false);
    assert.equal(resumeCancelled.rows[0].conflict_reason, "terminal_state");

    // Verify revoked from authenticated AND service_role
    const privs = await db.query(
      `select has_function_privilege('service_role', 'public.browser_save_checkpoint_safe(text,uuid,text,text,text,text,jsonb,text,integer,integer,text,text,jsonb,jsonb,jsonb,jsonb,jsonb,jsonb,text,boolean,boolean,text,integer,text)', 'EXECUTE') as svc_exec`,
    );
    assert.equal(privs.rows[0].svc_exec, false);

    // Calling as service_role is denied outright
    await assert.rejects(() =>
      db.query(
        `select * from public.browser_save_checkpoint_safe(
          't-pr', $1, 'c1', null, null, 'Goal', '[]'::jsonb,
          'running', 2, 6, 'https://example.com/', 'Ex', '[]'::jsonb,
          '[]'::jsonb, '[]'::jsonb, null, '[]'::jsonb, null, null,
          false, false, 't-pr', 300, 'iso-2'
        )`,
        [userA],
      ),
    );

    // Even as owner, legacy 24-arg `browser_save_checkpoint_safe` returns disabled
    await db.exec(`reset role;`);
    const legacyCall = await db.query(
      `select * from public.browser_save_checkpoint_safe(
        't-pr', $1, 'c1', null, null, 'Goal', '[]'::jsonb,
        'running', 2, 6, 'https://example.com/', 'Ex', '[]'::jsonb,
        '[]'::jsonb, '[]'::jsonb, null, '[]'::jsonb, null, null,
        false, false, 't-pr', 300, 'iso-2'
      )`,
      [userA],
    );
    assert.equal(legacyCall.rows[0].saved, false);
    assert.equal(legacyCall.rows[0].conflict_reason, "legacy_rpc_disabled");
    const rlsRow = await db.query(
      `select consumed_approval_ids from public.browser_tasks where task_id = 't-pr'`,
    );
    assert.deepEqual(rlsRow.rows[0].consumed_approval_ids, ["appr-kept"]);
  } finally {
    await db.close();
  }
});

test("memory-fallback parity: malformed approval, atomic pause/resume handoff, and session cleanup on finish", async () => {
  resetBrowserStoreForTests();
  resetBrowserTasksForTests();
  resetBrowserSessionStateForTests();

  const base = {
    taskId: "mem-622-1",
    userId: "user-1",
    conversationId: "conv-1",
    goal: "Pause and resume cleanly",
    plan: [],
    status: "running",
    step: 0,
    maxSteps: 4,
    checkpoints: [],
    evidence: [],
    actionEvidence: [],
    seenSignatures: [],
    consumedApprovalIds: [],
    pauseRequested: false,
    cancelRequested: false,
    durationMs: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await createBrowserTaskWithLease(base, "iso-1", 60);
  const paused = await requestPauseBrowserTaskPersisted("user-1", "mem-622-1");
  assert.equal(paused.applied, true);

  // claim_task_lease_v2 refuses paused task
  const claim = await claimBrowserTaskLease("user-1", "mem-622-1", "iso-2", 60);
  assert.equal(claim.acquired, false);
  assert.equal(claim.conflictReason, "paused");

  // resumeBrowserTaskPersisted succeeds on isolate 2 with bumped token & revision
  const resumed = await resumeBrowserTaskPersisted("user-1", "mem-622-1", "iso-2", 60);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.fencingToken, 2);
  assert.equal(resumed.checkpointRevision, paused.checkpointRevision + 1);

  // Missing expiresAt fails closed
  await saveBrowserTask(
    {
      ...base,
      status: "awaiting_approval",
      step: 1,
      leaseOwner: "iso-2",
      leaseFencingToken: resumed.fencingToken,
      checkpointRevision: resumed.checkpointRevision,
      pendingApproval: {
        id: "no-exp",
        action: { type: "click", ref: "e1" },
        reason: "Sensitive",
        url: "https://example.com/",
        createdAt: Date.now(),
      },
    },
    { requireLease: true },
  );
  const bad = await consumeBrowserApproval("user-1", "mem-622-1", "no-exp");
  assert.equal(bad.consumed, false);

  // Cancel prevents resuming
  await requestCancelBrowserTaskPersisted("user-1", "mem-622-1");
  await assert.rejects(
    () => resumePausedBrowserTask("user-1", "mem-622-1", new AbortController().signal),
    /Cannot resume task/,
  );

  // Verify browser session closes cleanly when task completes
  let closed = false;
  const fakePage = {
    url: () => "https://example.com/",
    title: async () => "Example",
    setViewport: async () => {},
    setJavaScriptEnabled: async () => {},
    setRequestInterception: async () => {},
    on: () => {},
    bringToFront: async () => {},
    close: async () => {},
  };
  const session = await createOrRestoreBrowserSession("user-1", {
    launcher: {
      launch: async () => ({
        connected: true,
        pages: async () => [fakePage],
        newPage: async () => fakePage,
        close: async () => { closed = true; },
      }),
    },
  });
  let deciderCalls = 0;
  const finished = await runBrowserTask({
    taskId: "mem-622-done",
    userId: "user-1",
    conversationId: "conv-1",
    goal: "Complete and release session",
    signal: new AbortController().signal,
    onProgress: () => {},
    sessionFactory: async () => session,
    actionExecutor: async (_s, action) => ({
      action,
      status: "ok",
      verified: true,
      message: "Clicked target",
      beforeUrl: "https://example.com/",
      afterUrl: "https://example.com/",
      stateChanged: true,
      durationMs: 12,
    }),
    decider: async () => {
      deciderCalls += 1;
      if (deciderCalls === 1) return { action: { type: "click_at", x: 500, y: 500, normalized: true } };
      return { done: true, summary: "Done cleanly." };
    },
  });
  assert.equal(finished.task.status, "completed");
  assert.equal(finished.task.leaseOwner, undefined);
  assert.equal(closed, true);
});

test("Qwen Workers AI adapter validates synthetic image payload and accurately accounts for image tokens", async () => {
  workersAiQuota.reset();
  // Minimal valid 1x1 JPEG base64 header/footer
  const tinyJpeg =
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=";
  let payloadSeen = null;
  const binding = {
    run: async (_model, payload) => {
      payloadSeen = payload;
      return {
        response: '{"done":true,"summary":"Identified visual target."}',
        usage: null,
      };
    },
  };
  const out = await runWorkersAiCompletion(
    "@cf/qwen/qwen3.8-27b",
    [{ role: "user", content: "Locate the target button." }],
    new AbortController().signal,
    () => {},
    {
      binding,
      structured: true,
      allowContinuation: false,
      imageDataUrl: `data:image/jpeg;base64,${tinyJpeg}`,
    },
  );
  assert.ok(Array.isArray(payloadSeen.messages[0].content));
  assert.equal(payloadSeen.messages[0].content[1].type, "image_url");
  assert.ok(out.estimatedInput >= 768);
  assert.ok(out.estimatedNeurons >= estimateWorkersAiNeurons(768, 1));
});
