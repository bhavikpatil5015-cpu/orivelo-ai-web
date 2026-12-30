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
  buildEvidenceSummary,
  createAgentRunState,
  createRunCheckpoint,
  detectManualEditConflicts,
  finalizeAgentRun,
  recordToolEvidence,
  restoreRunCheckpoint,
  sanitizeLogText,
  transitionAgentPhase,
  validateToolCallForRun,
} from "../src/lib/editor/agent-controller.ts";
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

test("Failure 3 & 6: system prompt & verify() handle verified tool runs honestly", () => {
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

  // verifyClaimedTestRuns rejects static-only Blood or failed runs
  assert.equal(
    verifyClaimedTestRuns({
      step: 1,
      toolResults: [
        {
          id: "t1",
          tool: "run_tests",
          ok: true,
          summary: "Static clean",
          executionMode: "static-preflight-only",
          compilerExecuted: false,
        },
      ],
    }),
    false,
  );
  assert.equal(
    verifyClaimedTestRuns({
      step: 1,
      toolResults: [
        {
          id: "t2",
          tool: "run_tests",
          ok: true,
          summary: "2 passed, 0 failed",
          executionMode: "executed",
          compilerExecuted: true,
          testsPassed: 2,
          testsFailed: 0,
        },
      ],
    }),
    true,
  );
  assert.equal(
    verifyClaimedTestRuns({
      step: 1,
      toolResults: [
        {
          id: "t3",
          tool: "run_tests",
          ok: true,
          summary: "1 passed",
          executionMode: "executed",
          compilerExecuted: true,
        },
        {
          id: "t4",
          tool: "run_file",
          ok: false,
          summary: "Failed",
          executionMode: "executed",
          compilerExecuted: true,
          error: "ReferenceError",
        },
      ],
    }),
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
