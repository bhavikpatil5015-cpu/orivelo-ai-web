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

  // Ensure Blood WASM binary is never imported directly into client components
  const layoutSrc = fs.readFileSync(path.join(ROOT, "src/components/workspace/layout.tsx"), "utf8");
  assert.equal(layoutSrc.includes("orivelo-core.wasm"), false);
});
