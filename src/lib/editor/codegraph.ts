/**
 * Orivelo AI — Phase 7.2 Project Intelligence & CodeGraph Engine
 *
 * Pure, model-independent, zero-dependency static analyzer & incremental indexer:
 * - Parses imports, exports, functions, classes, types, SQL tables/policies, and configs
 * - Resolves relative and alias (`@/`) cross-file dependencies + reverse callers
 * - Detects broken local imports, undeclared package dependencies, and import cycles
 * - Classifies architectural layers (frontend, backend, database, auth, config, test)
 * - Retrieves relevant source files & dependency context for Assistant & Agent modes
 * - Implements `ProjectIntelligenceHook` from `src/lib/editor/types.ts`
 */

import type {
  EditorFileEntry,
  EditorLanguage,
  ProjectIntelligenceHook,
} from "./types.ts";
import { detectLanguageFromPath } from "./paths.ts";
import { analyzeBloodSource } from "../blood/diagnostics.ts";
import {
  bloodCountLines,
  bloodFnv1a32,
  bloodHasDependencyCycle,
  bloodLineAt,
} from "../blood/runtime.ts";

export type FileRole =
  | "frontend"
  | "backend"
  | "database"
  | "auth"
  | "config"
  | "test"
  | "docs"
  | "shared";

export type SymbolKind =
  | "function"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "const"
  | "table"
  | "route"
  | "component";

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  line: number;
  exported: boolean;
}

export interface CodeImport {
  specifier: string;
  line: number;
  resolvedPath: string | null;
  isExternal: boolean;
}

export interface FileIndexNode {
  path: string;
  language: EditorLanguage;
  role: FileRole;
  lineCount: number;
  imports: CodeImport[];
  exports: string[];
  symbols: CodeSymbol[];
  externalDeps: string[];
  frameworks: string[];
  declaredDeps: Set<string>;
  contentHash: string;
  content: string;
}

export interface CodeGraphDiagnostic {
  kind: "broken_import" | "undeclared_dependency" | "circular_dependency" | "blood_diagnostic";
  path: string;
  message: string;
  line?: number;
  target?: string;
}

export interface RetrievedFileContext {
  path: string;
  language: EditorLanguage;
  role: FileRole;
  score: number;
  reason: string;
  exports: string[];
  imports: string[];
  importedBy: string[];
  snippet: string;
}

export interface ProjectIntelligenceResult {
  architectureSummary: string;
  diagnostics: CodeGraphDiagnostic[];
  relevantFiles: RetrievedFileContext[];
}

const SENSITIVE_FILE_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx)|.*credentials.*\.json|secrets?\..*)$/i;

const NODE_BUILTINS = new Set([
  "assert", "buffer", "child_process", "cluster", "crypto", "dgram", "dns",
  "events", "fs", "http", "http2", "https", "module", "net", "os", "path",
  "perf_hooks", "process", "querystring", "readline", "stream", "string_decoder",
  "timers", "tls", "tty", "url", "util", "v8", "vm", "worker_threads", "zlib",
  "test",
]);

const PYTHON_STDLIB = new Set([
  "os", "sys", "re", "json", "math", "time", "datetime", "pathlib", "typing",
  "collections", "itertools", "functools", "asyncio", "logging", "unittest",
  "subprocess", "urllib", "http", "hashlib", "uuid", "dataclasses", "enum",
]);

const KNOWN_FRAMEWORKS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:next|next\/.*)$/, "Next.js"],
  [/^react(?:-dom)?$/, "React"],
  [/^vue$/, "Vue"],
  [/^svelte$/, "Svelte"],
  [/^express$/, "Express"],
  [/^fastify$/, "Fastify"],
  [/^hono$/, "Hono"],
  [/^@supabase\/supabase-js$/, "Supabase"],
  [/^prisma|@prisma\/client$/, "Prisma"],
  [/^drizzle-orm$/, "Drizzle"],
  [/^tailwindcss$/, "Tailwind CSS"],
  [/^zod$/, "Zod"],
  [/^fastapi$/, "FastAPI"],
  [/^flask$/, "Flask"],
  [/^django$/, "Django"],
  [/^sqlalchemy$/, "SQLAlchemy"],
];

function quickHash(text: string): string {
  return `${text.length}:${bloodFnv1a32(text).toString(16)}`;
}

export function classifyFileRole(path: string, content = ""): FileRole {
  const lower = path.toLowerCase();
  if (/(?:\.test\.|\.spec\.|__tests__\/|^tests?\/)/.test(lower)) return "test";
  if (/\.(?:md|mdx|txt)$/.test(lower)) return "docs";
  if (
    /\.sql$/.test(lower) ||
    /(?:^|\/)(?:migrations?|schema|prisma|drizzle|database|db)(?:\/|\.|$)/.test(lower)
  ) {
    return "database";
  }
  if (
    /(?:^|\/)(?:auth|login|oauth|session|jwt|security|rls|permissions?)(?:\/|\.|-|_|$)/.test(lower)
  ) {
    return "auth";
  }
  if (
    /(?:^|\/)(?:package\.json|tsconfig.*\.json|next\.config\..*|wrangler\..*|vite\.config\..*|tailwind\.config\..*|postcss\.config\..*|\.env.*|dockerfile|makefile|requirements\.txt|pyproject\.toml)$/i.test(
      lower,
    )
  ) {
    return "config";
  }
  if (
    /(?:^|\/)(?:api|server|routes?|controllers?|middleware|backend|workers?|functions?)(?:\/|\.|$)/.test(
      lower,
    )
  ) {
    return "backend";
  }
  if (
    /\.(?:tsx|jsx|css|scss|html|htm|svg)$/.test(lower) ||
    /(?:^|\/)(?:components?|pages?|app|views?|ui|styles?)(?:\/|\.|$)/.test(lower) ||
    /"use client"/.test(content.slice(0, 120))
  ) {
    return "frontend";
  }
  return "shared";
}

function lineNumberAt(text: string, index: number): number {
  const byteOff =
    index <= 0 ? 0 : new TextEncoder().encode(text.slice(0, index)).byteLength;
  return bloodLineAt(text, byteOff);
}

function extractPackageRoot(specifier: string): string {
  if (specifier.startsWith("node:")) return specifier.slice(5).split("/")[0] ?? specifier;
  if (specifier.startsWith("@")) {
    const parts = specifier.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function parseJsTs(content: string) {
  const imports: Array<{ specifier: string; line: number }> = [];
  const exports = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const seenSym = new Set<string>();

  const addSymbol = (name: string, kind: SymbolKind, idx: number, exported: boolean) => {
    if (!name || name === "default") return;
    const key = `${name}:${kind}`;
    if (seenSym.has(key)) return;
    seenSym.add(key);
    symbols.push({ name, kind, line: lineNumberAt(content, idx), exported });
    if (exported) exports.add(name);
  };

  // Static imports & re-exports
  const importRe =
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]{1,220}?\s+from\s+)?["']([^"'\n]+)["']/g;
  for (const m of content.matchAll(importRe)) {
    const spec = m[1]?.trim();
    if (spec) imports.push({ specifier: spec, line: lineNumberAt(content, m.index ?? 0) });
  }

  // Dynamic import() & require()
  const dynRe = /(?:require|import)\(\s*["']([^"'\n]+)["']\s*\)/g;
  for (const m of content.matchAll(dynRe)) {
    const spec = m[1]?.trim();
    if (spec) imports.push({ specifier: spec, line: lineNumberAt(content, m.index ?? 0) });
  }

  // Functions
  const fnRe =
    /(?:^|\n)\s*(export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const m of content.matchAll(fnRe)) {
    const exported = Boolean(m[1]);
    const name = m[2];
    const kind: SymbolKind = /^[A-Z]/.test(name) ? "component" : "function";
    addSymbol(name, kind, m.index ?? 0, exported);
  }

  // Classes, interfaces, types, enums
  const declRe =
    /(?:^|\n)\s*(export\s+(?:default\s+)?)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const m of content.matchAll(declRe)) {
    const exported = Boolean(m[1]);
    const kind = m[2] as SymbolKind;
    addSymbol(m[3], kind, m.index ?? 0, exported);
  }

  // Top-level exported const/let/var & arrow functions
  const varRe =
    /(?:^|\n)\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  for (const m of content.matchAll(varRe)) {
    const exported = Boolean(m[1]);
    const name = m[2];
    if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(name)) {
      addSymbol(name, "route", m.index ?? 0, exported);
    } else if (exported) {
      addSymbol(name, "const", m.index ?? 0, true);
    }
  }

  if (/(?:^|\n)\s*export\s+default\b/.test(content)) {
    exports.add("default");
  }

  return { imports, exports: Array.from(exports), symbols };
}

function parsePython(content: string) {
  const imports: Array<{ specifier: string; line: number }> = [];
  const exports: string[] = [];
  const symbols: CodeSymbol[] = [];

  for (const m of content.matchAll(/(?:^|\n)\s*from\s+([A-Za-z0-9_.]+)\s+import\b/g)) {
    if (m[1]) imports.push({ specifier: m[1], line: lineNumberAt(content, m.index ?? 0) });
  }
  for (const m of content.matchAll(/(?:^|\n)\s*import\s+([A-Za-z0-9_.,\s]+)/g)) {
    const list = m[1]?.split(",") ?? [];
    for (const item of list) {
      const mod = item.trim().split(/\s+as\s+/)[0]?.trim();
      if (mod) imports.push({ specifier: mod, line: lineNumberAt(content, m.index ?? 0) });
    }
  }
  for (const m of content.matchAll(/(?:^|\n)\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) {
    const name = m[1];
    const exported = !name.startsWith("_");
    symbols.push({ name, kind: "function", line: lineNumberAt(content, m.index ?? 0), exported });
    if (exported) exports.push(name);
  }
  for (const m of content.matchAll(/(?:^|\n)\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1];
    const exported = !name.startsWith("_");
    symbols.push({ name, kind: "class", line: lineNumberAt(content, m.index ?? 0), exported });
    if (exported) exports.push(name);
  }

  return { imports, exports, symbols };
}

function parseSql(content: string) {
  const imports: Array<{ specifier: string; line: number }> = [];
  const exports: string[] = [];
  const symbols: CodeSymbol[] = [];

  for (const m of content.matchAll(
    /create\s+(?:or\s+replace\s+)?(?:table|view|function)\s+(?:if\s+not\s+exists\s+)?(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)/gi,
  )) {
    const name = m[1];
    if (name) {
      symbols.push({ name, kind: "table", line: lineNumberAt(content, m.index ?? 0), exported: true });
      exports.push(name);
    }
  }

  return { imports, exports, symbols };
}

function parseBlood(content: string) {
  const imports: Array<{ specifier: string; line: number }> = [];
  const exports: string[] = [];
  const symbols: CodeSymbol[] = [];

  for (const m of content.matchAll(
    /(?:^|\n)\s*(pub\s+|priv\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]*>)?\s*\(/g,
  )) {
    const exported = Boolean(m[1]?.startsWith("pub"));
    const name = m[2];
    if (name) {
      symbols.push({ name, kind: "function", line: lineNumberAt(content, m.index ?? 0), exported });
      if (exported) exports.push(name);
    }
  }
  for (const m of content.matchAll(
    /(?:^|\n)\s*(pub\s+|priv\s+)?(?:linear\s+|extern\s+)?(struct|enum|service)\s+([A-Za-z_][A-Za-z0-9_]*)/g,
  )) {
    const exported = Boolean(m[1]?.startsWith("pub"));
    const rawKind = m[2];
    const kind: SymbolKind = rawKind === "enum" ? "enum" : rawKind === "service" ? "interface" : "type";
    const name = m[3];
    if (name) {
      symbols.push({ name, kind, line: lineNumberAt(content, m.index ?? 0), exported });
      if (exported) exports.push(name);
    }
  }
  for (const m of content.matchAll(/(?:^|\n)\s*pub\s+const\s+([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = m[1];
    if (name) {
      symbols.push({ name, kind: "const", line: lineNumberAt(content, m.index ?? 0), exported: true });
      exports.push(name);
    }
  }
  for (const m of content.matchAll(/(?:^|\n)\s*Dep\s*\{\s*name:\s*"([^"]+)"/g)) {
    if (m[1]) imports.push({ specifier: m[1], line: lineNumberAt(content, m.index ?? 0) });
  }

  return { imports, exports, symbols };
}

function parsePackageJson(content: string) {
  const declaredDeps = new Set<string>();
  const frameworks: string[] = [];
  try {
    const pkg = JSON.parse(content) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const dep of Object.keys(allDeps)) {
      declaredDeps.add(dep);
      for (const [re, fw] of KNOWN_FRAMEWORKS) {
        if (re.test(dep) && !frameworks.includes(fw)) frameworks.push(fw);
      }
    }
  } catch {
    /* Ignore malformed package.json */
  }
  return { declaredDeps, frameworks };
}

export class ProjectCodeGraph implements ProjectIntelligenceHook {
  private readonly projects = new Map<string, Map<string, FileIndexNode>>();
  private readonly reverseEdges = new Map<string, Map<string, Set<string>>>();
  private readonly graphVersions = new Map<string, number>();
  private readonly diagnosticsCache = new Map<string, { version: number; diagnostics: CodeGraphDiagnostic[] }>();

  private bumpVersion(projectId: string): void {
    const next = (this.graphVersions.get(projectId) ?? 0) + 1;
    this.graphVersions.set(projectId, next);
  }

  private getProjectNodes(projectId: string): Map<string, FileIndexNode> {
    let map = this.projects.get(projectId);
    if (!map) {
      map = new Map();
      this.projects.set(projectId, map);
    }
    return map;
  }

  private getProjectReverse(projectId: string): Map<string, Set<string>> {
    let map = this.reverseEdges.get(projectId);
    if (!map) {
      map = new Map();
      this.reverseEdges.set(projectId, map);
    }
    return map;
  }

  async indexProject(projectId: string, entries: ReadonlyArray<EditorFileEntry>): Promise<void> {
    const currentPaths = new Set<string>();
    let changed = false;
    for (const entry of entries) {
      if (entry.kind !== "file") continue;
      currentPaths.add(entry.path);
      if (entry.loaded !== false || entry.content) {
        if (await this.indexFileInternal(projectId, entry.path, entry.content, true)) {
          changed = true;
        }
      }
    }
    const nodes = this.getProjectNodes(projectId);
    for (const existingPath of Array.from(nodes.keys())) {
      if (!currentPaths.has(existingPath)) {
        nodes.delete(existingPath);
        changed = true;
      }
    }
    if (changed) {
      this.bumpVersion(projectId);
      this.resolveAllEdges(projectId);
    }
  }

  async indexFile(projectId: string, path: string, content: string): Promise<void> {
    await this.indexFileInternal(projectId, path, content, false);
  }

  private async indexFileInternal(
    projectId: string,
    path: string,
    content: string,
    deferResolve: boolean,
  ): Promise<boolean> {
    const nodes = this.getProjectNodes(projectId);
    const hash = quickHash(content);
    const existing = nodes.get(path);
    if (existing && existing.contentHash === hash) {
      return false;
    }

    const language = detectLanguageFromPath(path);
    const role = classifyFileRole(path, content);
    const lineCount = bloodCountLines(content);

    let rawImports: Array<{ specifier: string; line: number }> = [];
    let exports: string[] = [];
    let symbols: CodeSymbol[] = [];
    let declaredDeps = new Set<string>();
    let frameworks: string[] = [];

    if (
      language === "typescript" ||
      language === "tsx" ||
      language === "javascript" ||
      language === "jsx"
    ) {
      const parsed = parseJsTs(content);
      rawImports = parsed.imports;
      exports = parsed.exports;
      symbols = parsed.symbols;
    } else if (language === "python") {
      const parsed = parsePython(content);
      rawImports = parsed.imports;
      exports = parsed.exports;
      symbols = parsed.symbols;
    } else if (language === "sql") {
      const parsed = parseSql(content);
      rawImports = parsed.imports;
      exports = parsed.exports;
      symbols = parsed.symbols;
    } else if (language === "blood") {
      const parsed = parseBlood(content);
      rawImports = parsed.imports;
      exports = parsed.exports;
      symbols = parsed.symbols;
      if (!frameworks.includes("Blood")) frameworks.push("Blood");
    } else if (path === "package.json" || path.endsWith("/package.json")) {
      const pkg = parsePackageJson(content);
      declaredDeps = pkg.declaredDeps;
      frameworks = pkg.frameworks;
    }

    const externalDeps = new Set<string>();
    const imports: CodeImport[] = rawImports.map((imp) => {
      const isRelativeOrAlias =
        imp.specifier.startsWith("./") ||
        imp.specifier.startsWith("../") ||
        imp.specifier.startsWith("@/") ||
        imp.specifier.startsWith("~/");
      const isExternal = !isRelativeOrAlias;
      if (isExternal) {
        const pkgRoot = extractPackageRoot(imp.specifier);
        externalDeps.add(pkgRoot);
        for (const [re, fw] of KNOWN_FRAMEWORKS) {
          if (re.test(imp.specifier) && !frameworks.includes(fw)) {
            frameworks.push(fw);
          }
        }
      }
      return {
        specifier: imp.specifier,
        line: imp.line,
        resolvedPath: null,
        isExternal,
      };
    });

    nodes.set(path, {
      path,
      language,
      role,
      lineCount,
      imports,
      exports,
      symbols,
      externalDeps: Array.from(externalDeps),
      frameworks,
      declaredDeps,
      contentHash: hash,
      content,
    });

    if (!deferResolve) {
      this.bumpVersion(projectId);
      this.resolveAllEdges(projectId);
    }
    return true;
  }

  async removeFile(projectId: string, path: string): Promise<void> {
    const nodes = this.getProjectNodes(projectId);
    if (nodes.delete(path)) {
      this.bumpVersion(projectId);
      this.resolveAllEdges(projectId);
    }
  }

  async renamePath(projectId: string, oldPath: string, newPath: string): Promise<void> {
    const nodes = this.getProjectNodes(projectId);
    const prefix = `${oldPath}/`;
    const entries = Array.from(nodes.entries());
    let changed = false;
    for (const [p, node] of entries) {
      if (p === oldPath || p.startsWith(prefix)) {
        const nextPath = p === oldPath ? newPath : `${newPath}${p.slice(oldPath.length)}`;
        nodes.delete(p);
        nodes.set(nextPath, {
          ...node,
          path: nextPath,
          language: detectLanguageFromPath(nextPath),
          role: classifyFileRole(nextPath, node.content),
        });
        changed = true;
      }
    }
    if (changed) {
      this.bumpVersion(projectId);
      this.resolveAllEdges(projectId);
    }
  }

  async findSymbols(
    projectId: string,
    query: string,
  ): Promise<ReadonlyArray<{ path: string; name: string; line: number }>> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const nodes = this.getProjectNodes(projectId);
    const hits: Array<{ path: string; name: string; line: number }> = [];
    for (const node of nodes.values()) {
      for (const sym of node.symbols) {
        if (sym.name.toLowerCase().includes(q)) {
          hits.push({ path: node.path, name: sym.name, line: sym.line });
        }
      }
    }
    return hits.slice(0, 50);
  }

  private resolveImportSpecifier(
    nodes: Map<string, FileIndexNode>,
    fromPath: string,
    specifier: string,
  ): string | null {
    let basePath: string | null = null;
    if (specifier.startsWith("@/") || specifier.startsWith("~/")) {
      const sub = specifier.slice(2);
      const hasSrc = Array.from(nodes.keys()).some((k) => k.startsWith("src/"));
      basePath = hasSrc && !sub.startsWith("src/") ? `src/${sub}` : sub;
    } else if (specifier.startsWith("./") || specifier.startsWith("../")) {
      const dirParts = fromPath.split("/").slice(0, -1);
      for (const seg of specifier.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") dirParts.pop();
        else dirParts.push(seg);
      }
      basePath = dirParts.join("/");
    } else if (fromPath.endsWith(".py")) {
      // Relative/local Python module e.g. `utils.helpers` -> `utils/helpers.py`
      const pyPath = `${specifier.replace(/\./g, "/")}.py`;
      if (nodes.has(pyPath)) return pyPath;
      const pyInit = `${specifier.replace(/\./g, "/")}/__init__.py`;
      if (nodes.has(pyInit)) return pyInit;
      return null;
    } else {
      return null;
    }

    if (!basePath) return null;
    const candidates = [
      basePath,
      `${basePath}.ts`,
      `${basePath}.tsx`,
      `${basePath}.js`,
      `${basePath}.jsx`,
      `${basePath}.mjs`,
      `${basePath}.css`,
      `${basePath}.json`,
      `${basePath}/index.ts`,
      `${basePath}/index.tsx`,
      `${basePath}/index.js`,
    ];
    for (const c of candidates) {
      if (nodes.has(c)) return c;
    }
    return null;
  }

  private resolveAllEdges(projectId: string): void {
    const nodes = this.getProjectNodes(projectId);
    const reverse = this.getProjectReverse(projectId);
    reverse.clear();

    for (const node of nodes.values()) {
      for (const imp of node.imports) {
        if (imp.isExternal && node.language !== "python") {
          imp.resolvedPath = null;
          continue;
        }
        const resolved = this.resolveImportSpecifier(nodes, node.path, imp.specifier);
        imp.resolvedPath = resolved;
        if (resolved) {
          imp.isExternal = false;
          let callers = reverse.get(resolved);
          if (!callers) {
            callers = new Set();
            reverse.set(resolved, callers);
          }
          callers.add(node.path);
        }
      }
    }
  }

  getImporters(projectId: string, path: string): string[] {
    const reverse = this.getProjectReverse(projectId);
    return Array.from(reverse.get(path) ?? []);
  }

  analyzeDiagnostics(projectId: string): CodeGraphDiagnostic[] {
    const version = this.graphVersions.get(projectId) ?? 0;
    const cached = this.diagnosticsCache.get(projectId);
    if (cached && cached.version === version) {
      return cached.diagnostics;
    }
    const nodes = this.getProjectNodes(projectId);
    const diagnostics: CodeGraphDiagnostic[] = [];
    const pkgNode =
      nodes.get("package.json") ??
      Array.from(nodes.values()).find((n) => n.path.endsWith("/package.json"));
    const declaredDeps = pkgNode?.declaredDeps ?? null;

    for (const node of nodes.values()) {
      for (const imp of node.imports) {
        if (!imp.isExternal && !imp.resolvedPath) {
          diagnostics.push({
            kind: "broken_import",
            path: node.path,
            line: imp.line,
            target: imp.specifier,
            message: `${node.path}:${imp.line} imports "${imp.specifier}" which was not found in the project.`,
          });
        } else if (
          imp.isExternal &&
          declaredDeps &&
          (node.language === "typescript" ||
            node.language === "tsx" ||
            node.language === "javascript" ||
            node.language === "jsx")
        ) {
          const pkg = extractPackageRoot(imp.specifier);
          if (!NODE_BUILTINS.has(pkg) && !imp.specifier.startsWith("node:") && !declaredDeps.has(pkg)) {
            diagnostics.push({
              kind: "undeclared_dependency",
              path: node.path,
              line: imp.line,
              target: pkg,
              message: `${node.path}:${imp.line} imports package "${pkg}" which is not listed in package.json.`,
            });
          }
        }
      }
    }

    // Fast Blood WASM pre-screen for cyclic dependency graphs (falls back cleanly to TS)
    const nodePaths = Array.from(nodes.keys());
    let mayHaveCycle = nodePaths.length > 0;
    if (nodePaths.length > 0 && nodePaths.length <= 512) {
      const idxMap = new Map<string, number>();
      nodePaths.forEach((p, i) => idxMap.set(p, i));
      const n = nodePaths.length;
      const adj = new Uint8Array(n * n);
      let edgeCount = 0;
      for (const [p, node] of nodes.entries()) {
        const u = idxMap.get(p);
        if (u === undefined) continue;
        for (const imp of node.imports) {
          if (imp.resolvedPath) {
            const v = idxMap.get(imp.resolvedPath);
            if (v !== undefined) {
              adj[u * n + v] = 1;
              edgeCount++;
            }
          }
        }
      }
      mayHaveCycle = edgeCount > 0 ? bloodHasDependencyCycle(adj, n).hasCycle : false;
    }

    // Bounded circular dependency detection (traces exact cycle paths only when pre-screen finds one)
    if (mayHaveCycle) {
      const visiting = new Set<string>();
      const visited = new Set<string>();
      const dfs = (path: string, stack: string[]) => {
        if (diagnostics.length >= 25) return;
        if (visiting.has(path)) {
          const idx = stack.indexOf(path);
          const cycle = [...stack.slice(idx), path].join(" -> ");
          diagnostics.push({
            kind: "circular_dependency",
            path,
            message: `Circular import detected: ${cycle}`,
          });
          return;
        }
        if (visited.has(path)) return;
        visiting.add(path);
        const node = nodes.get(path);
        if (node) {
          for (const imp of node.imports) {
            if (imp.resolvedPath) dfs(imp.resolvedPath, [...stack, path]);
          }
        }
        visiting.delete(path);
        visited.add(path);
      };
      for (const p of nodePaths) {
        if (!visited.has(p)) dfs(p, []);
      }
    }

    // Pre-alpha Blood v0.0.26 static & token-stats diagnostics for `.blood` files
    for (const node of nodes.values()) {
      if (node.language !== "blood" || diagnostics.length >= 25) continue;
      for (const bd of analyzeBloodSource(node.content, node.path)) {
        if (bd.severity === "info" || diagnostics.length >= 25) continue;
        diagnostics.push({
          kind: "blood_diagnostic",
          path: node.path,
          line: bd.line,
          message: `${node.path}${bd.line ? `:${bd.line}` : ""} [blood:${bd.code}] ${bd.message}${bd.suggestedFix ? ` (${bd.suggestedFix})` : ""}`,
        });
      }
    }

    const result = diagnostics.slice(0, 25);
    this.diagnosticsCache.set(projectId, { version, diagnostics: result });
    return result;
  }

  retrieveRelevantContext(
    projectId: string,
    query: string,
    options?: {
      activeFilePath?: string | null;
      maxFiles?: number;
      maxSnippetChars?: number;
    },
  ): ProjectIntelligenceResult {
    const nodes = this.getProjectNodes(projectId);
    const reverse = this.getProjectReverse(projectId);
    const maxFiles = options?.maxFiles ?? 4;
    const maxSnippetChars = options?.maxSnippetChars ?? 2200;
    const activePath = options?.activeFilePath ?? null;

    const diagnostics = this.analyzeDiagnostics(projectId);
    const frameworks = new Set<string>();
    const roleCounts: Record<FileRole, number> = {
      frontend: 0,
      backend: 0,
      database: 0,
      auth: 0,
      config: 0,
      test: 0,
      docs: 0,
      shared: 0,
    };
    for (const n of nodes.values()) {
      roleCounts[n.role]++;
      for (const fw of n.frameworks) frameworks.add(fw);
    }

    const qLower = query.toLowerCase();
    const terms = Array.from(
      new Set(qLower.match(/[a-z0-9_.-]{2,}/g) ?? []),
    ).slice(0, 20);
    const wantsDiagnostics =
      /\b(?:bug|error|broken|missing|import|crash|fail|fix|issue|dependency|circular|undefined)\b/i.test(
        qLower,
      );

    // 1-hop neighbors of activeFilePath
    const activeNode = activePath ? nodes.get(activePath) : undefined;
    const activeImports = new Set(
      activeNode?.imports.map((i) => i.resolvedPath).filter((p): p is string => Boolean(p)) ?? [],
    );
    const activeCallers = activePath ? reverse.get(activePath) ?? new Set<string>() : new Set<string>();

    const scored: Array<{
      node: FileIndexNode;
      score: number;
      reasons: string[];
    }> = [];

    for (const node of nodes.values()) {
      if (SENSITIVE_FILE_RE.test(node.path)) continue;
      let score = 0;
      const reasons: string[] = [];

      if (node.path === activePath) {
        score += 12;
        reasons.push("active file");
      }
      if (activeImports.has(node.path)) {
        score += 9;
        reasons.push(`imported by ${activePath}`);
      }
      if (activeCallers.has(node.path)) {
        score += 8;
        reasons.push(`imports ${activePath}`);
      }

      const pathLower = node.path.toLowerCase();
      for (const t of terms) {
        if (pathLower.includes(t)) {
          score += 7;
          reasons.push(`path matches "${t}"`);
        }
        if (node.symbols.some((s) => s.name.toLowerCase().includes(t))) {
          score += 6;
          reasons.push(`symbol matches "${t}"`);
        }
        if (node.content.toLowerCase().includes(t)) {
          score += 2;
        }
      }

      if (/\b(?:auth|login|session|token|rls|permission)\b/i.test(qLower) && node.role === "auth") {
        score += 8;
        reasons.push("auth layer");
      }
      if (/\b(?:api|route|endpoint|server|backend|handler)\b/i.test(qLower) && node.role === "backend") {
        score += 7;
        reasons.push("backend layer");
      }
      if (/\b(?:db|database|sql|table|schema|migration|query)\b/i.test(qLower) && node.role === "database") {
        score += 7;
        reasons.push("database layer");
      }
      if (/\b(?:ui|component|page|css|style|button|form|frontend)\b/i.test(qLower) && node.role === "frontend") {
        score += 7;
        reasons.push("frontend layer");
      }
      if (/\b(?:config|package|dependency|dependencies|env|build)\b/i.test(qLower) && node.role === "config") {
        score += 7;
        reasons.push("config");
      }
      if (wantsDiagnostics && diagnostics.some((d) => d.path === node.path)) {
        score += 10;
        reasons.push("has diagnostic");
      }

      if (score > 0) {
        scored.push({ node, score, reasons: Array.from(new Set(reasons)).slice(0, 3) });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.node.path.localeCompare(b.node.path));

    const relevantFiles: RetrievedFileContext[] = scored
      .slice(0, maxFiles)
      .map(({ node, score, reasons }) => ({
        path: node.path,
        language: node.language,
        role: node.role,
        score,
        reason: reasons.join(", ") || "project context",
        exports: node.exports.slice(0, 12),
        imports: node.imports
          .map((i) => i.resolvedPath ?? i.specifier)
          .slice(0, 12),
        importedBy: Array.from(reverse.get(node.path) ?? []).slice(0, 10),
        snippet: node.content.slice(0, maxSnippetChars),
      }));

    const roleSummary = Object.entries(roleCounts)
      .filter(([, count]) => count > 0)
      .map(([role, count]) => `${role}:${count}`)
      .join(", ");

    const fileTreeList = Array.from(nodes.keys())
      .sort()
      .slice(0, 40)
      .join(", ");

    const diagSummary = diagnostics.length
      ? `Diagnostics (${diagnostics.length}): ${diagnostics
          .slice(0, 5)
          .map((d) => d.message)
          .join(" | ")}`
      : "Diagnostics: 0 broken imports or cycles detected.";

    const architectureSummary = [
      `Files: ${nodes.size} (${roleSummary || "none"})`,
      frameworks.size ? `Stack: ${Array.from(frameworks).join(", ")}` : "",
      fileTreeList ? `Paths: ${fileTreeList}${nodes.size > 40 ? ", …" : ""}` : "",
      diagSummary,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      architectureSummary,
      diagnostics,
      relevantFiles,
    };
  }
}

export { PYTHON_STDLIB };
