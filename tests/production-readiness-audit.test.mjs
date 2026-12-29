import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  getBloodRuntimeStatus,
  registerBloodWasmModule,
  resetBloodRuntime,
} from "../src/lib/blood/runtime.ts";
import {
  estimateTokens,
  summarizeConversationHistory,
} from "../src/lib/conversation-budget.ts";
import { redactSensitiveText } from "../src/server/diagnostics.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WASM_PATH = path.join(ROOT, "src", "lib", "blood", "orivelo-core.wasm");

test("Production readiness audit: Blood WASM executes live with zero fallbacks across backend paths", () => {
  resetBloodRuntime();
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = new WebAssembly.Module(bytes);
  const reg = registerBloodWasmModule(mod, { byteLength: bytes.length });
  assert.equal(reg.ok, true);

  const before = getBloodRuntimeStatus();
  assert.equal(before.engine, "blood-wasm");
  assert.equal(before.abiVersion, 10002);
  assert.equal(before.fallbacks, 0);

  // Exercise production diagnostics secret pre-screen (clean fast-path + secret redaction)
  assert.equal(redactSensitiveText("Normal operational event ok"), "Normal operational event ok");
  assert.equal(redactSensitiveText("Authorization: Bearer supersecretvalue123"), "Authorization: Bearer [REDACTED]");
  assert.equal(redactSensitiveText("key=sk-1234567890abcdef"), "key=[REDACTED_KEY]");

  // Exercise production conversation token estimation & budget packing
  assert.equal(estimateTokens("orivelo"), 2);
  const summary = summarizeConversationHistory(
    [
      { role: "user", content: "First goal: keep backend fast and safe." },
      { role: "assistant", content: "Understood, we will enforce strict RLS." },
      { role: "user", content: "Latest prompt: verify regression execution." },
    ],
    220,
  );
  assert.ok(summary.recentMessages.length >= 1);

  const after = getBloodRuntimeStatus();
  assert.ok(after.calls >= 6, `Expected live Blood WASM calls >= 6, got ${after.calls}`);
  assert.equal(after.fallbacks, 0, "Expected zero fallbacks during healthy WASM execution");
});

test("Production readiness audit: disconnected hooks are wired (auto-recovery, per-step checkpoints, real test runner)", () => {
  const layoutSrc = fs.readFileSync(path.join(ROOT, "src/components/workspace/layout.tsx"), "utf8");
  assert.ok(
    layoutSrc.includes("editor.recoverInterruptedTasksForProject") &&
      layoutSrc.includes("recoverInterruptedTasksForProject(pid)"),
    "layout.tsx must automatically invoke recoverInterruptedTasksForProject on project open/refresh",
  );

  const storeSrc = fs.readFileSync(
    path.join(ROOT, "src/components/workspace/editor/use-editor-store.ts"),
    "utf8",
  );
  assert.ok(
    storeSrc.includes("stepIndex: i + 1"),
    "use-editor-store.ts must persist incremental per-step checkpoints inside applyMultiFileProposal",
  );
  assert.ok(
    storeSrc.includes("createBrowserIsolatedExecutor"),
    "use-editor-store.ts must execute real JS regression tests in the isolated browser sandbox",
  );
  assert.ok(
    storeSrc.includes("Static Blood checks (no compiler)"),
    "use-editor-store.ts must distinguish static Blood checks from compiler-executed tests",
  );

  const runnerSrc = fs.readFileSync(
    path.join(ROOT, "src/lib/editor/browser-test-runner.ts"),
    "utf8",
  );
  assert.ok(runnerSrc.includes('sandbox", "allow-scripts"'));
  assert.ok(runnerSrc.includes("buildRunnerDocument"));
  // Ensure Blood WASM binary is never imported directly into client components
  assert.equal(storeSrc.includes("orivelo-core.wasm"), false);
  assert.equal(runnerSrc.includes("orivelo-core.wasm"), false);
  assert.equal(layoutSrc.includes("orivelo-core.wasm"), false);
});
