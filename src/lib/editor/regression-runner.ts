/**
 * Orivelo AI — P1 Automatic Regression Testing Engine
 *
 * - Discovers project JS test suites (`*.test.js`, `*.spec.js`, `*.test.mjs`, `__tests__/*.js`)
 *   and Blood test files (`*.blood` with `test "..."` blocks)
 * - Uses CodeGraph reverse-dependency traversal + Blood WASM checksums/cycle checks
 *   to select affected tests impacted by any patch or file change
 * - Executes multi-file JS tests inside a bounded, zero-network sandbox harness
 * - Compares against baseline results to distinguish `new_regression` from `pre_existing_failure`
 */

import { analyzeBloodSource } from "../blood/diagnostics.ts";
import { bloodAnalyzeTokenStats, bloodFnv1a32 } from "../blood/runtime.ts";
import type { ProjectCodeGraph } from "./codegraph.ts";
import { bundleMultiFileModules } from "./module-runtime.ts";
import type { EditorFileEntry } from "./types.ts";

const JS_TEST_FILE_RE = /(?:^|\/)(?:__tests__\/.+\.(?:m?[jt]s)|.+\.(?:test|spec)\.(?:m?[jt]s))$/i;

export interface DiscoveredTests {
  jsTests: string[];
  bloodTests: string[];
}

export interface RegressionPlan {
  changedPaths: string[];
  affectedPaths: string[];
  jsTestPaths: string[];
  bloodTestPaths: string[];
  planFingerprint: string;
}

export interface SingleTestResult {
  path: string;
  kind: "js" | "blood-static";
  passed: boolean;
  error?: string;
  durationMs: number;
}

export interface RegressionClassification {
  path: string;
  status: "passed" | "new_regression" | "pre_existing_failure" | "fixed" | "error";
  error?: string;
}

export interface RegressionReport {
  ok: boolean;
  plan: RegressionPlan;
  results: SingleTestResult[];
  classifications: RegressionClassification[];
  newRegressions: RegressionClassification[];
  totalPassed: number;
  totalFailed: number;
}

export type IsolatedScriptExecutor = (
  bundledSource: string,
  timeoutMs: number,
) => Promise<{ ok: boolean; error?: string; logs?: string[] }>;

export function discoverTestFiles(
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
): DiscoveredTests {
  const jsTests: string[] = [];
  const bloodTests: string[] = [];
  for (const f of files) {
    if ("kind" in f && f.kind !== "file") continue;
    if (JS_TEST_FILE_RE.test(f.path)) {
      jsTests.push(f.path);
    } else if (/\.blood$/i.test(f.path) && /(?:^|\n)\s*test\s+"[^"]+"/m.test(f.content)) {
      bloodTests.push(f.path);
    }
  }
  jsTests.sort();
  bloodTests.sort();
  return { jsTests, bloodTests };
}

/**
 * Transitively collects all reverse dependents (importers) of `changedPaths`
 * using CodeGraph so regression runs cover every impacted test file.
 */
export function buildRegressionPlan(
  projectId: string,
  changedPaths: ReadonlyArray<string>,
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
  codeGraph?: ProjectCodeGraph,
): RegressionPlan {
  const discovered = discoverTestFiles(files);
  const affected = new Set<string>(changedPaths);

  if (codeGraph) {
    const queue = [...changedPaths];
    while (queue.length > 0 && affected.size < 256) {
      const cur = queue.shift()!;
      for (const caller of codeGraph.getImporters(projectId, cur)) {
        if (!affected.has(caller)) {
          affected.add(caller);
          queue.push(caller);
        }
      }
    }
  }

  // If CodeGraph identifies impacted tests, run only those; otherwise run all tests for safety.
  const impactedJs = discovered.jsTests.filter((p) => affected.has(p));
  const impactedBlood = discovered.bloodTests.filter((p) => affected.has(p));
  const jsTestPaths = impactedJs.length > 0 ? impactedJs : discovered.jsTests;
  const bloodTestPaths = impactedBlood.length > 0 || changedPaths.some((p) => /\.blood$/i.test(p))
    ? (impactedBlood.length > 0 ? impactedBlood : discovered.bloodTests)
    : [];

  const fileHashMap = new Map<string, number>();
  for (const f of files) {
    if (affected.has(f.path) || jsTestPaths.includes(f.path) || bloodTestPaths.includes(f.path)) {
      fileHashMap.set(f.path, bloodFnv1a32(f.content));
    }
  }
  const fpSource = [...fileHashMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([p, h]) => `${p}:${h}`)
    .join("|");

  return {
    changedPaths: [...changedPaths].sort(),
    affectedPaths: [...affected].sort(),
    jsTestPaths,
    bloodTestPaths,
    planFingerprint: bloodFnv1a32(fpSource).toString(16).padStart(8, "0"),
  };
}

/**
 * Wraps a bundled multi-file JS test script with minimal deterministic `assert`
 * and `test(name, fn)` globals suitable for zero-network sandboxed execution.
 */
export function wrapJsTestHarness(bundleSource: string): string {
  return `(() => {
  const __tests = [];
  const assert = {
    ok(v, msg) { if (!v) throw new Error(msg || "Assertion failed: expected truthy value"); },
    equal(a, b, msg) { if (a !== b) throw new Error(msg || ("Expected " + String(b) + ", got " + String(a))); },
    deepEqual(a, b, msg) {
      if (JSON.stringify(a) !== JSON.stringify(b)) {
        throw new Error(msg || ("Deep equal mismatch: " + JSON.stringify(a) + " !== " + JSON.stringify(b)));
      }
    },
    throws(fn, msg) {
      let threw = false;
      try { fn(); } catch { threw = true; }
      if (!threw) throw new Error(msg || "Expected function to throw");
    },
  };
  function test(name, fn) { __tests.push({ name, fn }); }
  const __assert = assert;
  ${bundleSource}
  for (const t of __tests) {
    try {
      t.fn();
    } catch (err) {
      throw new Error("Test \\"" + t.name + "\\" failed: " + (err && err.message ? err.message : String(err)));
    }
  }
})();`;
}

/**
 * Compares current test results against an optional baseline to identify new regressions.
 */
export function evaluateRegressionResults(
  current: ReadonlyArray<SingleTestResult>,
  baseline?: ReadonlyMap<string, boolean> | null,
): RegressionClassification[] {
  return current.map((r) => {
    const prev = baseline?.get(r.path);
    if (r.passed) {
      if (prev === false) return { path: r.path, status: "fixed" };
      return { path: r.path, status: "passed" };
    }
    if (prev === true || prev === undefined) {
      return { path: r.path, status: "new_regression", error: r.error };
    }
    return { path: r.path, status: "pre_existing_failure", error: r.error };
  });
}

/**
 * Executes a regression plan across both JS test modules (via the multi-file module
 * runtime + caller-supplied isolated executor) and Blood `.blood` files (via Blood
 * WASM `token_stats` + `analyzeBloodSource` static verification).
 */
export async function runRegressionPlan(
  plan: RegressionPlan,
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
  options: {
    executeJs: IsolatedScriptExecutor;
    baseline?: ReadonlyMap<string, boolean> | null;
    timeoutMs?: number;
  },
): Promise<RegressionReport> {
  const timeoutMs = options.timeoutMs ?? 2_000;
  const fileMap = new Map<string, string>();
  for (const f of files) fileMap.set(f.path, f.content);

  const results: SingleTestResult[] = [];

  for (const testPath of plan.jsTestPaths) {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const content = fileMap.get(testPath) ?? "";
    const stats = bloodAnalyzeTokenStats(content);
    if (stats.braceBalance !== 0 || stats.parenBalance !== 0 || stats.bracketBalance !== 0) {
      results.push({
        path: testPath,
        kind: "js",
        passed: false,
        error: `Syntax delimiter imbalance (braces=${stats.braceBalance}, parens=${stats.parenBalance}, brackets=${stats.bracketBalance})`,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
      });
      continue;
    }

    const bundled = bundleMultiFileModules(testPath, files);
    if (!bundled.ok) {
      results.push({
        path: testPath,
        kind: "js",
        passed: false,
        error: bundled.message,
        durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
      });
      continue;
    }

    const wrapped = wrapJsTestHarness(bundled.bundleSource);
    const execRes = await options.executeJs(wrapped, timeoutMs);
    results.push({
      path: testPath,
      kind: "js",
      passed: execRes.ok,
      error: execRes.ok ? undefined : (execRes.error ?? "Test execution failed"),
      durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
    });
  }

  for (const bloodPath of plan.bloodTestPaths) {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const content = fileMap.get(bloodPath) ?? "";
    const errs = analyzeBloodSource(content, bloodPath).filter((d) => d.severity === "error");
    results.push({
      path: bloodPath,
      kind: "blood-static",
      passed: errs.length === 0,
      error: errs.length > 0 ? errs.map((e) => `[${e.code}] ${e.message}`).join("; ") : undefined,
      durationMs: +((typeof performance !== "undefined" ? performance.now() : Date.now()) - t0).toFixed(2),
    });
  }

  const classifications = evaluateRegressionResults(results, options.baseline);
  const newRegressions = classifications.filter((c) => c.status === "new_regression");
  const totalPassed = results.filter((r) => r.passed).length;
  const totalFailed = results.length - totalPassed;

  return {
    ok: newRegressions.length === 0 && totalFailed === 0,
    plan,
    results,
    classifications,
    newRegressions,
    totalPassed,
    totalFailed,
  };
}
