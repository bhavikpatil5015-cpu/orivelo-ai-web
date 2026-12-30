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
import {
  PREVIEW_LIMITS,
  assertPreviewFile,
  buildRunnerDocument,
  resolvePreviewPath,
  type PreviewSourceLoader,
} from "./preview.ts";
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
  const cleaned = raw
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\/\/[^\n]*/g, "");
  return cleaned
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
  // Standard import (supports single-line and multi-line named/default/namespace/combined clauses)
  scan(
    /(?:^|\n)[ \t]*import[ \t]+(?:[A-Za-z_$][A-Za-z0-9_$]*[ \t]*,[ \t]*\{[^}]*\}|\{[^}]*\}|\*[ \t]+as[ \t]+[A-Za-z_$][A-Za-z0-9_$]*|[A-Za-z_$][A-Za-z0-9_$]*)[ \t]+from[ \t]+["'][ ]*["'][ \t]*;?/g,
    "import_from",
  );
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

const APP_ALLOWED_HTML_TAGS = new Set(
  ("a abbr address area article aside audio b bdi bdo blockquote br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label legend li main map mark menu meter nav ol optgroup option output p picture pre progress q rp rt ruby s samp section select small source span strong sub summary sup table tbody td template textarea tfoot th thead time tr track u ul var video wbr").split(" "),
);
const APP_ALLOWED_SVG_TAGS = new Set(
  ("svg g path circle ellipse rect line polyline polygon text tspan defs lineargradient radialgradient stop clippath mask pattern symbol use").split(" "),
);
const APP_BLOCKED_ATTR_RE = /^(?:on[a-z]+|srcdoc|formaction)$/i;
const APP_SVG_NS = "http://www.w3.org/2000/svg";
const APP_HTML_NS = "http://www.w3.org/1999/xhtml";

function escapeInlineScript(code: string): string {
  return code.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

function escapeInlineStyle(css: string): string {
  return css.replace(/<\//g, "<\\/");
}

function safeJsonEmbed(value: string): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export interface AppPreviewResult {
  srcDoc: string;
  warnings: string[];
  scriptsLoaded: string[];
  stylesLoaded: string[];
}

/**
 * Builds an isolated, opaque-origin interactive HTML/CSS/JS application preview.
 *
 * Security boundaries preserved:
 * - Rendered inside `<iframe sandbox="allow-scripts">` (NO `allow-same-origin`, NO `allow-forms`, NO `allow-popups`)
 * - Strict CSP: `default-src 'none'`, nonce-gated scripts only, `connect-src 'none'`, `frame-src 'none'`, `object-src 'none'`
 * - External URLs, traversal paths, embedded iframes/objects, and inline `on*` handlers are stripped
 * - Captures actual runtime errors, unhandled rejections, and console errors/warnings via `postMessage`
 */
export async function buildAppPreview(
  runId: string,
  projectId: string,
  entryPath: string,
  projectFiles: ReadonlyArray<EditorFileEntry>,
  loadFile: PreviewSourceLoader,
  documentContext: Document,
): Promise<AppPreviewResult> {
  if (!/^[a-f0-9-]{16,64}$/i.test(runId)) {
    throw new Error("Invalid preview run identifier.");
  }
  if (!/\.html?$/i.test(entryPath) || !validateEditorPath(entryPath).ok) {
    throw new Error("Select a project HTML file.");
  }
  const source = assertPreviewFile(await loadFile(entryPath), projectId, entryPath);
  const template = documentContext.createElement("template");
  template.innerHTML = source.content;

  const warnings = new Set<string>();
  const styles: string[] = [];
  const stylesLoaded: string[] = [];
  const scripts: Array<{ code: string; label: string; defer?: boolean }> = [];
  const scriptsLoaded: string[] = [];
  const loadedScriptCache = new Map<string, string>();
  let cssBytes = 0;
  let cssFiles = 0;
  let scriptBytes = 0;
  let nodes = 0;

  const appendStyle = (css: string) => {
    const bytes = utf8ByteLength(css);
    if (cssBytes + bytes > PREVIEW_LIMITS.totalCssBytes) {
      throw new Error("Linked and inline CSS exceed the preview size limit.");
    }
    cssBytes += bytes;
    styles.push(escapeInlineStyle(css));
  };

  const ensureProjectJsFiles = async (): Promise<Array<{ path: string; content: string; kind: "file" }>> => {
    const out: Array<{ path: string; content: string; kind: "file" }> = [];
    for (const f of projectFiles) {
      if (f.projectId !== projectId || f.kind !== "file" || !/\.(?:m?js|cjs|m?ts|cts)$/i.test(f.path)) continue;
      if (loadedScriptCache.has(f.path)) {
        out.push({ path: f.path, content: loadedScriptCache.get(f.path)!, kind: "file" });
        continue;
      }
      const entry = f.loaded === true || f.dirty ? f : await loadFile(f.path);
      if (entry && entry.projectId === projectId && (entry.loaded === true || entry.dirty)) {
        loadedScriptCache.set(entry.path, entry.content);
        out.push({ path: entry.path, content: entry.content, kind: "file" });
      }
      if (out.length >= MODULE_RUNTIME_LIMITS.maxModules) break;
    }
    return out;
  };

  const compileScript = async (
    rawCode: string,
    scriptPath: string,
    isModule: boolean,
  ): Promise<string | null> => {
    const looksLikeModule =
      isModule ||
      /\.(?:m?ts|cts)$/i.test(scriptPath) ||
      /(?:^|\n)\s*(?:import|export)\s+/m.test(rawCode);
    if (!looksLikeModule) return rawCode;
    const allJs = await ensureProjectJsFiles();
    const entryDir = entryPath.includes("/") ? entryPath.slice(0, entryPath.lastIndexOf("/") + 1) : "";
    const virtualPath = scriptPath.startsWith("__inline__")
      ? `${entryDir}__inline__.js`
      : scriptPath;
    const filesForBundle = scriptPath.startsWith("__inline__")
      ? [...allJs, { path: virtualPath, content: rawCode, kind: "file" as const }]
      : allJs;
    const bundled = bundleMultiFileModules(virtualPath, filesForBundle);
    if (!bundled.ok) {
      warnings.add(`Script "${scriptPath}": ${bundled.message}`);
      return `throw new Error(${safeJsonEmbed(bundled.message)});`;
    }
    for (const w of bundled.warnings) warnings.add(w);
    return bundled.bundleSource;
  };

  async function sanitizeNode(parent: ParentNode, depth: number) {
    if (depth > PREVIEW_LIMITS.depth) {
      throw new Error("HTML nesting is too deep for preview.");
    }
    for (const node of Array.from(parent.childNodes)) {
      if (++nodes > PREVIEW_LIMITS.nodes) {
        throw new Error("HTML contains too many nodes for preview.");
      }
      if (node.nodeType === 3) continue;
      if (node.nodeType !== 1) {
        node.parentNode?.removeChild(node);
        continue;
      }
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      const ns = el.namespaceURI;

      if (ns === APP_SVG_NS) {
        if (!APP_ALLOWED_SVG_TAGS.has(tag)) {
          el.remove();
          warnings.add("Unsupported SVG element was removed.");
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const key = attr.name.toLowerCase();
          if (APP_BLOCKED_ATTR_RE.test(key) || ((key === "href" || key === "xlink:href") && !/^#[a-z0-9_.:-]*$/i.test(attr.value))) {
            el.removeAttribute(attr.name);
          }
        }
        await sanitizeNode(el, depth + 1);
        continue;
      }

      if (ns !== APP_HTML_NS) {
        el.remove();
        warnings.add("Unsupported embedded document element was removed.");
        continue;
      }

      if (tag === "style") {
        appendStyle(el.textContent ?? "");
        el.remove();
        continue;
      }
      if (tag === "link") {
        const rel = (el.getAttribute("rel") ?? "").toLowerCase();
        if (rel === "stylesheet") {
          const path = resolvePreviewPath(entryPath, el.getAttribute("href") ?? "");
          if (!path || !/\.css$/i.test(path)) {
            warnings.add("External stylesheets and invalid paths are blocked in isolated preview.");
          } else {
            if (++cssFiles > PREVIEW_LIMITS.cssFiles) {
              throw new Error("Too many linked stylesheets.");
            }
            const cssFile = await loadFile(path);
            if (cssFile && cssFile.projectId === projectId && cssFile.path === path && cssFile.kind === "file" && (cssFile.loaded || cssFile.dirty)) {
              appendStyle(cssFile.content);
              stylesLoaded.push(path);
            } else {
              warnings.add(`Linked stylesheet "${path}" could not be loaded.`);
            }
          }
        }
        el.remove();
        continue;
      }
      if (tag === "script") {
        const rawSrc = el.getAttribute("src");
        const scriptType = (el.getAttribute("type") ?? "").trim().toLowerCase();
        const isModule = scriptType === "module";
        const isSupportedType =
          !scriptType ||
          isModule ||
          scriptType === "text/javascript" ||
          scriptType === "application/javascript";
        if (isSupportedType) {
          if (rawSrc !== null) {
            const path = resolvePreviewPath(entryPath, rawSrc);
            if (!path || !/\.(?:m?js|cjs|m?ts|cts)$/i.test(path)) {
              warnings.add(`External or invalid script "${rawSrc}" is blocked in isolated preview.`);
            } else {
              const jsFile = await loadFile(path);
              if (!jsFile || jsFile.projectId !== projectId || jsFile.kind !== "file" || (!jsFile.loaded && !jsFile.dirty)) {
                warnings.add(`Linked script "${path}" could not be loaded.`);
              } else {
                const bytes = utf8ByteLength(jsFile.content);
                if (scriptBytes + bytes > MODULE_RUNTIME_LIMITS.maxTotalBytes) {
                  throw new Error("Project scripts exceed the preview size limit.");
                }
                scriptBytes += bytes;
                loadedScriptCache.set(path, jsFile.content);
                const compiled = await compileScript(jsFile.content, path, isModule);
                if (compiled !== null) {
                  scripts.push({ code: compiled, label: path, defer: el.hasAttribute("defer") || isModule });
                  scriptsLoaded.push(path);
                }
              }
            }
          } else {
            const inline = el.textContent ?? "";
            if (inline.trim()) {
              const bytes = utf8ByteLength(inline);
              if (scriptBytes + bytes > MODULE_RUNTIME_LIMITS.maxTotalBytes) {
                throw new Error("Project scripts exceed the preview size limit.");
              }
              scriptBytes += bytes;
              const compiled = await compileScript(inline, `__inline__${scripts.length + 1}.js`, isModule);
              if (compiled !== null) {
                scripts.push({ code: compiled, label: `inline:${scripts.length + 1}`, defer: isModule });
                scriptsLoaded.push(`inline:${scripts.length + 1}`);
              }
            }
          }
        }
        el.remove();
        continue;
      }

      if (!APP_ALLOWED_HTML_TAGS.has(tag)) {
        if (["meta", "title", "base", "head", "body", "html"].includes(tag)) {
          el.remove();
          continue;
        }
        warnings.add("Unsupported active or embedded elements were removed.");
        el.remove();
        continue;
      }

      for (const attr of Array.from(el.attributes)) {
        const key = attr.name.toLowerCase();
        if (APP_BLOCKED_ATTR_RE.test(key)) {
          el.removeAttribute(attr.name);
          warnings.add("Inline event handler attributes (on*) were stripped; use addEventListener.");
          continue;
        }
        if (key === "href" && tag === "a") {
          const val = attr.value.trim();
          if (/^(?:javascript|data|vbscript):/i.test(val)) {
            el.removeAttribute(attr.name);
          } else if (!/^#[a-z0-9_.:-]*$/i.test(val)) {
            el.setAttribute("href", "#");
          }
          continue;
        }
        if (key === "src" && tag === "img") {
          if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(attr.value) || attr.value.length > 128 * 1024) {
            el.removeAttribute(attr.name);
            warnings.add("External image URLs are blocked in isolated preview (use data: URIs or SVG).");
          }
          continue;
        }
        if ((key === "src" || key === "poster") && (tag === "video" || tag === "audio" || tag === "source")) {
          el.removeAttribute(attr.name);
          continue;
        }
      }
      if (tag === "input" && el.getAttribute("type")?.toLowerCase() === "file") {
        el.setAttribute("type", "text");
      }
      if (tag === "form") {
        el.removeAttribute("action");
      }
      await sanitizeNode(el, depth + 1);
    }
  }

  await sanitizeNode(template.content, 0);

  const csp =
    `default-src 'none'; script-src 'nonce-${runId}'; style-src 'unsafe-inline'; ` +
    `img-src data:; font-src data:; media-src 'none'; connect-src 'none'; ` +
    `frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;

  const bridgeScript = `(() => {
  const runId = ${safeJsonEmbed(runId)};
  const send = (kind, text) => {
    try { parent.postMessage({ type: "orivelo-local-run", runId, kind, text: String(text).slice(0, 1000) }, "*"); } catch {}
  };
  let count = 0;
  const emit = (kind, text) => { if (count++ < 100) send(kind, text); };
  addEventListener("error", (ev) => {
    const loc = ev && ev.lineno ? " (line " + ev.lineno + ")" : "";
    const msg = (ev && (ev.message || (ev.error && ev.error.message))) || "Runtime error";
    emit("error", msg + loc);
  });
  addEventListener("unhandledrejection", (ev) => {
    const r = ev ? ev.reason : "Unhandled promise rejection";
    emit("error", r && r.message ? r.message : String(r));
  });
  const fmt = (v) => {
    if (typeof v === "string") return v.slice(0, 400);
    if (v === undefined) return "undefined";
    if (v === null) return "null";
    if (v instanceof Error) return v.message || String(v);
    if (typeof v === "object") { try { return JSON.stringify(v).slice(0, 400); } catch { return "[object]"; } }
    return String(v).slice(0, 400);
  };
  for (const level of ["error", "warn"]) {
    const orig = console[level] ? console[level].bind(console) : null;
    console[level] = (...args) => {
      emit(level, args.slice(0, 8).map(fmt).join(" "));
      if (orig) orig(...args);
    };
  }
  const makeMemStorage = () => {
    const m = Object.create(null);
    return {
      getItem: (k) => Object.prototype.hasOwnProperty.call(m, k) ? m[k] : null,
      setItem: (k, v) => { m[String(k)] = String(v); },
      removeItem: (k) => { delete m[String(k)]; },
      clear: () => { for (const k of Object.keys(m)) delete m[k]; },
      key: (i) => Object.keys(m)[i] ?? null,
      get length() { return Object.keys(m).length; },
    };
  };
  for (const name of ["localStorage", "sessionStorage"]) {
    try { void window[name]; } catch {
      try {
        Object.defineProperty(window, name, { value: makeMemStorage(), configurable: true });
        if (name === "localStorage") emit("warn", "Using temporary in-memory storage inside isolated preview.");
      } catch {}
    }
  }
  document.addEventListener("submit", (ev) => { ev.preventDefault(); }, true);
})();`;

  const scriptTags = [
    `<script nonce="${runId}">${escapeInlineScript(bridgeScript)}</script>`,
    ...scripts.map(
      (s) =>
        `<script nonce="${runId}">${escapeInlineScript(s.code)}\n</script>`,
    ),
  ].join("\n");

  const baseCss = "html{font-family:system-ui,-apple-system,sans-serif;color:#171717;background:#fff}body{margin:0}";
  const head =
    `<meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="referrer" content="no-referrer">` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<style>${[baseCss, ...styles].join("\n")}</style>`;

  return {
    srcDoc: `<!doctype html><html><head>${head}</head><body>${template.innerHTML}\n${scriptTags}</body></html>`,
    warnings: [...warnings],
    scriptsLoaded,
    stylesLoaded,
  };
}

/**
 * Clearly identifies unsupported frameworks/runtimes in a project so the UI never
 * pretends a bundler, Python interpreter, or server runtime executed.
 */
export function detectUnsupportedRuntimeHints(
  projectId: string,
  files: ReadonlyArray<EditorFileEntry>,
): string[] {
  const hints: string[] = [];
  const projFiles = files.filter((f) => f.projectId === projectId && f.kind === "file");
  const hasJsx = projFiles.some((f) => /\.(?:tsx|jsx)$/i.test(f.path));
  const hasPy = projFiles.some((f) => /\.py$/i.test(f.path));
  const hasBlood = projFiles.some((f) => /\.blood$/i.test(f.path));
  const pkgFile = projFiles.find((f) => f.path === "package.json" && f.loaded);
  if (hasJsx) {
    hints.push("JSX/TSX (React/Next/Vue) builds are not bundled in the browser preview. Use HTML/CSS/JS or run standalone TS modules.");
  }
  if (hasPy) {
    hints.push("Python (.py) execution is not supported in the browser sandbox.");
  }
  if (hasBlood) {
    hints.push("Blood (.blood) runs static preflight checks only (native compiler unavailable in browser).");
  }
  if (pkgFile) {
    try {
      const pkg = JSON.parse(pkgFile.content) as { dependencies?: Record<string, string> };
      const deps = Object.keys(pkg.dependencies ?? {});
      if (deps.length > 0 && !hasJsx) {
        hints.push(`External npm dependencies (${deps.slice(0, 4).join(", ")}${deps.length > 4 ? ", …" : ""}) are not installed in the zero-network preview.`);
      }
    } catch {
      /* ignore malformed package.json */
    }
  }
  return hints;
}
