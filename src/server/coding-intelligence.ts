/**
 * Orivelo AI — Static Coding, Architecture & Debugging Intelligence
 *
 * Performs genuine zero-execution static analysis directly in TypeScript +
 * Blood WASM (`bloodAnalyzeTokenStats`, `bloodHasDependencyCycle`, `bloodCountLines`).
 * ALWAYS reports `executionMode: "static_analysis"` and `executed: false`.
 */

import {
  bloodAnalyzeTokenStats,
  bloodCountLines,
  bloodHasDependencyCycle,
} from "../lib/blood/runtime.ts";

export interface StaticFinding {
  severity: "info" | "warning" | "high" | "critical";
  category:
    | "security"
    | "syntax"
    | "async"
    | "performance"
    | "architecture"
    | "reliability";
  line?: number;
  message: string;
  suggestion: string;
}

export interface StaticCodeAnalysisResult {
  executionMode: "static_analysis";
  executed: false;
  language: string;
  lines: number;
  bytes: number;
  tokens: {
    nonWsBytes: number;
    quoteCount: number;
    commentLines: number;
    maxBraceDepth: number;
    braceBalance: number;
    parenBalance: number;
    bracketBalance: number;
  };
  dependencies: string[];
  hasDependencyCycle: boolean;
  findings: StaticFinding[];
  summary: string;
}

export function detectLanguageFromHint(filenameOrLang: string, code: string): string {
  const hint = filenameOrLang.trim().toLowerCase();
  if (/\.(?:ts|tsx|mts)$|^typescript$|^ts$/.test(hint)) return "typescript";
  if (/\.(?:js|jsx|mjs|cjs)$|^javascript$|^js$/.test(hint)) return "javascript";
  if (/\.py$|^python$|^py$/.test(hint)) return "python";
  if (/\.sql$|^sql$/.test(hint)) return "sql";
  if (/\.json$|^json$/.test(hint)) return "json";
  if (/\.css$|^css$/.test(hint)) return "css";
  if (/\.go$|^go$/.test(hint)) return "go";
  if (/\.rs$|^rust$/.test(hint)) return "rust";
  if (/^\s*\{[\s\S]*\}\s*$/.test(code) || /^\s*\[[\s\S]*\]\s*$/.test(code)) {
    try {
      JSON.parse(code);
      return "json";
    } catch {
      /* not valid json */
    }
  }
  if (/^\s*def\s+\w+\s*\(|^\s*from\s+[\w.]+\s+import\s+/m.test(code)) return "python";
  if (
    /\b(?:interface\s+[A-Z]\w*|type\s+[A-Z]\w*\s*=|:\s*(?:string|number|boolean|unknown|any)\b|as\s+const\b)/.test(
      code,
    )
  ) {
    return "typescript";
  }
  if (
    /\b(?:const|let|var)\s+\w+\s*=|\bfunction\s+\w*\s*\(|\bexport\s+(?:default|async|function|const|class)\b|\bimport\s+[\w{*]|\bconsole\.\w+\(|\beval\s*\(|\binnerHTML\b|=>/.test(
      code,
    )
  ) {
    return "javascript";
  }
  if (/^\s*package\s+\w+\b/m.test(code) && /\bfunc\s+/.test(code)) return "go";
  if (/\bfn\s+\w+\s*\(/.test(code) && /\blet\s+(?:mut\s+)?\w+/.test(code)) return "rust";
  if (/\b(?:SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(code)) {
    return "sql";
  }
  if (/^\s*(?:def |class |import )/m.test(code)) return "python";
  return "text";
}

function findLineNumber(source: string, index: number): number {
  return source.slice(0, Math.max(0, index)).split(/\r?\n/).length;
}

const SECURITY_RULES: ReadonlyArray<{
  id: string;
  re: RegExp;
  severity: StaticFinding["severity"];
  message: string;
  suggestion: string;
  langs?: string[];
}> = [
  {
    id: "eval",
    re: /\b(?:eval|new\s+Function)\s*\(/g,
    severity: "high",
    message: "Dynamic code execution via eval/new Function detected.",
    suggestion: "Replace with explicit parsing, a safe expression evaluator, or structured dispatch.",
    langs: ["javascript", "typescript"],
  },
  {
    id: "xss_innerhtml",
    re: /\b(?:innerHTML|outerHTML|dangerouslySetInnerHTML)\b/g,
    severity: "high",
    message: "Direct HTML injection sink detected.",
    suggestion: "Use safe text rendering or strict DOM sanitization before rendering untrusted HTML.",
    langs: ["javascript", "typescript"],
  },
  {
    id: "sqli_concat",
    re: /(?:SELECT|INSERT|UPDATE|DELETE)[^;\n]{0,80}(?:\$\{|"\s*\+|'\s*\+|f["'])/gi,
    severity: "critical",
    message: "Possible SQL query built via string interpolation or concatenation.",
    suggestion: "Use parameterized queries or prepared statements exclusively.",
  },
  {
    id: "child_exec",
    re: /\b(?:execSync|exec|system|subprocess\.Popen)\s*\([^)]*(?:\$\{|\+|shell\s*=\s*True)/g,
    severity: "critical",
    message: "Potential command injection risk in shell execution call.",
    suggestion: "Use argument arrays (`execFile`/`spawn`) without `shell: true` and validate inputs strictly.",
  },
  {
    id: "secret_literal",
    re: /\b(?:sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{12,}|sb_secret_[a-zA-Z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/g,
    severity: "critical",
    message: "Potential hardcoded credential or private key detected in source code.",
    suggestion: "Remove the secret immediately, rotate it, and read credentials from server environment/vault.",
  },
  {
    id: "empty_catch",
    re: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g,
    severity: "warning",
    message: "Empty catch block silently swallows errors.",
    suggestion: "Log sanitized diagnostic metadata or rethrow/handle the failure explicitly.",
    langs: ["javascript", "typescript"],
  },
  {
    id: "select_star",
    re: /\bSELECT\s+\*\s+FROM\b/gi,
    severity: "info",
    message: "Wildcard SELECT * query detected.",
    suggestion: "Enumerate explicit column names to reduce payload size and prevent schema-drift leaks.",
    langs: ["sql", "javascript", "typescript", "python"],
  },
  {
    id: "py_pickle",
    re: /\bpickle\.loads?\s*\(/g,
    severity: "high",
    message: "Unsafe deserialization with Python pickle detected.",
    suggestion: "Use JSON or a strictly typed schema format for untrusted inputs.",
    langs: ["python"],
  },
];

export function extractDependencies(code: string, language: string): string[] {
  const deps = new Set<string>();
  if (language === "javascript" || language === "typescript") {
    for (const m of code.matchAll(/(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g)) {
      if (m[1]) deps.add(m[1]);
    }
    for (const m of code.matchAll(/\brequire\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      if (m[1]) deps.add(m[1]);
    }
  } else if (language === "python") {
    for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) {
      const dep = m[1] ?? m[2];
      if (dep) deps.add(dep);
    }
  }
  return [...deps].slice(0, 64);
}

/**
 * Checks a dependency adjacency map for circular references using Blood WASM.
 */
export function detectModuleCycles(graph: Record<string, string[]>): boolean {
  const nodes = Object.keys(graph);
  if (nodes.length === 0) return false;
  const idx = new Map<string, number>();
  nodes.forEach((n, i) => idx.set(n, i));
  const adj = new Uint8Array(nodes.length * nodes.length);
  for (const [from, deps] of Object.entries(graph)) {
    const u = idx.get(from);
    if (u === undefined) continue;
    for (const d of deps) {
      const v = idx.get(d);
      if (v !== undefined) adj[u * nodes.length + v] = 1;
    }
  }
  return bloodHasDependencyCycle(adj, nodes.length).hasCycle;
}

export function analyzeCodeStatic(
  code: string,
  options: { filename?: string; language?: string; dependencyGraph?: Record<string, string[]> } = {},
): StaticCodeAnalysisResult {
  const safeCode = code.slice(0, 120_000);
  const language = detectLanguageFromHint(options.language ?? options.filename ?? "", safeCode);
  const stats = bloodAnalyzeTokenStats(safeCode);
  const lines = bloodCountLines(safeCode);
  const bytes = new TextEncoder().encode(safeCode).length;
  const findings: StaticFinding[] = [];

  if (language === "json") {
    try {
      JSON.parse(safeCode);
    } catch (err) {
      findings.push({
        severity: "high",
        category: "syntax",
        message: `Invalid JSON: ${err instanceof Error ? err.message : "parse error"}`,
        suggestion: "Fix trailing commas, quoting, or mismatched brackets.",
      });
    }
  } else {
    if (stats.braceBalance !== 0) {
      findings.push({
        severity: "high",
        category: "syntax",
        message: `Unbalanced curly braces (net balance: ${stats.braceBalance}).`,
        suggestion: "Verify opening '{' and closing '}' pairs around blocks and objects.",
      });
    }
    if (stats.parenBalance !== 0) {
      findings.push({
        severity: "high",
        category: "syntax",
        message: `Unbalanced parentheses (net balance: ${stats.parenBalance}).`,
        suggestion: "Verify opening '(' and closing ')' pairs in expressions and calls.",
      });
    }
    if (stats.bracketBalance !== 0) {
      findings.push({
        severity: "high",
        category: "syntax",
        message: `Unbalanced square brackets (net balance: ${stats.bracketBalance}).`,
        suggestion: "Verify array and index brackets '[' / ']'.",
      });
    }
  }

  for (const rule of SECURITY_RULES) {
    if (rule.langs && !rule.langs.includes(language)) continue;
    rule.re.lastIndex = 0;
    let count = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.re.exec(safeCode)) !== null && count < 3) {
      count += 1;
      findings.push({
        severity: rule.severity,
        category: rule.id === "empty_catch" ? "reliability" : rule.id === "select_star" ? "performance" : "security",
        line: findLineNumber(safeCode, m.index),
        message: rule.message,
        suggestion: rule.suggestion,
      });
    }
  }

  if (/\basync\b/.test(safeCode) && /\bawait\b/.test(safeCode) && !/\btry\b|\b\.catch\s*\(/.test(safeCode)) {
    findings.push({
      severity: "info",
      category: "async",
      message: "Async/await usage found without local try/catch or .catch() error handling.",
      suggestion: "Ensure callers handle rejected promises cleanly.",
    });
  }

  if (lines > 400) {
    findings.push({
      severity: "info",
      category: "architecture",
      message: `Large module (${lines} lines).`,
      suggestion: "Consider splitting unrelated responsibilities into focused, testable modules.",
    });
  }

  const dependencies = extractDependencies(safeCode, language);
  const hasDependencyCycle = options.dependencyGraph
    ? detectModuleCycles(options.dependencyGraph)
    : false;
  if (hasDependencyCycle) {
    findings.push({
      severity: "high",
      category: "architecture",
      message: "Circular module dependency detected in provided dependency graph.",
      suggestion: "Extract shared types/utilities into an acyclic leaf module.",
    });
  }

  const criticalCount = findings.filter((f) => f.severity === "critical").length;
  const highCount = findings.filter((f) => f.severity === "high").length;
  const summary =
    findings.length === 0
      ? `Static analysis only (not executed): ${language}, ${lines} lines, ${dependencies.length} dependencies — no issues detected by heuristic checks.`
      : `Static analysis only (not executed): ${language}, ${lines} lines — ${findings.length} finding(s) (${criticalCount} critical, ${highCount} high).`;

  return {
    executionMode: "static_analysis",
    executed: false,
    language,
    lines,
    bytes,
    tokens: {
      nonWsBytes: stats.nonWsBytes,
      quoteCount: stats.quoteCount,
      commentLines: stats.commentLines,
      maxBraceDepth: stats.maxBraceDepth,
      braceBalance: stats.braceBalance,
      parenBalance: stats.parenBalance,
      bracketBalance: stats.bracketBalance,
    },
    dependencies,
    hasDependencyCycle,
    findings,
    summary,
  };
}
