/**
 * Orivelo AI — P1 Multi-File JavaScript ES Module Runtime & Bundler
 *
 * Secure, zero-network, in-memory ES module resolver & bundler for previewing
 * and testing multi-file JS projects inside Orivelo's opaque-origin Web Worker
 * sandbox (or Node `vm` for regression verification).
 *
 * - Strips comments and string literals before scanning `import` / `export`
 * - Supports default imports, named imports (with `as` aliases), namespace imports
 *   (`import * as ns`), side-effect imports, `export default`, `export function/class/const/let/var`,
 *   `export { ... }`, `export { ... } from`, and `export * from`
 * - Uses Blood WASM `bloodHasDependencyCycle()` for instant cycle detection
 * - Enforces path validation, blocks external/URL/`node:` specifiers, and caps module count & size
 */

import { bloodHasDependencyCycle } from "../blood/runtime.ts";
import { utf8ByteLength, validateEditorPath } from "./paths.ts";
import { buildRunnerDocument } from "./preview.ts";
import { transpileTypeScript } from "./ts-transpiler.ts";
import type { EditorFileEntry } from "./types.ts";

export const MODULE_RUNTIME_LIMITS = {
  maxModules: 64,
  maxTotalBytes: 1024 * 1024, // 1 MiB combined JS modules
  maxFileBytes: 512 * 1024,
} as const;

export interface ModuleBundleResult {
  ok: true;
  entryPath: string;
  modules: string[];
  transpiledModules: string[];
  hasCycle: boolean;
  cycleEngine: "blood-wasm" | "typescript-fallback";
  totalBytes: number;
  bundleSource: string;
  warnings: string[];
}

export interface ModuleBundleError {
  ok: false;
  code:
    | "invalid_entry"
    | "missing_module"
    | "blocked_specifier"
    | "limit_exceeded"
    | "circular_dependency"
    | "transpile_error";
  message: string;
  path?: string;
  specifier?: string;
}

const BLOCKED_SPEC_RE =
  /^(?:https?:|data:|blob:|file:|node:|javascript:|ftp:|ws:|wss:)/i;

/**
 * Replaces JS comments and string literal bodies with spaces (preserving newlines
 * and offsets) so import/export scanners never match inside strings or comments.
 */
export function stripCommentsAndStrings(source: string): string {
  const out = source.split("");
  const n = source.length;
  let i = 0;
  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";
    if (ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < n && source[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < n && !(source[i] === "*" && i + 1 < n && source[i + 1] === "/")) {
        if (source[i] !== "\n") out[i] = " ";
        i++;
      }
      if (i + 1 < n) {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          out[i] = " ";
          if (source[i + 1] !== "\n") out[i + 1] = " ";
          i += 2;
          continue;
        }
        if (source[i] === q) {
          i++;
          break;
        }
        if (source[i] !== "\n") out[i] = " ";
        i++;
      }
      continue;
    }
    i++;
  }
  return out.join("");
}

/**
 * Resolves a relative JS module specifier against `fromPath` and the project file map.
 */
export function resolveJsModulePath(
  fromPath: string,
  specifier: string,
  fileMap: Map<string, string>,
): { ok: true; path: string } | { ok: false; code: "blocked_specifier" | "missing_module"; message: string } {
  const spec = specifier.trim();
  if (!spec || BLOCKED_SPEC_RE.test(spec)) {
    return {
      ok: false,
      code: "blocked_specifier",
      message: `External or unsafe module specifier "${spec}" is blocked in the isolated runtime.`,
    };
  }
  if (!spec.startsWith("./") && !spec.startsWith("../") && !spec.startsWith("/")) {
    return {
      ok: false,
      code: "blocked_specifier",
      message: `Bare/external package import "${spec}" is not available in the zero-network local runtime.`,
    };
  }

  let base: string;
  if (spec.startsWith("/")) {
    base = spec.slice(1);
  } else {
    const dirParts = fromPath.split("/").slice(0, -1);
    for (const seg of spec.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (dirParts.length === 0) {
          return {
            ok: false,
            code: "blocked_specifier",
            message: `Import "${spec}" in "${fromPath}" escapes the project root.`,
          };
        }
        dirParts.pop();
      } else {
        dirParts.push(seg);
      }
    }
    base = dirParts.join("/");
  }

  const check = validateEditorPath(base);
  if (!check.ok) {
    return { ok: false, code: "blocked_specifier", message: check.reason };
  }

  const candidates = [
    check.path,
    `${check.path}.ts`,
    `${check.path}.mts`,
    `${check.path}.cts`,
    `${check.path}.js`,
    `${check.path}.mjs`,
    `${check.path}.cjs`,
    `${check.path}/index.ts`,
    `${check.path}/index.mts`,
    `${check.path}/index.js`,
    `${check.path}/index.mjs`,
  ];
  for (const c of candidates) {
    if (fileMap.has(c)) return { ok: true, path: c };
  }
  return {
    ok: false,
    code: "missing_module",
    message: `Module "${spec}" imported by "${fromPath}" was not found in the project.`,
  };
}

function parseNamedSpecifiers(raw: string): Array<{ imported: string; local: string }> {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const m = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      return m ? { imported: m[1]!, local: m[2]! } : { imported: part, local: part };
    });
}

function rewriteModuleToCjs(
  source: string,
  fromPath: string,
  fileMap: Map<string, string>,
): { code: string; deps: string[] } | ModuleBundleError {
  const masked = stripCommentsAndStrings(source);
  const deps = new Set<string>();
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const recordDep = (spec: string): { ok: true; path: string } | ModuleBundleError => {
    const resolved = resolveJsModulePath(fromPath, spec, fileMap);
    if (!resolved.ok) {
      return {
        ok: false,
        code: resolved.code,
        message: resolved.message,
        path: fromPath,
        specifier: spec,
      };
    }
    deps.add(resolved.path);
    return resolved;
  };

  // Scan masked copy for statement boundaries, read literal specifiers from original `source`
  const matchRanges: Array<{ start: number; end: number; orig: string; kind: string }> = [];

  const scan = (re: RegExp, kind: string) => {
    for (const m of masked.matchAll(re)) {
      const start = m.index ?? 0;
      const end = start + m[0].length;
      matchRanges.push({ start, end, orig: source.slice(start, end), kind });
    }
  };

  // Side-effect import: import "./a.js";
  scan(/(?:^|\n)[ \t]*import[ \t]+["'][ ]*["'][ \t]*;?/g, "import_side");
  // Standard import: import ... from "./a.js";
  scan(/(?:^|\n)[ \t]*import[ \t]+[^;\n]+?[ \t]+from[ \t]+["'][ ]*["'][ \t]*;?/g, "import_from");
  // Re-export: export * from "./a.js"; / export { ... } from "./a.js";
  scan(/(?:^|\n)[ \t]*export[ \t]+(?:\*(?:[ \t]+as[ \t]+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^}]*\})[ \t]+from[ \t]+["'][ ]*["'][ \t]*;?/g, "export_from");
  // Named export block: export { a, b as c };
  scan(/(?:^|\n)[ \t]*export[ \t]+\{[^}]*\}[ \t]*;?(?![ \t]*from\b)/g, "export_named");
  // export default ...
  scan(/(?:^|\n)[ \t]*export[ \t]+default[ \t]+/g, "export_default");
  // export async function / function / class / const / let / var
  scan(/(?:^|\n)[ \t]*export[ \t]+(?:async[ \t]+)?(?:function|class|const|let|var)[ \t]+([A-Za-z_$][A-Za-z0-9_$]*)/g, "export_decl");

  // De-duplicate overlapping matches (longest/first wins)
  matchRanges.sort((a, b) => a.start - b.start || b.end - a.end);
  const filtered: typeof matchRanges = [];
  let cursor = -1;
  for (const r of matchRanges) {
    if (r.start < cursor) continue;
    filtered.push(r);
    cursor = r.end;
  }

  const trailingExports: string[] = [];

  for (const r of filtered) {
    const leadingNl = r.orig.startsWith("\n") ? "\n" : "";
    const stmt = r.orig.trim();

    if (r.kind === "import_side") {
      const m = stmt.match(/^import\s+["']([^"']+)["']/);
      if (!m) continue;
      const dep = recordDep(m[1]!);
      if (!dep.ok) return dep;
      edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}__req(${JSON.stringify(dep.path)});` });
      continue;
    }

    if (r.kind === "import_from") {
      const m = stmt.match(/^import\s+([\s\S]+?)\s+from\s+["']([^"']+)["']/);
      if (!m) continue;
      const clause = m[1]!.trim();
      const dep = recordDep(m[2]!);
      if (!dep.ok) return dep;
      const reqExpr = `__req(${JSON.stringify(dep.path)})`;
      const parts: string[] = [];

      const nsMatch = clause.match(/^\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (nsMatch) {
        parts.push(`const ${nsMatch[1]} = ${reqExpr};`);
      } else {
        const tempVar = `__m${edits.length}`;
        parts.push(`const ${tempVar} = ${reqExpr};`);
        const bothMatch = clause.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*\{([^}]*)\}$/);
        const namedMatch = clause.match(/^\{([^}]*)\}$/);
        if (bothMatch) {
          parts.push(`const ${bothMatch[1]} = ${tempVar}.default !== undefined ? ${tempVar}.default : ${tempVar};`);
          for (const spec of parseNamedSpecifiers(bothMatch[2]!)) {
            parts.push(`const ${spec.local} = ${tempVar}[${JSON.stringify(spec.imported)}];`);
          }
        } else if (namedMatch) {
          for (const spec of parseNamedSpecifiers(namedMatch[1]!)) {
            parts.push(`const ${spec.local} = ${tempVar}[${JSON.stringify(spec.imported)}];`);
          }
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clause)) {
          parts.push(`const ${clause} = ${tempVar}.default !== undefined ? ${tempVar}.default : ${tempVar};`);
        }
      }
      edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}${parts.join(" ")}` });
      continue;
    }

    if (r.kind === "export_from") {
      const starNs = stmt.match(/^export\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+["']([^"']+)["']/);
      const star = stmt.match(/^export\s+\*\s+from\s+["']([^"']+)["']/);
      const named = stmt.match(/^export\s+\{([^}]*)\}\s+from\s+["']([^"']+)["']/);
      if (starNs) {
        const dep = recordDep(starNs[2]!);
        if (!dep.ok) return dep;
        edits.push({
          start: r.start,
          end: r.end,
          replacement: `${leadingNl}exports[${JSON.stringify(starNs[1])}] = __req(${JSON.stringify(dep.path)});`,
        });
      } else if (star) {
        const dep = recordDep(star[1]!);
        if (!dep.ok) return dep;
        edits.push({
          start: r.start,
          end: r.end,
          replacement: `${leadingNl}Object.assign(exports, __req(${JSON.stringify(dep.path)}));`,
        });
      } else if (named) {
        const dep = recordDep(named[2]!);
        if (!dep.ok) return dep;
        const tmp = `__re${edits.length}`;
        const lines = [`const ${tmp} = __req(${JSON.stringify(dep.path)});`];
        for (const s of parseNamedSpecifiers(named[1]!)) {
          lines.push(`exports[${JSON.stringify(s.local)}] = ${tmp}[${JSON.stringify(s.imported)}];`);
        }
        edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}${lines.join(" ")}` });
      }
      continue;
    }

    if (r.kind === "export_named") {
      const m = stmt.match(/^export\s+\{([^}]*)\}/);
      if (!m) continue;
      const assigns = parseNamedSpecifiers(m[1]!).map(
        (s) => `exports[${JSON.stringify(s.local)}] = ${s.imported};`,
      );
      edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}${assigns.join(" ")}` });
      continue;
    }

    if (r.kind === "export_default") {
      edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}exports.default = ` });
      continue;
    }

    if (r.kind === "export_decl") {
      const m = stmt.match(/^export\s+((?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*))/);
      if (!m) continue;
      edits.push({ start: r.start, end: r.end, replacement: `${leadingNl}${m[1]}` });
      trailingExports.push(`exports[${JSON.stringify(m[2])}] = ${m[2]};`);
    }
  }

  let transformed = source;
  for (let i = edits.length - 1; i >= 0; i--) {
    const ed = edits[i]!;
    transformed = transformed.slice(0, ed.start) + ed.replacement + transformed.slice(ed.end);
  }
  if (trailingExports.length > 0) {
    transformed = `${transformed}\n${trailingExports.join("\n")}\n`;
  }
  return { code: transformed, deps: Array.from(deps) };
}

/**
 * Resolves, validates, checks for cycles (via Blood WASM), and bundles a multi-file
 * JS ES module graph into a single self-contained script runnable in an isolated Worker or VM.
 */
export function bundleMultiFileModules(
  entryPath: string,
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
  options?: { maxModules?: number; maxTotalBytes?: number; rejectCycles?: boolean },
): ModuleBundleResult | ModuleBundleError {
  const entryCheck = validateEditorPath(entryPath);
  if (!entryCheck.ok || !/\.(?:m?js|cjs|m?ts|cts)$/i.test(entryCheck.path)) {
    return { ok: false, code: "invalid_entry", message: `Invalid JS/TS module entry "${entryPath}".` };
  }

  const maxModules = options?.maxModules ?? MODULE_RUNTIME_LIMITS.maxModules;
  const maxTotalBytes = options?.maxTotalBytes ?? MODULE_RUNTIME_LIMITS.maxTotalBytes;
  const fileMap = new Map<string, string>();
  for (const f of files) {
    if ("kind" in f && f.kind !== "file") continue;
    if (!validateEditorPath(f.path).ok) continue;
    fileMap.set(f.path, f.content);
  }

  if (!fileMap.has(entryCheck.path)) {
    return {
      ok: false,
      code: "missing_module",
      message: `Entry module "${entryCheck.path}" was not found in the project.`,
      path: entryCheck.path,
    };
  }

  const visited = new Set<string>();
  const compiled = new Map<string, { code: string; deps: string[] }>();
  const transpiledModules: string[] = [];
  const queue: string[] = [entryCheck.path];
  let totalBytes = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    if (visited.size >= maxModules) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `Module graph exceeds maximum of ${maxModules} modules.`,
        path: current,
      };
    }
    const rawContent = fileMap.get(current) ?? "";
    const byteSize = utf8ByteLength(rawContent);
    if (byteSize > MODULE_RUNTIME_LIMITS.maxFileBytes) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `Module "${current}" exceeds 512 KiB size limit.`,
        path: current,
      };
    }
    totalBytes += byteSize;
    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        code: "limit_exceeded",
        message: `Combined module size exceeds ${maxTotalBytes} bytes.`,
        path: current,
      };
    }
    visited.add(current);
    let sourceToRewrite = rawContent;
    if (/\.(?:m?ts|cts)$/i.test(current)) {
      const tr = transpileTypeScript(rawContent, current);
      if (!tr.ok) {
        return {
          ok: false,
          code: "transpile_error",
          message: tr.diagnostics.map((d) => `[line ${d.line}] ${d.message}`).join("; "),
          path: current,
        };
      }
      sourceToRewrite = tr.code;
      transpiledModules.push(current);
    }
    const res = rewriteModuleToCjs(sourceToRewrite, current, fileMap);
    if ("ok" in res) return res;
    compiled.set(current, res);
    for (const d of res.deps) {
      if (!visited.has(d)) queue.push(d);
    }
  }

  // Blood WASM cycle detection across the resolved ES module graph
  const moduleList = Array.from(compiled.keys());
  const idxByPath = new Map<string, number>();
  moduleList.forEach((p, i) => idxByPath.set(p, i));
  const n = moduleList.length;
  const adj = new Uint8Array(n * n);
  for (const [p, mod] of compiled.entries()) {
    const u = idxByPath.get(p)!;
    for (const d of mod.deps) {
      const v = idxByPath.get(d);
      if (v !== undefined) adj[u * n + v] = 1;
    }
  }
  const cycleRes = bloodHasDependencyCycle(adj, n);
  const warnings: string[] = [];
  if (cycleRes.hasCycle) {
    if (options?.rejectCycles) {
      return {
        ok: false,
        code: "circular_dependency",
        message: `Circular ES module dependency detected starting from "${entryCheck.path}".`,
        path: entryCheck.path,
      };
    }
    warnings.push("Circular ES module import detected; using cached partial exports.");
  }

  const factoryEntries = moduleList.map((modPath) => {
    const { code } = compiled.get(modPath)!;
    return `${JSON.stringify(modPath)}: function(exports, __req) {\n${code}\n}`;
  });

  const bundleSource = `(() => {
  const __orivelo_factories = {\n${factoryEntries.join(",\n")}\n  };
  const __orivelo_cache = Object.create(null);
  function __orivelo_require(id) {
    if (Object.prototype.hasOwnProperty.call(__orivelo_cache, id)) {
      return __orivelo_cache[id];
    }
    const factory = __orivelo_factories[id];
    if (!factory) {
      throw new Error("Module not found: " + id);
    }
    const exports = {};
    __orivelo_cache[id] = exports;
    factory(exports, __orivelo_require);
    return exports;
  }
  return __orivelo_require(${JSON.stringify(entryCheck.path)});
})();`;

  return {
    ok: true,
    entryPath: entryCheck.path,
    modules: moduleList,
    transpiledModules,
    hasCycle: cycleRes.hasCycle,
    cycleEngine: cycleRes.engine,
    totalBytes,
    bundleSource,
    warnings,
  };
}

/**
 * Multi-file ES module runner document using the exact same opaque-origin,
 * strict-CSP, zero-network Web Worker isolation as `buildRunnerDocument`.
 */
export function buildMultiFileRunnerDocument(
  runId: string,
  entryPath: string,
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
): { ok: true; srcDoc: string; modules: string[]; transpiledModules: string[]; hasCycle: boolean; warnings: string[] } | { ok: false; error: string } {
  const bundled = bundleMultiFileModules(entryPath, files);
  if (!bundled.ok) {
    return { ok: false, error: bundled.message };
  }
  return {
    ok: true,
    srcDoc: buildRunnerDocument(runId, bundled.bundleSource),
    modules: bundled.modules,
    transpiledModules: bundled.transpiledModules,
    hasCycle: bundled.hasCycle,
    warnings: bundled.warnings,
  };
}
