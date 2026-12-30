/**
 * Orivelo AI — Unified Scoped Pi Editor Tool Suite
 *
 * Server-side, zero-trust editor tool adapter registered into Pi Harness.
 * Every operation is strictly pinned to the authenticated `(userId, projectId, runId)`
 * supplied by the server controller — NEVER taken from untrusted tool arguments.
 *
 * Security & Integrity Guarantees:
 * - Strict path validation via `validateEditorPath` + sensitive-file blocking
 * - Atomic idempotent writes via `editor_save_file_once` / `editor_rename_file_once`
 * - Optimistic revision concurrency (manual user edits never silently overwritten)
 * - Destructive `delete_file` always pauses for explicit user approval
 * - Secret redaction on all errors/outputs via `sanitizeLogText`
 * - Honest execution reporting: Blood is static-preflight-only, Python is unsupported,
 *   JS/TS server execution fails closed unless an independently trusted executor is attached
 */

import { analyzeBloodSource } from "../lib/blood/diagnostics.ts";
import { sanitizeLogText } from "../lib/editor/agent-controller.ts";
import { ProjectCodeGraph } from "../lib/editor/codegraph.ts";
import { bundleMultiFileModules } from "../lib/editor/module-runtime.ts";
import { applyPatchHunks, isSensitiveFilePath } from "../lib/editor/patch-engine.ts";
import {
  EDITOR_LIMITS,
  detectLanguageFromPath,
  utf8ByteLength,
  validateEditorPath,
} from "../lib/editor/paths.ts";
import type { EditorFileEntry } from "../lib/editor/types.ts";
import { obj, str, num, arr, opt } from "@earendil-works/pi-schema";

export type QueryResult = { data: unknown; error: unknown };
export type EditorQuery = PromiseLike<QueryResult> & {
  select(columns: string, options?: Record<string, unknown>): EditorQuery;
  eq(column: string, value: string): EditorQuery;
  in?(column: string, values: string[]): EditorQuery;
  order?(column: string, options?: { ascending?: boolean }): EditorQuery;
  limit?(count: number): EditorQuery;
  maybeSingle(): PromiseLike<QueryResult>;
};
export type EditorClient = {
  from(table: string): EditorQuery;
  rpc(name: string, args: Record<string, unknown>): PromiseLike<QueryResult>;
};

export interface PiEditorScope {
  userId: string;
  projectId: string;
  runId: string;
  conversationId?: string;
  allowProjectCreation?: boolean;
}

export interface PiEditorToolEvidence {
  tool: string;
  ok: boolean;
  projectId: string;
  files: string[];
  revision?: number;
  replayed?: boolean;
  requiresApproval?: boolean;
  executionMode?: "executed" | "static-preflight-only" | "unsupported";
  compilerExecuted?: boolean;
  error?: string;
  summary: string;
}

const SENSITIVE_EXTRA_RE =
  /(?:^|\/)(?:\.env(?:\.|$)|secrets?(?:[./]|$)|[^/]*credentials[^/]*\.json$)|\.(?:pem|key|p12|pfx)$/i;

const OPERATION_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function safePath(raw: string): string {
  const result = validateEditorPath(raw);
  if (!result.ok || isSensitiveFilePath(raw) || SENSITIVE_EXTRA_RE.test(raw)) {
    throw new Error("unsafe or sensitive file path");
  }
  return result.path;
}

function assertOperationId(raw: string): string {
  if (typeof raw !== "string" || !OPERATION_ID_RE.test(raw)) {
    throw new Error("invalid operationId");
  }
  return raw;
}

function dbErrorMessage(err: unknown, fallback: string): string {
  const raw =
    err && typeof err === "object" && "message" in err
      ? String((err as { message?: unknown }).message ?? "")
      : String(err ?? "");
  return sanitizeLogText(raw || fallback, 220) ?? fallback;
}

// Per-isolate bounded incremental CodeGraph cache keyed by projectId.
const CODEGRAPH_CACHE = new Map<
  string,
  { signature: string; graph: ProjectCodeGraph; touchedAt: number }
>();
const MAX_CODEGRAPH_CACHE = 32;

function computeFilesSignature(
  files: ReadonlyArray<{ path: string; revision: number; contentHash?: string }>,
): string {
  return files
    .map((f) => `${f.path}@${f.revision}:${f.contentHash ?? ""}`)
    .sort()
    .join("|");
}

function pruneCodeGraphCache() {
  if (CODEGRAPH_CACHE.size <= MAX_CODEGRAPH_CACHE) return;
  const oldest = Array.from(CODEGRAPH_CACHE.entries()).sort(
    (a, b) => a[1].touchedAt - b[1].touchedAt,
  );
  for (let i = 0; i < oldest.length - Math.floor(MAX_CODEGRAPH_CACHE * 0.75); i++) {
    CODEGRAPH_CACHE.delete(oldest[i]![0]);
  }
}

export function createPiEditorTools(
  client: EditorClient,
  scope: Readonly<PiEditorScope>,
  options?: {
    onEvidence?: (entry: PiEditorToolEvidence) => void;
    onProjectCreated?: (projectId: string) => void;
  },
) {
  const { userId, projectId, runId } = scope;
  if (!userId || !projectId || !runId || runId.length > 128) {
    throw new Error("invalid scope");
  }

  let activeProjectId = projectId;
  const record = (ev: PiEditorToolEvidence) => {
    try {
      options?.onEvidence?.(ev);
    } catch {
      /* evidence sink errors must never mask tool results */
    }
  };

  async function listRows(includeContent: boolean): Promise<EditorFileEntry[]> {
    const columns = includeContent
      ? "id,project_id,path,kind,language,content,byte_size,content_hash,revision,updated_at"
      : "id,project_id,path,kind,language,byte_size,content_hash,revision,updated_at";
    let q = client
      .from("editor_files")
      .select(columns)
      .eq("user_id", userId)
      .eq("project_id", activeProjectId);
    if (q.order) q = q.order("path", { ascending: true });
    if (q.limit) q = q.limit(EDITOR_LIMITS.MAX_FILES_PER_PROJECT);
    const res = await q;
    if (res.error) throw new Error(dbErrorMessage(res.error, "could not list project files"));
    const rows = Array.isArray(res.data) ? res.data : [];
    return rows.map((row) => {
      const r = row as Record<string, unknown>;
      return {
        id: String(r.id ?? r.path ?? ""),
        projectId: String(r.project_id ?? activeProjectId),
        path: String(r.path ?? ""),
        kind: r.kind === "folder" ? "folder" : "file",
        language: detectLanguageFromPath(String(r.path ?? "")),
        content: includeContent ? String(r.content ?? "") : "",
        byteSize: Number(r.byte_size ?? 0),
        contentHash: String(r.content_hash ?? ""),
        revision: Number(r.revision ?? 1),
        updatedAt: String(r.updated_at ?? ""),
        loaded: includeContent || r.kind === "folder",
      };
    });
  }

  async function read(path: string) {
    const safe = safePath(path);
    const r = await client
      .from("editor_files")
      .select("path,content,revision")
      .eq("user_id", userId)
      .eq("project_id", activeProjectId)
      .eq("path", safe)
      .eq("kind", "file")
      .maybeSingle();
    if (r.error || !r.data) {
      record({
        tool: "read_file",
        ok: false,
        projectId: activeProjectId,
        files: [safe],
        error: "file unavailable",
        summary: `Could not read ${safe}`,
      });
      throw new Error("file unavailable");
    }
    const row = r.data as { path: string; content: string; revision: number };
    record({
      tool: "read_file",
      ok: true,
      projectId: activeProjectId,
      files: [safe],
      revision: Number(row.revision ?? 1),
      summary: `Read ${safe} (r${row.revision})`,
    });
    return row;
  }

  async function edit(args: {
    path: string;
    content: string;
    revision: number;
    operationId: string;
  }) {
    const path = safePath(args.path);
    assertOperationId(args.operationId);
    if (
      typeof args.content !== "string" ||
      utf8ByteLength(args.content) > EDITOR_LIMITS.MAX_FILE_BYTES ||
      !Number.isSafeInteger(args.revision) ||
      args.revision < 0
    ) {
      throw new Error("invalid edit");
    }
    const r = await client.rpc("editor_save_file_once", {
      p_project_id: activeProjectId,
      p_run_id: runId,
      p_operation_id: args.operationId,
      p_path: path,
      p_content: args.content,
      p_language: detectLanguageFromPath(path),
      p_expected_revision: args.revision,
    });
    if (r.error || !r.data) {
      const msg = dbErrorMessage(r.error, "save rejected or revision conflict");
      const category = /operation identity conflict/i.test(msg)
        ? "operation_conflict"
        : /editor_receipt_limit/i.test(msg)
          ? "receipt_limit"
          : /editor_revision_conflict|40001/i.test(msg)
            ? "revision_conflict"
            : "save_rejected";
      record({
        tool: "edit_file",
        ok: false,
        projectId: activeProjectId,
        files: [path],
        error: `${category}: ${msg}`,
        summary: `Save failed for ${path}: ${category}`,
      });
      throw new Error(`save rejected (${category})`);
    }
    const data = r.data as {
      file_revision?: number;
      project_revision?: number;
      replayed?: boolean;
    };
    const nextRev = Number(data.file_revision ?? args.revision);
    CODEGRAPH_CACHE.delete(`${userId}:${activeProjectId}`);
    record({
      tool: "edit_file",
      ok: true,
      projectId: activeProjectId,
      files: [path],
      revision: nextRev,
      replayed: Boolean(data.replayed),
      summary: `${data.replayed ? "Replayed" : "Saved"} ${path} (r${nextRev})`,
    });
    return r.data;
  }

  async function patch(args: {
    path: string;
    hunks: Array<{ search: string; replace: string }>;
    revision: number;
    operationId: string;
  }) {
    const path = safePath(args.path);
    assertOperationId(args.operationId);
    if (!Array.isArray(args.hunks) || args.hunks.length === 0 || args.hunks.length > 20) {
      throw new Error("invalid patch hunks");
    }
    const current = await read(path);
    if (Number(current.revision) !== args.revision) {
      record({
        tool: "patch_file",
        ok: false,
        projectId: activeProjectId,
        files: [path],
        error: "revision conflict",
        summary: `Stale revision for ${path}: expected r${args.revision}, actual r${current.revision}`,
      });
      throw new Error("revision conflict");
    }
    const patched = applyPatchHunks(current.content, args.hunks);
    if (!patched.ok) {
      const reason = patched.reason || "patch hunk did not match";
      record({
        tool: "patch_file",
        ok: false,
        projectId: activeProjectId,
        files: [path],
        error: reason,
        summary: `Patch failed for ${path}: ${reason}`,
      });
      throw new Error(`patch failed: ${reason}`);
    }
    return edit({
      path,
      content: patched.content,
      revision: args.revision,
      operationId: args.operationId,
    });
  }

  async function listFiles() {
    const files = await listRows(false);
    const visible = files.filter((f) => {
      if (f.kind === "folder") return true;
      return !isSensitiveFilePath(f.path) && !SENSITIVE_EXTRA_RE.test(f.path);
    });
    record({
      tool: "list_files",
      ok: true,
      projectId: activeProjectId,
      files: [],
      summary: `Listed ${visible.length} file(s)/folder(s)`,
    });
    return visible.map((f) => ({
      path: f.path,
      kind: f.kind,
      language: f.language,
      revision: f.revision,
      byteSize: f.byteSize,
    }));
  }

  async function searchFiles(args: { query: string; caseSensitive?: boolean; limit?: number }) {
    const q = String(args.query ?? "").trim().slice(0, 200);
    if (!q) throw new Error("empty search query");
    const cap = Math.max(1, Math.min(40, args.limit ?? 20));
    const files = await listRows(true);
    const needle = args.caseSensitive ? q : q.toLowerCase();
    const matches: Array<{ path: string; line: number; preview: string }> = [];
    for (const file of files) {
      if (file.kind !== "file") continue;
      if (isSensitiveFilePath(file.path) || SENSITIVE_EXTRA_RE.test(file.path)) continue;
      const lines = file.content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i] ?? "";
        const hay = args.caseSensitive ? lineText : lineText.toLowerCase();
        if (hay.includes(needle)) {
          matches.push({
            path: file.path,
            line: i + 1,
            preview: (sanitizeLogText(lineText.trim(), 200) ?? "").slice(0, 200),
          });
          if (matches.length >= cap) break;
        }
      }
      if (matches.length >= cap) break;
    }
    record({
      tool: "search_files",
      ok: true,
      projectId: activeProjectId,
      files: [...new Set(matches.map((m) => m.path))],
      summary: `Found ${matches.length} match(es) for "${q.slice(0, 40)}"`,
    });
    return { matches, truncated: matches.length >= cap };
  }

  async function rename(args: { oldPath: string; newPath: string; operationId: string }) {
    const oldPath = safePath(args.oldPath);
    const newPath = safePath(args.newPath);
    assertOperationId(args.operationId);
    const r = await client.rpc("editor_rename_file_once", {
      p_project_id: activeProjectId,
      p_run_id: runId,
      p_operation_id: args.operationId,
      p_old_path: oldPath,
      p_new_path: newPath,
    });
    if (r.error || !r.data) {
      const msg = dbErrorMessage(r.error, "rename failed");
      record({
        tool: "rename_file",
        ok: false,
        projectId: activeProjectId,
        files: [oldPath, newPath],
        error: msg,
        summary: `Rename failed: ${oldPath} -> ${newPath}`,
      });
      throw new Error("rename rejected");
    }
    CODEGRAPH_CACHE.delete(`${userId}:${activeProjectId}`);
    record({
      tool: "rename_file",
      ok: true,
      projectId: activeProjectId,
      files: [oldPath, newPath],
      summary: `Renamed ${oldPath} -> ${newPath}`,
    });
    return r.data;
  }

  async function requestDelete(path: string) {
    const safe = safePath(path);
    record({
      tool: "delete_file",
      ok: false,
      projectId: activeProjectId,
      files: [safe],
      requiresApproval: true,
      summary: `Deletion of ${safe} requires explicit user approval in Diff Review.`,
    });
    return {
      ok: false,
      requiresApproval: true,
      path: safe,
      message: `Deleting "${safe}" requires explicit user approval in the Diff Review panel.`,
    };
  }

  async function analyzeProject(query?: string) {
    const files = (await listRows(true)).filter(
      (f) => f.kind === "file" && !isSensitiveFilePath(f.path) && !SENSITIVE_EXTRA_RE.test(f.path),
    );
    const cacheKey = `${userId}:${activeProjectId}`;
    const sig = computeFilesSignature(files);
    const cached = CODEGRAPH_CACHE.get(cacheKey);
    let graph: ProjectCodeGraph;
    let cacheHit = false;
    if (cached && cached.signature === sig) {
      graph = cached.graph;
      cached.touchedAt = Date.now();
      cacheHit = true;
    } else {
      graph = new ProjectCodeGraph();
      await graph.indexProject(activeProjectId, files);
      CODEGRAPH_CACHE.set(cacheKey, { signature: sig, graph, touchedAt: Date.now() });
      pruneCodeGraphCache();
    }
    const intel = graph.retrieveRelevantContext(activeProjectId, query ?? "", {
      maxFiles: 6,
      maxSnippetChars: 1200,
    });
    record({
      tool: "analyze_project",
      ok: true,
      projectId: activeProjectId,
      files: intel.relevantFiles.map((f) => f.path),
      summary: `Analyzed ${files.length} file(s) (${intel.diagnostics.length} diagnostic(s)${cacheHit ? ", cache hit" : ""})`,
    });
    return {
      cacheHit,
      fileCount: files.length,
      summary: intel.architectureSummary.slice(0, 2000),
      diagnostics: intel.diagnostics.slice(0, 20),
      relevantFiles: intel.relevantFiles.slice(0, 6).map((f) => ({
        path: f.path,
        language: f.language,
        role: f.role,
        reason: f.reason,
        exports: f.exports.slice(0, 12),
        imports: f.imports.slice(0, 12),
        importedBy: f.importedBy.slice(0, 12),
      })),
    };
  }

  async function bundleCheck(entryPath: string) {
    const safe = safePath(entryPath);
    const files = (await listRows(true)).filter(
      (f) => f.kind === "file" && !isSensitiveFilePath(f.path) && !SENSITIVE_EXTRA_RE.test(f.path),
    );
    if (/\.blood$/i.test(safe)) {
      const target = files.find((f) => f.path === safe);
      if (!target) {
        return {
          ok: false,
          executionMode: "static-preflight-only" as const,
          compilerExecuted: false,
          error: `Blood file "${safe}" not found.`,
        };
      }
      const diags = analyzeBloodSource(target.content, safe);
      const errors = diags.filter((d) => d.severity === "error");
      record({
        tool: "bundle_check",
        ok: errors.length === 0,
        projectId: activeProjectId,
        files: [safe],
        executionMode: "static-preflight-only",
        compilerExecuted: false,
        summary: `Blood static preflight for ${safe}: ${errors.length} error(s) (compiler NOT executed)`,
      });
      return {
        ok: errors.length === 0,
        executionMode: "static-preflight-only" as const,
        compilerExecuted: false,
        diagnostics: diags.slice(0, 15),
        note: "Static preflight only — Blood compiler is NOT executed in Workers.",
      };
    }
    if (/\.py$/i.test(safe)) {
      record({
        tool: "bundle_check",
        ok: false,
        projectId: activeProjectId,
        files: [safe],
        executionMode: "unsupported",
        compilerExecuted: false,
        summary: `Python runtime is unavailable for ${safe}`,
      });
      return {
        ok: false,
        executionMode: "unsupported" as const,
        compilerExecuted: false,
        error: "Python runtime is unavailable in the free-tier Worker environment.",
      };
    }
    const bundled = bundleMultiFileModules(safe, files, { rejectCycles: false });
    record({
      tool: "bundle_check",
      ok: bundled.ok,
      projectId: activeProjectId,
      files: bundled.ok ? bundled.modules : [safe],
      executionMode: "static-preflight-only",
      compilerExecuted: false,
      summary: bundled.ok
        ? `Bundle check passed for ${safe} (${bundled.modules.length} module(s), ${bundled.totalBytes} bytes)`
        : `Bundle check failed for ${safe}: ${bundled.message}`,
    });
    if (!bundled.ok) {
      return {
        ok: false,
        executionMode: "static-preflight-only" as const,
        compilerExecuted: false,
        code: bundled.code,
        message: bundled.message,
        path: bundled.path ?? safe,
      };
    }
    return {
      ok: true,
      executionMode: "static-preflight-only" as const,
      compilerExecuted: false,
      entryPath: bundled.entryPath,
      modules: bundled.modules,
      hasCycle: bundled.hasCycle,
      totalBytes: bundled.totalBytes,
      warnings: bundled.warnings,
      transpiledModules: bundled.transpiledModules,
      note: "Static module bundle & TypeScript transpile check only — runtime code was NOT executed on the server.",
    };
  }

  async function runVerificationNotice(entryPath?: string) {
    const files = entryPath ? [safePath(entryPath)] : [];
    const target = files[0];
    if (target && /\.blood$/i.test(target)) {
      return bundleCheck(target);
    }
    if (target && /\.py$/i.test(target)) {
      record({
        tool: "run_tests",
        ok: false,
        projectId: activeProjectId,
        files,
        executionMode: "unsupported",
        compilerExecuted: false,
        summary: "Python execution is unsupported in the free-tier Worker environment.",
      });
      return {
        ok: false,
        executionMode: "unsupported" as const,
        compilerExecuted: false,
        note: "Python runtime is unavailable in Cloudflare Workers free tier. No execution occurred.",
      };
    }
    record({
      tool: target ? "run_file" : "run_tests",
      ok: false,
      projectId: activeProjectId,
      files,
      executionMode: "unsupported",
      compilerExecuted: false,
      summary: "Server-side execution is unavailable; client browser sandbox runs are NOT server-verified evidence.",
    });
    return {
      ok: false,
      executionMode: "unsupported" as const,
      compilerExecuted: false,
      trustedServerEvidence: false,
      note: "No trusted server executor is enabled on Cloudflare Workers free tier. Browser Web Worker sandbox runs remain clearly labeled as browser-sandbox and cannot unlock server-verified claims.",
    };
  }

  return {
    read,
    edit,
    patch,
    listFiles,
    searchFiles,
    rename,
    requestDelete,
    analyzeProject,
    bundleCheck,
    runVerificationNotice,
    setActiveProject(newProjectId: string) {
      if (newProjectId) {
        activeProjectId = newProjectId;
        options?.onProjectCreated?.(newProjectId);
      }
    },
    getActiveProjectId: () => activeProjectId,
  };
}

const textOut = (x: unknown) => ({
  output: [{ type: "text" as const, text: JSON.stringify(x) }],
});

export function installPiEditorTools(
  registry: { install(ext: { name: string; tools: Array<Record<string, unknown>> }): void },
  client: EditorClient,
  scope: Readonly<PiEditorScope>,
  options?: {
    onEvidence?: (entry: PiEditorToolEvidence) => void;
    onProjectCreated?: (projectId: string) => void;
  },
) {
  const tools = createPiEditorTools(client, scope, options);
  registry.install({
    name: "orivelo-editor-tools",
    tools: [
      {
        name: "list_files",
        description: "List all non-sensitive files and folders in the pinned project",
        parameters: obj({}),
        replay: "safe",
        execute: async () => textOut(await tools.listFiles()),
      },
      {
        name: "search_files",
        description: "Search project file contents (skips sensitive files)",
        parameters: obj({
          query: str(),
          caseSensitive: opt(str()),
          limit: opt(num()),
        }),
        replay: "safe",
        execute: async (args: { query: string; caseSensitive?: string; limit?: number }) =>
          textOut(
            await tools.searchFiles({
              query: args.query,
              caseSensitive: args.caseSensitive === "true",
              limit: args.limit,
            }),
          ),
      },
      {
        name: "read_file",
        description: "Read the latest content and revision of a file in the pinned project",
        parameters: obj({ path: str() }),
        replay: "safe",
        execute: async (args: { path: string }) => textOut(await tools.read(args.path)),
      },
      {
        name: "edit_file",
        description:
          "Atomically create (revision=0) or update a file with expected revision and stable operationId",
        parameters: obj({
          path: str(),
          content: str(),
          revision: num(),
          operationId: str(),
        }),
        replay: "safe",
        execute: async (args: {
          path: string;
          content: string;
          revision: number;
          operationId: string;
        }) => textOut(await tools.edit(args)),
      },
      {
        name: "patch_file",
        description:
          "Apply exact search/replace hunks atomically against an expected file revision with operationId",
        parameters: obj({
          path: str(),
          hunks: arr(obj({ search: str(), replace: str() })),
          revision: num(),
          operationId: str(),
        }),
        replay: "safe",
        execute: async (args: {
          path: string;
          hunks: Array<{ search: string; replace: string }>;
          revision: number;
          operationId: string;
        }) => textOut(await tools.patch(args)),
      },
      {
        name: "rename_file",
        description: "Atomically rename or move a file/folder with a stable operationId",
        parameters: obj({ oldPath: str(), newPath: str(), operationId: str() }),
        replay: "safe",
        execute: async (args: { oldPath: string; newPath: string; operationId: string }) =>
          textOut(await tools.rename(args)),
      },
      {
        name: "delete_file",
        description: "Request deletion of a file (always pauses for user approval in Diff Review)",
        parameters: obj({ path: str() }),
        replay: "safe",
        execute: async (args: { path: string }) => textOut(await tools.requestDelete(args.path)),
      },
      {
        name: "analyze_project",
        description:
          "Analyze project architecture, imports/exports, symbols, diagnostics, and dependency graph via CodeGraph",
        parameters: obj({ query: opt(str()) }),
        replay: "safe",
        execute: async (args: { query?: string }) => textOut(await tools.analyzeProject(args.query)),
      },
      {
        name: "bundle_check",
        description:
          "Run static multi-file module bundling & TypeScript transpile check (or Blood static preflight). Does NOT execute code.",
        parameters: obj({ entryPath: str() }),
        replay: "safe",
        execute: async (args: { entryPath: string }) => textOut(await tools.bundleCheck(args.entryPath)),
      },
      {
        name: "run_tests",
        description:
          "Reports honest execution capability. No server-side arbitrary code execution is enabled on Cloudflare free tier.",
        parameters: obj({ entryPath: opt(str()) }),
        replay: "safe",
        execute: async (args: { entryPath?: string }) =>
          textOut(await tools.runVerificationNotice(args.entryPath)),
      },
    ],
  });
  return tools;
}
