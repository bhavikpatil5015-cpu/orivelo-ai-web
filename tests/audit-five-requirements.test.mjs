import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import {
  registerBloodWasmModule,
  resetBloodRuntime,
  getBloodRuntimeStatus,
} from "../src/lib/blood/runtime.ts";
import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import {
  analyzeFixFailure,
  createVerifiedRollbackCheckpoint,
  executeFixWithControlledRetry,
  rollbackFilesToCheckpoint,
} from "../src/lib/editor/fix-recovery.ts";
import {
  bundleMultiFileModules,
  stripCommentsAndStrings,
} from "../src/lib/editor/module-runtime.ts";
import {
  applyPatchHunks,
  computeSafeApplyOrder,
  fingerprintChanges,
  prepareMultiFileProposal,
} from "../src/lib/editor/patch-engine.ts";
import {
  buildMultiFileRunnerDocument,
  buildRunnerDocument,
} from "../src/lib/editor/preview.ts";
import {
  buildRegressionPlan,
  discoverTestFiles,
  runRegressionPlan,
} from "../src/lib/editor/regression-runner.ts";
import {
  createRecoverableTask,
  createTaskCheckpoint,
  InMemoryTaskRecoveryStore,
  planTaskRecovery,
  recoverInterruptedTasks,
  verifyTaskCheckpoint,
} from "../src/lib/editor/task-recovery.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WASM_PATH = path.join(ROOT, "src", "lib", "blood", "orivelo-core.wasm");

function activateRealBloodWasm() {
  resetBloodRuntime();
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  const res = registerBloodWasmModule(mod, { byteLength: bytes.length });
  assert.equal(res.ok, true, `Failed to load real Blood WASM: ${res.ok ? "" : res.reason}`);
  assert.equal(getBloodRuntimeStatus().engine, "blood-wasm");
}

function makeFile(filePath, content, language = "javascript", rev = 1, projectId = "proj-audit") {
  return {
    id: `id:${filePath}`,
    projectId,
    path: filePath,
    kind: "file",
    language,
    content,
    byteSize: new TextEncoder().encode(content).byteLength,
    contentHash: `h:${rev}`,
    revision: rev,
    updatedAt: "2026-12-29T00:00:00Z",
    loaded: true,
  };
}

/** Isolated zero-network JS executor backed by Node `vm` with hard timeout. */
const executeInIsolatedVm = async (source, timeoutMs = 1500) => {
  const logs = [];
  const ctx = vm.createContext({
    console: {
      log: (...a) => logs.push(a.join(" ")),
      warn: (...a) => logs.push(a.join(" ")),
      error: (...a) => logs.push(a.join(" ")),
    },
    fetch: undefined,
    XMLHttpRequest: undefined,
    process: undefined,
    require: undefined,
  });
  try {
    vm.runInContext(source, ctx, { timeout: timeoutMs });
    return { ok: true, logs };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      logs,
    };
  }
};

// ---------------------------------------------------------------------------
// Requirement 1 (P0): Reliable multi-file patch generation and application
// ---------------------------------------------------------------------------
test("P0-1: Patch engine handles CRLF, trailing whitespace, indent shift, ordering & Blood syntax checks", () => {
  activateRealBloodWasm();

  // CRLF preservation + trailing-whitespace normalization
  const crlfFile = "export function add(a, b) {  \r\n  return a + b;\r\n}\r\n";
  const trimRes = applyPatchHunks(crlfFile, [
    { search: "export function add(a, b) {\n  return a + b;\n}", replace: "export function add(a, b) {\n  return Number(a) + Number(b);\n}" },
  ]);
  assert.equal(trimRes.ok, true);
  assert.equal(trimRes.matchMode, "trim_end");
  assert.ok(trimRes.content.includes("\r\n"), "Should preserve original CRLF endings");
  assert.ok(trimRes.content.includes("Number(a) + Number(b)"));

  // Constant indentation shift tolerance (Tier 3)
  const indented = "function outer() {\n    const x = 1;\n    return x + 2;\n}\n";
  const indentRes = applyPatchHunks(indented, [
    { search: "const x = 1;\nreturn x + 2;", replace: "const x = 10;\nreturn x + 20;" },
  ]);
  assert.equal(indentRes.ok, true);
  assert.equal(indentRes.matchMode, "indent_shift");
  assert.ok(indentRes.content.includes("    const x = 10;\n    return x + 20;"));

  // Ambiguity still rejected safely
  const dup = "const a = 1;\nconst a = 1;\n";
  const dupRes = applyPatchHunks(dup, [{ search: "const a = 1;", replace: "const a = 2;" }]);
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.reason.includes("multiple locations"));

  // Safe apply order: create -> modify -> rename -> delete
  const ordered = computeSafeApplyOrder([
    { operation: "delete", path: "old.js" },
    { operation: "rename", path: "a.js" },
    { operation: "modify", path: "b.js" },
    { operation: "create", path: "c.js" },
  ]);
  assert.deepEqual(
    ordered.map((x) => x.operation),
    ["create", "modify", "rename", "delete"],
  );

  // Blood WASM catches newly introduced unbalanced braces before applying
  const badBraceProposal = prepareMultiFileProposal({
    proposalId: "p-bad-brace",
    projectId: "proj-audit",
    projectRevision: 1,
    summary: "Broken brace patch",
    changes: [
      {
        path: "src/math.js",
        operation: "modify",
        hunks: [{ search: "return a + b;", replace: "if (true) { return a + b;" }],
      },
    ],
    files: [makeFile("src/math.js", "export function add(a, b) {\n  return a + b;\n}\n")],
  });
  assert.equal(badBraceProposal.conflicts.length, 1);
  assert.ok(badBraceProposal.conflicts[0].message.includes("unbalanced delimiters"));

  // Accepts `content` alias on modify + catches Blood v0.0.26 `let mut` syntax errors
  const badBloodProposal = prepareMultiFileProposal({
    proposalId: "p-bad-blood",
    projectId: "proj-audit",
    projectRevision: 1,
    summary: "Invalid Blood syntax",
    changes: [
      {
        path: "core.blood",
        operation: "modify",
        content: "namespace core;\npub fn f() -> u32 {\n  let mut x: u32 = 1\n  x\n}\n",
      },
    ],
    files: [makeFile("core.blood", "namespace core;\npub fn f() -> u32 { 1 }\n", "blood")],
  });
  assert.equal(badBloodProposal.conflicts.length, 1);
  assert.ok(badBloodProposal.conflicts[0].message.includes("old_syntax_let_mut"));

  // Deterministic fingerprinting
  assert.equal(
    fingerprintChanges([{ path: "a.js", operation: "modify", proposedContent: "x" }]),
    fingerprintChanges([{ path: "a.js", operation: "modify", proposedContent: "x" }]),
  );
  assert.notEqual(
    fingerprintChanges([{ path: "a.js", operation: "modify", proposedContent: "x" }]),
    fingerprintChanges([{ path: "a.js", operation: "modify", proposedContent: "y" }]),
  );
});

// ---------------------------------------------------------------------------
// Requirement 2 (P0): Automatic recovery of interrupted tasks
// ---------------------------------------------------------------------------
test("P0-2: Task recovery detects stale leases, verifies Blood checksums, resumes, rolls back & quarantines", async () => {
  activateRealBloodWasm();
  const store = new InMemoryTaskRecoveryStore();
  const now = 1_700_000_000_000;

  // 1. Clean untouched pending task -> resume_clean
  const cleanTask = createRecoverableTask({ id: "t-clean", projectId: "proj-audit", kind: "multi_file_patch", nowMs: now });
  await store.put(cleanTask);

  // 2. Active non-expired task -> skip
  const activeTask = createRecoverableTask({
    id: "t-active",
    projectId: "proj-audit",
    kind: "fix_loop",
    leaseOwner: "worker-1",
    leaseMs: 60_000,
    nowMs: now,
  });
  await store.put(activeTask);

  // 3. Stale task interrupted AFTER mutating files -> rollback_partial
  const partialTask = {
    ...createRecoverableTask({
      id: "t-partial",
      projectId: "proj-audit",
      kind: "multi_file_patch",
      leaseOwner: "crashed-worker",
      leaseMs: 1_000,
      nowMs: now - 10_000,
    }),
    checkpoint: createTaskCheckpoint(2, ["src/a.js", "src/b.js"], true, { rollbackId: "rb-1" }),
  };
  await store.put(partialTask);

  // 4. Corrupted checkpoint checksum -> quarantine (never trust tampered checkpoint!)
  const corruptTask = createRecoverableTask({ id: "t-corrupt", projectId: "proj-audit", kind: "regression_run", nowMs: now });
  corruptTask.checkpoint.checksum = "deadbeef";
  assert.equal(verifyTaskCheckpoint(corruptTask.checkpoint), false);
  await store.put(corruptTask);

  // 5. Exhausted attempts -> quarantine
  const exhausted = {
    ...createRecoverableTask({ id: "t-exhausted", projectId: "proj-audit", kind: "fix_loop", maxAttempts: 2, nowMs: now }),
    status: "interrupted",
    attempt: 2,
  };
  await store.put(exhausted);

  assert.equal(planTaskRecovery(cleanTask, now).action, "resume_clean");
  assert.equal(planTaskRecovery(activeTask, now).action, "skip");
  assert.equal(planTaskRecovery(partialTask, now).action, "rollback_partial");
  assert.equal(planTaskRecovery(corruptTask, now).action, "quarantine");
  assert.equal(planTaskRecovery(exhausted, now).action, "quarantine");

  const resumedIds = [];
  const rolledBackIds = [];
  const report = await recoverInterruptedTasks(
    store,
    {
      onResume: async (rec) => {
        resumedIds.push(rec.id);
        return "completed";
      },
      onRollback: async (rec) => {
        rolledBackIds.push(rec.id);
        return true;
      },
    },
    { nowMs: now, workerId: "sweeper-1" },
  );

  assert.deepEqual(report.resumed, ["t-clean"]);
  assert.deepEqual(report.rolledBack, ["t-partial"]);
  assert.deepEqual(report.skipped, ["t-active"]);
  assert.deepEqual(report.quarantined.sort(), ["t-corrupt", "t-exhausted"]);
  assert.deepEqual(resumedIds, ["t-clean"]);
  assert.deepEqual(rolledBackIds, ["t-partial"]);
  assert.equal((await store.get("t-corrupt")).status, "failed");
  assert.equal((await store.get("t-partial")).status, "rolled_back");
  assert.equal((await store.get("t-clean")).status, "completed");
});

// ---------------------------------------------------------------------------
// Requirement 3 (P1): Multi-file JavaScript module runtime
// ---------------------------------------------------------------------------
test("P1-3: Multi-file JS ES module runtime resolves imports, re-exports, blocks externals & detects cycles via Blood WASM", async () => {
  activateRealBloodWasm();

  // Comments & strings with fake imports must be ignored
  const masked = stripCommentsAndStrings('// import x from "https://evil.com"\nconst s = "import y from \'./no\'";');
  assert.equal(masked.includes("evil.com"), false);
  assert.equal(masked.includes("./no"), false);

  const files = [
    makeFile("src/lib/math.js", `
      export const FACTOR = 10;
      export function add(a, b) { return a + b; }
      export default function scale(x) { return x * FACTOR; }
    `),
    makeFile("src/lib/index.js", `
      export { add, FACTOR } from "./math";
      export * from "./format.js";
    `),
    makeFile("src/lib/format.js", `
      export function label(n) { return "value=" + n; }
    `),
    makeFile("src/app.js", `
      // fake comment: import bad from "https://example.com/bad.js";
      import scale, { add as sum } from "./lib/math.js";
      import * as lib from "./lib";
      const result = lib.label(scale(sum(2, 3)));
      console.log(result);
    `),
  ];

  const bundled = bundleMultiFileModules("src/app.js", files);
  assert.equal(bundled.ok, true);
  assert.equal(bundled.hasCycle, false);
  assert.equal(bundled.cycleEngine, "blood-wasm");
  assert.equal(bundled.modules.length, 4);

  const execRes = await executeInIsolatedVm(bundled.bundleSource);
  assert.equal(execRes.ok, true, execRes.error);
  assert.deepEqual(execRes.logs, ["value=50"]);

  // Preview integration preserves CSP & opaque-origin isolation
  const doc = buildMultiFileRunnerDocument("11111111-2222-3333-4444-555555555555", "src/app.js", files);
  assert.equal(doc.ok, true);
  assert.ok(doc.srcDoc.includes("connect-src 'none'"));
  // Standalone runner remains backward compatible
  assert.ok(buildRunnerDocument("11111111-2222-3333-4444-555555555555", "console.log(1)").includes("connect-src 'none'"));

  // Blocks external & node: specifiers
  const blocked = bundleMultiFileModules("evil.js", [
    makeFile("evil.js", `import fs from "node:fs";`),
  ]);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "blocked_specifier");

  // Detects circular ES module dependencies via Blood WASM
  const cycleFiles = [
    makeFile("a.js", `import { b } from "./b.js"; export const a = 1;`),
    makeFile("b.js", `import { a } from "./a.js"; export const b = 2;`),
  ];
  const cycleRejected = bundleMultiFileModules("a.js", cycleFiles, { rejectCycles: true });
  assert.equal(cycleRejected.ok, false);
  assert.equal(cycleRejected.code, "circular_dependency");
});

// ---------------------------------------------------------------------------
// Requirement 4 (P1): Automatic regression testing
// ---------------------------------------------------------------------------
test("P1-4: Automatic regression runner discovers tests, selects impacted suites & catches new regressions", async () => {
  activateRealBloodWasm();

  const goodFiles = [
    makeFile("src/math.js", `export function add(a, b) { return a + b; }\n`),
    makeFile("src/calc.js", `import { add } from "./math.js";\nexport function total(xs) { return xs.reduce(add, 0); }\n`),
    makeFile("tests/calc.test.js", `import { total } from "../src/calc.js";\ntest("sums numbers", () => { assert.equal(total([1, 2, 3]), 6); });\n`),
    makeFile("tests/unrelated.test.js", `test("always passes", () => { assert.ok(true); });\n`),
    makeFile("core.blood", `namespace core;\npub fn id(x: u32) -> u32 { x }\ntest "id" { assert id(1) == 1 }\n`, "blood"),
  ];

  const discovered = discoverTestFiles(goodFiles);
  assert.deepEqual(discovered.jsTests, ["tests/calc.test.js", "tests/unrelated.test.js"]);
  assert.deepEqual(discovered.bloodTests, ["core.blood"]);

  const graph = new ProjectCodeGraph();
  await graph.indexProject("proj-audit", goodFiles);

  const plan = buildRegressionPlan("proj-audit", ["src/math.js"], goodFiles, graph);
  assert.deepEqual(plan.jsTestPaths, ["tests/calc.test.js"]);

  const baseReport = await runRegressionPlan(plan, goodFiles, { executeJs: executeInIsolatedVm });
  assert.equal(baseReport.ok, true);
  assert.equal(baseReport.totalPassed, 1);

  const baselineMap = new Map(baseReport.results.map((r) => [r.path, r.passed]));

  // Introduce a subtle bug in src/math.js -> must flag as new_regression
  const brokenFiles = goodFiles.map((f) =>
    f.path === "src/math.js" ? makeFile("src/math.js", `export function add(a, b) { return a - b; }\n`, "javascript", 2) : f,
  );
  const brokenReport = await runRegressionPlan(plan, brokenFiles, {
    executeJs: executeInIsolatedVm,
    baseline: baselineMap,
  });
  assert.equal(brokenReport.ok, false);
  assert.equal(brokenReport.newRegressions.length, 1);
  assert.equal(brokenReport.newRegressions[0].path, "tests/calc.test.js");
  assert.equal(brokenReport.newRegressions[0].status, "new_regression");
});

// ---------------------------------------------------------------------------
// Requirement 5 (P1): Failed fix analysis, safe rollback & controlled retry
// ---------------------------------------------------------------------------
test("P1-5: Failed fix rolls back with verified Blood checksums, analyzes root cause, retries cleanly & stops duplicate loops", async () => {
  activateRealBloodWasm();
  const store = new InMemoryTaskRecoveryStore();

  const initialFiles = [
    makeFile("src/price.js", `export function applyDiscount(price, pct) {\n  return price + (price * pct);\n}\n`),
    makeFile(
      "tests/price.test.js",
      `import { applyDiscount } from "../src/price.js";\ntest("10% off 100 is 90", () => { assert.equal(applyDiscount(100, 0.1), 90); });\n`,
    ),
  ];
  const graph = new ProjectCodeGraph();
  await graph.indexProject("proj-audit", initialFiles);

  // Scenario A: Attempt 1 breaks math (rolled back + analyzed) -> Attempt 2 succeeds!
  const result = await executeFixWithControlledRetry({
    projectId: "proj-audit",
    initialFiles,
    codeGraph: graph,
    taskStore: store,
    executeJs: executeInIsolatedVm,
    maxRetries: 2,
    proposeAttempt: async (attempt, feedback) => {
      if (attempt === 1) {
        return {
          summary: "Wrong formula attempt",
          changes: [
            {
              path: "src/price.js",
              operation: "modify",
              hunks: [{ search: "return price + (price * pct);", replace: "return price * pct;" }],
            },
          ],
        };
      }
      assert.equal(feedback?.category, "regression_failure");
      assert.equal(feedback?.retryStrategy, "fix_regression");
      return {
        summary: "Corrected discount formula",
        changes: [
          {
            path: "src/price.js",
            operation: "modify",
            hunks: [{ search: "return price + (price * pct);", replace: "return price - (price * pct);" }],
          },
        ],
      };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.finalStatus, "completed");
  assert.equal(result.attempts.length, 2);
  assert.equal(result.attempts[0].status, "rolled_back");
  assert.equal(result.attempts[0].rollbackVerified, true);
  assert.equal(result.attempts[1].status, "applied_and_passed");
  assert.ok(result.finalFiles.find((f) => f.path === "src/price.js").content.includes("price - (price * pct)"));
  assert.equal((await store.get(result.taskId)).status, "completed");

  // Scenario B: Duplicate identical failing patch aborts retry loop & leaves state verified untouched
  const dupResult = await executeFixWithControlledRetry({
    projectId: "proj-audit",
    initialFiles,
    codeGraph: graph,
    executeJs: executeInIsolatedVm,
    maxRetries: 3,
    proposeAttempt: async () => ({
      summary: "Same broken patch",
      changes: [
        {
          path: "src/price.js",
          operation: "modify",
          hunks: [{ search: "return price + (price * pct);", replace: "return price * pct;" }],
        },
      ],
    }),
  });
  assert.equal(dupResult.ok, false);
  assert.equal(dupResult.finalStatus, "aborted");
  assert.equal(dupResult.attempts.length, 2);
  assert.equal(dupResult.attempts[1].status, "aborted_duplicate");
  assert.equal(
    dupResult.finalFiles.find((f) => f.path === "src/price.js").content,
    initialFiles[0].content,
  );

  // Explicit rollback checksum verification test
  const cp = createVerifiedRollbackCheckpoint("proj-audit", ["src/price.js"], initialFiles);
  const mutated = [makeFile("src/price.js", "MUTATED")];
  const rolled = rollbackFilesToCheckpoint(cp, mutated);
  assert.equal(rolled.verified, true);
  assert.equal(rolled.files[0].content, initialFiles[0].content);

  // Failure analyzer categorizes Blood diagnostic & timeout accurately
  assert.equal(
    analyzeFixFailure({ filePath: "x.blood", fileContent: "namespace x;\npub fn f(){ let mut a = 1 }", errorMessage: "rejected" }).category,
    "blood_diagnostic",
  );
  assert.equal(analyzeFixFailure({ errorMessage: "Execution timed out (5 seconds)." }).category, "runtime_timeout");
});
