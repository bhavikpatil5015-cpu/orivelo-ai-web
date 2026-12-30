import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { parseEditorEvent } from "../src/lib/editor/events.ts";
import {
  extractEditorToolBlocks,
  stripToolBlocksForDisplay,
} from "../src/lib/editor/tool-loop.ts";
import {
  acquireAgentRunLock,
  buildEvidenceSummary,
  canResumeCheckpoint,
  createAgentRunState,
  createRunCheckpoint,
  detectManualEditConflicts,
  detectProseEvidenceContradiction,
  finalizeAgentRun,
  isAgentRunLockedByOtherTab,
  recordToolEvidence,
  releaseAgentRunLock,
  restoreRunCheckpoint,
  sanitizeLogText,
  transitionAgentPhase,
  validateToolCallForRun,
} from "../src/lib/editor/agent-controller.ts";
import { computeCheckpointSha256 } from "../src/lib/editor/crypto-integrity.ts";
import {
  idbDeleteAgentRunCheckpoint,
  idbListAgentRunCheckpoints,
  idbPutAgentRunCheckpoint,
} from "../src/lib/editor/indexeddb.ts";
import { runSelfHealingWorkflow } from "../src/lib/editor/self-healing.ts";
import {
  executeProjectEntry,
  evaluateRuntimeCapabilities,
} from "../src/lib/editor/execution-adapter.ts";
import {
  verifyClaimedEditorMutations,
  verifyClaimedTestRuns,
} from "../src/server/editor.ts";
import { verify } from "../src/server/verification.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";

function makeVmExecutor() {
  return async (bundledSource, timeoutMs = 2000) => {
    const stdout = [];
    const stderr = [];
    const sandbox = {
      console: {
        log: (...args) => stdout.push(args.map(String).join(" ")),
        warn: (...args) => stderr.push(args.map(String).join(" ")),
        error: (...args) => stderr.push(args.map(String).join(" ")),
      },
      JSON,
      Math,
      Date,
      Array,
      Object,
      String,
      Number,
      Boolean,
      Error,
      Map,
      Set,
    };
    try {
      vm.runInNewContext(bundledSource, sandbox, { timeout: timeoutMs });
      return { ok: true, logs: stdout, stdout, stderr };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr.push(msg);
      return { ok: false, error: msg, logs: stdout, stdout, stderr };
    }
  };
}

test("Failure 1: create_project idempotency & duplicate project prevention", async () => {
  const layoutSrc = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  assert.match(layoutSrc, /session\?\.createdProjectId/);
  const projectsRoute = fs.readFileSync("src/app/api/editor/projects/route.ts", "utf8");
  assert.match(projectsRoute, /idempotency/i);

  // Controller blocks second create_project in the same run
  let state = createAgentRunState({
    runId: "run-dup",
    userId: "user-a",
    projectId: null,
    prompt: "Build a responsive portfolio website",
  });
  assert.equal(
    validateToolCallForRun(state, { type: "create_project", name: "Portfolio", template: "web" }).ok,
    true,
  );
  state = recordToolEvidence(state, {
    id: "cp1",
    idempotencyKey: "run-dup:cp1",
    step: 1,
    phase: "execute",
    tool: "create_project",
    status: "verified",
    projectId: "proj-1",
    files: [],
    persistence: "cloud",
    output: "Portfolio",
  });
  const dupCheck = validateToolCallForRun(state, {
    type: "create_project",
    name: "Portfolio 2",
    template: "web",
  });
  assert.equal(dupCheck.ok, false);
  assert.equal(dupCheck.code, "duplicate_project_blocked");

  // Controller also blocks create_project on an edit/fix prompt when a project is already open
  const editState = createAgentRunState({
    runId: "run-fix",
    userId: "user-a",
    projectId: "proj-existing",
    prompt: "Fix the bug in app.js",
  });
  const unwantedCreate = validateToolCallForRun(editState, {
    type: "create_project",
    name: "Duplicate",
    template: "typescript",
  });
  assert.equal(unwantedCreate.ok, false);
  assert.equal(unwantedCreate.code, "duplicate_project_blocked");
});

test("Failure 2 & 3: edit_file rejects missing content, strips run_file/run_tests JSON, reports malformedErrors", () => {
  assert.equal(
    parseEditorEvent(JSON.stringify({ type: "edit_file", path: "app.js" })),
    null,
  );
  const cardEdit = parseEditorEvent(
    JSON.stringify({ type: "edit_file", path: "app.js", status: "verified", summary: "Saved r2" }),
  );
  assert.ok(cardEdit && cardEdit.type === "edit_file");

  assert.equal(
    stripToolBlocksForDisplay('Checking file… {"type":"run_file","path":"app.js"'),
    "Checking file…",
  );
  assert.equal(
    stripToolBlocksForDisplay('Running tests… {"type":"run_tests"'),
    "Running tests…",
  );

  const malformed = 'Oops\n```orivelo-editor\n{"type":"edit_file","path":"app.js"}\n```';
  const extracted = extractEditorToolBlocks(malformed);
  assert.equal(extracted.hadMalformedBlock, true);
  assert.ok(Array.isArray(extracted.malformedErrors) && extracted.malformedErrors.length === 1);
});

test("Failure 3 & 6: system prompt, verify() & zero-trust DB-bound verifyClaimedTestRuns", async () => {
  const prompt = buildOriveloSystemPrompt({
    mode: "agent",
    prompt: "Fix the failing unit test and verify",
    tools: { tavilyConfigured: false, browserEnabled: false, supabaseConfigured: true },
    editorContext: { codingWorkspace: true, projectName: "Demo", activeFilePath: "app.js" },
  });
  assert.match(prompt, /run_file/);
  assert.match(prompt, /run_tests/);
  assert.match(prompt, /Never claim a file was created, modified, or saved until a verified tool result confirms ok=true/);

  assert.throws(() => verify("I ran the tests and all checks passed."));
  assert.doesNotThrow(() =>
    verify("I ran the tests and all checks passed.", false, undefined, {
      allowVerifiedTestClaims: true,
    }),
  );
  assert.throws(() =>
    verify("I ran the tests and deployed the app.", false, undefined, {
      allowVerifiedTestClaims: true,
    }),
  );

  const userId = "00000000-0000-4000-8000-0000000000aa";
  const projectId = "11111111-1111-4111-8111-1111111111aa";
  const otherProjId = "22222222-2222-4222-8222-2222222222bb";
  const evidenceId = "33333333-3333-4333-8333-3333333333cc";

  const makeMockDb = ({ taskRow, fileRows, evidenceTable = "editor_trusted_execution" }) => ({
    from(table) {
      let filters = [];
      const chain = {
        select() { return chain; },
        eq(col, val) { filters.push([col, val]); return chain; },
        async maybeSingle() {
          if (table !== evidenceTable || !taskRow) return { data: null, error: null };
          const ok = filters.every(([k, v]) => taskRow[k] === v);
          return { data: ok ? taskRow : null, error: null };
        },
        then(resolve) {
          if (table === "editor_files") {
            const rows = (fileRows ?? []).filter((r) =>
              filters.every(([k, v]) => r[k] === v),
            );
            resolve({ data: rows, error: null });
          } else {
            resolve({ data: [], error: null });
          }
        },
      };
      return chain;
    },
  });

  const payload = {
    runId: "run-z1",
    tool: "run_tests",
    executionMode: "executed",
    compilerExecuted: true,
    ok: true,
    fileRevisions: { "math.js": 2, "math.test.js": 1 },
  };
  const sha = await computeCheckpointSha256(0, [], false, payload);
  const validTaskRow = {
    id: evidenceId,
    user_id: userId,
    project_id: projectId,
    kind: "regression_run",
    status: "completed",
    step_index: 0,
    completed_step_ids: [],
    has_mutations: false,
    checkpoint_sha256: sha,
    checkpoint_json: payload,
  };
  const currentFiles = [
    { user_id: userId, project_id: projectId, kind: "file", path: "math.js", revision: 2 },
    { user_id: userId, project_id: projectId, kind: "file", path: "math.test.js", revision: 1 },
  ];

  // A valid hash and exact revisions in the browser-writable journal are not proof.
  assert.equal(await verifyClaimedTestRuns(
    makeMockDb({ taskRow: validTaskRow, fileRows: currentFiles, evidenceTable: "task_journal" }),
    userId,
    { step: 1, projectId, runId: "run-z1", toolResults: [{
      id: "forged-browser-journal", tool: "run_tests", ok: true, summary: "2 passed",
      projectId, executionMode: "executed", compilerExecuted: true, evidenceId,
    }] },
    projectId,
  ), false);

  // 1. Client-only forged claim (NO evidenceId) -> REJECTED!
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: validTaskRow, fileRows: currentFiles }), userId, {
      step: 1,
      toolResults: [
        {
          id: "t-forged",
          tool: "run_tests",
          ok: true,
          summary: "2 passed, 0 failed",
          projectId,
          executionMode: "executed",
          compilerExecuted: true,
          testsPassed: 2,
          testsFailed: 0,
        },
      ],
    }),
    false,
  );

  // 2. Stale evidence (file edited after test ran: rev 2 -> rev 3) -> REJECTED!
  const staleFiles = [
    { user_id: userId, project_id: projectId, kind: "file", path: "math.js", revision: 3 },
    { user_id: userId, project_id: projectId, kind: "file", path: "math.test.js", revision: 1 },
  ];
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: validTaskRow, fileRows: staleFiles }), userId, {
      runId: "run-z1",
      projectId,
      step: 1,
      toolResults: [
        {
          id: "t-stale",
          tool: "run_tests",
          ok: true,
          summary: "2 passed",
          projectId,
          evidenceId,
          executionMode: "executed",
          compilerExecuted: true,
        },
      ],
    }, projectId),
    false,
  );

  // 3. Cross-project claim -> REJECTED!
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: validTaskRow, fileRows: currentFiles }), userId, {
      runId: "run-z1",
      projectId: otherProjId,
      step: 1,
      toolResults: [
        {
          id: "t-cross",
          tool: "run_tests",
          ok: true,
          summary: "2 passed",
          projectId,
          evidenceId,
          executionMode: "executed",
          compilerExecuted: true,
        },
      ],
    }, otherProjId),
    false,
  );

  // 4. Genuine SHA-256 verified DB evidence matching exact current file revisions -> CONFIRMED!
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: validTaskRow, fileRows: currentFiles }), userId, {
      runId: "run-z1",
      projectId,
      step: 1,
      toolResults: [
        {
          id: "t-real",
          tool: "run_tests",
          ok: true,
          summary: "2 passed, 0 failed",
          projectId,
          evidenceId,
          executionMode: "executed",
          compilerExecuted: true,
        },
      ],
    }, projectId),
    true,
  );

  // 5. Tampered SHA-256 evidence -> REJECTED!
  const tamperedRow = { ...validTaskRow, checkpoint_json: { ...payload, ok: false } };
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: tamperedRow, fileRows: currentFiles }), userId, {
      runId: "run-z1",
      projectId,
      step: 1,
      toolResults: [
        {
          id: "t-tampered",
          tool: "run_tests",
          ok: true,
          summary: "2 passed",
          projectId,
          evidenceId,
          executionMode: "executed",
          compilerExecuted: true,
        },
      ],
    }, projectId),
    false,
  );

  // 6. Static-only Blood run -> REJECTED!
  assert.equal(
    await verifyClaimedTestRuns(makeMockDb({ taskRow: validTaskRow, fileRows: currentFiles }), userId, {
      step: 1,
      toolResults: [
        {
          id: "t-static",
          tool: "run_tests",
          ok: true,
          summary: "Static clean",
          projectId,
          executionMode: "static-preflight-only",
          compilerExecuted: false,
        },
      ],
    }, projectId),
    false,
  );
});

test("Failure 6: partial failure in verifyClaimedEditorMutations must not unlock broad claims", async () => {
  const userId = "00000000-0000-4000-8000-0000000000aa";
  const projectId = "11111111-1111-4111-8111-1111111111aa";
  const mockClient = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        in() {
          return Promise.resolve({
            data: table === "editor_files" ? [{ path: "index.html", revision: 1 }] : [],
            error: null,
          });
        },
        maybeSingle() {
          return Promise.resolve({
            data: table === "editor_projects" ? { id: projectId } : null,
            error: null,
          });
        },
      };
    },
  };

  const partial = await verifyClaimedEditorMutations(mockClient, userId, {
    step: 1,
    toolResults: [
      {
        id: "r1",
        tool: "create_file",
        ok: true,
        summary: "Created",
        projectId,
        path: "index.html",
        revision: 1,
        syncMode: "cloud",
      },
      {
        id: "r2",
        tool: "edit_file",
        ok: false,
        summary: "Patch failed",
        projectId,
        path: "app.js",
        error: "patch_mismatch",
      },
    ],
  });
  assert.equal(partial, false);
});

test("Failure 4, 5, 6, 8: controller lifecycle, manual edits, redaction, checkpoints & tamper rejection", async () => {
  let state = createAgentRunState({
    runId: "run-1",
    userId: "user-a",
    projectId: "proj-a",
    prompt: "Fix bug",
    baseRevisions: { "app.js": { revision: 1, contentHash: "aaa" } },
  });
  state = transitionAgentPhase(state, "execute");

  // Cross-project blocked
  const crossCheck = validateToolCallForRun(state, {
    type: "edit_file",
    projectId: "proj-b",
    path: "app.js",
    content: "bad",
  });
  assert.equal(crossCheck.ok, false);
  assert.equal(crossCheck.code, "cross_project_blocked");

  // Manual edit conflict detection (dirty flag AND changed revision)
  const conflicts = detectManualEditConflicts(
    state,
    [{ projectId: "proj-a", path: "app.js", revision: 2, contentHash: "bbb", dirty: false }],
    ["app.js"],
  );
  assert.equal(conflicts.length, 1);
  assert.match(conflicts[0], /manually/i);

  const dirtyConflicts = detectManualEditConflicts(
    state,
    [{ projectId: "proj-a", path: "app.js", revision: 1, contentHash: "aaa", dirty: true }],
    ["app.js"],
  );
  assert.equal(dirtyConflicts.length, 1);
  assert.match(dirtyConflicts[0], /unsaved manual edits/i);

  // Secret redaction in logs
  assert.doesNotMatch(
    sanitizeLogText("Authorization: Bearer super_secret_token_123456 sk-abcdef123456") ?? "",
    /super_secret_token_123456|sk-abcdef123456/,
  );

  // Verified operation IS tracked in completedIdempotencyKeys; failed op is NOT
  state = recordToolEvidence(state, {
    id: "ev-ok",
    idempotencyKey: "k-ok",
    step: 1,
    phase: "execute",
    tool: "read_file",
    status: "verified",
    projectId: "proj-a",
    files: ["app.js"],
    persistence: "none",
  });
  state = recordToolEvidence(state, {
    id: "ev-fail",
    idempotencyKey: "k-fail",
    step: 1,
    phase: "execute",
    tool: "edit_file",
    status: "failed",
    projectId: "proj-a",
    files: ["app.js"],
    persistence: "none",
    error: "disk error",
  });
  state = finalizeAgentRun(state, "blocked", "edit_file failed");
  const summary = buildEvidenceSummary(state);
  assert.equal(state.terminalStatus, "blocked");
  assert.match(summary, /failed|blocked/i);
  assert.doesNotMatch(summary, /all tests passed|successfully repaired/i);

  // Checkpoint SHA-256 round-trip & tamper rejection
  const cp = await createRunCheckpoint(state);
  const restored = await restoreRunCheckpoint(cp);
  assert.ok(restored.ok);
  assert.equal(restored.state.runId, "run-1");
  assert.deepEqual(restored.state.completedIdempotencyKeys, ["k-ok"]);

  const tampered = await restoreRunCheckpoint({
    ...cp,
    state: { ...cp.state, terminalStatus: "completed" },
  });
  assert.equal(tampered.ok, false);
});

test("Cross-project isolation: layout.tsx passes event.projectId to ALL tool calls", () => {
  const layoutSrc = fs.readFileSync("src/components/workspace/layout.tsx", "utf8");
  const callMapStart = layoutSrc.indexOf("const callMap: EditorToolCall =");
  assert.ok(callMapStart > 0);
  const callMapSrc = layoutSrc.slice(callMapStart, callMapStart + 1800);
  const branches = [
    ['event.type === "create_file"', 'event.type === "read_file"'],
    ['event.type === "read_file"', 'event.type === "edit_file"'],
    ['event.type === "edit_file"', 'event.type === "rename_file"'],
    ['event.type === "rename_file"', 'event.type === "delete_file"'],
    ['event.type === "delete_file"', 'event.type === "run_file"'],
    ['event.type === "run_file"', 'event.type === "run_tests"'],
    ['event.type === "run_tests"', ': { tool: "save_file"'],
  ];
  for (const [start, end] of branches) {
    const sIdx = callMapSrc.indexOf(start);
    const eIdx = callMapSrc.indexOf(end, sIdx);
    assert.ok(sIdx >= 0 && eIdx > sIdx, `Branch not found: ${start}`);
    const slice = callMapSrc.slice(sIdx, eIdx);
    assert.match(slice, /projectId:\s*event\.projectId/, `Missing projectId forward for ${start}`);
  }
});

test("Acceptance B/C/E: blind debugging self-healing + Blood honest static-only execution", async () => {
  const now = "2026-12-30T00:00:00.000Z";
  const initialFiles = [
    {
      id: "1",
      projectId: "proj-blind",
      path: "math.js",
      kind: "file",
      language: "javascript",
      content: "export function add(a, b) { return a - b; }\n",
      byteSize: 45,
      contentHash: "h1",
      revision: 1,
      updatedAt: now,
      loaded: true,
    },
    {
      id: "2",
      projectId: "proj-blind",
      path: "math.test.js",
      kind: "file",
      language: "javascript",
      content: 'import { add } from "./math.js";\ntest("adds", () => assert.equal(add(2, 3), 5));\n',
      byteSize: 80,
      contentHash: "h2",
      revision: 1,
      updatedAt: now,
      loaded: true,
    },
  ];
  const healed = await runSelfHealingWorkflow({
    projectId: "proj-blind",
    entryPath: "math.js",
    initialFiles,
    executeJs: makeVmExecutor(),
    maxRetries: 2,
    proposePatch: async () => ({
      summary: "Fix subtraction bug in add()",
      changes: [
        {
          path: "math.js",
          operation: "modify",
          hunks: [{ search: "return a - b;", replace: "return a + b;" }],
        },
      ],
    }),
  });
  assert.equal(healed.ok, true);
  assert.equal(healed.status, "delivered");
  assert.equal(healed.compilerExecuted, true);
  assert.equal(healed.finalRegression?.totalPassed, 1);

  // Blood capabilities honestly report compiler unavailable in Workers/browser
  const caps = evaluateRuntimeCapabilities();
  const bloodCap = caps.find((c) => c.id === "blood-static");
  assert.ok(bloodCap);
  assert.equal(bloodCap.available, false);
  assert.equal(bloodCap.executionMode, "static-preflight-only");
  assert.equal(bloodCap.compilerExecuted, false);

  const bloodRun = await executeProjectEntry({
    projectId: "proj-blood",
    entryPath: "main.blood",
    files: [{ path: "main.blood", content: "fn main() -> i32 { 0 }\n", kind: "file" }],
    executeJs: makeVmExecutor(),
  });
  assert.equal(bloodRun.executionMode, "static-preflight-only");
  assert.equal(bloodRun.compilerExecuted, false);
});

test("Recovery & Security: cancelled never auto-resumes, prose contradiction caught, durable project idempotency & IDB isolation", async () => {
  const userA = "user-rec-a";
  const userB = "user-rec-b";
  let st = createAgentRunState({
    runId: "run-rec-1",
    userId: userA,
    conversationId: "conv-rec-1",
    promptId: "prompt-rec-1",
    projectId: "proj-rec-1",
    prompt: "Repair bug",
  });
  st = recordToolEvidence(st, {
    id: "f1",
    idempotencyKey: "k-fail-1",
    step: 1,
    phase: "execute",
    tool: "edit_file",
    status: "failed",
    projectId: "proj-rec-1",
    files: ["app.js"],
    persistence: "none",
    error: "patch_mismatch",
  });

  // Prose contradicting verified evidence MUST be caught!
  const contradiction = detectProseEvidenceContradiction(
    "I successfully fixed the bug and all tests passed!",
    st,
  );
  assert.ok(contradiction && /Unverified claim corrected/i.test(contradiction));

  // Cancelled checkpoint MUST never be marked resumable
  const cancelledCp = await createRunCheckpoint(finalizeAgentRun(st, "cancelled", "User cancelled"));
  assert.equal(canResumeCheckpoint(cancelledCp, userA).resumable, false);
  assert.match(canResumeCheckpoint(cancelledCp, userA).reason ?? "", /never automatically resumed/i);

  // Wrong user MUST never resume another user's checkpoint
  const blockedCp = await createRunCheckpoint(finalizeAgentRun(st, "blocked", "Provider timeout"));
  assert.equal(canResumeCheckpoint(blockedCp, userA).resumable, true);
  assert.equal(canResumeCheckpoint(blockedCp, userB).resumable, false);

  // Per-user isolation in idbListAgentRunCheckpoints
  await idbPutAgentRunCheckpoint("conv-rec-1", blockedCp);
  const aList = await idbListAgentRunCheckpoints(userA);
  const bList = await idbListAgentRunCheckpoints(userB);
  assert.ok(aList.some((x) => x.conversationId === "conv-rec-1"));
  assert.equal(bList.length, 0);
  await idbDeleteAgentRunCheckpoint(userA, "conv-rec-1");

  // Cross-tab lock helper (no-op true in Node without localStorage, safe to invoke)
  assert.equal(acquireAgentRunLock(userA, "conv-rec-1", "tab-1"), true);
  assert.equal(isAgentRunLockedByOtherTab(userA, "conv-rec-1", "tab-1"), false);
  releaseAgentRunLock(userA, "conv-rec-1", "tab-1");

  // Durable cross-Worker idempotency uses PostgreSQL metadata->>'idempotencyKey' + 23505 recovery
  const projectsRoute = fs.readFileSync("src/app/api/editor/projects/route.ts", "utf8");
  assert.match(projectsRoute, /metadata->>idempotencyKey/);
  assert.match(projectsRoute, /23505/);

  // Workspace recovery UI wires Resume, Retry, and Cancel
  const chatWs = fs.readFileSync("src/components/workspace/chat-workspace.tsx", "utf8");
  assert.match(chatWs, /resumeRun/);
  assert.match(chatWs, /retryRun/);
  assert.match(chatWs, /cancelRecoverableRun/);
});

