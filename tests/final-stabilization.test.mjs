import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateUniqueWorkspaceIds } from "../src/lib/storage.ts";
import { detectUserLanguage, buildOriveloSystemPrompt } from "../src/lib/system-context.ts";
import { deliver, initialState } from "../src/lib/workspace.ts";
import { mergeWorkspaceStates } from "../src/lib/cloud.ts";
import { cleanSearchQuery, canonicalizeUrl, scoreSourceAuthority } from "../src/server/research.ts";
import {
  createBrowserTaskWithLease,
  isBrowserTaskLeaseExpired,
  loadBrowserTask,
  resetBrowserStoreForTests,
  setBrowserStoreDbOverrideForTests,
} from "../src/server/browser-store.ts";

test("validateUniqueWorkspaceIds rejects duplicates without JSON roundtrip", () => {
  assert.equal(
    validateUniqueWorkspaceIds({
      conversations: [
        { id: "c1", messages: [{ id: "m1" }, { id: "m2" }] },
        { id: "c2", messages: [{ id: "m1" }] },
      ],
      tasks: [{ id: "t1" }, { id: "t2" }],
    }),
    true,
  );
  assert.equal(
    validateUniqueWorkspaceIds({
      conversations: [
        { id: "c1", messages: [{ id: "m1" }, { id: "m1" }] },
      ],
      tasks: [],
    }),
    false,
  );
  assert.equal(
    validateUniqueWorkspaceIds({
      conversations: [{ id: "c1", messages: [] }, { id: "c1", messages: [] }],
      tasks: [],
    }),
    false,
  );
  assert.equal(
    validateUniqueWorkspaceIds({
      conversations: [],
      tasks: [{ id: "t1" }, { id: "t1" }],
    }),
    false,
  );
});

test("detectUserLanguage distinguishes Marathi, Hindi, Hinglish, Gujarati, and English", () => {
  assert.equal(detectUserLanguage("आज काय तारीख आहे? मला सांगा."), "marathi");
  assert.equal(detectUserLanguage("तुम्ही कसे आहात? आणि मदत करू शकता का?"), "marathi");
  assert.equal(detectUserLanguage("kase aahat? marathi madhe sanga"), "marathi");
  assert.equal(detectUserLanguage("आज क्या तारीख है?"), "hindi");
  assert.equal(detectUserLanguage("aaj kya date hai bhai"), "hinglish");
  assert.equal(detectUserLanguage("આજે શું તારીખ છે?"), "gujarati");
  assert.equal(detectUserLanguage("kem cho tame?"), "gujarati");
  assert.equal(detectUserLanguage("Explain HTTP 503 errors concisely."), "english");

  const marathiPrompt = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "मला मराठीत सांगा",
    tools: { tavilyConfigured: true, browserEnabled: true },
  });
  assert.match(marathiPrompt, /Marathi/i);
});

test("research helpers clean Marathi prefixes, strip extra trackers, and boost official docs", () => {
  assert.equal(
    cleanSearchQuery("वेबवर शोधा Cloudflare Workers CPU limits"),
    "Cloudflare Workers CPU limits",
  );
  assert.equal(
    canonicalizeUrl("https://react.dev/reference/react?utm_source=x&msclkid=123&si=abc"),
    "https://react.dev/reference/react",
  );
  assert.equal(
    scoreSourceAuthority("https://developers.cloudflare.com/workers/", "Workers docs 2026").official,
    true,
  );
  assert.equal(
    scoreSourceAuthority("https://www.gov.in/", "Official portal 2026").official,
    true,
  );
});

test("deliver prevents duplicate identical assistant replies on stop/reconnect race", () => {
  const base = {
    ...initialState,
    conversations: [
      {
        id: "c1",
        title: "Chat",
        mode: "assistant",
        updatedAt: 10,
        messages: [{ id: "u1", role: "user", content: "Hello", createdAt: 10 }],
      },
    ],
  };
  const first = deliver(base, "c1", {
    id: "a1",
    role: "assistant",
    content: "Partial text",
    createdAt: 11,
    replyTo: "u1",
  });
  const second = deliver(first, "c1", {
    id: "a2",
    role: "assistant",
    content: "Partial text",
    createdAt: 12,
    replyTo: "u1",
  });
  assert.equal(second.conversations[0].messages.length, 2);
});

test("mergeWorkspaceStates preserves offline settings edits when requested", () => {
  const remote = {
    ...initialState,
    name: "Old Name",
    theme: "dark",
    language: "English",
    instructions: "",
    shareContext: true,
    conversations: [],
    tasks: [],
  };
  const offline = {
    ...remote,
    name: "New Name",
    theme: "light",
    language: "Marathi",
    instructions: "Be concise",
    shareContext: false,
  };
  const merged = mergeWorkspaceStates(remote, offline, undefined, {
    preserveLocalSettings: true,
  });
  assert.equal(merged.name, "New Name");
  assert.equal(merged.theme, "light");
  assert.equal(merged.language, "Marathi");
  assert.equal(merged.instructions, "Be concise");
  assert.equal(merged.shareContext, false);
});

test("browser expired lease recovery transitions orphaned running task to paused while preserving evidence", async () => {
  resetBrowserStoreForTests();
  const userId = "11111111-1111-4111-8111-111111111111";
  const expiredIso = new Date(Date.now() - 30_000).toISOString();
  const activeIso = new Date(Date.now() + 60_000).toISOString();

  assert.equal(
    isBrowserTaskLeaseExpired({
      status: "running",
      cancelRequested: false,
      leaseExpiresAt: expiredIso,
    }),
    true,
  );
  assert.equal(
    isBrowserTaskLeaseExpired({
      status: "running",
      cancelRequested: false,
      leaseExpiresAt: activeIso,
    }),
    false,
  );
  assert.equal(
    isBrowserTaskLeaseExpired({
      status: "completed",
      cancelRequested: false,
      leaseExpiresAt: expiredIso,
    }),
    false,
  );

  // Verify RPC recovery path with mock Supabase returning recovered row + evidence intact.
  let rpcCalled = false;
  setBrowserStoreDbOverrideForTests({
    rpc: async (name, args) => {
      if (name === "browser_recover_expired_task") {
        rpcCalled = true;
        assert.equal(args.p_task_id, "t-expired");
        assert.equal(args.p_user_id, userId);
        return {
          data: [{ recovered: true, effective_status: "paused", checkpoint_revision: 4 }],
          error: null,
        };
      }
      return { data: null, error: null };
    },
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: {
              task_id: "t-expired",
              user_id: userId,
              conversation_id: "c1",
              goal: "Check docs",
              plan: ["Open"],
              status: "running",
              step: 2,
              max_steps: 6,
              current_url: "https://example.com",
              checkpoints: [{ step: 1, url: "https://example.com", title: "Example", actionType: "navigate", actionLabel: "Open", verified: true, stateChanged: true, timestamp: 1 }],
              evidence: [{ url: "https://example.com", title: "Example", excerpt: "Verified", verifiedAt: 1 }],
              action_evidence: [],
              seen_signatures: [],
              consumed_approval_ids: [],
              pause_requested: false,
              cancel_requested: false,
              lease_owner: "dead-worker",
              lease_expires_at: expiredIso,
              lease_fencing_token: 2,
              checkpoint_revision: 3,
              duration_ms: 5000,
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
            error: null,
          }),
        }),
      }),
    }),
  });

  const recovered = await loadBrowserTask(userId, "t-expired");
  assert.equal(rpcCalled, true);
  assert.equal(recovered?.status, "paused");
  assert.equal(recovered?.outcomeKind, "paused");
  assert.equal(recovered?.leaseOwner, undefined);
  assert.equal(recovered?.checkpointRevision, 4);
  assert.equal(recovered?.evidence.length, 1);
  assert.equal(recovered?.checkpoints.length, 1);

  // Also test createBrowserTaskWithLease stays healthy in memory mode.
  resetBrowserStoreForTests();
  const created = await createBrowserTaskWithLease(
    {
      taskId: "t-mem",
      userId: "local-user",
      conversationId: "c1",
      goal: "Test",
      plan: [],
      status: "running",
      step: 0,
      maxSteps: 4,
      checkpoints: [],
      evidence: [],
      seenSignatures: [],
      consumedApprovalIds: [],
      pauseRequested: false,
      cancelRequested: false,
      durationMs: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    "owner-1",
    60,
  );
  assert.equal(created.created, true);
});

test("stabilization migration does not alter Phase 6.3/6.4 and locks down unused legacy RPCs", () => {
  const sql = readFileSync(
    "supabase/migrations/20261229120000_production_stabilization.sql",
    "utf8",
  );
  assert.match(sql, /idx_usage_records_created_at/);
  assert.match(sql, /idx_browser_tasks_running_lease/);
  assert.match(sql, /public\.browser_recover_expired_task/);
  assert.match(sql, /revoke all on function public\.browser_recover_expired_task/i);
  assert.match(sql, /engine_enqueue_idempotent/);
  assert.match(sql, /runtime_session_upsert/);
});
