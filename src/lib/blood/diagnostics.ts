/**
 * Orivelo AI — Blood v0.0.26 Compiler Diagnostics Parser & Static Preflight Linter
 *
 * - Parses real Blood compiler errors (`[load] rejected ...`, `--> file:line:col`)
 * - Performs fast pre-flight static checks for known pre-alpha v0.0.26 mistakes
 * - Combines Blood WASM token/delimiter balance stats for structural diagnostics
 */

import { bloodAnalyzeTokenStats } from "./runtime.ts";
import type { BloodDiagnostic } from "./types.ts";

const REJECTED_RE =
  /\[([a-z0-9_-]+)\]\s+rejected\s+([a-z0-9_.-]+):\s*([^\n]+?)(?:\s+at\s+([^:\s]+):(\d+):(\d+))?(?:\n|$)/gi;

const LOCATION_RE = /-->\s*([^:\s]+):(\d+):(\d+)/;

function suggestFixForMessage(message: string): { hint?: string; suggestedFix?: string } {
  const lower = message.toLowerCase();
  if (lower.includes("`let mut` was removed") || lower.includes("let mut")) {
    return {
      hint: "In Blood v0.0.26 locals are mutable until borrowed.",
      suggestedFix: "Replace `let mut name` with `let name`.",
    };
  }
  if (lower.includes("no `use`") || lower.includes("blood has no `use`")) {
    return {
      hint: "Blood has no `use` import statements.",
      suggestedFix:
        "Remove `use ...;` and write full module paths inline (e.g. `std.text.trim(s)`). List external packages under `deps` in `package.blood`.",
    };
  }
  if (lower.includes("copy struct")) {
    return {
      hint: "`copy struct` was replaced by derive/linear annotations.",
      suggestedFix: "Use `@derive(Copy)` or `linear struct`.",
    };
  }
  if (lower.includes("region")) {
    return {
      hint: "`region { ... }` was replaced with effect providers.",
      suggestedFix: "Use `provide { std.mem.Arena } { ... }`.",
    };
  }
  if (lower.includes("std.os.print") || lower.includes("std.os.exit")) {
    return {
      hint: "Host I/O and exit status changed in Blood v0.0.26.",
      suggestedFix:
        "Use `std.sys.Stdio.write_out(s)?` (with `std.sys.Host`) and return `u8` exit status from `pub fn main() -> u8`.",
    };
  }
  if (lower.includes("overflow")) {
    return {
      hint: "Integer arithmetic traps on overflow by default in Blood.",
      suggestedFix: "Add `@overflow(wrap)` only on functions requiring wrapping math (e.g. hashes).",
    };
  }
  return {};
}

/**
 * Parses Blood v0.0.26 compiler stderr/stdout text into structured diagnostics.
 */
export function parseBloodCompilerOutput(output: string): BloodDiagnostic[] {
  if (!output?.trim()) return [];
  const diagnostics: BloodDiagnostic[] = [];
  for (const m of output.matchAll(REJECTED_RE)) {
    const code = m[2]?.trim() || m[1]?.trim() || "blood_error";
    const message = (m[3] ?? "").trim();
    const file = m[4];
    const line = m[5] ? Number.parseInt(m[5], 10) : undefined;
    const column = m[6] ? Number.parseInt(m[6], 10) : undefined;
    const { hint, suggestedFix } = suggestFixForMessage(message);
    diagnostics.push({
      code,
      severity: "error",
      message,
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      ...(column ? { column } : {}),
      ...(hint ? { hint } : {}),
      ...(suggestedFix ? { suggestedFix } : {}),
      source: "compiler",
    });
  }
  if (diagnostics.length === 0 && /assertion_failed|error:/i.test(output)) {
    const loc = output.match(LOCATION_RE);
    const firstLine =
      output
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => /assertion_failed|error:/i.test(l)) ?? output.trim().slice(0, 200);
    const { hint, suggestedFix } = suggestFixForMessage(firstLine);
    diagnostics.push({
      code: /assertion_failed/i.test(firstLine) ? "assertion_failed" : "compiler_error",
      severity: "error",
      message: firstLine.slice(0, 240),
      ...(loc?.[1] ? { file: loc[1] } : {}),
      ...(loc?.[2] ? { line: Number.parseInt(loc[2], 10) } : {}),
      ...(loc?.[3] ? { column: Number.parseInt(loc[3], 10) } : {}),
      ...(hint ? { hint } : {}),
      ...(suggestedFix ? { suggestedFix } : {}),
      source: "compiler",
    });
  }
  return diagnostics;
}

/**
 * Checks a `.blood` source file for common v0.0.26 syntax errors and delimiter imbalances
 * using Blood WASM `token_stats` (with automatic TypeScript fallback).
 */
export function analyzeBloodSource(
  source: string,
  filePath?: string,
): BloodDiagnostic[] {
  if (!source) return [];
  const diagnostics: BloodDiagnostic[] = [];
  const lines = source.split(/\r?\n/);

  const isManifest = Boolean(filePath && /(?:^|\/)(?:package|workspace)\.blood$/i.test(filePath));
  if (!isManifest && !/^\s*namespace\s+[A-Za-z_][A-Za-z0-9_.]*\s*;/m.test(source)) {
    diagnostics.push({
      code: "missing_namespace",
      severity: "warning",
      message: "Blood source files should declare a `namespace <name>;` header.",
      file: filePath,
      line: 1,
      hint: "Example: `namespace my_mod;`",
      source: "static-preflight",
    });
  }

  for (let i = 0; i < lines.length && diagnostics.length < 20; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//")) continue;
    const lineNo = i + 1;

    if (/\blet\s+mut\s+/.test(line)) {
      diagnostics.push({
        code: "old_syntax_let_mut",
        severity: "error",
        message: "`let mut` was removed in Blood v0.0.26.",
        file: filePath,
        line: lineNo,
        hint: "Locals are mutable until borrowed.",
        suggestedFix: "Write `let` instead of `let mut`.",
        source: "static-preflight",
      });
    }
    if (/^use\s+[A-Za-z_][A-Za-z0-9_.:*]*\s*;?$/.test(trimmed)) {
      diagnostics.push({
        code: "no_use_statement",
        severity: "error",
        message: "Blood has no `use` import statement.",
        file: filePath,
        line: lineNo,
        hint: "Always write the full qualified path inline (e.g. `std.text.trim(s)`).",
        suggestedFix: "Remove `use ...;` and qualify symbols directly; list external packages under `deps` in `package.blood`.",
        source: "static-preflight",
      });
    }
    if (/\bcopy\s+struct\b/.test(line)) {
      diagnostics.push({
        code: "old_syntax_copy_struct",
        severity: "error",
        message: "`copy struct` was removed in Blood v0.0.26.",
        file: filePath,
        line: lineNo,
        suggestedFix: "Use `@derive(Copy) struct ...` or `linear struct ...`.",
        source: "static-preflight",
      });
    }
    if (/\bstd\.os\.(?:print|exit)\b/.test(line)) {
      diagnostics.push({
        code: "old_api_std_os",
        severity: "warning",
        message: "`std.os.print` / `std.os.exit` require FFI in Blood v0.0.26.",
        file: filePath,
        line: lineNo,
        suggestedFix: "Use `std.sys.Stdio.write_out(s)?` or return `u8` from `pub fn main() -> u8`.",
        source: "static-preflight",
      });
    }
    if (/\|\s*[A-Za-z_][A-Za-z0-9_]*\s*\|/.test(line) && !/\|\|/.test(line)) {
      diagnostics.push({
        code: "closure_syntax",
        severity: "info",
        message: "Blood closures use `{ x => expr }` rather than `|x| expr`.",
        file: filePath,
        line: lineNo,
        source: "static-preflight",
      });
    }
  }

  // Structural delimiter check powered by Blood WASM (with TS fallback)
  const stats = bloodAnalyzeTokenStats(source);
  if (stats.braceBalance !== 0) {
    diagnostics.push({
      code: "unbalanced_braces",
      severity: "error",
      message: `Unbalanced curly braces (delta: ${stats.braceBalance > 0 ? `+${stats.braceBalance} unclosed '{'` : `${Math.abs(stats.braceBalance)} extra '}'`}).`,
      file: filePath,
      source: "token-stats",
    });
  }
  if (stats.parenBalance !== 0) {
    diagnostics.push({
      code: "unbalanced_parens",
      severity: "error",
      message: `Unbalanced parentheses (delta: ${stats.parenBalance > 0 ? `+${stats.parenBalance} unclosed '('` : `${Math.abs(stats.parenBalance)} extra ')'`}).`,
      file: filePath,
      source: "token-stats",
    });
  }
  if (stats.bracketBalance !== 0) {
    diagnostics.push({
      code: "unbalanced_brackets",
      severity: "error",
      message: `Unbalanced brackets (delta: ${stats.bracketBalance > 0 ? `+${stats.bracketBalance} unclosed '['` : `${Math.abs(stats.bracketBalance)} extra ']'`}).`,
      file: filePath,
      source: "token-stats",
    });
  }

  return diagnostics.slice(0, 25);
}
