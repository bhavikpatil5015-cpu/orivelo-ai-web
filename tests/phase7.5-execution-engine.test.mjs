import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  BloodExecutionEngine,
  classifyAndRedactError,
  computeExecutionIdempotencyKey,
  decideCheckpointRecovery,
  evaluateResourceBudget,
  evaluateSecurityPolicy,
  resolveExecutionOrder,
  validateExecutionResult,
} from "../src/lib/blood/execution-engine.ts";
import {
  getBloodRuntimeStatus,
  registerBloodWasmModule,
  resetBloodRuntime,
} from "../src/lib/blood/runtime.ts";
import { parseEditorCommand } from "../src/lib/editor/agent-tools.ts";
import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import { computeCheckpointSha256 } from "../src/lib/editor/crypto-integrity.ts";
import {
  evaluateRuntimeCapabilities,
  executeProjectEntry,
} from "../src/lib/editor/execution-adapter.ts";
import {
  buildMultiFileRunnerDocument,
  bundleMultiFileModules,
} from "../src/lib/editor/module-runtime.ts";
import { previewFileOptions } from "../src/lib/editor/preview.ts";
import {
  buildRegressionPlan,
  discoverTestFiles,
  runRegressionPlan,
} from "../src/lib/editor/regression-runner.ts";
import { runSelfHealingWorkflow } from "../src/lib/editor/self-healing.ts";
import { InMemoryTaskRecoveryStore } from "../src/lib/editor/task-recovery.ts";
import { transpileTypeScript } from "../src/lib/editor/ts-transpiler.ts";
import { createIsolatedVmExecutor } from "./helpers/isolated-vm-executor.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const WASM_PATH = path.join(ROOT, "src", "lib", "blood", "orivelo-core.wasm");

function activateRealBloodWasm() {
  resetBloodRuntime();
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  const reg = registerBloodWasmModule(mod, { byteLength: bytes.length });
  assert.equal(reg.ok, true, `Failed to register Blood WASM: ${reg.ok ? "" : reg.reason}`);
  assert.equal(getBloodRuntimeStatus().engine, "blood-wasm");
  assert.equal(getBloodRuntimeStatus().abiVersion, 10002);
}

function makeFile(filePath, content, language = "javascript", rev = 1, projectId = "proj-75") {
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
    updatedAt: "2026-12-30T00:00:00Z",
    loaded: true,
  };
}

// ---------------------------------------------------------------------------
// 1. Blood Execution Engine (all 8 core subsystems)
// ---------------------------------------------------------------------------
test("Phase 7.5: Blood Execution Engine handles scheduling, deps, budgets, cancellation, redaction, recovery & policy", async () => {
  activateRealBloodWasm();

  // Dependency resolution & priority ordering (uses Blood WASM cycle check)
  const ordered = resolveExecutionOrder([
    { id: "test", dependsOn: ["build"] },
    { id: "build", dependsOn: ["lint", "typecheck"] },
    { id: "lint", dependsOn: [], priority: 1 },
    { id: "typecheck", dependsOn: [], priority: 5 },
  ]);
  assert.equal(ordered.ok, true);
  assert.equal(ordered.engine, "blood-wasm");
  assert.deepEqual(ordered.order, ["typecheck", "lint", "build", "test"]);

  const cyclic = resolveExecutionOrder([
    { id: "a", dependsOn: ["b"] },
    { id: "b", dependsOn: ["a"] },
  ]);
  assert.equal(cyclic.ok, false);
  assert.equal(cyclic.code, "dependency_cycle");

  // Resource budgets (uses Blood WASM estimate_tokens + budget_pack)
  const okBudget = evaluateResourceBudget([{ path: "a.js", content: "console.log(1);" }]);
  assert.equal(okBudget.ok, true);
  const badBudget = evaluateResourceBudget(
    [{ path: "big.js", content: "x".repeat(200) }],
    { maxFileBytes: 100 },
  );
  assert.equal(badBudget.ok, false);

  // Error classification + secret scrubbing (uses Blood WASM classify + redact_scan)
  const classified = classifyAndRedactError(
    "Timeout connecting with Authorization: Bearer supersecret12345 and key=sk-abcdef123456",
  );
  assert.equal(classified.category, "runtime_timeout");
  assert.equal(classified.message.includes("supersecret12345"), false);
  assert.equal(classified.message.includes("sk-abcdef123456"), false);

  // Checkpoint recovery decision (SHA-256 Web Crypto + Blood WASM state machine)
  const payload = { files: ["src/a.ts"] };
  const sha = await computeCheckpointSha256(2, ["s1", "s2"], true, payload);
  const rbDecision = await decideCheckpointRecovery({
    expectedSha256: sha,
    stepIndex: 2,
    completedStepIds: ["s1", "s2"],
    hasMutations: true,
    payload,
    attempt: 1,
    maxAttempts: 3,
    leaseExpired: true,
  });
  assert.equal(rbDecision.sha256Verified, true);
  assert.equal(rbDecision.decision, "rollback_partial");

  const tamperedDecision = await decideCheckpointRecovery({
    expectedSha256: "0".repeat(64),
    stepIndex: 2,
    completedStepIds: ["s1", "s2"],
    hasMutations: true,
    payload,
    attempt: 1,
    maxAttempts: 3,
    leaseExpired: true,
  });
  assert.equal(tamperedDecision.sha256Verified, false);
  assert.equal(tamperedDecision.decision, "quarantine_corrupt");

  // Result validation prevents static-only masquerading as compilerExecuted=true
  const sanitized = validateExecutionResult({
    ok: true,
    runtime: "blood-static",
    executionMode: "static-preflight-only",
    compilerExecuted: true, // MUST be forced false!
    exitCode: 0,
    stdout: ["Bearer secret_token_xyz999"],
    stderr: [],
    timedOut: false,
    cancelled: false,
    durationMs: 1,
    modules: [],
    warnings: [],
    policyViolations: [],
    engine: "blood-wasm",
  });
  assert.equal(sanitized.compilerExecuted, false);
  assert.equal(sanitized.stdout[0].includes("secret_token_xyz999"), false);

  // Security policy blocks traversal, sensitive files, cross-project, and external specifiers
  const policy = evaluateSecurityPolicy({
    projectId: "proj-75",
    files: [
      { path: "../escape.js", content: "1" },
      { path: ".env.local", content: "SECRET=1" },
      { path: "other.js", content: "1", projectId: "other-proj" },
    ],
    specifiers: [{ path: "a.js", specifier: "https://evil.example/x.js" }],
  });
  assert.equal(policy.ok, false);
  const codes = new Set(policy.violations.map((v) => v.code));
  assert.ok(codes.has("invalid_path"));
  assert.ok(codes.has("sensitive_file"));
  assert.ok(codes.has("cross_project"));
  assert.ok(codes.has("blocked_specifier"));

  // Concurrency, duplicate suppression & cancellation
  const engine = new BloodExecutionEngine({ maxConcurrent: 2 });
  const key = computeExecutionIdempotencyKey("proj-75", "a.js", [{ path: "a.js", content: "1" }]);
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = engine.schedule({
    projectId: "proj-75",
    idempotencyKey: key,
    timeoutMs: 2_000,
    run: async () => { await gate; return "done"; },
  });
  const dup = await engine.schedule({
    projectId: "proj-75",
    idempotencyKey: key,
    timeoutMs: 2_000,
    run: async () => "should-not-run",
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.errorCategory, "duplicate_attempt");
  release();
  const firstRes = await first;
  assert.equal(firstRes.ok, true);

  const ac = new AbortController();
  const cancelledRun = engine.schedule({
    projectId: "proj-75",
    idempotencyKey: "cancel-key",
    signal: ac.signal,
    timeoutMs: 2_000,
    run: async ({ signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  ac.abort();
  const cRes = await cancelledRun;
  assert.equal(cRes.ok, false);
  assert.equal(cRes.state, "cancelled");

  const tel = engine.getTelemetry();
  assert.equal(tel.bloodEngine, "blood-wasm");
  assert.equal(tel.bloodAbiVersion, 10002);
  assert.equal(tel.bloodFallbacks, 0);
  assert.equal(tel.totalDuplicatesBlocked, 1);
  assert.equal(tel.totalCancelled, 1);
});

// ---------------------------------------------------------------------------
// 2. Real TypeScript transpilation & multi-file JS/TS isolated execution
// ---------------------------------------------------------------------------
test("Phase 7.5: Zero-dep TypeScript transpiler + multi-file TS/JS execution in isolated sandbox", async () => {
  activateRealBloodWasm();

  const tsCode = `
    import type { Unused } from "./types";
    export interface Item {
      id: number;
      name: string;
    }
    export type ItemId = number | string;
    export enum Mode {
      Fast = 1,
      Safe = 2,
    }
    export class Greeter {
      private readonly prefix: string;
      constructor(prefix: string = "Hello") {
        this.prefix = prefix;
      }
      public greet<T extends Item>(item: T): string {
        const tag: string = (item.id as number) > 0 ? "ok" : "bad";
        return this.prefix + " " + item.name + " [" + tag + ":" + Mode.Fast + "]";
      }
    }
  `;
  const tr = transpileTypeScript(tsCode, "src/greeter.ts");
  assert.equal(tr.ok, true, tr.diagnostics.map((d) => d.message).join("; "));
  assert.ok(tr.strippedConstructs >= 4);
  assert.equal(tr.code.includes("interface Item"), false);
  assert.equal(tr.code.includes("type ItemId"), false);

  // Rejects unsupported TSX and namespace cleanly
  assert.equal(transpileTypeScript("const el = <div />;", "app.tsx").ok, false);
  assert.equal(transpileTypeScript("namespace Foo { export const x = 1; }", "ns.ts").ok, false);

  const files = [
    makeFile("src/types.ts", `export interface Item { id: number; name: string; }\n`, "typescript"),
    makeFile("src/greeter.ts", tsCode, "typescript"),
    makeFile(
      "src/main.ts",
      `
        import { Greeter, Mode } from "./greeter";
        const g = new Greeter("Hi");
        console.log(g.greet({ id: 7, name: "Orivelo" }));
        console.log("mode=" + Mode.Safe);
        console.warn("notice: non-fatal warning");
      `,
      "typescript",
    ),
    makeFile("tests/greeter.test.ts", `
      import { Greeter } from "../src/greeter";
      test("greets with type safety stripped", () => {
        const g = new Greeter("Yo");
        assert.equal(g.greet({ id: 1, name: "Dev" }), "Yo Dev [ok:1]");
      });
    `, "typescript"),
  ];

  // Preview panel accepts .ts files now
  assert.ok(previewFileOptions("proj-75", files, "js").some((f) => f.path === "src/main.ts"));

  // Multi-file bundler transpiles TS + checks Blood WASM cycles
  const bundled = bundleMultiFileModules("src/main.ts", files);
  assert.equal(bundled.ok, true);
  assert.equal(bundled.cycleEngine, "blood-wasm");
  assert.ok(bundled.transpiledModules.includes("src/main.ts"));
  assert.ok(bundled.transpiledModules.includes("src/greeter.ts"));
  const runnerDoc = buildMultiFileRunnerDocument("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "src/main.ts", files);
  assert.equal(runnerDoc.ok, true);
  assert.ok(runnerDoc.srcDoc.includes("connect-src 'none'"));

  // Real isolated execution with separate stdout / stderr
  const execRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "src/main.ts",
    files,
    executeJs: createIsolatedVmExecutor(),
  });
  assert.equal(execRes.ok, true, execRes.stderr.join("\n"));
  assert.equal(execRes.runtime, "typescript");
  assert.equal(execRes.executionMode, "executed");
  assert.equal(execRes.compilerExecuted, true);
  assert.equal(execRes.exitCode, 0);
  assert.deepEqual(execRes.stdout, ["Hi Orivelo [ok:1]", "mode=2"]);
  assert.deepEqual(execRes.stderr, ["notice: non-fatal warning"]);

  // Regression runner discovers & executes .test.ts automatically
  const discovered = discoverTestFiles(files);
  assert.deepEqual(discovered.jsTests, ["tests/greeter.test.ts"]);
  const plan = buildRegressionPlan("proj-75", ["src/greeter.ts"], files);
  const reg = await runRegressionPlan(plan, files, { executeJs: createIsolatedVmExecutor() });
  assert.equal(reg.ok, true);
  assert.equal(reg.totalPassed, 1);

  // Coding Agent command parser wires run_file & run_tests
  assert.deepEqual(parseEditorCommand("run src/main.ts"), { tool: "run_file", path: "src/main.ts" });
  assert.deepEqual(parseEditorCommand("run tests"), { tool: "run_tests" });
});

// ---------------------------------------------------------------------------
// 3. Honest Blood & Python runtime capability evaluation
// ---------------------------------------------------------------------------
test("Phase 7.5: Blood static-preflight and Python unavailable are reported honestly", async () => {
  activateRealBloodWasm();
  const caps = evaluateRuntimeCapabilities();
  assert.equal(caps.find((c) => c.id === "javascript")?.available, true);
  assert.equal(caps.find((c) => c.id === "typescript")?.available, true);
  assert.equal(caps.find((c) => c.id === "blood-static")?.compilerExecuted, false);
  assert.equal(caps.find((c) => c.id === "python-unavailable")?.available, false);

  const bloodRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "core.blood",
    files: [makeFile("core.blood", "namespace core;\npub fn id(x: u32) -> u32 { x }\n", "blood")],
    executeJs: createIsolatedVmExecutor(),
  });
  assert.equal(bloodRes.ok, true);
  assert.equal(bloodRes.executionMode, "static-preflight-only");
  assert.equal(bloodRes.compilerExecuted, false);

  const pyRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "app.py",
    files: [makeFile("app.py", "print(1 + 1)\n", "python")],
    executeJs: createIsolatedVmExecutor(),
  });
  assert.equal(pyRes.ok, false);
  assert.equal(pyRes.executionMode, "unsupported");
  assert.equal(pyRes.compilerExecuted, false);
});

// ---------------------------------------------------------------------------
// 4. Malicious code isolation & resource exhaustion protection
// ---------------------------------------------------------------------------
test("Phase 7.5: Sandbox isolates malicious code, timeouts, flooding & forbidden host APIs", async () => {
  activateRealBloodWasm();
  const execJs = createIsolatedVmExecutor();

  // Attempt to access Node/network/host globals
  const probe = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "probe.js",
    files: [
      makeFile(
        "probe.js",
        `console.log(JSON.stringify({
          process: typeof process,
          require: typeof require,
          fetch: typeof fetch,
          Buffer: typeof Buffer,
          Worker: typeof Worker,
          eval: typeof eval,
          Function: typeof Function
        }));`,
      ),
    ],
    executeJs: execJs,
  });
  assert.equal(probe.ok, true);
  const parsed = JSON.parse(probe.stdout[0]);
  for (const val of Object.values(parsed)) {
    assert.equal(val, "undefined");
  }

  // Infinite loop hits hard timeout
  const loopRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "loop.js",
    files: [makeFile("loop.js", "while (true) {}")],
    executeJs: execJs,
    budget: { maxTimeoutMs: 250 },
  });
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.timedOut, true);
  assert.equal(loopRes.errorCategory, "runtime_timeout");

  // Output flood is capped strictly
  const floodRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "flood.js",
    files: [makeFile("flood.js", 'for (let i = 0; i < 500; i++) console.log("A".repeat(2500));')],
    executeJs: execJs,
    budget: { maxOutputLines: 20, maxOutputChars: 200 },
  });
  assert.equal(floodRes.ok, true);
  assert.equal(floodRes.stdout.length, 20);
  assert.equal(floodRes.stdout[0].length, 200);

  // Blocked external imports & node:fs
  const extRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "evil.js",
    files: [makeFile("evil.js", 'import fs from "node:fs"; console.log(fs);')],
    executeJs: execJs,
  });
  assert.equal(extRes.ok, false);
  assert.equal(extRes.compilerExecuted, false);

  // Secret leakage inside runtime stdout/stderr is redacted automatically
  const secretRes = await executeProjectEntry({
    projectId: "proj-75",
    entryPath: "leak.js",
    files: [makeFile("leak.js", 'console.log("Authorization: Bearer topsecretvalue987654");')],
    executeJs: execJs,
  });
  assert.equal(secretRes.ok, true);
  assert.equal(secretRes.stdout[0].includes("topsecretvalue987654"), false);
  assert.ok(secretRes.warnings.some((w) => w.toLowerCase().includes("secret")));
});

// ---------------------------------------------------------------------------
// 5. Full 8-stage Self-Healing workflow
// ---------------------------------------------------------------------------
test("Phase 7.5: Self-healing runs Analyze -> Reproduce -> Execute -> Diagnose -> Patch -> Retest -> Verify -> Deliver", async () => {
  activateRealBloodWasm();
  const store = new InMemoryTaskRecoveryStore();
  const initialFiles = [
    makeFile("src/tax.ts", `export function withTax(amount: number, rate: number): number {\n  return amount - amount * rate;\n}\n`, "typescript"),
    makeFile("src/main.ts", `import { withTax } from "./tax";\nconst v = withTax(100, 0.1);\nif (v !== 110) throw new Error("Expected 110, got " + v);\nconsole.log("total=" + v);\n`, "typescript"),
    makeFile("tests/tax.test.ts", `import { withTax } from "../src/tax";\ntest("adds 10% tax", () => { assert.equal(withTax(100, 0.1), 110); });\n`, "typescript"),
  ];
  const graph = new ProjectCodeGraph();
  await graph.indexProject("proj-75", initialFiles);

  // Scenario A: Fails on baseline, attempt 1 bad patch rolls back (SHA-256 verified), attempt 2 fixes & delivers
  const healed = await runSelfHealingWorkflow({
    projectId: "proj-75",
    entryPath: "src/main.ts",
    initialFiles,
    codeGraph: graph,
    taskStore: store,
    executeJs: createIsolatedVmExecutor(),
    maxRetries: 2,
    proposePatch: async ({ attempt, diagnosis }) => {
      assert.ok(diagnosis.summary.length > 0);
      if (attempt === 1) {
        return {
          summary: "Wrong formula attempt",
          changes: [{ path: "src/tax.ts", operation: "modify", hunks: [{ search: "amount - amount * rate", replace: "amount * rate" }] }],
        };
      }
      return {
        summary: "Add tax instead of subtracting",
        changes: [{ path: "src/tax.ts", operation: "modify", hunks: [{ search: "amount - amount * rate", replace: "amount + amount * rate" }] }],
      };
    },
  });
  assert.equal(healed.ok, true);
  assert.equal(healed.status, "delivered");
  assert.equal(healed.compilerExecuted, true);
  assert.equal(healed.executionMode, "executed");
  assert.equal(healed.attempts, 2);
  assert.equal(healed.rollbackVerified, true);
  const stageNames = new Set(healed.stages.map((s) => s.stage));
  for (const s of ["analyze", "reproduce", "execute", "diagnose", "patch", "retest", "verify", "deliver"]) {
    assert.ok(stageNames.has(s), `Missing stage: ${s}`);
  }
  assert.deepEqual(healed.finalExecution?.stdout, ["total=110"]);
  assert.equal((await store.get(healed.taskId)).status, "completed");

  // Scenario B: Duplicate failing patch aborts infinite repair loop cleanly
  const dup = await runSelfHealingWorkflow({
    projectId: "proj-75",
    entryPath: "src/main.ts",
    initialFiles,
    codeGraph: graph,
    executeJs: createIsolatedVmExecutor(),
    maxRetries: 3,
    proposePatch: async () => ({
      summary: "Repeated bad patch",
      changes: [{ path: "src/tax.ts", operation: "modify", hunks: [{ search: "amount - amount * rate", replace: "amount * rate" }] }],
    }),
  });
  assert.equal(dup.ok, false);
  assert.equal(dup.status, "aborted_duplicate");
  assert.equal(dup.rollbackVerified, true);
  assert.equal(dup.finalFiles.find((f) => f.path === "src/tax.ts").content, initialFiles[0].content);

  // Scenario C: Blood static-only file NEVER claims executed delivery
  const staticHeal = await runSelfHealingWorkflow({
    projectId: "proj-75",
    entryPath: "core.blood",
    initialFiles: [makeFile("core.blood", "namespace core;\npub fn id(x: u32) -> u32 { x }\n", "blood")],
    executeJs: createIsolatedVmExecutor(),
    proposePatch: async () => null,
  });
  assert.equal(staticHeal.status, "delivered_static_only");
  assert.equal(staticHeal.compilerExecuted, false);
  assert.equal(staticHeal.executionMode, "static-preflight-only");

  // Scenario D: Confidentiality check on /api/health vs /api/admin
  const healthSrc = fs.readFileSync(path.join(ROOT, "src/app/api/health/route.ts"), "utf8");
  assert.equal(healthSrc.includes("defaultExecutionEngine"), false);
  assert.equal(healthSrc.includes("getBloodRuntimeStatus"), false);
  const adminSrc = fs.readFileSync(path.join(ROOT, "src/app/api/admin/route.ts"), "utf8");
  assert.ok(adminSrc.includes("defaultExecutionEngine.getTelemetry()"));
  assert.ok(adminSrc.includes("authorize(req)"));
});
