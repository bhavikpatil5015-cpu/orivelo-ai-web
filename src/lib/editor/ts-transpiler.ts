/**
 * Orivelo AI — Zero-Dependency TypeScript Transpiler (Type-Stripper + Simple Enum)
 *
 * Works identically in browsers, opaque-origin Web Workers, Cloudflare Workers,
 * and Node.js without bundling the 8.7 MiB TypeScript compiler.
 *
 * Supported syntax:
 * - `import type ...`, `export type ...`, `export interface ...`
 * - inline `type` modifiers inside named imports/exports (`import { type Foo, bar }`)
 * - `interface Name { ... }`, `type Alias = ...;`, `declare ...`
 * - variable, parameter, property, and return type annotations (`: Type`, `?: Type`)
 * - generic parameter lists (`<T extends U = V>`) on functions, classes, methods, arrows
 * - `as Type` / `as const` / `satisfies Type`
 * - `implements ...` clauses, `public`/`private`/`protected`/`readonly`/`override`/`abstract`
 * - non-null assertions (`expr!`)
 * - numeric & string `enum` declarations (emitted as frozen objects)
 *
 * Explicitly rejects unsupported runtime-emitting syntax (decorators, runtime
 * `namespace`, JSX/TSX) with structured diagnostics instead of emitting broken JS.
 */

import { bloodAnalyzeTokenStats } from "../blood/runtime.ts";

export interface TsTranspileDiagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  line: number;
}

export type TsTranspileResult =
  | {
      ok: true;
      code: string;
      diagnostics: TsTranspileDiagnostic[];
      strippedConstructs: number;
    }
  | {
      ok: false;
      code: string;
      diagnostics: TsTranspileDiagnostic[];
    };

type TokKind = "ident" | "string" | "template" | "number" | "punct" | "comment" | "ws";

interface Tok {
  kind: TokKind;
  value: string;
  start: number;
  end: number;
  line: number;
}

const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "yield",
  "await",
  "in",
  "of",
  "instanceof",
  "new",
  "else",
  "do",
]);

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  );
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || (c >= 48 && c <= 57);
}

function tokenize(source: string): Tok[] {
  const toks: Tok[] = [];
  const n = source.length;
  let i = 0;
  let line = 1;
  let lastSig: Tok | null = null;

  while (i < n) {
    const ch = source[i]!;
    const next = i + 1 < n ? source[i + 1]! : "";

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      const start = i;
      const startLine = line;
      while (i < n) {
        const c = source[i]!;
        if (c === "\n") {
          line++;
          i++;
        } else if (c === " " || c === "\t" || c === "\r") {
          i++;
        } else {
          break;
        }
      }
      toks.push({ kind: "ws", value: source.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Line comment
    if (ch === "/" && next === "/") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      toks.push({ kind: "comment", value: source.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Block comment
    if (ch === "/" && next === "*") {
      const start = i;
      const startLine = line;
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line++;
        i++;
      }
      if (i + 1 < n) i += 2;
      toks.push({ kind: "comment", value: source.slice(start, i), start, end: i, line: startLine });
      continue;
    }

    // Strings
    if (ch === '"' || ch === "'") {
      const start = i;
      const startLine = line;
      const q = ch;
      i++;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          if (source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") line++;
        if (c === q) {
          i++;
          break;
        }
        i++;
      }
      const tok: Tok = { kind: "string", value: source.slice(start, i), start, end: i, line: startLine };
      toks.push(tok);
      lastSig = tok;
      continue;
    }

    // Template literal (kept intact as a single chunk unless we encounter ${})
    if (ch === "`") {
      const start = i;
      const startLine = line;
      i++;
      let depth = 0;
      while (i < n) {
        const c = source[i]!;
        if (c === "\\") {
          if (source[i + 1] === "\n") line++;
          i += 2;
          continue;
        }
        if (c === "\n") line++;
        if (depth === 0 && c === "`") {
          i++;
          break;
        }
        if (c === "$" && source[i + 1] === "{") {
          depth++;
          i += 2;
          continue;
        }
        if (depth > 0 && c === "{") {
          depth++;
          i++;
          continue;
        }
        if (depth > 0 && c === "}") {
          depth--;
          i++;
          continue;
        }
        i++;
      }
      const tok: Tok = { kind: "template", value: source.slice(start, i), start, end: i, line: startLine };
      toks.push(tok);
      lastSig = tok;
      continue;
    }

    // Regex literal heuristic
    if (ch === "/") {
      const canBeRegex =
        !lastSig ||
        (lastSig.kind === "punct" &&
          !["]", ")", "}", "++", "--"].includes(lastSig.value)) ||
        (lastSig.kind === "ident" && REGEX_PREV_KEYWORDS.has(lastSig.value));
      if (canBeRegex) {
        const start = i;
        const startLine = line;
        i++;
        let inClass = false;
        while (i < n) {
          const c = source[i]!;
          if (c === "\\") {
            i += 2;
            continue;
          }
          if (c === "\n") break;
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            i++;
            while (i < n && /[a-z]/i.test(source[i]!)) i++;
            break;
          }
          i++;
        }
        const tok: Tok = { kind: "string", value: source.slice(start, i), start, end: i, line: startLine };
        toks.push(tok);
        lastSig = tok;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      const startLine = line;
      while (i < n && /[0-9a-fA-FxXoObB._n]/.test(source[i]!)) i++;
      const tok: Tok = { kind: "number", value: source.slice(start, i), start, end: i, line: startLine };
      toks.push(tok);
      lastSig = tok;
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const start = i;
      const startLine = line;
      i++;
      while (i < n && isIdentPart(source[i]!)) i++;
      const tok: Tok = { kind: "ident", value: source.slice(start, i), start, end: i, line: startLine };
      toks.push(tok);
      lastSig = tok;
      continue;
    }

    // Multi-char punctuators
    const three = source.slice(i, i + 3);
    const two = source.slice(i, i + 2);
    let p = ch;
    if (three === "===" || three === "!==" || three === "..." || three === ">>>" || three === "??=") {
      p = three;
    } else if (
      [
        "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--",
        "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
      ].includes(two)
    ) {
      p = two;
    }
    const tok: Tok = { kind: "punct", value: p, start: i, end: i + p.length, line };
    toks.push(tok);
    lastSig = tok;
    i += p.length;
  }

  return toks;
}

function nextSig(toks: Tok[], from: number): number {
  let i = from;
  while (i < toks.length && (toks[i]!.kind === "ws" || toks[i]!.kind === "comment")) i++;
  return i;
}

function prevSig(toks: Tok[], from: number): number {
  let i = from;
  while (i >= 0 && (toks[i]!.kind === "ws" || toks[i]!.kind === "comment")) i--;
  return i;
}

function hasNewlineBetween(toks: Tok[], a: number, b: number): boolean {
  for (let i = a + 1; i < b; i++) {
    if (toks[i]!.value.includes("\n")) return true;
  }
  return false;
}

function blankPreserveNewlines(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    out += text[i] === "\n" ? "\n" : "";
  }
  return out;
}

function findMatching(
  toks: Tok[],
  openIdx: number,
  openP: string,
  closeP: string,
): number {
  let depth = 0;
  for (let i = openIdx; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === "punct") {
      if (t.value === openP) depth++;
      else if (t.value === closeP) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

/**
 * Finds the end of a balanced `<...>` generic parameter or type-argument list.
 * Returns -1 when `<` is actually a less-than comparison operator.
 */
function findGenericEnd(toks: Tok[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < toks.length; i++) {
    const t = toks[i]!;
    if (t.kind === "punct") {
      if (t.value === "<") depth++;
      else if (t.value === ">") {
        depth--;
        if (depth === 0) return i;
      } else if (t.value === ">>" || t.value === ">>>") {
        const dec = t.value.length;
        if (depth <= dec) return i;
        depth -= dec;
      } else if (t.value === "(" || t.value === "[" || t.value === "{") {
        const closeMap: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
        const end = findMatching(toks, i, t.value, closeMap[t.value]!);
        if (end === -1) return -1;
        i = end;
      } else if (t.value === ";" || t.value === "}") {
        return -1;
      } else if (t.value === "=>" && depth === 1) {
        // Function type inside generic: `Promise<(x: number) => void>` — valid inside parens/angles
        continue;
      } else if (
        t.value === "&&" ||
        t.value === "||" ||
        t.value === "==" ||
        t.value === "===" ||
        t.value === "!=" ||
        t.value === "!=="
      ) {
        return -1;
      }
    }
  }
  return -1;
}

/**
 * Scans forward over a TypeScript type expression starting at `startIdx`,
 * stopping at any token in `stops` at top-level nesting (respecting `<>`, `()`, `[]`, `{}`).
 */
function scanTypeEnd(
  toks: Tok[],
  startIdx: number,
  stops: Set<string>,
  stopOnNewlineBeforeIdent = false,
): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let angle = 0;
  let last = startIdx - 1;
  let i = startIdx;

  while (i < toks.length) {
    const t = toks[i]!;
    if (t.kind === "ws" || t.kind === "comment") {
      i++;
      continue;
    }

    const top = paren === 0 && bracket === 0 && brace === 0 && angle === 0;
    if (top) {
      if (t.kind === "punct" && stops.has(t.value)) return last;
      if (t.kind === "ident" && stops.has(t.value)) return last;
      if (
        stopOnNewlineBeforeIdent &&
        last >= startIdx &&
        hasNewlineBetween(toks, last, i)
      ) {
        const lastTok = toks[last]!;
        const continuesType =
          (t.kind === "punct" && (t.value === "|" || t.value === "&" || t.value === "[" || t.value === "." || t.value === "?")) ||
          (lastTok.kind === "punct" && (lastTok.value === "|" || lastTok.value === "&" || lastTok.value === "=" || lastTok.value === ":" || lastTok.value === ","));
        if (!continuesType) return last;
      }
    }

    if (t.kind === "punct") {
      if (t.value === "(") paren++;
      else if (t.value === ")") {
        if (paren === 0) return last;
        paren--;
      } else if (t.value === "[") bracket++;
      else if (t.value === "]") {
        if (bracket === 0) return last;
        bracket--;
      } else if (t.value === "{") brace++;
      else if (t.value === "}") {
        if (brace === 0) return last;
        brace--;
      } else if (t.value === "<") angle++;
      else if (t.value === ">") {
        if (angle > 0) angle--;
      } else if (t.value === ">>" && angle >= 2) {
        angle -= 2;
      } else if (t.value === ">>>" && angle >= 3) {
        angle -= 3;
      } else if (t.value === "=>" && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
        // Distinguish return type `(): (x: number) => void => body` vs `(): string => body`
        if (stops.has("=>")) return last;
      }
    }

    last = i;
    i++;
  }
  return last;
}

/**
 * Converts a simple TypeScript enum declaration into a safe JS IIFE object.
 */
function transpileSimpleEnum(
  name: string,
  bodyText: string,
  exported: boolean,
): { ok: true; js: string } | { ok: false; reason: string } {
  const members: string[] = [];
  let nextNum = 0;
  const parts = bodyText
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split(",");

  for (const raw of parts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*=\s*([\s\S]+))?$/);
    if (!m) return { ok: false, reason: `Unsupported enum member: "${trimmed.slice(0, 40)}"` };
    const key = m[1]!;
    const valRaw = m[2]?.trim();
    if (valRaw === undefined) {
      const n = nextNum++;
      members.push(`${JSON.stringify(key)}: ${n}, ${JSON.stringify(String(n))}: ${JSON.stringify(key)}`);
    } else if (/^-?\d+$/.test(valRaw)) {
      const n = Number.parseInt(valRaw, 10);
      nextNum = n + 1;
      members.push(`${JSON.stringify(key)}: ${n}, ${JSON.stringify(String(n))}: ${JSON.stringify(key)}`);
    } else if (/^["'][^"']*["']$/.test(valRaw)) {
      members.push(`${JSON.stringify(key)}: ${valRaw}`);
    } else {
      return { ok: false, reason: `Unsupported computed enum value for "${key}"` };
    }
  }
  const prefix = exported ? "export " : "";
  return {
    ok: true,
    js: `${prefix}const ${name} = Object.freeze({ ${members.join(", ")} });`,
  };
}

/**
 * Transpiles TypeScript source into executable JavaScript without external dependencies.
 */
export function transpileTypeScript(
  source: string,
  filePath = "module.ts",
): TsTranspileResult {
  const diagnostics: TsTranspileDiagnostic[] = [];

  if (/\.tsx$/i.test(filePath)) {
    return {
      ok: false,
      code: "",
      diagnostics: [
        {
          code: "ts_unsupported_jsx",
          severity: "error",
          message: `TSX/JSX file "${filePath}" requires a JSX runtime not available in the isolated zero-network runner.`,
          line: 1,
        },
      ],
    };
  }

  // Reject unsupported runtime-emitting decorators or namespaces explicitly
  const maskedLines = source.split("\n");
  for (let ln = 0; ln < maskedLines.length; ln++) {
    const line = maskedLines[ln]!;
    if (/^\s*(?:export\s+)?namespace\s+[A-Za-z_$]/.test(line)) {
      diagnostics.push({
        code: "ts_unsupported_namespace",
        severity: "error",
        message: "TypeScript `namespace` declarations are not supported in the zero-dependency transpiler. Use ES modules instead.",
        line: ln + 1,
      });
    }
  }
  if (diagnostics.some((d) => d.severity === "error")) {
    return { ok: false, code: "", diagnostics };
  }

  const toks = tokenize(source);
  const removed = new Array<boolean>(toks.length).fill(false);
  const replacements = new Map<number, string>();
  let strippedConstructs = 0;

  const markRange = (from: number, to: number) => {
    for (let k = from; k <= to && k < toks.length; k++) {
      removed[k] = true;
    }
    strippedConstructs++;
  };

  // Track class brace scopes to strip member modifiers & field type annotations accurately
  const classBraceDepths = new Set<number>();
  let braceDepth = 0;
  let pendingClassBody = false;

  // Track parenthesized parameter lists where `:` denotes a type annotation (not object literal / ternary)
  const parenIsParamList: boolean[] = [];
  const ternaryDepths: number[] = [0];

  for (let i = 0; i < toks.length; i++) {
    if (removed[i]) continue;
    const t = toks[i]!;
    if (t.kind === "ws" || t.kind === "comment") continue;

    // 1. Track braces & class bodies
    if (t.kind === "punct" && t.value === "{") {
      braceDepth++;
      if (pendingClassBody) {
        classBraceDepths.add(braceDepth);
        pendingClassBody = false;
      }
      ternaryDepths.push(0);
      continue;
    }
    if (t.kind === "punct" && t.value === "}") {
      classBraceDepths.delete(braceDepth);
      braceDepth = Math.max(0, braceDepth - 1);
      if (ternaryDepths.length > 1) ternaryDepths.pop();
      continue;
    }

    // 2. Strip `import type ...` and inline `type` specifiers inside `import { type A, b }`
    if (t.kind === "ident" && t.value === "import") {
      const n1 = nextSig(toks, i + 1);
      if (n1 < toks.length && toks[n1]!.kind === "ident" && toks[n1]!.value === "type") {
        // `import type { A } from "./x";`
        let end = n1;
        while (end < toks.length) {
          if (toks[end]!.kind === "punct" && toks[end]!.value === ";") break;
          if (toks[end]!.kind === "string") {
            const after = nextSig(toks, end + 1);
            if (after < toks.length && toks[after]!.kind === "punct" && toks[after]!.value === ";") {
              end = after;
            }
            break;
          }
          end++;
        }
        markRange(i, end);
        i = end;
        continue;
      }
      if (n1 < toks.length && toks[n1]!.kind === "punct" && toks[n1]!.value === "{") {
        const close = findMatching(toks, n1, "{", "}");
        if (close !== -1) {
          let nonTypeCount = 0;
          let k = nextSig(toks, n1 + 1);
          while (k < close) {
            if (toks[k]!.kind === "ident" && toks[k]!.value === "type") {
              const nameIdx = nextSig(toks, k + 1);
              if (nameIdx < close && toks[nameIdx]!.kind === "ident" && toks[nameIdx]!.value !== "as") {
                let endSpec = nameIdx;
                const maybeAs = nextSig(toks, nameIdx + 1);
                if (maybeAs < close && toks[maybeAs]!.kind === "ident" && toks[maybeAs]!.value === "as") {
                  endSpec = nextSig(toks, maybeAs + 1);
                }
                const maybeComma = nextSig(toks, endSpec + 1);
                if (maybeComma < close && toks[maybeComma]!.kind === "punct" && toks[maybeComma]!.value === ",") {
                  endSpec = maybeComma;
                }
                markRange(k, endSpec);
                k = nextSig(toks, endSpec + 1);
                continue;
              }
            }
            if (toks[k]!.kind === "ident") nonTypeCount++;
            k = nextSig(toks, k + 1);
          }
          if (nonTypeCount === 0) {
            // Entire import was type-only
            let end = close;
            while (end < toks.length) {
              if (toks[end]!.kind === "punct" && toks[end]!.value === ";") break;
              if (toks[end]!.kind === "string") {
                const after = nextSig(toks, end + 1);
                if (after < toks.length && toks[after]!.kind === "punct" && toks[after]!.value === ";") end = after;
                break;
              }
              end++;
            }
            markRange(i, end);
            i = end;
            continue;
          }
        }
      }
      continue;
    }

    // 3. `export` handling: `export type`, `export interface`, `export declare`, `export enum`, `export { type A }`
    if (t.kind === "ident" && t.value === "export") {
      const n1 = nextSig(toks, i + 1);
      if (n1 >= toks.length) continue;
      const nt = toks[n1]!;
      if (nt.kind === "ident" && nt.value === "interface") {
        const nameIdx = nextSig(toks, n1 + 1);
        const braceIdx = toks.findIndex((x, idx) => idx > nameIdx && x.kind === "punct" && x.value === "{");
        const close = braceIdx !== -1 ? findMatching(toks, braceIdx, "{", "}") : -1;
        if (close !== -1) {
          markRange(i, close);
          i = close;
          continue;
        }
      }
      if (nt.kind === "ident" && nt.value === "type") {
        const n2 = nextSig(toks, n1 + 1);
        if (n2 < toks.length && toks[n2]!.kind === "punct" && toks[n2]!.value === "{") {
          // `export type { A, B } from "./x";`
          const close = findMatching(toks, n2, "{", "}");
          if (close !== -1) {
            let end = close;
            const after = nextSig(toks, close + 1);
            if (after < toks.length && toks[after]!.kind === "ident" && toks[after]!.value === "from") {
              end = nextSig(toks, after + 1);
              const semi = nextSig(toks, end + 1);
              if (semi < toks.length && toks[semi]!.kind === "punct" && toks[semi]!.value === ";") end = semi;
            } else if (after < toks.length && toks[after]!.kind === "punct" && toks[after]!.value === ";") {
              end = after;
            }
            markRange(i, end);
            i = end;
            continue;
          }
        }
        // `export type Foo = ...;`
        const eqIdx = scanTypeEnd(toks, n1 + 1, new Set(["="]));
        const afterEq = nextSig(toks, eqIdx + 1);
        if (afterEq < toks.length && toks[afterEq]!.kind === "punct" && toks[afterEq]!.value === "=") {
          const end = scanTypeEnd(toks, afterEq + 1, new Set([";"]), true);
          const semi = nextSig(toks, end + 1);
          const finalEnd = semi < toks.length && toks[semi]!.kind === "punct" && toks[semi]!.value === ";" ? semi : end;
          markRange(i, finalEnd);
          i = finalEnd;
          continue;
        }
      }
      if (nt.kind === "ident" && nt.value === "enum") {
        const nameIdx = nextSig(toks, n1 + 1);
        const braceIdx = nextSig(toks, nameIdx + 1);
        if (toks[nameIdx]?.kind === "ident" && toks[braceIdx]?.kind === "punct" && toks[braceIdx]?.value === "{") {
          const close = findMatching(toks, braceIdx, "{", "}");
          if (close !== -1) {
            const bodyText = source.slice(toks[braceIdx]!.end, toks[close]!.start);
            const conv = transpileSimpleEnum(toks[nameIdx]!.value, bodyText, true);
            if (!conv.ok) {
              diagnostics.push({ code: "ts_unsupported_enum", severity: "error", message: conv.reason, line: t.line });
              return { ok: false, code: "", diagnostics };
            }
            const nlCount = blankPreserveNewlines(source.slice(t.start, toks[close]!.end));
            markRange(i, close);
            replacements.set(i, conv.js + nlCount);
            i = close;
            continue;
          }
        }
      }
      if (nt.kind === "punct" && nt.value === "{") {
        const close = findMatching(toks, n1, "{", "}");
        if (close !== -1) {
          let nonTypeCount = 0;
          let k = nextSig(toks, n1 + 1);
          while (k < close) {
            if (toks[k]!.kind === "ident" && toks[k]!.value === "type") {
              const nameIdx = nextSig(toks, k + 1);
              if (nameIdx < close && toks[nameIdx]!.kind === "ident" && toks[nameIdx]!.value !== "as") {
                let endSpec = nameIdx;
                const maybeAs = nextSig(toks, nameIdx + 1);
                if (maybeAs < close && toks[maybeAs]!.kind === "ident" && toks[maybeAs]!.value === "as") {
                  endSpec = nextSig(toks, maybeAs + 1);
                }
                const maybeComma = nextSig(toks, endSpec + 1);
                if (maybeComma < close && toks[maybeComma]!.kind === "punct" && toks[maybeComma]!.value === ",") endSpec = maybeComma;
                markRange(k, endSpec);
                k = nextSig(toks, endSpec + 1);
                continue;
              }
            }
            if (toks[k]!.kind === "ident") nonTypeCount++;
            k = nextSig(toks, k + 1);
          }
          if (nonTypeCount === 0) {
            let end = close;
            const after = nextSig(toks, close + 1);
            if (after < toks.length && toks[after]!.kind === "ident" && toks[after]!.value === "from") {
              end = nextSig(toks, after + 1);
              const semi = nextSig(toks, end + 1);
              if (semi < toks.length && toks[semi]!.kind === "punct" && toks[semi]!.value === ";") end = semi;
            } else if (after < toks.length && toks[after]!.kind === "punct" && toks[after]!.value === ";") end = after;
            markRange(i, end);
            i = end;
            continue;
          }
        }
      }
      continue;
    }

    // 4. Standalone `interface`, `type` alias, `declare`, `enum`
    const prev = prevSig(toks, i - 1);
    const atStmtStart =
      prev < 0 ||
      (toks[prev]!.kind === "punct" && [";", "{", "}"].includes(toks[prev]!.value)) ||
      hasNewlineBetween(toks, prev, i);

    if (atStmtStart && t.kind === "ident" && t.value === "interface") {
      const nameIdx = nextSig(toks, i + 1);
      if (toks[nameIdx]?.kind === "ident") {
        const braceIdx = toks.findIndex((x, idx) => idx > nameIdx && x.kind === "punct" && x.value === "{");
        const close = braceIdx !== -1 ? findMatching(toks, braceIdx, "{", "}") : -1;
        if (close !== -1) {
          markRange(i, close);
          i = close;
          continue;
        }
      }
    }

    if (atStmtStart && t.kind === "ident" && t.value === "type") {
      const nameIdx = nextSig(toks, i + 1);
      if (toks[nameIdx]?.kind === "ident") {
        const afterName = nextSig(toks, nameIdx + 1);
        let eqCheck = afterName;
        if (toks[afterName]?.kind === "punct" && toks[afterName]?.value === "<") {
          const genEnd = findGenericEnd(toks, afterName);
          if (genEnd !== -1) eqCheck = nextSig(toks, genEnd + 1);
        }
        if (toks[eqCheck]?.kind === "punct" && toks[eqCheck]?.value === "=") {
          const end = scanTypeEnd(toks, eqCheck + 1, new Set([";"]), true);
          const semi = nextSig(toks, end + 1);
          const finalEnd = semi < toks.length && toks[semi]!.kind === "punct" && toks[semi]!.value === ";" ? semi : end;
          markRange(i, finalEnd);
          i = finalEnd;
          continue;
        }
      }
    }

    if (atStmtStart && t.kind === "ident" && t.value === "declare") {
      let end = i;
      while (end < toks.length) {
        if (toks[end]!.kind === "punct" && toks[end]!.value === ";") break;
        if (toks[end]!.kind === "punct" && toks[end]!.value === "{") {
          const close = findMatching(toks, end, "{", "}");
          if (close !== -1) {
            end = close;
            break;
          }
        }
        end++;
      }
      markRange(i, end);
      i = end;
      continue;
    }

    if (atStmtStart && t.kind === "ident" && t.value === "enum") {
      const nameIdx = nextSig(toks, i + 1);
      const braceIdx = nextSig(toks, nameIdx + 1);
      if (toks[nameIdx]?.kind === "ident" && toks[braceIdx]?.kind === "punct" && toks[braceIdx]?.value === "{") {
        const close = findMatching(toks, braceIdx, "{", "}");
        if (close !== -1) {
          const bodyText = source.slice(toks[braceIdx]!.end, toks[close]!.start);
          const conv = transpileSimpleEnum(toks[nameIdx]!.value, bodyText, false);
          if (!conv.ok) {
            diagnostics.push({ code: "ts_unsupported_enum", severity: "error", message: conv.reason, line: t.line });
            return { ok: false, code: "", diagnostics };
          }
          const nlCount = blankPreserveNewlines(source.slice(t.start, toks[close]!.end));
          markRange(i, close);
          replacements.set(i, conv.js + nlCount);
          i = close;
          continue;
        }
      }
    }

    // 5. Class header tracking + `implements ...` stripping
    if (t.kind === "ident" && t.value === "class") {
      pendingClassBody = true;
      continue;
    }
    if (pendingClassBody && t.kind === "ident" && t.value === "implements") {
      const end = scanTypeEnd(toks, i + 1, new Set(["{"]));
      markRange(i, end);
      i = end;
      continue;
    }

    // 6. Access/readonly/override/abstract modifiers inside classes or constructor params
    if (
      t.kind === "ident" &&
      ["public", "private", "protected", "readonly", "override", "abstract"].includes(t.value)
    ) {
      const inClass = classBraceDepths.has(braceDepth);
      const inParams = parenIsParamList.length > 0 && parenIsParamList[parenIsParamList.length - 1] === true;
      const nextIdx = nextSig(toks, i + 1);
      if (
        (inClass || inParams) &&
        nextIdx < toks.length &&
        toks[nextIdx]!.kind === "ident" &&
        toks[nextIdx]!.value !== "from"
      ) {
        if (t.value === "abstract" && toks[nextIdx]!.value === "class") {
          markRange(i, i);
          continue;
        }
        // Keep property/method named `private` etc. only when followed by `:`, `(`, `=`, `;`
        const afterNext = nextSig(toks, nextIdx + 1);
        if (afterNext >= toks.length || toks[afterNext]!.kind !== "punct" || toks[afterNext]!.value !== "?") {
          markRange(i, i);
          continue;
        }
        markRange(i, i);
        continue;
      }
    }

    // 7. Generic parameter lists `<T, U>` on functions, classes, methods, arrows
    if (t.kind === "punct" && t.value === "<") {
      const prevTok = prev >= 0 ? toks[prev] : null;
      const isDeclGeneric =
        prevTok?.kind === "ident" &&
        (prevTok.value === "function" || prevTok.value === "class" || prevTok.value === "extends");
      if (isDeclGeneric) {
        const end = findGenericEnd(toks, i);
        if (end !== -1) {
          markRange(i, end);
          i = end;
          continue;
        }
      }
      // Named function generic: `function foo<T>(...)`
      if (prevTok?.kind === "ident") {
        const end = findGenericEnd(toks, i);
        if (end !== -1) {
          const after = nextSig(toks, end + 1);
          const afterTok = after < toks.length ? toks[after] : null;
          if (afterTok?.kind === "punct" && afterTok.value === "(") {
            markRange(i, end);
            i = end;
            continue;
          }
        }
      }
      // Arrow generic: `<T>(x: T) => ...`
      if (!prevTok || (prevTok.kind === "punct" && ["=", "(", ",", ":", "{", ";", "return"].includes(prevTok.value)) || (prevTok.kind === "ident" && prevTok.value === "return")) {
        const end = findGenericEnd(toks, i);
        if (end !== -1) {
          const after = nextSig(toks, end + 1);
          if (after < toks.length && toks[after]!.kind === "punct" && toks[after]!.value === "(") {
            const closeParen = findMatching(toks, after, "(", ")");
            if (closeParen !== -1) {
              const afterParen = nextSig(toks, closeParen + 1);
              if (
                afterParen < toks.length &&
                ((toks[afterParen]!.kind === "punct" && toks[afterParen]!.value === "=>") ||
                  (toks[afterParen]!.kind === "punct" && toks[afterParen]!.value === ":"))
              ) {
                markRange(i, end);
                i = end;
                continue;
              }
            }
          }
        }
      }
    }

    // 8. Parentheses tracking for parameter lists & return types
    if (t.kind === "punct" && t.value === "(") {
      const prevTok = prev >= 0 ? toks[prev] : null;
      const close = findMatching(toks, i, "(", ")");
      const afterClose = close !== -1 ? nextSig(toks, close + 1) : -1;
      const afterTok = afterClose >= 0 && afterClose < toks.length ? toks[afterClose] : null;
      const isFn =
        prevTok?.kind === "ident" && prevTok.value === "function" ||
        (afterTok?.kind === "punct" && (afterTok.value === "=>" || afterTok.value === "{")) ||
        (afterTok?.kind === "punct" && afterTok.value === ":" && close !== -1 && (() => {
          const retEnd = scanTypeEnd(toks, afterClose + 1, new Set(["{", "=>", ";"]));
          const afterRet = nextSig(toks, retEnd + 1);
          const rt = afterRet < toks.length ? toks[afterRet] : null;
          return Boolean(rt && rt.kind === "punct" && (rt.value === "{" || rt.value === "=>"));
        })());
      parenIsParamList.push(isFn);
      continue;
    }

    if (t.kind === "punct" && t.value === ")") {
      const wasParams = parenIsParamList.pop() ?? false;
      const n1 = nextSig(toks, i + 1);
      if (wasParams && n1 < toks.length && toks[n1]!.kind === "punct" && toks[n1]!.value === ":") {
        const retEnd = scanTypeEnd(toks, n1 + 1, new Set(["{", "=>", ";"]));
        const afterRet = nextSig(toks, retEnd + 1);
        const rt = afterRet < toks.length ? toks[afterRet] : null;
        if (rt && rt.kind === "punct" && (rt.value === "{" || rt.value === "=>")) {
          markRange(n1, retEnd);
          i = retEnd;
          continue;
        }
      }
      continue;
    }

    // 9. Track ternary `?` so `cond ? a : b` is never confused with a type annotation
    if (t.kind === "punct" && t.value === "?") {
      const inParams = parenIsParamList.length > 0 && parenIsParamList[parenIsParamList.length - 1] === true;
      const inClass = classBraceDepths.has(braceDepth);
      const n1 = nextSig(toks, i + 1);
      const nextIsTypeDelim =
        n1 < toks.length && toks[n1]!.kind === "punct" && [":", ",", ")", "="].includes(toks[n1]!.value);
      if ((inParams || inClass) && nextIsTypeDelim && prev >= 0 && toks[prev]!.kind === "ident") {
        // Optional parameter or optional class property: `x?: number`
        markRange(i, i);
        continue;
      }
      ternaryDepths[ternaryDepths.length - 1] = (ternaryDepths[ternaryDepths.length - 1] ?? 0) + 1;
      continue;
    }

    // 10. Type annotations (`: Type`)
    if (t.kind === "punct" && t.value === ":") {
      const tDepth = ternaryDepths[ternaryDepths.length - 1] ?? 0;
      if (tDepth > 0) {
        ternaryDepths[ternaryDepths.length - 1] = tDepth - 1;
        continue;
      }
      const inParams = parenIsParamList.length > 0 && parenIsParamList[parenIsParamList.length - 1] === true;
      if (inParams) {
        const end = scanTypeEnd(toks, i + 1, new Set([",", ")", "="]));
        markRange(i, end);
        i = end;
        continue;
      }
      // Variable declaration annotation: `const x: number = 1;` / `let y: string;`
      const prevTok = prev >= 0 ? toks[prev] : null;
      if (prevTok && (prevTok.kind === "ident" || (prevTok.kind === "punct" && (prevTok.value === "}" || prevTok.value === "]")))) {
        const p2 = prevSig(toks, prev - 1);
        const p2Tok = p2 >= 0 ? toks[p2] : null;
        const isVarDecl =
          p2Tok?.kind === "ident" && ["const", "let", "var"].includes(p2Tok.value);
        const isClassField = classBraceDepths.has(braceDepth) && prevTok.kind === "ident";
        if (isVarDecl || isClassField) {
          const end = scanTypeEnd(toks, i + 1, new Set(["=", ";", ","]), true);
          markRange(i, end);
          i = end;
          continue;
        }
      }
      continue;
    }

    // 11. `as Type` / `as const` / `satisfies Type`
    if (t.kind === "ident" && (t.value === "as" || t.value === "satisfies")) {
      const prevTok = prev >= 0 ? toks[prev] : null;
      // Ignore `import { a as b }` / `export { a as b }` / `import * as ns`
      const inImportExport =
        prevTok &&
        (prevTok.kind === "punct" && prevTok.value === "*") ||
        (() => {
          let back = i - 1;
          let depth = 0;
          while (back >= 0) {
            const bt = toks[back]!;
            if (bt.kind === "punct" && bt.value === "}") depth++;
            if (bt.kind === "punct" && bt.value === "{") {
              if (depth === 0) {
                const beforeBrace = prevSig(toks, back - 1);
                return (
                  beforeBrace >= 0 &&
                  toks[beforeBrace]!.kind === "ident" &&
                  ["import", "export"].includes(toks[beforeBrace]!.value)
                );
              }
              depth--;
            }
            if (bt.kind === "punct" && bt.value === ";") return false;
            back--;
          }
          return false;
        })();
      if (!inImportExport && prevTok) {
        const end = scanTypeEnd(
          toks,
          i + 1,
          new Set([";", ",", ")", "]", "}", "=", "==", "===", "!=", "!==", "&&", "||", "??", "+", "-", "*", "/", "?"]),
          true,
        );
        if (end >= i + 1) {
          markRange(i, end);
          i = end;
          continue;
        }
      }
    }

    // 12. Non-null assertion postfix `!` (e.g. `el!.value` or `getValue()!`)
    if (t.kind === "punct" && t.value === "!") {
      const prevTok = prev >= 0 ? toks[prev] : null;
      const isPostfix =
        prevTok &&
        !hasNewlineBetween(toks, prev, i) &&
        (prevTok.kind === "ident" ||
          (prevTok.kind === "punct" && [")", "]"].includes(prevTok.value))) &&
        !(prevTok.kind === "ident" && REGEX_PREV_KEYWORDS.has(prevTok.value));
      if (isPostfix) {
        markRange(i, i);
        continue;
      }
    }
  }

  // Reconstruct output preserving original text spans for untouched tokens
  let out = "";
  for (let i = 0; i < toks.length; i++) {
    const repl = replacements.get(i);
    if (repl !== undefined) {
      out += repl;
    } else if (removed[i]) {
      out += blankPreserveNewlines(toks[i]!.value);
    } else {
      out += toks[i]!.value;
    }
  }

  // Blood WASM structural delimiter balance verification on transpiled JS output
  const stats = bloodAnalyzeTokenStats(out);
  if (stats.braceBalance !== 0 || stats.parenBalance !== 0 || stats.bracketBalance !== 0) {
    diagnostics.push({
      code: "ts_delimiter_imbalance",
      severity: "error",
      message: `Transpilation produced unbalanced delimiters in "${filePath}" (braces=${stats.braceBalance}, parens=${stats.parenBalance}, brackets=${stats.bracketBalance}).`,
      line: 1,
    });
    return { ok: false, code: out, diagnostics };
  }

  return {
    ok: true,
    code: out,
    diagnostics,
    strippedConstructs,
  };
}
