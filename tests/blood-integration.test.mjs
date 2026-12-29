import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  analyzeBloodSource,
  bloodAnalyzeTokenStats,
  bloodBudgetPack,
  bloodClassifyTaskError,
  bloodCountLines,
  bloodEstimateTokens,
  bloodFnv1a32,
  bloodHasDependencyCycle,
  bloodLineAt,
  bloodPages,
  bloodPromptScore,
  bloodRedactScan,
  bloodValidateText,
  bloodVerifyCheckpoint,
  buildBloodIntelligenceContext,
  countLinesBytesFallback,
  cycleCheckFallback,
  disableBloodWasm,
  fnv1a32BytesFallback,
  getBloodRuntimeStatus,
  isBloodPrompt,
  lineAtBytesFallback,
  pagesFallback,
  parseBloodCompilerOutput,
  registerBloodWasmModule,
  resetBloodRuntime,
  tokenStatsBytesFallback,
} from "../src/lib/blood/index.ts";
import { tokenizeCode } from "../src/lib/code-highlight.ts";
import { ProjectCodeGraph } from "../src/lib/editor/codegraph.ts";
import { detectLanguageFromPath, languageDisplayLabel } from "../src/lib/editor/paths.ts";
import { buildOriveloSystemPrompt } from "../src/lib/system-context.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const WASM_PATH = path.join(ROOT, "src", "lib", "blood", "orivelo-core.wasm");
const META_PATH = path.join(ROOT, "src", "lib", "blood", "orivelo-core.meta.json");

test("Blood language detection, display label, and code tokenizer", () => {
  assert.equal(detectLanguageFromPath("src/core.blood"), "blood");
  assert.equal(detectLanguageFromPath("package.blood"), "blood");
  assert.equal(languageDisplayLabel("blood"), "Blood");
  const tokens = tokenizeCode("namespace demo;\npub fn add(a: u32) -> u32 { a + 1 }");
  const kwTexts = tokens.filter((t) => t.kind === "kw").map((t) => t.text);
  assert.ok(kwTexts.includes("namespace"));
  assert.ok(kwTexts.includes("pub"));
  assert.ok(kwTexts.includes("fn"));
});

test("Blood knowledge injection is selective (zero bloat for non-Blood chats)", () => {
  assert.equal(isBloodPrompt("Write a TypeScript debounce function"), false);
  assert.equal(isBloodPrompt("Explain React hooks"), false);
  assert.equal(isBloodPrompt("Write a Blood fn to parse JSON"), true);
  assert.equal(isBloodPrompt("Fix my .blood compiler error"), true);
  assert.equal(
    isBloodPrompt("Help me fix this", { activeFilePath: "blood/app/main.blood" }),
    true,
  );
  assert.equal(
    isBloodPrompt("Explain this", { selectedLanguage: "blood" }),
    true,
  );

  const nonBloodSys = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "How do I center a div?",
    tools: { tavilyConfigured: false, browserEnabled: false },
  });
  assert.equal(nonBloodSys.includes("Blood Language Context"), false);

  const bloodSys = buildOriveloSystemPrompt({
    mode: "agent",
    prompt: "Fix [load] rejected old_syntax: `let mut` was removed at main.blood:5:9",
    tools: { tavilyConfigured: false, browserEnabled: false },
  });
  assert.ok(bloodSys.includes("Blood Language Context"));
  assert.ok(bloodSys.includes("Parsed Blood compiler diagnostics"));
  assert.ok(bloodSys.includes("Replace `let mut name` with `let name`"));
});

test("Blood compiler diagnostics parser and static preflight linter", () => {
  const errOut = [
    "[load] rejected old_syntax: `let mut` was removed; write `let` instead (bench.blood) at bench.blood:5:9",
    "[load] rejected syntax_error: Blood has no `use`: write a name's full path (main.blood) at main.blood:2:1",
  ].join("\n");
  const parsed = parseBloodCompilerOutput(errOut);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].file, "bench.blood");
  assert.equal(parsed[0].line, 5);
  assert.ok(parsed[0].suggestedFix?.includes("let"));
  assert.equal(parsed[1].code, "syntax_error");
  assert.ok(parsed[1].suggestedFix?.includes("full module paths"));

  const badSource = "use std.text;\npub fn broken() {\n  let mut x = 1\n";
  const diags = analyzeBloodSource(badSource, "src/broken.blood");
  const codes = new Set(diags.map((d) => d.code));
  assert.ok(codes.has("missing_namespace"));
  assert.ok(codes.has("no_use_statement"));
  assert.ok(codes.has("old_syntax_let_mut"));
  assert.ok(codes.has("unbalanced_braces"));

  const ctx = buildBloodIntelligenceContext("Why does Blood reject let mut?");
  assert.ok(ctx.includes("NO `let mut`"));
  assert.ok(ctx.includes("NO `use`"));
});

test("Blood WASM runtime parity, integrity check, rollback & TS fallback", () => {
  resetBloodRuntime();
  const prevFlag = process.env.ORIVELO_BLOOD_WASM;
  try {
    // Verify fallback works identically with flag disabled
    process.env.ORIVELO_BLOOD_WASM = "0";
    assert.equal(getBloodRuntimeStatus().engine, "typescript-fallback");
    assert.equal(getBloodRuntimeStatus().enabled, false);
    assert.equal(bloodFnv1a32("orivelo"), 1182584191);
    assert.equal(bloodPages(26), 2);
    assert.equal(bloodCountLines("a\nb\nc"), 3);
    assert.equal(bloodLineAt("a\nb\nc", 4), 3);

    // If built WASM artifact is present, verify exact SHA-256 + parity + rollback
    if (fs.existsSync(WASM_PATH) && fs.existsSync(META_PATH)) {
      const wasmBytes = fs.readFileSync(WASM_PATH);
      const meta = JSON.parse(fs.readFileSync(META_PATH, "utf8"));
      const sha = crypto.createHash("sha256").update(wasmBytes).digest("hex");
      assert.equal(sha, meta.wasmSha256, "WASM SHA-256 mismatch");
      assert.equal(wasmBytes.length, meta.wasmBytes, "WASM byte size mismatch");

      process.env.ORIVELO_BLOOD_WASM = "1";
      const mod = new WebAssembly.Module(wasmBytes);
      const reg = registerBloodWasmModule(mod, { byteLength: wasmBytes.length });
      assert.equal(reg.ok, true, `registerBloodWasmModule failed: ${reg.ok ? "" : reg.reason}`);
      assert.equal(getBloodRuntimeStatus().engine, "blood-wasm");

      const enc = new TextEncoder();
      const samples = [
        "",
        "hello",
        "orivelo",
        "// comment\nfn foo() { let x = \"{}\"; [1] }\n",
        "multi\nline\n🚀 unicode\ntext\n",
      ];
      for (const s of samples) {
        const b = enc.encode(s);
        assert.equal(bloodFnv1a32(b), fnv1a32BytesFallback(b), `fnv1a32 mismatch for ${s}`);
        assert.equal(bloodCountLines(b), countLinesBytesFallback(b), `countLines mismatch`);
        const mid = Math.floor(b.byteLength / 2);
        assert.equal(bloodLineAt(b, mid), lineAtBytesFallback(b, mid), `lineAt mismatch`);

        const ws = bloodAnalyzeTokenStats(b);
        const ts = tokenStatsBytesFallback(b);
        assert.equal(ws.engine, "blood-wasm");
        assert.deepEqual(
          { ...ws, engine: "x" },
          { ...ts, engine: "x" },
          `tokenStats mismatch for ${s}`,
        );
      }
      for (const rows of [0, 1, 25, 26, 1000, 4294967295]) {
        assert.equal(bloodPages(rows), pagesFallback(rows));
      }

      const acyclic = new Uint8Array([0, 1, 0, 0, 0, 1, 0, 0, 0]);
      const cyclic = new Uint8Array([0, 1, 0, 0, 0, 1, 1, 0, 0]);
      assert.deepEqual(bloodHasDependencyCycle(acyclic, 3), {
        hasCycle: false,
        engine: "blood-wasm",
      });
      assert.deepEqual(bloodHasDependencyCycle(cyclic, 3), {
        hasCycle: true,
        engine: "blood-wasm",
      });
      assert.equal(cycleCheckFallback(acyclic, 3), false);
      assert.equal(cycleCheckFallback(cyclic, 3), true);

      // Lazy activation via globalThis.__ORIVELO_BLOOD_WASM_MODULE__ (Workers cold start)
      resetBloodRuntime();
      globalThis.__ORIVELO_BLOOD_WASM_MODULE__ = mod;
      assert.equal(getBloodRuntimeStatus().engine, "blood-wasm");
      assert.equal(getBloodRuntimeStatus().abiVersion, 10002);

      // ABI 10002 production kernels
      assert.equal(bloodEstimateTokens("orivelo"), 2);
      assert.equal(bloodValidateText("hello world", 100, { rejectEmpty: true, rejectControlChars: true }).ok, true);
      assert.equal(bloodValidateText("   ", 100, { rejectEmpty: true }).empty, true);
      assert.equal(bloodValidateText("bad\x00input", 100, { rejectControlChars: true }).hasControlChars, true);
      assert.equal(bloodValidateText('{"ok":[1,2]}', 100, { checkDelimiters: true }).ok, true);
      assert.equal(bloodValidateText('{"ok":[1,2}', 100, { checkDelimiters: true }).unbalancedDelimiters, true);
      assert.equal(bloodPromptScore("Fix Blood WASM router bug", ["blood", "router", "missing"]), 2);
      assert.equal(bloodRedactScan("clean log line"), 0);
      assert.ok((bloodRedactScan("Authorization: Bearer xyz") & 1) !== 0);
      assert.ok((bloodRedactScan("apiKey=sk-12345678") & 4) !== 0);
      assert.equal(bloodClassifyTaskError("Hunk #1 did not match"), "patch_mismatch");
      assert.equal(bloodClassifyTaskError("Unbalanced braces"), "syntax_delimiter_error");
      assert.equal(bloodClassifyTaskError("let mut was removed"), "blood_diagnostic");
      assert.equal(bloodClassifyTaskError("Circular import detected"), "dependency_cycle");
      assert.equal(bloodClassifyTaskError("503 service unavailable"), "network_transient");
      assert.equal(bloodBudgetPack([100, 100, 50, 40], 100), 2);
      assert.equal(bloodVerifyCheckpoint({ expectedChecksumHex: "0000007b", actualChecksumHex: "0000007b", attempt: 1, maxAttempts: 3, hasMutations: true, completedSteps: 2, leaseExpired: true }), "rollback_partial");
      assert.equal(bloodVerifyCheckpoint({ expectedChecksumHex: "0000007b", actualChecksumHex: "000003e7", attempt: 1, maxAttempts: 3, hasMutations: false, completedSteps: 0, leaseExpired: true }), "quarantine_corrupt");

      // Kill-switch & bounds guard
      disableBloodWasm("unit_test_rollback");
      assert.equal(getBloodRuntimeStatus().engine, "typescript-fallback");
      assert.equal(bloodFnv1a32("orivelo"), 1182584191);
      assert.throws(() => bloodHasDependencyCycle(new Uint8Array(4), 600));
    }
  } finally {
    if (prevFlag === undefined) delete process.env.ORIVELO_BLOOD_WASM;
    else process.env.ORIVELO_BLOOD_WASM = prevFlag;
    resetBloodRuntime();
  }
});

test("CodeGraph indexes .blood files, surfaces Blood diagnostics, and detects cycles", async () => {
  const graph = new ProjectCodeGraph();
  const make = (p, content, language) => ({
    id: `id:${p}`,
    projectId: "blood-proj",
    path: p,
    kind: "file",
    language,
    content,
    byteSize: content.length,
    contentHash: "h",
    revision: 1,
    updatedAt: "2026-12-29T00:00:00Z",
    loaded: true,
  });
  await graph.indexProject("blood-proj", [
    make(
      "core.blood",
      "namespace core;\npub const ABI: u32 = 1\npub fn compute(x: u32) -> u32 {\n  let mut y = x\n  y\n}\n",
      "blood",
    ),
    make("src/a.ts", 'import { b } from "./b";\nexport const a = b;', "typescript"),
    make("src/b.ts", 'import { a } from "./a";\nexport const b = a;', "typescript"),
  ]);

  const syms = await graph.findSymbols("blood-proj", "compute");
  assert.ok(syms.some((s) => s.path === "core.blood" && s.name === "compute"));

  const diags = graph.analyzeDiagnostics("blood-proj");
  assert.ok(diags.some((d) => d.kind === "blood_diagnostic" && d.message.includes("old_syntax_let_mut")));
  assert.ok(diags.some((d) => d.kind === "circular_dependency"));
});
