import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { IDBFactory } from "fake-indexeddb";
import { classifyPrompt } from "../src/lib/route-engine.ts";
import { runLinuxChatAgent } from "../src/lib/linux-chat-agent.ts";
import {
  clearAllConversationsLocal,
  clearUserCacheAndRuntimeLocal,
  deleteAllUserProjectsLocal,
  onConversationDeletedLocal,
} from "../src/lib/data-controls.ts";
import {
  mergeWorkspaceStates,
  readConversationTombstones,
  recordClearedConversations,
  recordDeletedConversation,
  restoreLocalExecution,
} from "../src/lib/cloud.ts";
import { initialState } from "../src/lib/workspace.ts";
import { execSync } from "node:child_process";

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

test("Phase 2.6.8 DB migration: higher daily quota, 30/min burst, failed/cancelled excluded, quota status isolated", async () => {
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
    const initialQuota = await scalar("select public.forge_quota_status($1)", a);
    assert.equal(initialQuota.dailyLimit, 200);
    assert.equal(initialQuota.minuteLimit, 30);
    assert.equal(initialQuota.dailyUsed, 0);

    // 15 sequential agent turns inside 1 minute must ALL succeed (old cap was 10/min).
    for (let i = 0; i < 15; i++) {
      const id = crypto.randomUUID();
      assert.equal(await scalar("select public.forge_reserve($1,$2,'agent')", a, id), "ok");
      await db.query("update public.agent_tasks set status='done' where user_id=$1 and id=$2", [a, id]);
    }

    // Cancelled and failed turns must NOT consume daily allowance.
    const failedId = crypto.randomUUID();
    const cancelId = crypto.randomUUID();
    assert.equal(await scalar("select public.forge_reserve($1,$2,'agent')", a, failedId), "ok");
    await db.query("update public.agent_tasks set status='failed' where user_id=$1 and id=$2", [a, failedId]);
    assert.equal(await scalar("select public.forge_reserve($1,$2,'agent')", a, cancelId), "ok");
    await db.query("update public.agent_tasks set status='cancelled' where user_id=$1 and id=$2", [a, cancelId]);

    const afterQuota = await scalar("select public.forge_quota_status($1)", a);
    assert.equal(afterQuota.dailyUsed, 15);
    assert.equal(afterQuota.minuteUsed, 15);
    assert.ok(afterQuota.dailyResetsAt);

    // Clearing execution events must NOT delete usage_records or agent_tasks.
    const taskId = crypto.randomUUID();
    assert.equal(await scalar("select public.forge_reserve($1,$2,'agent')", a, taskId), "ok");
    await db.query("insert into public.agent_execution_events(user_id,task_id,step,label,result) values($1,$2,0,'step','ok')", [a, taskId]);
    await db.query("insert into public.usage_records(user_id,task_id,step,input_tokens,output_tokens,provider,model_id) values($1,$2,0,120,240,'cloudflare-workers-ai','@cf/qwen/qwen3.8-27b')", [a, taskId]);
    await db.exec(`set role authenticated; set test.uid='${a}'`);
    await assert.rejects(() => db.query("select public.forge_quota_status($1)", [b]), /permission denied/);
    await db.query("delete from public.agent_execution_events where user_id=$1", [a]);
    await db.exec("set role service_role");
    assert.equal(await scalar("select count(*)::int from public.agent_execution_events where user_id=$1", a), 0);
    assert.equal(await scalar("select count(*)::int from public.usage_records where user_id=$1", a), 1);
  } finally {
    await db.close();
  }
});

test("Route Engine auto-detects fruit store build and contextual follow-ups like 'Do what you want'", () => {
  const store = classifyPrompt({
    prompt: "Build a modern fruit store website with working shopping cart.",
  });
  assert.equal(store.pipeline, "agent");
  assert.equal(store.category, "software_development");

  const coldFollowup = classifyPrompt({ prompt: "Do what you want" });
  assert.equal(coldFollowup.pipeline, "assistant");

  for (const prompt of [
    "Do what you want",
    "go ahead",
    "continue",
    "your choice",
    "make it better",
    "build it",
  ]) {
    const withContext = classifyPrompt({
      prompt,
      hasPreviousDevContext: true,
      conversationMode: "agent",
    });
    assert.equal(withContext.pipeline, "agent", `Expected agent for "${prompt}"`);
  }
});

test("Tombstones prevent deleted conversations from reappearing via offline sync merge", () => {
  const prev = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();
  try {
    const user = "user-tombstone-1";
    const remote = {
      ...initialState,
      conversations: [
        { id: "keep", title: "Keep", mode: "assistant", updatedAt: 100, messages: [] },
      ],
    };
    const staleOffline = {
      ...initialState,
      conversations: [
        { id: "keep", title: "Keep", mode: "assistant", updatedAt: 100, messages: [] },
        { id: "deleted-chat", title: "Deleted", mode: "agent", updatedAt: 200, messages: [] },
      ],
    };
    recordDeletedConversation(user, "deleted-chat", 300);
    const merged = mergeWorkspaceStates(remote, staleOffline, readConversationTombstones(user));
    assert.deepEqual(
      merged.conversations.map((c) => c.id),
      ["keep"],
    );

    // Clear all sets clearedAllAt watermark: older chats stay gone, newer chat survives.
    recordClearedConversations(user, 500);
    const withNewer = {
      ...initialState,
      conversations: [
        { id: "old", title: "Old", mode: "assistant", updatedAt: 400, messages: [] },
        { id: "fresh", title: "Fresh", mode: "agent", updatedAt: 600, messages: [] },
      ],
    };
    const afterClear = mergeWorkspaceStates(remote, withNewer, readConversationTombstones(user));
    assert.deepEqual(
      afterClear.conversations.map((c) => c.id),
      ["fresh"],
    );

    // restoreLocalExecution does not attach undefined keys.
    const cleanState = {
      ...initialState,
      conversations: [
        {
          id: "c1",
          title: "Chat",
          mode: "assistant",
          updatedAt: 1,
          messages: [{ id: "m1", role: "assistant", content: "Hi", createdAt: 1 }],
        },
      ],
    };
    const restored = restoreLocalExecution(cleanState, [
      { conversationId: "c1", messageId: "m1" },
    ]);
    assert.equal("artifacts" in restored.conversations[0].messages[0], false);
    assert.equal("executionTimeline" in restored.conversations[0].messages[0], false);
  } finally {
    globalThis.localStorage = prev;
  }
});

test("Data Controls strictly isolate cleanup by userId across localStorage and IndexedDB", async () => {
  const prevStorage = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  const prevIdb = globalThis.indexedDB;
  globalThis.localStorage = createMemoryStorage();
  globalThis.sessionStorage = createMemoryStorage();
  globalThis.indexedDB = new IDBFactory();

  try {
    const userA = "user-alpha";
    const userB = "user-beta";
    localStorage.setItem(`forge:dev-projects:${userA}`, JSON.stringify([{ id: "pA" }]));
    localStorage.setItem(`forge:dev-projects:${userB}`, JSON.stringify([{ id: "pB" }]));
    localStorage.setItem(`forge:chat-execution:${userA}`, JSON.stringify([{ conversationId: "c1" }]));
    localStorage.setItem(`forge:chat-execution:${userB}`, JSON.stringify([{ conversationId: "c2" }]));
    localStorage.setItem(`forge:offline:${userA}`, "{}");
    localStorage.setItem(`forge:offline:${userB}`, "{}");

    onConversationDeletedLocal(userA, "c1");
    assert.equal(localStorage.getItem(`forge:offline:${userA}`), null);
    assert.equal(localStorage.getItem(`forge:offline:${userB}`), "{}");

    clearAllConversationsLocal(userA);
    assert.equal(localStorage.getItem(`forge:chat-execution:${userA}`), null);
    assert.ok(localStorage.getItem(`forge:chat-execution:${userB}`));

    await deleteAllUserProjectsLocal(userA);
    assert.equal(localStorage.getItem(`forge:dev-projects:${userA}`), null);
    assert.ok(localStorage.getItem(`forge:dev-projects:${userB}`));

    await clearUserCacheAndRuntimeLocal(userA);
    assert.ok(localStorage.getItem(`forge:dev-projects:${userB}`));
  } finally {
    globalThis.localStorage = prevStorage;
    globalThis.sessionStorage = prevSession;
    globalThis.indexedDB = prevIdb;
  }
});

test("runLinuxChatAgent carries contextual follow-up history, retries transient 503 once, and skips Linux for static fruit store", async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = createMemoryStorage();
  try {
    let calls = 0;
    let sawHistory = false;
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
      { path: "index.html", content: '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Fruit Store</h1><div id="cart"></div><script src="app.js"></script></body></html>' },
      { path: "styles.css", content: "body { font-family: sans-serif; }" },
      { path: "app.js", content: "const cart = []; console.log(cart);" },
    ];
    let fileIdx = 0;
    const result = await runLinuxChatAgent({
      userId: "fruit-user",
      conversationId: "fruit-conv",
      sessionId: "00000000-0000-4000-8000-000000000008",
      prompt: "Do what you want",
      recentHistory: [
        { role: "user", content: "Build a modern fruit store website with working shopping cart." },
      ],
      signal: new AbortController().signal,
      onProgress: () => {},
      runtimeOverride: runtime,
      fetchImpl: async (_url, init) => {
        calls += 1;
        if (String(init.body).includes("fruit store website")) sawHistory = true;
        // Simulate one transient 503 before recovering.
        if (calls === 1) {
          return new Response(JSON.stringify({ error: "Temporarily unavailable" }), { status: 503 });
        }
        const f = script[fileIdx++];
        return new Response(
          JSON.stringify({
            ok: true,
            text: f ? "" : "Built your fruit store with shopping cart.",
            toolCalls: f
              ? [{ id: f.path, type: "function", function: { name: "write_file", arguments: JSON.stringify(f) } }]
              : [],
          }),
        );
      },
    });
    assert.equal(sawHistory, true);
    assert.equal(result.commandsExecuted, 0);
    assert.equal(result.changedFiles.length, 3);
    assert.ok(result.artifacts.some((a) => a.kind === "preview" && a.status === "ready"));
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

test("Zero Kado references remain anywhere in src/", () => {
  const out = execSync('git grep -in "kado" -- src/ || true', { encoding: "utf8" }).trim();
  assert.equal(out, "", `Unexpected Kado references in src/:\n${out}`);
});
