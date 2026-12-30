"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Menu, Plus, RefreshCw, WifiOff, X } from "lucide-react";
import {
  initialState,
  conversationView,
  type Conversation,
  type Mode,
  type View,
} from "@/lib/workspace";
import {
  formatEditorEventBlock,
  parseEditorCommand,
  type EditorToolCall,
} from "@/lib/editor/agent-tools";
import { createBrowserIsolatedExecutor } from "@/lib/editor/browser-test-runner";
import { executeProjectEntry } from "@/lib/editor/execution-adapter";
import { buildRegressionPlan, runRegressionPlan } from "@/lib/editor/regression-runner";
import type { EditorEvent } from "@/lib/editor/events";
import { isSensitiveFilePath } from "@/lib/editor/patch-engine";
import { isApprovalRequiredEvent } from "@/lib/editor/tool-loop";
import type {
  EditorChatContext,
  EditorFileEntry,
  EditorFileRef,
  EditorSelectionRef,
  EditorToolExecutionResult,
  MultiFileEditProposal,
} from "@/lib/editor/types";
import { NavRail } from "./nav-rail";
import { Sidebar, names } from "./sidebar";
import { useWorkspace } from "./use-workspace";
import { useConversations } from "./use-conversations";
import { clearAllConversationsLocal, onConversationDeletedLocal } from "@/lib/data-controls";
import { AgentWorkspace, AssistantWorkspace } from "./chat-workspace";
import { useWorkspaceLayout } from "./editor/use-workspace-layout";
import { useEditorStore } from "./editor/use-editor-store";
import type { CodeEditorHandle } from "./editor/code-editor";
import {
  PANEL_MAX_WIDTH,
  PANEL_MIN_WIDTH,
} from "@/lib/editor/workspace-state";

const Modules = dynamic(() => import("./modules").then((m) => m.Modules), {
  loading: () => (
    <div className="muted" style={{ padding: 24, fontSize: 13 }} role="status" aria-busy="true">
      Loading view…
    </div>
  ),
});

// Lazy-load the CodeMirror 6 editor panel only when opened.
const EditorPanel = dynamic(
  () => import("./editor/editor-panel").then((m) => m.EditorPanel),
  {
    ssr: false,
    loading: () => (
      <div
        className="ed-panel ed-placeholder muted"
        style={{ width: 480 }}
        role="status"
        aria-busy="true"
      >
        Loading Code Editor…
      </div>
    ),
  },
);

export function Workspace({
  userId,
  isAdmin,
  email = "",
  avatarUrl = null,
}: {
  userId: string;
  isAdmin: boolean;
  email?: string;
  avatarUrl?: string | null;
}) {
  const {
    ready,
    imported,
    importLegacy,
    retry,
    syncState,
    syncError,
    state,
    view,
    setView,
    current,
    setCurrentId,
    lastChatFor,
    mode,
    warning,
    update,
  } = useWorkspace(userId);
  const [mobile, setMobile] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const editorHandleRef = useRef<CodeEditorHandle | null>(null);
  const isCoding = view === "editor";
  const isChat = view === "assistant" || view === "agent" || isCoding;
  const [codingPane, setCodingPane] = useState<"chat" | "editor">("editor");

  const {
    layout,
    dispatch: dispatchLayout,
    layoutMode,
    effectivePanelWidth,
    isResizing,
    startResize,
    onResizeMove,
    endResize,
    onResizeKeyDown,
    saveScroll,
    isMobileEditor,
  } = useWorkspaceLayout(userId);

  const [editorSelection, setEditorSelection] = useState<EditorSelectionRef | null>(null);
  const [attachedSelection, setAttachedSelection] = useState<EditorSelectionRef | null>(null);
  const [attachedFileRefs, setAttachedFileRefs] = useState<EditorFileRef[]>([]);
  const [projectHubOpen, setProjectHubOpen] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<MultiFileEditProposal | null>(null);
  const applyAbortRef = useRef<AbortController | null>(null);
  const recoveredProjectsRef = useRef<Set<string>>(new Set());
  const liveProjectIdRef = useRef<string | null>(layout.activeProjectId);
  useEffect(() => {
    liveProjectIdRef.current = layout.activeProjectId;
  }, [layout.activeProjectId]);

  const closeMenu = useCallback(() => {
    setMobile(false);
    requestAnimationFrame(() => {
      if (menuButton.current?.getClientRects().length) menuButton.current.focus();
    });
  }, []);

  const flashRef = useRef<(text: string) => void>(() => {});
  const editor = useEditorStore(
    userId,
    layout.activeProjectId,
    (msg) => flashRef.current(msg),
    {
      enabled: isCoding || Boolean(layout.activeProjectId),
      onProjectIdReplaced: (oldId, newId) =>
        dispatchLayout({ type: "REPLACE_PROJECT_ID", oldId, newId }),
    },
  );
  const recoverInterruptedTasksForProject = editor.recoverInterruptedTasksForProject;

  // Automatically sweep and recover interrupted durable tasks once per opened project.
  useEffect(() => {
    const pid = layout.activeProjectId;
    if (!pid || recoveredProjectsRef.current.has(pid)) return;
    recoveredProjectsRef.current.add(pid);
    void recoverInterruptedTasksForProject(pid);
  }, [layout.activeProjectId, recoverInterruptedTasksForProject]);

  const activeProject = useMemo(
    () => editor.projects.find((p) => p.id === layout.activeProjectId) ?? null,
    [editor.projects, layout.activeProjectId],
  );

  const getEditorContext = useCallback(
    (promptText?: string, pinnedProjectId?: string | null): EditorChatContext | undefined => {
      const pid =
        pinnedProjectId !== undefined
          ? pinnedProjectId
          : (liveProjectIdRef.current ?? layout.activeProjectId);
      const proj = pid ? editor.getProjectById(pid) ?? activeProject : null;
      if (!isCoding && !proj && !attachedSelection && attachedFileRefs.length === 0) {
        return undefined;
      }
      const intel =
        proj && promptText
          ? editor.retrieveProjectIntelligence(
              proj.id,
              promptText,
              layout.activeFilePath,
            )
          : null;
      return {
        codingWorkspace: isCoding,
        projectId: proj?.id,
        projectName: proj?.name,
        activeFilePath: layout.activeFilePath ?? undefined,
        openFilePaths: layout.openFilePaths.slice(0, 10),
        selection: attachedSelection ?? undefined,
        fileRefs: attachedFileRefs.length > 0 ? attachedFileRefs : undefined,
        ...(intel
          ? {
              projectSummary: intel.architectureSummary.slice(0, 2400),
              diagnostics: intel.diagnostics.slice(0, 8).map((d) => d.message.slice(0, 200)),
              relevantFiles: intel.relevantFiles.slice(0, 4).map((rf) => ({
                filePath: rf.path,
                language: rf.language,
                role: rf.role,
                reason: rf.reason,
                exports: rf.exports,
                imports: rf.imports,
                importedBy: rf.importedBy,
                snippet: rf.snippet,
              })),
            }
          : {}),
      };
    },
    [
      isCoding,
      activeProject,
      editor,
      layout.activeProjectId,
      layout.activeFilePath,
      layout.openFilePaths,
      attachedSelection,
      attachedFileRefs,
    ],
  );

  const runEditorTool = useCallback(
    async (
      call: EditorToolCall,
      session?: {
        projectId: string | null;
        createdProjectId?: string | null;
        idempotencyKey?: string;
      },
    ): Promise<{
      ok: boolean;
      markdown: string;
      result: EditorToolExecutionResult;
    }> => {
      const resolvePid = (explicit?: string) => {
        const pinned = session ? session.projectId : liveProjectIdRef.current;
        if (explicit) {
          if (pinned && explicit !== pinned) return null;
          return editor.getProjectById(explicit) ? explicit : null;
        }
        return pinned && editor.getProjectById(pinned) ? pinned : null;
      };
      const callId = `${call.tool}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const makeResult = (
        ok: boolean,
        summary: string,
        extra?: Partial<EditorToolExecutionResult>,
      ): EditorToolExecutionResult => ({
        id: callId,
        tool: call.tool,
        ok,
        summary,
        ...extra,
      });
      const recordExecutionEvidence = async (params: {
        projectId: string;
        tool: "run_file" | "run_tests";
        entryPath?: string;
        executionMode: "executed" | "static-preflight-only" | "unsupported";
        compilerExecuted: boolean;
        ok: boolean;
        exitCode?: number;
        passed: number;
        failed: number;
        error?: string;
      }): Promise<{ evidenceId?: string; fileRevisions?: Record<string, number> }> => {
        const proj = editor.getProjectById(params.projectId);
        if (!proj || proj.localOnly) return {};
        try {
          const evRes = await fetch("/api/editor/tasks", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-forge-user": userId,
            },
            body: JSON.stringify({
              action: "record_evidence",
              projectId: params.projectId,
              tool: params.tool,
              entryPath: params.entryPath,
              executionMode: params.executionMode,
              compilerExecuted: params.compilerExecuted,
              ok: params.ok,
              exitCode: params.exitCode,
              passed: params.passed,
              failed: params.failed,
              error: params.error?.slice(0, 480),
            }),
          });
          if (!evRes.ok) return {};
          const evData = (await evRes.json()) as {
            available?: boolean;
            evidenceId?: string | null;
            fileRevisions?: Record<string, number>;
          };
          return {
            ...(evData.available && evData.evidenceId ? { evidenceId: evData.evidenceId } : {}),
            ...(evData.fileRevisions ? { fileRevisions: evData.fileRevisions } : {}),
          };
        } catch {
          return {};
        }
      };

      switch (call.tool) {
        case "create_project": {
          if (session?.createdProjectId) {
            const msg = `A project was already created in this turn (${session.createdProjectId}). Reusing existing project instead of creating a duplicate.`;
            return {
              ok: false,
              result: makeResult(false, msg, {
                projectId: session.createdProjectId,
                error: "duplicate_project_blocked",
              }),
              markdown: msg,
            };
          }
          const tpl = call.template ?? "typescript";
          const created = await editor.createProject(
            call.name,
            tpl,
            call.description ?? "",
            session?.idempotencyKey,
          );
          if (!created?.project?.id) {
            const summary = "Project creation could not be verified.";
            return {
              ok: false,
              result: makeResult(false, summary, { error: summary }),
              markdown: `Could not create project **${call.name}**. Please check your storage quota or try again.\n\n${formatEditorEventBlock(
                {
                  type: "create_project",
                  name: call.name,
                  template: tpl,
                  status: "failed",
                  summary,
                },
              )}`,
            };
          }
          liveProjectIdRef.current = created.project.id;
          if (session) {
            session.projectId = created.project.id;
            session.createdProjectId = created.project.id;
          }
          setAttachedFileRefs([]);
          setAttachedSelection(null);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_PROJECT", projectId: created.project.id });
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          if (created.initialFile) {
            dispatchLayout({
              type: "OPEN_FILE",
              path: created.initialFile,
              openPanel: true,
            });
          } else {
            dispatchLayout({ type: "SET_TAB", tab: "editor" });
          }
          const storageLabel = created.project.localOnly
            ? "local browser storage"
            : "cloud storage";
          const syncMode = created.project.localOnly ? "local" : "cloud";
          const openedNote = created.initialFile
            ? ` Opened \`${created.initialFile}\` in the editor.`
            : " Opened the project in the editor.";
          const summary = `Saved to ${storageLabel}${created.initialFile ? ` · ${created.initialFile}` : ""}`;
          const projFiles = editor.getProjectFilesSnapshot(created.project.id);
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: created.project.id,
              projectName: created.project.name,
              syncMode,
              files: projFiles.slice(0, 80).map((f) => ({
                path: f.path,
                kind: f.kind,
                language: f.language,
                revision: f.revision,
                ...(f.dirty ? { dirty: true } : {}),
              })),
            }),
            markdown: `Created project **${created.project.name}** in ${storageLabel} (${tpl} template).${openedNote}\n\n${formatEditorEventBlock(
              {
                type: "create_project",
                projectId: created.project.id,
                name: created.project.name,
                template: tpl,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "open_project": {
          const target = call.projectId
            ? editor.getProjectById(call.projectId)
            : call.name
              ? editor.findProjectByName(call.name)
              : null;
          if (!target) {
            const label = call.name ?? call.projectId ?? "requested project";
            return {
              ok: false,
              result: makeResult(false, "Project not found.", { error: `Project "${label}" not found.` }),
              markdown: `Project **${label}** was not found. Use the Projects hub or ask to create it.\n\n${formatEditorEventBlock(
                {
                  type: "open_project",
                  name: label,
                  status: "failed",
                  summary: "Project not found.",
                },
              )}`,
            };
          }
          liveProjectIdRef.current = target.id;
          if (session) session.projectId = target.id;
          setAttachedFileRefs([]);
          setAttachedSelection(null);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_PROJECT", projectId: target.id });
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          const summary = target.localOnly ? "Local project" : "Cloud synced project";
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: target.id,
              projectName: target.name,
              syncMode: target.localOnly ? "local" : "cloud",
            }),
            markdown: `Opened project **${target.name}** in the editor.\n\n${formatEditorEventBlock(
              {
                type: "open_project",
                projectId: target.id,
                name: target.name,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "list_files": {
          const pid = resolvePid(call.projectId);
          const proj = pid ? editor.getProjectById(pid) : null;
          if (!proj) {
            const msg = "No accessible project is currently open. Create or open a project first.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const entries = editor.getProjectFilesSnapshot(proj.id);
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          const list =
            entries.length === 0
              ? "_No files in this project yet._"
              : entries
                  .map((e) => `- \`${e.path}\`${e.kind === "folder" ? " (folder)" : ""}${e.dirty ? " *(unsaved)*" : ""}`)
                  .join("\n");
          const summary = `${entries.length} item${entries.length === 1 ? "" : "s"} in ${proj.name}`;
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: proj.id,
              projectName: proj.name,
              files: entries.slice(0, 80).map((e) => ({
                path: e.path,
                kind: e.kind,
                language: e.language,
                revision: e.revision,
                ...(e.dirty ? { dirty: true } : {}),
              })),
            }),
            markdown: `Files in **${proj.name}** (${entries.length}):\n\n${list}\n\n${formatEditorEventBlock(
              {
                type: "list_files",
                projectId: proj.id,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "search_files": {
          const pid = resolvePid(call.projectId);
          const proj = pid ? editor.getProjectById(pid) : null;
          if (!proj) {
            const msg = "No accessible project is currently open. Create or open a project first.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const matches = await editor.searchProjectFiles(proj.id, call.query, {
            caseSensitive: call.caseSensitive,
            limit: call.limit ?? 25,
          });
          const summary = `${matches.length} match${matches.length === 1 ? "" : "es"} for "${call.query}"`;
          const mdList = matches.length
            ? matches
                .slice(0, 15)
                .map((m) => `- \`${m.path}:${m.line}\` — \`${m.preview.slice(0, 100)}\``)
                .join("\n")
            : "_No matching lines found._";
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: proj.id,
              matches,
            }),
            markdown: `Search results for **${call.query}** (${matches.length}):\n\n${mdList}\n\n${formatEditorEventBlock(
              {
                type: "search_files",
                projectId: proj.id,
                query: call.query,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "create_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open. Create or open a project before creating files.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          if (isSensitiveFilePath(call.path)) {
            const prepared = await editor.prepareProposal(pid, {
              summary: `Create sensitive file ${call.path}`,
              changes: [{ path: call.path, operation: "create", proposedContent: call.content ?? "" }],
            });
            setPendingProposal(prepared);
            setProjectHubOpen(false);
            dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
            const msg = `Sensitive file \`${call.path}\` requires your review before creation.`;
            return {
              ok: false,
              result: makeResult(false, msg, { path: call.path, requiresApproval: true }),
              markdown: `${msg}\n\n${formatEditorEventBlock({
                type: "propose_edits",
                proposalId: prepared.id,
                projectId: pid,
                summary: prepared.summary,
                changes: [{ path: call.path, operation: "create" }],
                status: "suggested",
              })}`,
            };
          }
          const createdRes = await editor.createEntryVerified(
            pid,
            call.path,
            call.kind ?? "file",
            call.content ?? "",
          );
          if (!createdRes.ok || !createdRes.entry) {
            const errMsg = createdRes.error ?? "File creation could not be verified.";
            return {
              ok: false,
              result: makeResult(false, errMsg, { path: call.path, error: errMsg }),
              markdown: `Could not save \`${call.path}\`: ${errMsg}\n\n${formatEditorEventBlock(
                {
                  type: "create_file",
                  path: call.path,
                  status: "failed",
                  summary: errMsg,
                },
              )}`,
            };
          }
          const created = createdRes.entry;
          setProjectHubOpen(false);
          if (created.kind === "file") {
            dispatchLayout({ type: "OPEN_FILE", path: created.path, openPanel: true });
          } else {
            dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
            dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          }
          const syncMode = createdRes.mode ?? (created.syncStatus === "synced" ? "cloud" : "local");
          const summary = syncMode === "cloud" ? `Saved to cloud (r${created.revision})` : `Saved locally (r${created.revision})`;
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: created.projectId,
              path: created.path,
              revision: created.revision,
              syncMode,
            }),
            markdown: `Created ${created.kind} \`${created.path}\` (${summary}) and opened it in the editor.\n\n${formatEditorEventBlock(
              {
                type: "create_file",
                projectId: created.projectId,
                path: created.path,
                kind: created.kind,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "read_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open. Create or open a project first.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          if (isSensitiveFilePath(call.path)) {
            const msg = `Reading sensitive file "${call.path}" automatically is blocked for security.`;
            return {
              ok: false,
              result: makeResult(false, msg, { path: call.path, requiresApproval: true, error: msg }),
              markdown: msg,
            };
          }
          const loaded = await editor.ensureFileLoaded(pid, call.path);
          if (!loaded || loaded.kind === "folder") {
            const msg = `File "${call.path}" was not found in the active project.`;
            return { ok: false, result: makeResult(false, msg, { path: call.path, error: msg }), markdown: msg };
          }
          setProjectHubOpen(false);
          dispatchLayout({ type: "OPEN_FILE", path: loaded.path, openPanel: true });
          const preview = loaded.content.slice(0, 6000);
          const truncated = loaded.content.length > 6000 ? "\n…(truncated)" : "";
          const summary = `Read r${loaded.revision}${loaded.dirty ? " (includes unsaved edits)" : ""}`;
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: loaded.projectId,
              path: loaded.path,
              revision: loaded.revision,
              content: loaded.content.slice(0, 8000),
              truncated: loaded.content.length > 8000,
            }),
            markdown: `Opened \`${loaded.path}\` (r${loaded.revision}, ${loaded.byteSize} bytes${loaded.dirty ? ", unsaved local edits" : ""}):\n\n\`\`\`${loaded.language}\n${preview}${truncated}\n\`\`\`\n\n${formatEditorEventBlock(
              {
                type: "open_file",
                projectId: loaded.projectId,
                path: loaded.path,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "edit_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open. Create or open a project first.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const existing = await editor.ensureFileLoaded(pid, call.path);
          if (!existing || existing.kind === "folder") {
            const createdRes = await editor.createEntryVerified(
              pid,
              call.path,
              "file",
              call.content,
            );
            if (!createdRes.ok || !createdRes.entry) {
              const errMsg = createdRes.error ?? `Could not create "${call.path}".`;
              return {
                ok: false,
                result: makeResult(false, errMsg, { path: call.path, error: errMsg }),
                markdown: `Could not update or create \`${call.path}\`: ${errMsg}`,
              };
            }
            const created = createdRes.entry;
            setProjectHubOpen(false);
            dispatchLayout({ type: "OPEN_FILE", path: created.path, openPanel: true });
            const summary = `Created r${created.revision} (${createdRes.mode ?? "local"})`;
            return {
              ok: true,
              result: makeResult(true, summary, {
                projectId: created.projectId,
                path: created.path,
                revision: created.revision,
                syncMode: createdRes.mode,
              }),
              markdown: `Created and saved \`${created.path}\`.\n\n${formatEditorEventBlock({
                type: "edit_file",
                projectId: created.projectId,
                path: created.path,
                status: "verified",
                summary,
              })}`,
            };
          }
          // Protect unsaved user edits, conflicts, and sensitive files via Diff Review
          if (existing.dirty || existing.syncStatus === "conflict" || isSensitiveFilePath(call.path)) {
            const prepared = await editor.prepareProposal(pid, {
              summary: `Update ${call.path}`,
              changes: [
                {
                  path: call.path,
                  operation: "modify",
                  proposedContent: call.content,
                  expectedRevision: existing.revision,
                },
              ],
            });
            setPendingProposal(prepared);
            setProjectHubOpen(false);
            dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
            const reason = existing.dirty
              ? "unsaved local edits detected"
              : existing.syncStatus === "conflict"
                ? "revision conflict detected"
                : "sensitive file protection";
            const msg = `Review update to \`${call.path}\` in Diff Review (${reason}).`;
            return {
              ok: false,
              result: makeResult(false, msg, { path: call.path, requiresApproval: true }),
              markdown: `${msg}\n\n${formatEditorEventBlock({
                type: "propose_edits",
                proposalId: prepared.id,
                projectId: pid,
                summary: prepared.summary,
                changes: [{ path: call.path, operation: "modify" }],
                status: "suggested",
              })}`,
            };
          }
          await editor.saveCheckpoint(pid, `Before editing ${call.path}`, [
            {
              path: existing.path,
              existed: true,
              kind: existing.kind,
              language: existing.language,
              content: existing.content,
              revision: existing.revision,
            },
          ]);
          editor.updateFileContent(pid, call.path, call.content);
          const saved = await editor.persistFileNow(pid, call.path);
          if (!saved.ok) {
            const errMsg = saved.error ?? "unknown error";
            const isConflict = /conflict|modified elsewhere/i.test(errMsg);
            return {
              ok: false,
              result: makeResult(false, errMsg, {
                path: call.path,
                error: errMsg,
                ...(isConflict ? { requiresApproval: true } : {}),
              }),
              markdown: `Updated \`${call.path}\` locally, but could not verify save: ${errMsg}.\n\n${formatEditorEventBlock(
                {
                  type: "edit_file",
                  projectId: pid,
                  path: call.path,
                  status: "failed",
                  summary: errMsg,
                },
              )}`,
            };
          }
          setProjectHubOpen(false);
          dispatchLayout({ type: "OPEN_FILE", path: call.path, openPanel: true });
          const nextRev = saved.file?.revision ?? existing.revision;
          const summary = `Saved to ${saved.mode ?? "local"} storage (r${nextRev})`;
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: pid,
              path: call.path,
              revision: nextRev,
              syncMode: saved.mode,
            }),
            markdown: `Updated and saved \`${call.path}\` (${saved.mode === "cloud" ? "cloud" : "local"} r${nextRev}).\n\n${formatEditorEventBlock(
              {
                type: "edit_file",
                projectId: pid,
                path: call.path,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "rename_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          if (isSensitiveFilePath(call.oldPath) || isSensitiveFilePath(call.newPath)) {
            const msg = `Renaming sensitive path "${call.oldPath}" → "${call.newPath}" requires approval.`;
            return {
              ok: false,
              result: makeResult(false, msg, { path: call.oldPath, requiresApproval: true, error: msg }),
              markdown: msg,
            };
          }
          const moved = await editor.renamePath(pid, call.oldPath, call.newPath);
          if (!moved) {
            const msg = `Could not rename "${call.oldPath}" to "${call.newPath}".`;
            return {
              ok: false,
              result: makeResult(false, msg, { path: call.oldPath, error: msg }),
              markdown: msg,
            };
          }
          dispatchLayout({ type: "RENAME_PATH", oldPath: call.oldPath, newPath: moved });
          const projMeta = editor.getProjectById(pid);
          const syncMode = projMeta?.localOnly ? "local" : "cloud";
          const summary = "Renamed and updated open tabs";
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: pid,
              path: moved,
              syncMode,
            }),
            markdown: `Renamed \`${call.oldPath}\` → \`${moved}\`.\n\n${formatEditorEventBlock(
              {
                type: "rename_file",
                projectId: pid,
                oldPath: call.oldPath,
                newPath: moved,
                status: "verified",
                summary,
              },
            )}`,
          };
        }
        case "delete_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const prepared = await editor.prepareProposal(pid, {
            summary: `Delete ${call.path}`,
            changes: [{ path: call.path, operation: "delete" }],
          });
          setPendingProposal(prepared);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          if (isMobileEditor) setCodingPane("editor");
          const msg = `Prepared deletion proposal for \`${call.path}\`. Review and confirm in the Diff Review panel.`;
          return {
            ok: true,
            result: makeResult(true, "Waiting for user approval in Diff Review.", {
              projectId: pid,
              path: call.path,
              requiresApproval: true,
            }),
            markdown: `${msg}\n\n${formatEditorEventBlock(
              {
                type: "propose_edits",
                proposalId: prepared.id,
                projectId: pid,
                summary: prepared.summary,
                changes: [{ path: call.path, operation: "delete" }],
                status: "suggested",
              },
            )}`,
          };
        }
        case "save_file": {
          const pid = resolvePid(call.projectId);
          if (!pid) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          if (call.path) {
            const res = await editor.persistFileNow(pid, call.path);
            if (!res.ok) {
              const errMsg = res.error ?? "unknown error";
              return {
                ok: false,
                result: makeResult(false, errMsg, { path: call.path, error: errMsg }),
                markdown: `Could not save \`${call.path}\`: ${errMsg}.`,
              };
            }
            const summary = `Saved r${res.file?.revision ?? 1}`;
            return {
              ok: true,
              result: makeResult(true, summary, {
                projectId: pid,
                path: call.path,
                revision: res.file?.revision ?? 1,
                syncMode: res.mode,
              }),
              markdown: `Saved \`${call.path}\` to ${res.mode === "cloud" ? "cloud" : "local"} storage.\n\n${formatEditorEventBlock(
                {
                  type: "save_file",
                  projectId: pid,
                  path: call.path,
                  status: "verified",
                  summary,
                },
              )}`,
            };
          }
          const flush = await editor.flushAllDirty();
          if (!flush.ok) {
            const msg = `Some files failed to save: ${flush.errors.join("; ")}`;
            return {
              ok: false,
              result: makeResult(false, msg, { error: msg }),
              markdown: `Some files failed to save:\n${flush.errors.map((e) => `- ${e}`).join("\n")}`,
            };
          }
          const summary = `Saved ${flush.savedPaths.length} file(s)`;
          return {
            ok: true,
            result: makeResult(true, summary, {
              projectId: pid,
              paths: flush.savedPaths,
            }),
            markdown:
              flush.savedPaths.length === 0
                ? "All files are already saved."
                : `Saved ${flush.savedPaths.length} file${flush.savedPaths.length === 1 ? "" : "s"}: ${flush.savedPaths.map((p) => `\`${p}\``).join(", ")}.\n\n${formatEditorEventBlock(
                    {
                      type: "save_file",
                      projectId: pid,
                      status: "verified",
                      summary,
                    },
                  )}`,
          };
        }
        case "run_file": {
          const projectId = resolvePid(call.projectId);
          if (!projectId) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const projectFiles = editor.getProjectFilesSnapshot(projectId).filter(
            (f) => f.kind === "file",
          );
          const loadedFiles: EditorFileEntry[] = [];
          for (const f of projectFiles.slice(0, 64)) {
            const loaded = f.loaded === true || f.dirty ? f : await editor.ensureFileLoaded(projectId, f.path);
            if (loaded) loadedFiles.push(loaded);
          }
          const res = await executeProjectEntry({
            projectId,
            entryPath: call.path,
            files: loadedFiles,
            executeJs: createBrowserIsolatedExecutor(),
          });
          const modeLabel =
            res.executionMode === "executed"
              ? `Executed (${res.runtime}, ${res.durationMs} ms, exit ${res.exitCode})`
              : res.executionMode === "static-preflight-only"
                ? "Static preflight only (compiler NOT executed)"
                : "Unsupported runtime (no code executed)";
          const parts = [`**${modeLabel}** for \`${call.path}\``];
          if (res.stdout.length > 0) {
            parts.push(`\n\nStdout:\n\`\`\`text\n${res.stdout.join("\n")}\n\`\`\``);
          }
          if (res.stderr.length > 0) {
            parts.push(`\n\nStderr:\n\`\`\`text\n${res.stderr.join("\n")}\n\`\`\``);
          }
          if (res.warnings.length > 0) {
            parts.push(`\n\nNotes:\n${res.warnings.map((w) => `- ${w}`).join("\n")}`);
          }
          parts.push(
            `\n\n${formatEditorEventBlock({
              type: "run_file",
              projectId,
              path: call.path,
              status: res.ok && res.executionMode === "executed" ? "verified" : res.ok ? "suggested" : "failed",
              summary: modeLabel,
            })}`,
          );
          const evBinding = await recordExecutionEvidence({
            projectId,
            tool: "run_file",
            entryPath: call.path,
            executionMode: res.executionMode,
            compilerExecuted: res.compilerExecuted,
            ok: res.ok,
            exitCode: res.exitCode,
            passed: res.ok && res.executionMode === "executed" ? 1 : 0,
            failed: !res.ok && res.executionMode === "executed" ? 1 : 0,
            error: res.stderr.length > 0 ? res.stderr.join("\n") : undefined,
          });
          return {
            ok: res.ok,
            result: makeResult(res.ok, modeLabel, {
              projectId,
              path: call.path,
              executionMode: res.executionMode,
              compilerExecuted: res.compilerExecuted,
              ...evBinding,
              ...(res.stderr.length > 0 ? { error: res.stderr.join("\n").slice(0, 350) } : {}),
            }),
            markdown: parts.join(""),
          };
        }
        case "run_tests": {
          const projectId = resolvePid(call.projectId);
          if (!projectId) {
            const msg = call.projectId
              ? "Cross-project operation blocked or project not found."
              : "No project is currently open.";
            return { ok: false, result: makeResult(false, msg, { error: msg }), markdown: msg };
          }
          const projectFiles = editor.getProjectFilesSnapshot(projectId).filter(
            (f) => f.kind === "file",
          );
          const loadedFiles: EditorFileEntry[] = [];
          for (const f of projectFiles.slice(0, 64)) {
            const loaded = f.loaded === true || f.dirty ? f : await editor.ensureFileLoaded(projectId, f.path);
            if (loaded) loadedFiles.push(loaded);
          }
          const plan = buildRegressionPlan(
            projectId,
            loadedFiles.map((f) => f.path),
            loadedFiles,
          );
          if (plan.jsTestPaths.length === 0 && plan.bloodTestPaths.length === 0) {
            const msg = "No test files (`*.test.js`, `*.test.ts`, `*.spec.js`, `*.spec.ts`, or `*.blood` with `test` blocks) were found in this project.";
            return {
              ok: false,
              result: makeResult(false, msg, { projectId, error: msg }),
              markdown: msg,
            };
          }
          const report = await runRegressionPlan(plan, loadedFiles, {
            executeJs: createBrowserIsolatedExecutor(),
            timeoutMs: 4_000,
          });
          const jsRes = report.results.filter((r) => r.kind === "js");
          const bloodRes = report.results.filter((r) => r.kind === "blood-static");
          const summaryLines = [
            `Executed JS/TS tests: **${jsRes.filter((r) => r.passed).length} passed, ${jsRes.filter((r) => !r.passed).length} failed**.`,
          ];
          if (bloodRes.length > 0) {
            summaryLines.push(
              `Static Blood checks (compiler NOT executed): **${bloodRes.filter((r) => r.passed).length} clean, ${bloodRes.filter((r) => !r.passed).length} issue(s)**.`,
            );
          }
          const details = report.results
            .filter((r) => !r.passed)
            .map((r) => `- \`${r.path}\` (${r.kind}): ${r.error ?? "failed"}`);
          const jsPass = jsRes.filter((r) => r.passed).length;
          const jsFail = jsRes.length - jsPass;
          const summary =
            jsRes.length > 0
              ? `${jsPass} passed, ${jsFail} failed`
              : `${bloodRes.filter((r) => r.passed).length} static clean, ${bloodRes.filter((r) => !r.passed).length} issue(s) (compiler not executed)`;
          const execMode: EditorToolExecutionResult["executionMode"] =
            jsRes.length > 0 ? "executed" : "static-preflight-only";
          const evBinding = await recordExecutionEvidence({
            projectId,
            tool: "run_tests",
            executionMode: execMode,
            compilerExecuted: jsRes.length > 0,
            ok: report.ok,
            exitCode: report.ok ? 0 : 1,
            passed: jsPass,
            failed: jsFail,
            error: report.totalFailed > 0 ? details.join("; ") : undefined,
          });
          return {
            ok: report.ok,
            result: makeResult(report.ok, summary, {
              projectId,
              executionMode: execMode,
              compilerExecuted: jsRes.length > 0,
              testsPassed: jsPass,
              testsFailed: jsFail,
              ...evBinding,
              ...(report.totalFailed > 0
                ? { error: details.join("; ").slice(0, 350) }
                : {}),
            }),
            markdown: `${summaryLines.join("\n")}${details.length > 0 ? `\n\n${details.join("\n")}` : ""}\n\n${formatEditorEventBlock({
              type: "run_tests",
              projectId,
              status: report.ok && jsRes.length > 0 ? "verified" : report.ok ? "suggested" : "failed",
              summary,
            })}`,
          };
        }
      }
    },
    [editor, dispatchLayout, isMobileEditor, userId],
  );

  const executeEditorToolEvent = useCallback(
    async (
      event: EditorEvent,
      session?: {
        projectId: string | null;
        createdProjectId?: string | null;
        idempotencyKey?: string;
      },
    ): Promise<{
      ok: boolean;
      result: EditorToolExecutionResult;
      cardMarkdown: string;
    }> => {
      const currentPid = session ? session.projectId : liveProjectIdRef.current;
      const makeErr = (tool: string, error: string, requiresApproval = false) => ({
        ok: false,
        result: {
          id: `${tool}-${Date.now().toString(36)}`,
          tool,
          ok: false,
          summary: error,
          ...(requiresApproval ? { requiresApproval: true } : {}),
          error,
        } satisfies EditorToolExecutionResult,
        cardMarkdown: formatEditorEventBlock({
          ...event,
          status: requiresApproval ? "suggested" : "failed",
          summary: error.slice(0, 220),
        }),
      });

      if (event.type === "propose_edits") {
        const pid = event.projectId ?? currentPid;
        if (!pid || !editor.getProjectById(pid)) {
          return makeErr("propose_edits", "No accessible project is open. Create or open a project first.");
        }
        if (event.projectId && currentPid && event.projectId !== currentPid) {
          return makeErr("propose_edits", "Cross-project modification blocked.");
        }
        const prepared = await editor.prepareProposal(pid, {
          proposalId: event.proposalId,
          proposalProjectId: event.projectId,
          summary: event.summary ?? "Multi-file edits",
          changes: event.changes.map((c) => ({
            path: c.path,
            operation: c.operation,
            targetPath: c.targetPath,
            hunks: c.hunks,
            proposedContent: c.proposedContent ?? c.content,
            expectedRevision: c.expectedRevision,
            reason: c.reason,
          })),
        });
        const needsApproval =
          isApprovalRequiredEvent(event) ||
          (prepared.conflicts ?? []).some(
            (c) => c.kind === "unsaved_local_changes" || c.kind === "revision_mismatch" || c.kind === "sensitive_file",
          );
        const hasHardErrors =
          (prepared.conflicts?.length ?? 0) > 0 ||
          (prepared.prepared ?? []).some((p) => Boolean(p.error)) ||
          (prepared.prepared?.length ?? 0) === 0;

        if (needsApproval) {
          setPendingProposal(prepared);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          const summary = prepared.summary || "Review changes in Diff Review panel";
          return {
            ok: true,
            result: {
              id: prepared.id,
              tool: "propose_edits",
              ok: true,
              summary,
              projectId: pid,
              requiresApproval: true,
              paths: event.changes.map((c) => c.path),
            },
            cardMarkdown: formatEditorEventBlock({
              type: "propose_edits",
              proposalId: prepared.id,
              projectId: pid,
              summary,
              changes: event.changes,
              status: "suggested",
            }),
          };
        }

        if (hasHardErrors) {
          const reason = (prepared.conflicts ?? []).map((c) => c.message).join("; ") ||
            (prepared.prepared ?? []).find((p) => p.error)?.error ||
            "Patch validation failed.";
          return {
            ok: false,
            result: {
              id: prepared.id,
              tool: "propose_edits",
              ok: false,
              summary: reason.slice(0, 400),
              projectId: pid,
              error: reason.slice(0, 400),
            },
            cardMarkdown: formatEditorEventBlock({
              type: "propose_edits",
              proposalId: prepared.id,
              projectId: pid,
              summary: reason.slice(0, 220),
              changes: event.changes,
              status: "failed",
            }),
          };
        }

        // Safe conflict-free non-destructive multi-file edits: apply atomically with checkpoint!
        const applied = await editor.applyMultiFileProposal(pid, prepared);
        if (!applied.ok) {
          const errMsg = applied.error ?? "Failed to apply multi-file changes.";
          return {
            ok: false,
            result: {
              id: prepared.id,
              tool: "propose_edits",
              ok: false,
              summary: errMsg.slice(0, 400),
              projectId: pid,
              error: errMsg.slice(0, 400),
            },
            cardMarkdown: formatEditorEventBlock({
              type: "propose_edits",
              proposalId: prepared.id,
              projectId: pid,
              summary: errMsg.slice(0, 220),
              changes: event.changes,
              status: "failed",
            }),
          };
        }

        for (const rm of applied.renamedPaths) {
          dispatchLayout({ type: "RENAME_PATH", oldPath: rm.oldPath, newPath: rm.newPath });
        }
        for (const del of applied.deletedPaths) {
          dispatchLayout({ type: "DELETE_PATH", path: del });
        }
        const firstOpen = applied.appliedPaths[0] ?? applied.renamedPaths[0]?.newPath ?? null;
        if (firstOpen) {
          setProjectHubOpen(false);
          dispatchLayout({ type: "OPEN_FILE", path: firstOpen, openPanel: true });
        }
        const allPaths = [...applied.appliedPaths, ...applied.renamedPaths.map((r) => r.newPath)];
        const projMeta = editor.getProjectById(pid);
        const syncMode = projMeta?.localOnly ? "local" : "cloud";
        const summary = `Applied ${allPaths.length} file change${allPaths.length === 1 ? "" : "s"} (checkpoint saved)`;
        return {
          ok: true,
          result: {
            id: prepared.id,
            tool: "propose_edits",
            ok: true,
            summary,
            projectId: pid,
            paths: allPaths,
            syncMode,
            checkpointId: applied.checkpointId,
            ...(applied.testsExecuted
              ? {
                  executionMode: "executed" as const,
                  compilerExecuted: true,
                  testsPassed: applied.testsPassed ?? 0,
                  testsFailed: applied.testsFailed ?? 0,
                }
              : {}),
          },
          cardMarkdown: formatEditorEventBlock({
            type: "propose_edits",
            proposalId: prepared.id,
            projectId: pid,
            ...(applied.checkpointId ? { checkpointId: applied.checkpointId } : {}),
            summary,
            changes: event.changes,
            status: "verified",
          }),
        };
      }

      if (event.type === "open_file") {
        const pid = event.projectId ?? currentPid;
        if (!pid || !editor.getProjectById(pid)) return makeErr("open_file", "No accessible project is currently open.");
        if (event.projectId && currentPid && event.projectId !== currentPid) {
          return makeErr("open_file", "Cross-project access blocked.");
        }
        if (isSensitiveFilePath(event.path)) {
          return makeErr("open_file", `Opening sensitive file "${event.path}" automatically is blocked.`, true);
        }
        const loaded = await editor.ensureFileLoaded(pid, event.path);
        if (!loaded || loaded.kind === "folder") {
          return makeErr("open_file", `File "${event.path}" not found.`);
        }
        setProjectHubOpen(false);
        dispatchLayout({ type: "OPEN_FILE", path: loaded.path, openPanel: true });
        if (event.line) {
          setTimeout(() => editorHandleRef.current?.jumpToLine(event.line!), 160);
        }
        return {
          ok: true,
          result: {
            id: `open_file-${Date.now().toString(36)}`,
            tool: "open_file",
            ok: true,
            summary: `Opened ${loaded.path}`,
            projectId: pid,
            path: loaded.path,
            revision: loaded.revision,
          },
          cardMarkdown: formatEditorEventBlock({
            type: "open_file",
            projectId: pid,
            path: loaded.path,
            status: "verified",
            summary: `Opened r${loaded.revision}`,
          }),
        };
      }

      if (event.type === "navigate_panel") {
        return makeErr("navigate_panel", "Navigation handled manually.");
      }

      if (event.type === "edit_file" && typeof event.content !== "string") {
        return makeErr("edit_file", `edit_file for "${event.path}" is missing required content.`);
      }

      const callMap: EditorToolCall =
        event.type === "create_project"
          ? { tool: "create_project", name: event.name, template: event.template, description: event.description }
          : event.type === "open_project"
            ? { tool: "open_project", projectId: event.projectId, name: event.name }
            : event.type === "list_files"
              ? { tool: "list_files", projectId: event.projectId }
              : event.type === "search_files"
                ? { tool: "search_files", projectId: event.projectId, query: event.query, caseSensitive: event.caseSensitive, limit: event.limit }
                : event.type === "create_file"
                  ? { tool: "create_file", projectId: event.projectId, path: event.path, kind: event.kind ?? "file", content: event.content ?? "" }
                  : event.type === "read_file"
                    ? { tool: "read_file", projectId: event.projectId, path: event.path }
                    : event.type === "edit_file"
                      ? { tool: "edit_file", projectId: event.projectId, path: event.path, content: event.content! }
                      : event.type === "rename_file"
                        ? { tool: "rename_file", projectId: event.projectId, oldPath: event.oldPath, newPath: event.newPath }
                        : event.type === "delete_file"
                          ? { tool: "delete_file", projectId: event.projectId, path: event.path }
                          : event.type === "run_file"
                            ? { tool: "run_file", projectId: event.projectId, path: event.path }
                            : event.type === "run_tests"
                              ? { tool: "run_tests", projectId: event.projectId }
                              : { tool: "save_file", projectId: event.projectId, path: event.path };
      const out = await runEditorTool(callMap, session);
      const cardMatch = out.markdown.match(/```orivelo-editor\s*\n[\s\S]*?\n```/);
      return {
        ok: out.ok,
        result: out.result,
        cardMarkdown:
          cardMatch?.[0] ??
          formatEditorEventBlock({
            type: event.type,
            status: out.ok ? "verified" : "failed",
            summary: out.result.summary.slice(0, 220),
          }),
      };
    },
    [editor, dispatchLayout, runEditorTool],
  );

  const executeEditorCommand = useCallback(
    async (promptText: string): Promise<string | null> => {
      const command = parseEditorCommand(promptText);
      if (!command) return null;
      const result = await runEditorTool(command);
      return result.markdown;
    },
    [runEditorTool],
  );

  const getProjectFilesForRecovery = useCallback(
    (projectId: string) => editor.getProjectFilesSnapshot(projectId),
    [editor],
  );

  const selectProjectForRecovery = useCallback(
    (projectId: string) => {
      if (!editor.getProjectById(projectId)) return false;
      liveProjectIdRef.current = projectId;
      dispatchLayout({ type: "SET_PROJECT", projectId });
      dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
      return true;
    },
    [editor, dispatchLayout],
  );

  const editorHooks = useMemo(
    () =>
      isCoding
        ? {
            getEditorContext,
            executeEditorCommand,
            executeEditorToolEvent,
            getProjectFilesSnapshot: getProjectFilesForRecovery,
            selectProjectForRecovery,
          }
        : undefined,
    [
      isCoding,
      getEditorContext,
      executeEditorCommand,
      executeEditorToolEvent,
      getProjectFilesForRecovery,
      selectProjectForRecovery,
    ],
  );

  const chat = useConversations(
    state.conversations,
    current,
    mode,
    update,
    userId,
    setCurrentId,
    editorHooks,
    isCoding,
  );
  const { notice, discard, flash } = chat;
  useEffect(() => {
    flashRef.current = flash;
  }, [flash]);

  const navigate = useCallback(
    (v: View, fresh = false) => {
      if (v === "assistant" || v === "agent" || v === "editor") {
        if (fresh) {
          discard("new:" + v);
          setCurrentId(null);
        } else if (v !== view) {
          setCurrentId(lastChatFor(v));
        }
      }
      setView(v);
      if (mobile) closeMenu();
    },
    [view, lastChatFor, setCurrentId, setView, discard, mobile, closeMenu],
  );

  const openEditorFromRail = useCallback(() => {
    if (!isCoding) {
      setCodingPane("editor");
      dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
      dispatchLayout({ type: "SET_FULLSCREEN", fullscreen: false });
      dispatchLayout({ type: "SET_EXPLORER_OPEN", open: false });
    }
    navigate("editor");
  }, [isCoding, dispatchLayout, navigate]);

  const handleModeChange = useCallback(
    (nextMode: Mode) => navigate(nextMode),
    [navigate],
  );

  const choose = useCallback(
    (c: Conversation) => {
      const nextView = conversationView(c);
      if (nextView === "editor" && !isCoding) {
        setCodingPane("editor");
        dispatchLayout({ type: "SET_FULLSCREEN", fullscreen: false });
        dispatchLayout({ type: "SET_EXPLORER_OPEN", open: false });
      }
      setCurrentId(c.id);
      setView(nextView);
      if (mobile) closeMenu();
    },
    [isCoding, dispatchLayout, setCurrentId, setView, mobile, closeMenu],
  );

  const remove = useCallback(
    async (id: string) => {
      const selected = state.conversations.find((c) => c.id === id);
      onConversationDeletedLocal(userId, id);
      await update((s) =>
        JSON.stringify(s.conversations.find((c) => c.id === id)) !==
        JSON.stringify(selected)
          ? s
          : {
              ...s,
              conversations: s.conversations.filter((c) => c.id !== id),
            },
      );
      discard(id);
      setCurrentId((active) => (active === id ? null : active));
    },
    [discard, update, setCurrentId, state.conversations, userId],
  );

  async function clear() {
    clearAllConversationsLocal(userId);
    await update((s) =>
      JSON.stringify([s.conversations, s.tasks]) !==
      JSON.stringify([state.conversations, state.tasks])
        ? s
        : {
            ...s,
            conversations: [],
            tasks: initialState.tasks,
          },
    );
    setCurrentId(null);
    chat.clearDrafts();
  }

  const handleSelectFile = useCallback(
    (path: string) => {
      dispatchLayout({ type: "OPEN_FILE", path, openPanel: true });
      if (layout.activeProjectId) {
        void editor.ensureFileLoaded(layout.activeProjectId, path);
      }
    },
    [dispatchLayout, layout.activeProjectId, editor],
  );

  const handleCreateProject = useCallback(
    async (
      name: string,
      template: Parameters<typeof editor.createProject>[1],
      description?: string,
    ) => {
      const created = await editor.createProject(name, template, description);
      if (created) {
        setAttachedFileRefs([]);
        setAttachedSelection(null);
        setProjectHubOpen(false);
        dispatchLayout({ type: "SET_PROJECT", projectId: created.project.id });
        dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
        if (created.initialFile) {
          dispatchLayout({ type: "OPEN_FILE", path: created.initialFile, openPanel: true });
        }
      }
    },
    [editor, dispatchLayout],
  );

  const handleImportProjectZip = useCallback(
    async (file: File) => {
      const base = file.name.replace(/\.zip$/i, "").replace(/[_-]+/g, " ").trim();
      const projectName = base.slice(0, 80) || "Imported Project";
      const created = await editor.createProject(
        projectName,
        "typescript",
        "Imported from ZIP archive",
      );
      if (!created) return;
      setAttachedFileRefs([]);
      setAttachedSelection(null);
      setProjectHubOpen(false);
      dispatchLayout({ type: "SET_PROJECT", projectId: created.project.id });
      dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
      await editor.importZip(created.project.id, file);
    },
    [editor, dispatchLayout],
  );

  const handleDeleteProject = useCallback(
    async (projectId: string) => {
      await editor.deleteProject(projectId);
      if (layout.activeProjectId === projectId) {
        setAttachedFileRefs([]);
        setAttachedSelection(null);
        dispatchLayout({ type: "SET_PROJECT", projectId: null });
      }
    },
    [editor, layout.activeProjectId, dispatchLayout],
  );

  const handleAttachFileToChat = useCallback(
    (file: EditorFileEntry) => {
      setAttachedFileRefs((prev) => {
        if (prev.some((r) => r.filePath === file.path)) {
          return prev.filter((r) => r.filePath !== file.path);
        }
        if (prev.length >= 5) {
          flash("You can attach up to 5 editor file references per message.");
          return prev;
        }
        return [
          ...prev,
          {
            filePath: file.path,
            language: file.language,
            snippet: file.content.slice(0, 4000),
          },
        ];
      });
      if (isMobileEditor) setCodingPane("chat");
    },
    [flash, isMobileEditor],
  );

  const handleAttachSelectionToChat = useCallback(
    (sel: EditorSelectionRef) => {
      setAttachedSelection(sel);
      flash(`Attached ${sel.filePath}:${sel.startLine}-${sel.endLine} to chat.`);
      if (isMobileEditor) setCodingPane("chat");
    },
    [flash, isMobileEditor],
  );

  const handleEditorEvent = useCallback(
    (event: EditorEvent) => {
      if (!isCoding) openEditorFromRail();
      if (event.type === "navigate_panel") {
        if (event.panel === "chat") {
          setCodingPane("chat");
          dispatchLayout({ type: "SET_FULLSCREEN", fullscreen: false });
        } else if (event.panel === "fullscreen") {
          setCodingPane("editor");
          dispatchLayout({ type: "SET_FULLSCREEN", fullscreen: true });
        } else if (event.panel === "files") {
          setCodingPane("editor");
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
        } else {
          setCodingPane("editor");
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: false });
        }
        return;
      }
      if (event.type === "create_project") {
        void runEditorTool({
          tool: "create_project",
          name: event.name,
          template: event.template ?? "typescript",
          description: event.description ?? "",
        });
        return;
      }
      if (event.type === "open_project") {
        void runEditorTool({
          tool: "open_project",
          projectId: event.projectId,
          name: event.name,
        });
        return;
      }
      if (event.type === "list_files") {
        void runEditorTool({
          tool: "list_files",
          projectId: event.projectId,
        });
        return;
      }
      if (event.type === "search_files") {
        void runEditorTool({
          tool: "search_files",
          projectId: event.projectId,
          query: event.query,
          caseSensitive: event.caseSensitive,
          limit: event.limit,
        });
        return;
      }
      if (event.type === "create_file") {
        void runEditorTool({
          tool: "create_file",
          path: event.path,
          kind: event.kind ?? "file",
          content: event.content ?? "",
        });
        return;
      }
      if (event.type === "read_file") {
        void runEditorTool({ tool: "read_file", path: event.path });
        return;
      }
      if (event.type === "edit_file" && typeof event.content === "string") {
        void runEditorTool({
          tool: "edit_file",
          path: event.path,
          content: event.content,
        });
        return;
      }
      if (event.type === "save_file") {
        void runEditorTool({ tool: "save_file", path: event.path });
        return;
      }
      if (event.type === "rename_file") {
        void runEditorTool({
          tool: "rename_file",
          oldPath: event.oldPath,
          newPath: event.newPath,
        });
        return;
      }
      if (event.type === "delete_file") {
        void runEditorTool({
          tool: "delete_file",
          path: event.path,
        });
        return;
      }
      if (event.type === "run_file") {
        void runEditorTool({
          tool: "run_file",
          path: event.path,
        });
        return;
      }
      if (event.type === "run_tests") {
        void runEditorTool({ tool: "run_tests" });
        return;
      }
      if (event.type === "propose_edits") {
        const targetProject = event.projectId ?? layout.activeProjectId;
        if (!targetProject) {
          flash("Open or create a project before reviewing proposed edits.");
          return;
        }
        if (event.projectId && event.projectId !== layout.activeProjectId) {
          flash("Cross-project proposal blocked: switch to that project first.");
          return;
        }
        void editor
          .prepareProposal(targetProject, {
            proposalId: event.proposalId,
            proposalProjectId: event.projectId,
            summary: event.summary ?? "Proposed multi-file changes",
            changes: event.changes.map((c) => ({
              path: c.path,
              operation: c.operation,
              targetPath: c.targetPath,
              hunks: c.hunks,
              proposedContent: c.proposedContent ?? c.content,
              expectedRevision: c.expectedRevision,
              reason: c.reason,
            })),
          })
          .then((prepared) => {
            setPendingProposal(prepared);
            setProjectHubOpen(false);
            dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
            if (isMobileEditor) setCodingPane("editor");
          });
        return;
      }
      if (event.type === "open_file") {
        const targetProject = event.projectId ?? layout.activeProjectId;
        if (event.projectId && event.projectId !== layout.activeProjectId) {
          dispatchLayout({ type: "SET_PROJECT", projectId: event.projectId });
        }
        setProjectHubOpen(false);
        dispatchLayout({ type: "OPEN_FILE", path: event.path, openPanel: true });
        if (isMobileEditor) setCodingPane("editor");
        if (targetProject) {
          void editor.ensureFileLoaded(targetProject, event.path);
        }
        if (event.line) {
          setTimeout(() => editorHandleRef.current?.jumpToLine(event.line!), 160);
        }
      }
    },
    [dispatchLayout, runEditorTool, layout.activeProjectId, editor, isCoding, openEditorFromRail, isMobileEditor, flash],
  );

  const handleAcceptProposal = useCallback(
    async (selectedPaths: string[], overwriteConflicts: boolean) => {
      if (!pendingProposal || !layout.activeProjectId) return;
      const controller = new AbortController();
      applyAbortRef.current = controller;
      const result = await editor.applyMultiFileProposal(
        layout.activeProjectId,
        pendingProposal,
        {
          selectedPaths,
          overwriteConflicts,
          signal: controller.signal,
        },
      );
      applyAbortRef.current = null;
      if (result.ok) {
        setPendingProposal(null);
        for (const rm of result.renamedPaths) {
          dispatchLayout({ type: "RENAME_PATH", oldPath: rm.oldPath, newPath: rm.newPath });
        }
        for (const del of result.deletedPaths) {
          dispatchLayout({ type: "DELETE_PATH", path: del });
          setAttachedFileRefs((prev) =>
            prev.filter((r) => r.filePath !== del && !r.filePath.startsWith(`${del}/`)),
          );
        }
        const firstToOpen =
          result.appliedPaths[0] ?? result.renamedPaths[0]?.newPath ?? null;
        if (firstToOpen) {
          dispatchLayout({ type: "OPEN_FILE", path: firstToOpen, openPanel: true });
        }
      } else if (result.error) {
        flash(result.error);
      }
    },
    [pendingProposal, layout.activeProjectId, editor, dispatchLayout, flash],
  );

  const handleRejectProposal = useCallback(() => {
    applyAbortRef.current?.abort();
    setPendingProposal(null);
    flash("Proposal rejected.");
  }, [flash]);

  const handleCancelApply = useCallback(() => {
    applyAbortRef.current?.abort();
  }, []);

  const handleRollbackCheckpoint = useCallback(
    async (checkpointId: string) => {
      if (!layout.activeProjectId) return;
      const res = await editor.rollbackCheckpoint(layout.activeProjectId, checkpointId);
      if (res.ok) {
        for (const rm of res.renamedPaths) {
          dispatchLayout({ type: "RENAME_PATH", oldPath: rm.oldPath, newPath: rm.newPath });
        }
        for (const del of res.deletedPaths) {
          dispatchLayout({ type: "DELETE_PATH", path: del });
        }
        if (res.restoredPaths[0]) {
          dispatchLayout({ type: "OPEN_FILE", path: res.restoredPaths[0], openPanel: true });
        }
      }
    },
    [layout.activeProjectId, editor, dispatchLayout],
  );

  // Sync activeProjectId to first available project when panel opens with none selected
  useEffect(() => {
    if (
      isCoding &&
      !layout.activeProjectId &&
      editor.projects.length > 0 &&
      !editor.loadingProjects
    ) {
      dispatchLayout({ type: "SET_PROJECT", projectId: editor.projects[0].id });
    }
  }, [isCoding, layout.activeProjectId, editor.projects, editor.loadingProjects, dispatchLayout]);

  useEffect(() => {
    if (!mobile) return;
    drawer.current?.querySelector<HTMLButtonElement>(".drawer-close")?.focus();
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
      }
      if (e.key !== "Tab" || !drawer.current) return;
      const controls = [...drawer.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled)',
      )].filter((el) => el.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
    const desktop = window.matchMedia("(min-width: 1025px)");
    function onResize() {
      if (desktop.matches) setMobile(false);
    }
    function onPopState() {
      setMobile(false);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("popstate", onPopState);
    desktop.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("popstate", onPopState);
      desktop.removeEventListener("change", onResize);
    };
  }, [mobile, closeMenu]);

  const title =
    isCoding ? "Coding Agent" :
    (view === "agent" || view === "assistant") && current?.title
      ? current.title
      : view === "assistant" || view === "agent"
        ? view === "agent"
          ? "New agent task"
          : "New chat"
        : names[view];

  const showEditorPanel = isCoding;
  const codingChats = isCoding ? state.conversations.filter((c) => conversationView(c) === "editor").sort((a, b) => b.updatedAt - a.updatedAt) : [];

  return (
    <div className={`workspace ${isChat ? "workspace-chat" : "workspace-module"} ${isCoding ? "workspace-editor" : ""}`}>
      <div
        className={`overlay ${mobile ? "show" : ""}`}
        onClick={closeMenu}
        aria-hidden="true"
      />
      <div
        className={`workspace-nav-shell ${mobile ? "mobile-open" : ""}`}
        id="workspace-navigation"
        ref={drawer}
        role={mobile ? "dialog" : undefined}
        aria-modal={mobile ? true : undefined}
        aria-label={mobile ? "Workspace menu" : undefined}
      >
        <div className="drawer-header">
          <strong>Orivelo AI</strong>
          <button type="button" className="iconbtn drawer-close" aria-label="Close menu" onClick={closeMenu}>
            <X size={18} />
          </button>
        </div>
        <div className="workspace-nav-content">
        <NavRail
          view={view}
          navigate={navigate}
          onOpenEditor={openEditorFromRail}
          onCloseMobile={() => setMobile(false)}
          avatarUrl={avatarUrl}
          name={state.name}
        />
        {isChat && !isCoding && (
          <Sidebar
            {...{ mobile, view, mode, state, update, navigate, choose, remove }}
            onModeChange={handleModeChange}
            currentId={current?.id ?? null}
          />
        )}
        </div>
      </div>

      <div className="app-main" inert={mobile}>
        <header className="app-top">
          <div className="app-top-left">
            <button
              type="button"
              className="iconbtn mobile-menu"
              ref={menuButton}
              aria-label="Open menu"
              aria-expanded={mobile}
              aria-controls="workspace-navigation"
              onClick={() => setMobile(true)}
            >
              <Menu size={18} />
            </button>
            <strong className="app-top-title">{ready ? title : ""}</strong>
          </div>
          {isCoding && (!isMobileEditor || codingPane === "chat") && (
            <div className="coding-top-actions">
              <select
                className="coding-chat-select"
                aria-label="Coding chat history"
                value={current?.id ?? ""}
                onChange={(e) => {
                  if (!e.target.value) setCurrentId(null);
                  else {
                    const selected = codingChats.find((c) => c.id === e.target.value);
                    if (selected) choose(selected);
                  }
                  setCodingPane("chat");
                }}
              >
                <option value="">New coding chat</option>
                {codingChats.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
              </select>
              <button type="button" className="iconbtn" aria-label="New coding chat" title="New coding chat" onClick={() => { navigate("editor", true); setCodingPane("chat"); }}>
                <Plus size={18} />
              </button>
            </div>
          )}
        </header>

        {warning && (syncState === "error" || syncState === "offline") && (
          <div
            className={`sync-banner ${syncState === "offline" ? "is-offline" : ""}`}
            role="status"
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {syncState === "offline" && <WifiOff size={13} aria-hidden="true" />}
              {syncError || "Cloud sync unavailable."} Working locally until
              reconnected.
            </span>
            <button type="button" className="sync-retry-btn" onClick={retry}>
              <RefreshCw size={11} />
              Retry
            </button>
          </div>
        )}

        {isCoding && isMobileEditor && (
          <div className="coding-mobile-switch" role="group" aria-label="Coding workspace">
            <button type="button" aria-pressed={codingPane === "chat"} onClick={() => setCodingPane("chat")}>Chat</button>
            <button type="button" aria-pressed={codingPane === "editor"} onClick={() => setCodingPane("editor")}>Editor</button>
          </div>
        )}

        <div
          className={`app-workspace-row ${isResizing ? "is-resizing" : ""} ${
            showEditorPanel && layout.panelFullscreen && !isMobileEditor
              ? "has-fullscreen-editor"
              : ""
          }`}
        >
          <main className={`app-content ${isCoding && isMobileEditor && codingPane === "editor" ? "coding-pane-hidden" : ""}`}>
            {!ready ? null : view === "assistant" ? (
              <AssistantWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
                onEditorEvent={handleEditorEvent}
              />
            ) : view === "agent" || isCoding ? (
              <AgentWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
                codingWorkspace={isCoding}
                onModeChange={isCoding ? undefined : handleModeChange}
                onOpenAutomations={() => navigate("automations")}
                editorFileRefs={isCoding ? attachedFileRefs : undefined}
                editorSelection={isCoding ? attachedSelection : undefined}
                onRemoveEditorRef={(path) =>
                  setAttachedFileRefs((prev) => prev.filter((r) => r.filePath !== path))
                }
                onRemoveEditorSelection={() => setAttachedSelection(null)}
                onEditorEvent={handleEditorEvent}
              />
            ) : (
              <Modules
                user={userId}
                {...{
                  view,
                  state,
                  update,
                  clear,
                  onDeleteConversation: remove,
                  isAdmin,
                  importLegacy,
                  imported,
                  email,
                  avatarUrl,
                  syncState,
                  syncError,
                  onRetrySync: retry,
                }}
              />
            )}
          </main>

          {showEditorPanel && !isMobileEditor && !layout.panelFullscreen && (
            <button
              type="button"
              className={`ed-resizer ${layout.panelLocked ? "is-locked" : ""}`}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize code editor panel"
              aria-valuemin={PANEL_MIN_WIDTH}
              aria-valuemax={PANEL_MAX_WIDTH}
              aria-valuenow={layout.panelWidth}
              onPointerDown={startResize}
              onPointerMove={onResizeMove}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onKeyDown={onResizeKeyDown}
            />
          )}

          {showEditorPanel && (
            <div
              className={`ed-panel-slot ${isMobileEditor && codingPane === "chat" ? "coding-pane-hidden" : ""}`}
              style={{
                width: effectivePanelWidth,
                minWidth: 0,
                maxWidth: isMobileEditor || layout.panelFullscreen ? "100%" : "68%",
                flex: isMobileEditor || layout.panelFullscreen ? "1 1 100%" : "0 1 auto",
              }}
            >
              <EditorPanel
                theme={state.theme}
                layout={layout}
                layoutMode={layoutMode}
                projects={editor.projects}
                files={editor.files}
                loadingProjects={editor.loadingProjects}
                loadingFiles={editor.loadingFiles}
                syncMode={editor.syncMode}
                cloudNotice={editor.cloudNotice}
                hasDirtyFiles={editor.hasDirtyFiles}
                revisions={editor.revisions}
                loadingRevisions={editor.loadingRevisions}
                selection={editorSelection}
                attachedRefs={attachedFileRefs}
                projectHubOpen={projectHubOpen}
                onSetProjectHubOpen={setProjectHubOpen}
                onToggleFullscreen={() => dispatchLayout({ type: "TOGGLE_FULLSCREEN" })}
                onToggleLocked={() => dispatchLayout({ type: "TOGGLE_LOCKED" })}
                onToggleExplorer={() => dispatchLayout({ type: "TOGGLE_EXPLORER" })}
                onSelectProject={(projectId) => {
                  setAttachedFileRefs([]);
                  setAttachedSelection(null);
                  setProjectHubOpen(false);
                  dispatchLayout({ type: "SET_PROJECT", projectId });
                }}
                onCreateProject={handleCreateProject}
                onRenameProject={editor.renameProject}
                onDeleteProject={handleDeleteProject}
                onSelectFile={handleSelectFile}
                onLoadPreviewFile={editor.ensureFileLoaded}
                onCloseFile={(path) => dispatchLayout({ type: "CLOSE_FILE", path })}
                onChangeFile={(path, content) => {
                  if (layout.activeProjectId) {
                    editor.updateFileContent(layout.activeProjectId, path, content);
                  }
                }}
                onSaveFile={(path) => {
                  if (layout.activeProjectId) {
                    void editor.persistFileNow(layout.activeProjectId, path);
                  }
                }}
                onCreateEntry={async (path, kind) => {
                  if (!layout.activeProjectId) return null;
                  return editor.createEntry(layout.activeProjectId, path, kind);
                }}
                onRenamePath={async (oldPath, newPath) => {
                  if (!layout.activeProjectId) return null;
                  const moved = await editor.renamePath(layout.activeProjectId, oldPath, newPath);
                  if (moved) {
                    dispatchLayout({ type: "RENAME_PATH", oldPath, newPath: moved });
                  }
                  return moved;
                }}
                onDeletePath={async (path) => {
                  if (!layout.activeProjectId) return;
                  if (!await editor.deletePath(layout.activeProjectId, path)) return;
                  dispatchLayout({ type: "DELETE_PATH", path });
                  setAttachedFileRefs((prev) =>
                    prev.filter((r) => r.filePath !== path && !r.filePath.startsWith(`${path}/`)),
                  );
                }}
                onDuplicatePath={async (path) => {
                  if (!layout.activeProjectId) return null;
                  return editor.duplicateEntry(layout.activeProjectId, path);
                }}
                onCopyPathTo={async (sourcePath, targetFolder) => {
                  if (!layout.activeProjectId) return null;
                  return editor.copyEntryTo(layout.activeProjectId, sourcePath, targetFolder);
                }}
                onResolveConflictLoadCloud={async (path) => {
                  if (!layout.activeProjectId) return false;
                  return editor.resolveConflictLoadCloud(layout.activeProjectId, path);
                }}
                onResolveConflictOverwriteCloud={async (path) => {
                  if (!layout.activeProjectId) return false;
                  return editor.resolveConflictOverwriteCloud(layout.activeProjectId, path);
                }}
                onImportZip={async (file) => {
                  if (!layout.activeProjectId) return;
                  await editor.importZip(layout.activeProjectId, file);
                }}
                onImportProjectZip={handleImportProjectZip}
                onExportZip={async () => {
                  if (!layout.activeProjectId) return;
                  await editor.exportZip(layout.activeProjectId);
                }}
                onLoadRevisions={async (path) => {
                  if (!layout.activeProjectId) return;
                  await editor.loadRevisions(layout.activeProjectId, path);
                }}
                onRestoreRevision={async (path, revision) => {
                  if (!layout.activeProjectId) return false;
                  return editor.restoreRevision(layout.activeProjectId, path, revision);
                }}
                onSelectionChange={setEditorSelection}
                onAttachFileToChat={handleAttachFileToChat}
                onAttachSelectionToChat={handleAttachSelectionToChat}
                onScrollSave={saveScroll}
                editorHandleRef={editorHandleRef}
                pendingProposal={pendingProposal}
                applyProgress={editor.applyProgress}
                checkpoints={editor.checkpoints}
                onAcceptProposal={(paths, overwrite) =>
                  void handleAcceptProposal(paths, overwrite)
                }
                onRejectProposal={handleRejectProposal}
                onCancelApply={handleCancelApply}
                onRollbackCheckpoint={(id) => void handleRollbackCheckpoint(id)}
              />
            </div>
          )}
        </div>

        {notice && (
          <div role="status" className="workspace-toast">
            {notice}
          </div>
        )}
      </div>
    </div>
  );
}

