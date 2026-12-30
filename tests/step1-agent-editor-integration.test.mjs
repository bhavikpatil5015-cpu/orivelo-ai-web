import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

import { computeCallSignature, computeOperationIdempotencyKey } from "../src/lib/editor/agent-controller.ts";
import { parseEditorCommand } from "../src/lib/editor/agent-tools.ts";
import { parseEditorEvent } from "../src/lib/editor/events.ts";
import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import {
  idbDeleteCheckpoint,
  idbListCheckpoints,
  idbListFiles,
  idbListProjects,
  idbPutCheckpoint,
  idbPutFile,
  idbPutFiles,
  idbPutProject,
} from "../src/lib/editor/indexeddb.ts";
import { prepareMultiFileProposal, validatePreparedChanges } from "../src/lib/editor/patch-engine.ts";
import {
  MAX_TOOLS_PER_STEP,
  computeToolCallSignature,
  describeOverflowEvent,
  editorToolContinuationSchema,
  extractEditorToolBlocks,
  formatToolResultsForContinuation,
  hasVerifiedMutatingToolResult,
  isApprovalRequiredEvent,
  serializeToolResultsContext,
  stripToolBlocksForDisplay,
} from "../src/lib/editor/tool-loop.ts";
import { verifyClaimedEditorMutations } from "../src/server/editor.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";
import { execute, job } from "../src/server/agent.ts";
import { verify } from "../src/server/verification.ts";

function makeEntry(projectId, path, content, opts = {}) {
  return {
    id: opts.id ?? `${projectId}:${path}`,
    projectId,
    path,
    kind: opts.kind ?? "file",
    language: opts.language ?? (path.endsWith(".html") ? "html" : path.endsWith(".css") ? "css" : path.endsWith(".js") ? "javascript" : "typescript"),
    content,
    byteSize: Buffer.byteLength(content, "utf8"),
    contentHash: opts.contentHash ?? "h",
    revision: opts.revision ?? 1,
    updatedAt: opts.updatedAt ?? "2026-12-30T00:00:00.000Z",
    loaded: opts.loaded ?? true,
    dirty: Boolean(opts.dirty),
    syncStatus: opts.syncStatus ?? "synced",
  };
}

test("Step 1: Coding Agent system prompt activates editor control even with no open project", () => {
  const prompt = buildOriveloSystemPrompt({
    mode: "agent",
    prompt: "Create a portfolio website with index.html, styles.css, and app.js",
    tools: { tavilyConfigured: false, browserEnabled: false, supabaseConfigured: true },
    editorContext: { codingWorkspace: true },
  });
  assert.match(prompt, /Connected Editor Panel \(project=none\)/);
  assert.match(prompt, /create_project/);
  assert.match(prompt, /search_files/);
  assert.match(prompt, /propose_edits/);
  assert.match(prompt, /DO NOT reply with only code blocks/);
  assert.match(prompt, /Never claim a file was created, modified, or saved until a verified tool result confirms ok=true/);
});

test("Step 1: extractEditorToolBlocks & stripToolBlocksForDisplay prevent raw tool JSON leaks and skip status cards", () => {
  const multiFileModelOutput = [
    "I'll scaffold your website project now.",
    '```orivelo-editor\n{"type":"create_project","name":"Portfolio","template":"web"}\n```',
    '```orivelo-editor\n{"type":"create_file","path":"index.html","content":"<!doctype html><html></html>"}\n```',
    '```orivelo-editor\n{"type":"create_file","path":"styles.css","content":"body { margin: 0; }"}\n```',
    '```orivelo-editor\n{"type":"list_files","status":"verified","summary":"Already executed card"}\n```',
  ].join("\n\n");

  const extracted = extractEditorToolBlocks(multiFileModelOutput);
  assert.equal(extracted.calls.length, 3);
  assert.equal(extracted.calls[0].type, "create_project");
  assert.equal(extracted.calls[1].type, "create_file");
  assert.equal(extracted.calls[2].type, "create_file");
  assert.equal(extracted.hadMalformedBlock, false);
  assert.equal(extracted.hadIncompleteFence, false);

  // Clean prose keeps normal text and verified cards, strips unexecuted tool JSON
  const cleaned = stripToolBlocksForDisplay(multiFileModelOutput, { keepResultCards: true });
  assert.match(cleaned, /I'll scaffold your website project now\./);
  assert.doesNotMatch(cleaned, /"type":"create_project"/);
  assert.doesNotMatch(cleaned, /"type":"create_file"/);
  assert.match(cleaned, /"status":"verified"/);

  // Interrupted/truncated generation mid-tool-call strips incomplete raw JSON cleanly
  const truncated =
    'Building app…\n\n```orivelo-editor\n{"type":"create_file","path":"app.js","content":"const x = 1';
  const truncExtracted = extractEditorToolBlocks(truncated);
  assert.equal(truncExtracted.calls.length, 0);
  assert.equal(truncExtracted.hadIncompleteFence, true);
  assert.equal(stripToolBlocksForDisplay(truncated), "Building app…");

  // Bare `<tool_call>` or un-fenced raw JSON tool payloads are detected and stripped
  const leakedBare = '{"type":"create_file","path":"index.html","content":"<p>hi</p>"}';
  assert.equal(extractEditorToolBlocks(leakedBare).hadMalformedBlock, true);
  assert.equal(stripToolBlocksForDisplay(leakedBare), "");
  assert.equal(extractEditorToolBlocks("<tool_call>{}</tool_call>").hadMalformedBlock, true);
  assert.equal(stripToolBlocksForDisplay("Done <tool_call>{\"x\":1}</tool_call>"), "Done");

  // Malformed JSON inside fence flags error and does not leak
  const malformed = 'Oops\n```orivelo-editor\n{not valid json\n```';
  assert.equal(extractEditorToolBlocks(malformed).hadMalformedBlock, true);
  assert.equal(stripToolBlocksForDisplay(malformed), "Oops");
});

test("Step 1: search_files command parsing, event validation, and approval guardrails", () => {
  assert.deepEqual(parseEditorCommand('search files for "handleSubmit"'), {
    tool: "search_files",
    query: "handleSubmit",
  });
  assert.deepEqual(parseEditorCommand('find "useEffect" in project'), {
    tool: "search_files",
    query: "useEffect",
  });
  assert.equal(parseEditorCommand("how do I search files in TypeScript?"), null);
  assert.deepEqual(parseEditorCommand("read file .gitignore"), {
    tool: "read_file",
    path: ".gitignore",
  });

  const searchEv = parseEditorEvent(
    JSON.stringify({ type: "search_files", query: "counter", limit: 10 }),
  );
  assert.ok(searchEv && searchEv.type === "search_files");

  // Destructive & sensitive operations (including reading secrets) MUST require user approval
  assert.equal(isApprovalRequiredEvent({ type: "delete_file", path: "app.js" }), true);
  assert.equal(isApprovalRequiredEvent({ type: "create_file", path: ".env.local", content: "K=1" }), true);
  assert.equal(isApprovalRequiredEvent({ type: "read_file", path: ".env" }), true);
  assert.equal(isApprovalRequiredEvent({ type: "open_file", path: "config/credentials.json" }), true);
  assert.equal(isApprovalRequiredEvent({ type: "edit_file", path: "certs/server.key", content: "x" }), true);
  assert.equal(
    isApprovalRequiredEvent({
      type: "propose_edits",
      changes: [{ path: "old.js", operation: "delete" }],
    }),
    true,
  );
  assert.equal(isApprovalRequiredEvent({ type: "create_file", path: "index.html", content: "<h1>Hi</h1>" }), false);
  assert.equal(
    isApprovalRequiredEvent({
      type: "propose_edits",
      changes: [{ path: "styles.css", operation: "modify", hunks: [{ search: "a", replace: "b" }] }],
    }),
    false,
  );

  // Duplicate call signatures remain deterministic regardless of summary/status fields
  const s1 = computeToolCallSignature({ type: "create_file", path: "a.js", content: "1", summary: "s1" });
  const s2 = computeToolCallSignature({ type: "create_file", path: "a.js", content: "1", summary: "s2", status: "suggested" });
  const s3 = computeToolCallSignature({ type: "create_file", path: "a.js", content: "2" });
  assert.equal(s1, s2);
  assert.notEqual(s1, s3);
  const event = { content: "1", path: "a.js", type: "create_file", summary: "changed" };
  assert.equal(computeCallSignature(event), s1);
  assert.equal(computeOperationIdempotencyKey("run-1", event), `run-1:${s1}`);
});

test("Step 1: multi-file create accepts `content` alias and blocks dirty user edits before apply", async () => {
  const projectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const graph = new ProjectCodeGraph();
  const initialFiles = [
    makeEntry(projectId, "index.html", "<!doctype html><html><body><h1>Old</h1></body></html>", { revision: 1 }),
    makeEntry(projectId, "styles.css", "body { color: black; }", { revision: 1 }),
    makeEntry(projectId, "app.js", 'console.log("init");', { revision: 1 }),
  ];
  await graph.indexProject(projectId, initialFiles);

  // Create using `content` alias (not only `proposedContent`)
  const createProp = prepareMultiFileProposal({
    proposalId: "p-create",
    projectId,
    projectRevision: 1,
    summary: "Add utils.js",
    files: initialFiles,
    codeGraph: graph,
    changes: [
      { path: "utils.js", operation: "create", content: "export const add = (a, b) => a + b;" },
    ],
  });
  assert.equal(createProp.conflicts?.length ?? 0, 0);
  assert.equal(createProp.prepared?.[0]?.proposedContent, "export const add = (a, b) => a + b;");

  // Manual user edit marks index.html dirty -> proposal flags conflict and blocks auto-overwrite
  const afterManualEdit = [
    makeEntry(projectId, "index.html", "<!doctype html><html><body><h1>User Edited</h1></body></html>", {
      revision: 1,
      dirty: true,
    }),
    ...initialFiles.slice(1),
  ];
  const editProp = prepareMultiFileProposal({
    proposalId: "p-edit",
    projectId,
    projectRevision: 1,
    summary: "Update title",
    files: afterManualEdit,
    codeGraph: graph,
    changes: [
      {
        path: "index.html",
        operation: "modify",
        hunks: [{ search: "<h1>Old</h1>", replace: "<h1>AI</h1>" }],
      },
    ],
  });
  assert.ok(editProp.conflicts?.some((c) => c.kind === "unsaved_local_changes"));
  assert.ok(editProp.conflicts?.some((c) => c.kind === "patch_mismatch"));

  // Stale review check catches concurrent manual edit between prepare & apply
  const staleProp = prepareMultiFileProposal({
    proposalId: "p-stale",
    projectId,
    projectRevision: 1,
    summary: "Update styles",
    files: initialFiles,
    codeGraph: graph,
    changes: [
      {
        path: "styles.css",
        operation: "modify",
        hunks: [{ search: "color: black;", replace: "color: navy;" }],
      },
    ],
  });
  const modifiedAfterPrepare = [
    initialFiles[0],
    makeEntry(projectId, "styles.css", "body { color: red; }", { revision: 2 }),
    initialFiles[2],
  ];
  const staleMsg = validatePreparedChanges(projectId, staleProp.prepared, modifiedAfterPrepare);
  assert.ok(staleMsg && /changed since review/i.test(staleMsg));
});

test("Step 1: tool continuation loop schema, context injection, byte budget & verification safety", async () => {
  const results = [
    {
      id: "r1",
      tool: "create_file",
      ok: true,
      summary: "Saved to local (r1)",
      path: "index.html",
      revision: 1,
      syncMode: "local",
    },
    {
      id: "r2",
      tool: "read_file",
      ok: true,
      summary: "Read r2",
      path: "app.js",
      revision: 2,
      content: "const count = 42;\n".repeat(400),
    },
  ];
  const compacted = formatToolResultsForContinuation(results, 4096);
  assert.equal(compacted.length, 2);
  assert.ok(Buffer.byteLength(JSON.stringify(compacted), "utf8") <= 4096);

  const continuation = editorToolContinuationSchema.parse({
    step: 1,
    toolResults: compacted,
    priorToolCalls: ["create_file:00000001"],
  });
  assert.equal(hasVerifiedMutatingToolResult(continuation), true);
  assert.equal(
    hasVerifiedMutatingToolResult({
      step: 1,
      toolResults: [{ id: "x", tool: "create_file", ok: false, summary: "failed", error: "quota" }],
    }),
    false,
  );
  assert.match(serializeToolResultsContext(continuation), /EDITOR TOOL RESULTS/);

  // Job schema accepts toolContinuation cleanly
  const parsedJob = job.parse({
    request: "00000000-0000-4000-8000-000000000011",
    kind: "agent",
    prompt: "Build a website",
    conversation: "conv-step1",
    promptId: "p-step1",
    clientContext: { editorContext: { codingWorkspace: true } },
    toolContinuation: continuation,
  });

  let capturedUser = "";
  await execute(
    parsedJob,
    [],
    [],
    "",
    new AbortController().signal,
    async (_label, messages) => {
      capturedUser = messages.at(-1)?.content ?? "";
      return "I created index.html and read app.js.";
    },
    true,
  );
  assert.match(capturedUser, /EDITOR TOOL RESULTS/);
  assert.match(capturedUser, /index\.html/);

  // verify() allows honest file edit summary ONLY when verified tool result confirms mutation
  assert.throws(() => verify("I created the files for your website."));
  assert.doesNotThrow(() =>
    verify("I created the files for your website.", false, undefined, {
      allowVerifiedEditorClaims: true,
    }),
  );
  // Even with verified file edits, fake execution/tests/deploy & <tool_call> remain strictly blocked!
  assert.throws(() =>
    verify("I created the files and ran the tests and all checks passed.", false, undefined, {
      allowVerifiedEditorClaims: true,
    }),
  );
  assert.throws(() =>
    verify("I created the files and deployed the app to production.", false, undefined, {
      allowVerifiedEditorClaims: true,
    }),
  );
  assert.throws(() =>
    verify("Done <tool_call>{}</tool_call>", false, undefined, {
      allowVerifiedEditorClaims: true,
    }),
  );
});

test("Step 1: persistence, project isolation, and checkpoint restoration round-trip cleanly", async () => {
  const userA = "user-step1-a";
  const userB = "user-step1-b";
  const projA = "proj-step1-a";
  const projB = "proj-step1-b";
  const now = "2026-12-30T05:00:00.000Z";

  await idbPutProject({ id: projA, userId: userA, name: "SiteA", description: "", defaultBranch: "main", revision: 1, createdAt: now, updatedAt: now, localOnly: true });
  await idbPutProject({ id: projB, userId: userB, name: "SiteB", description: "", defaultBranch: "main", revision: 1, createdAt: now, updatedAt: now, localOnly: true });
  await idbPutFiles(userA, [
    makeEntry(projA, "index.html", "<h1>A</h1>"),
    makeEntry(projA, "styles.css", "body{}"),
    makeEntry(projA, "app.js", "export const a = 1;"),
  ]);
  await idbPutFile(userB, makeEntry(projB, "index.html", "<h1>B</h1>"));

  // Strict per-user & per-project isolation
  assert.deepEqual((await idbListProjects(userA)).map((p) => p.id), [projA]);
  assert.deepEqual((await idbListProjects(userB)).map((p) => p.id), [projB]);
  assert.equal((await idbListFiles(userA, projA)).length, 3);
  assert.equal((await idbListFiles(userA, projB)).length, 0);
  assert.equal((await idbListFiles(userB, projA)).length, 0);

  // Checkpoint create & delete lifecycle
  await idbPutCheckpoint({
    id: "cp-step1",
    userId: userA,
    projectId: projA,
    summary: "Before multi-file edit",
    entries: [{ path: "index.html", existed: true, kind: "file", language: "html", content: "<h1>A</h1>", revision: 1 }],
    createdAt: now,
  });
  assert.equal((await idbListCheckpoints(userA, projA)).length, 1);
  assert.equal((await idbListCheckpoints(userB, projA)).length, 0);
  await idbDeleteCheckpoint(userA, projA, "cp-step1");
  assert.equal((await idbListCheckpoints(userA, projA)).length, 0);

  // Cross-user DB isolation on editor_projects / editor_files (PGlite)
  const db = new PGlite();
  await db.exec(`
    create schema if not exists auth;
    create role anon;
    create role authenticated;
    create table auth.users (id uuid primary key);
    insert into auth.users values
      ('00000000-0000-4000-8000-00000000001a'),
      ('00000000-0000-4000-8000-00000000001b');
    create or replace function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
    $$;
    grant usage on schema auth to anon, authenticated;
    grant usage on schema public to anon, authenticated;
    grant execute on function auth.uid() to anon, authenticated;
  `);
  await db.exec(fs.readFileSync("supabase/migrations/20261229140000_editor_foundation.sql", "utf8"));
  await db.exec(`set role authenticated; set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000001a';`);
  const pa = (await db.query(`insert into public.editor_projects (user_id, name) values (auth.uid(), 'SiteA') returning id`)).rows[0].id;
  await db.query(`select * from public.editor_save_file($1, 'index.html', 'file', '<h1>Hello</h1>', 'html', 'h1', null, 'create')`, [pa]);
  await db.query(`select * from public.editor_save_file($1, 'styles.css', 'file', 'body{}', 'css', 'h2', null, 'create')`, [pa]);
  await db.query(`select * from public.editor_save_file($1, 'app.js', 'file', 'console.log(1)', 'javascript', 'h3', null, 'create')`, [pa]);
  assert.equal((await db.query(`select path from public.editor_files where project_id = $1`, [pa])).rows.length, 3);
  await db.exec(`set request.jwt.claim.sub = '00000000-0000-4000-8000-00000000001b';`);
  assert.equal((await db.query(`select path from public.editor_files where project_id = $1`, [pa])).rows.length, 0);
});

test("Step 1: layout, store, conversations, and messages wire live tool execution cleanly", () => {
  const layout = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const conv = fs.readFileSync("src/components/workspace/use-conversations.ts", "utf8");
  const store = fs.readFileSync("src/components/workspace/editor/use-editor-store.ts", "utf8");
  const messages = fs.readFileSync("src/components/workspace/messages.tsx", "utf8");
  const runRoute = fs.readFileSync("src/app/api/run/route.ts", "utf8");

  assert.match(layout, /liveProjectIdRef/);
  assert.match(layout, /executeEditorToolEvent/);
  assert.match(layout, /searchProjectFiles/);
  assert.match(layout, /createEntryVerified/);
  assert.match(layout, /codingWorkspace:\s*isCoding/);
  assert.match(layout, /resolvePid/);
  assert.match(layout, /isSensitiveFilePath\(call\.path\)/);

  assert.match(conv, /MAX_TOOL_LOOP_STEPS/);
  assert.match(conv, /extractEditorToolBlocks/);
  assert.match(conv, /stripToolBlocksForDisplay/);
  assert.match(conv, /toolContinuation:/);
  assert.match(conv, /toolSession/);
  assert.match(conv, /overflowCount/);
  assert.match(conv, /verifiedCards/);

  assert.match(store, /getProjectFilesSnapshot/);
  assert.match(store, /searchProjectFiles/);
  assert.match(store, /createEntryVerified/);
  assert.match(store, /saveCheckpoint/);
  assert.match(store, /dirtyCacheRef\.current\.entries\(\)/);
  assert.match(store, /!isSensitiveFilePath\(f\.path\)/);

  assert.match(messages, /Preparing editor action…/);
  assert.match(runRoute, /verifyClaimedEditorMutations/);
  assert.doesNotMatch(runRoute, /hasVerifiedMutatingToolResult/);
  assert.match(runRoute, /hasActiveProject:/);
});

test("Step 1: zero-forgery DB verification blocks forged tool results and overflow tracking avoids silent truncation", async () => {
  const userId = "00000000-0000-4000-8000-00000000009a";
  const projectId = "11111111-1111-4111-8111-11111111119a";

  const makeMockSupabase = (rowsByTable) => ({
    from(table) {
      let filters = [];
      let inFilter = null;
      const chain = {
        select() { return chain; },
        eq(col, val) { filters.push([col, val]); return chain; },
        in(col, vals) { inFilter = [col, new Set(vals)]; return chain; },
        async maybeSingle() {
          const rows = (rowsByTable[table] ?? []).filter((r) =>
            filters.every(([k, v]) => r[k] === v),
          );
          return { data: rows[0] ?? null, error: null };
        },
        then(resolve) {
          const rows = (rowsByTable[table] ?? []).filter((r) => {
            if (!filters.every(([k, v]) => r[k] === v)) return false;
            if (inFilter && !inFilter[1].has(r[inFilter[0]])) return false;
            return true;
          });
          resolve({ data: rows, error: null });
        },
      };
      return chain;
    },
  });

  const dbWithRealFile = makeMockSupabase({
    editor_projects: [{ id: projectId, user_id: userId }],
    editor_files: [
      { project_id: projectId, user_id: userId, path: "index.html", revision: 2 },
      { project_id: projectId, user_id: userId, path: "styles.css", revision: 1 },
    ],
  });

  // 1. Forged file claim (does not exist in DB) -> REJECTED
  const forged = await verifyClaimedEditorMutations(dbWithRealFile, userId, {
    step: 1,
    toolResults: [
      {
        id: "fake-1",
        tool: "create_file",
        ok: true,
        summary: "Saved",
        projectId,
        path: "ghost.js",
        revision: 1,
        syncMode: "cloud",
      },
    ],
  });
  assert.equal(forged, false);

  // 2. Local-only claim -> does NOT unlock server verification flag
  const localClaim = await verifyClaimedEditorMutations(dbWithRealFile, userId, {
    step: 1,
    toolResults: [
      {
        id: "loc-1",
        tool: "create_file",
        ok: true,
        summary: "Saved locally",
        projectId,
        path: "index.html",
        revision: 1,
        syncMode: "local",
      },
    ],
  });
  assert.equal(localClaim, false);

  // 3. Forged higher revision -> REJECTED
  const forgedRev = await verifyClaimedEditorMutations(dbWithRealFile, userId, {
    step: 1,
    toolResults: [
      {
        id: "rev-1",
        tool: "edit_file",
        ok: true,
        summary: "Saved",
        projectId,
        path: "index.html",
        revision: 99,
        syncMode: "cloud",
      },
    ],
  });
  assert.equal(forgedRev, false);

  // 4. Genuine cloud mutation matching DB state -> CONFIRMED
  const genuine = await verifyClaimedEditorMutations(dbWithRealFile, userId, {
    step: 1,
    toolResults: [
      {
        id: "real-1",
        tool: "propose_edits",
        ok: true,
        summary: "Applied 2 changes",
        projectId,
        paths: ["index.html", "styles.css"],
        syncMode: "cloud",
      },
    ],
  });
  assert.equal(genuine, true);

  // 5. Cross-user claim -> REJECTED
  const crossUser = await verifyClaimedEditorMutations(dbWithRealFile, "00000000-0000-4000-8000-00000000009b", {
    step: 1,
    toolResults: [
      {
        id: "cu-1",
        tool: "create_file",
        ok: true,
        summary: "Saved",
        projectId,
        path: "index.html",
        revision: 1,
        syncMode: "cloud",
      },
    ],
  });
  assert.equal(crossUser, false);

  // 6. Overflow tracking: > MAX_TOOLS_PER_STEP blocks are reported, never silently dropped
  const manyBlocks = Array.from({ length: MAX_TOOLS_PER_STEP + 3 }, (_, i) =>
    `\`\`\`orivelo-editor\n${JSON.stringify({ type: "create_file", path: `file${i}.js`, content: `export const n = ${i};` })}\n\`\`\``,
  ).join("\n");
  const extractedMany = extractEditorToolBlocks(manyBlocks);
  assert.equal(extractedMany.calls.length, MAX_TOOLS_PER_STEP);
  assert.equal(extractedMany.overflowCount, 3);
  assert.equal(describeOverflowEvent(extractedMany.overflowCalls[0]), `create_file:file${MAX_TOOLS_PER_STEP}.js`);
});
