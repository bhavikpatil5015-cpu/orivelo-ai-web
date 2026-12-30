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
import type {
  EditorChatContext,
  EditorFileEntry,
  EditorFileRef,
  EditorSelectionRef,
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
    (promptText?: string): EditorChatContext | undefined => {
      if (!activeProject && !attachedSelection && attachedFileRefs.length === 0) {
        return undefined;
      }
      const intel =
        activeProject && promptText
          ? editor.retrieveProjectIntelligence(
              activeProject.id,
              promptText,
              layout.activeFilePath,
            )
          : null;
      return {
        projectId: activeProject?.id,
        projectName: activeProject?.name,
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
      activeProject,
      editor,
      layout.activeFilePath,
      layout.openFilePaths,
      attachedSelection,
      attachedFileRefs,
    ],
  );

  const runEditorTool = useCallback(
    async (call: EditorToolCall): Promise<{ ok: boolean; markdown: string }> => {
      switch (call.tool) {
        case "create_project": {
          const tpl = call.template ?? "typescript";
          const created = await editor.createProject(
            call.name,
            tpl,
            call.description ?? "",
          );
          if (!created?.project?.id) {
            return {
              ok: false,
              markdown: `Could not create project **${call.name}**. Please check your storage quota or try again.\n\n${formatEditorEventBlock(
                {
                  type: "create_project",
                  name: call.name,
                  template: tpl,
                  status: "failed",
                  summary: "Project creation could not be verified.",
                },
              )}`,
            };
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
          const openedNote = created.initialFile
            ? ` Opened \`${created.initialFile}\` in the editor.`
            : " Opened the project in the editor.";
          return {
            ok: true,
            markdown: `Created project **${created.project.name}** in ${storageLabel} (${tpl} template).${openedNote}\n\n${formatEditorEventBlock(
              {
                type: "create_project",
                projectId: created.project.id,
                name: created.project.name,
                template: tpl,
                status: "verified",
                summary: `Saved to ${storageLabel}${created.initialFile ? ` · ${created.initialFile}` : ""}`,
              },
            )}`,
          };
        }
        case "open_project": {
          const target = editor.projects.find((p) =>
            call.projectId
              ? p.id === call.projectId
              : call.name
                ? p.name.toLowerCase() === call.name.toLowerCase()
                : false,
          );
          if (!target) {
            const label = call.name ?? call.projectId ?? "requested project";
            return {
              ok: false,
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
          setAttachedFileRefs([]);
          setAttachedSelection(null);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_PROJECT", projectId: target.id });
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          return {
            ok: true,
            markdown: `Opened project **${target.name}** in the editor.\n\n${formatEditorEventBlock(
              {
                type: "open_project",
                projectId: target.id,
                name: target.name,
                status: "verified",
                summary: target.localOnly ? "Local project" : "Cloud synced project",
              },
            )}`,
          };
        }
        case "list_files": {
          const pid = call.projectId ?? layout.activeProjectId;
          const proj = editor.projects.find((p) => p.id === pid) ?? null;
          if (!proj) {
            return {
              ok: false,
              markdown: "No project is currently open. Create or open a project first.",
            };
          }
          const entries = editor.files.filter((f) => f.projectId === proj.id);
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          const list =
            entries.length === 0
              ? "_No files in this project yet._"
              : entries
                  .map((e) => `- \`${e.path}\`${e.kind === "folder" ? " (folder)" : ""}`)
                  .join("\n");
          return {
            ok: true,
            markdown: `Files in **${proj.name}** (${entries.length}):\n\n${list}\n\n${formatEditorEventBlock(
              {
                type: "list_files",
                projectId: proj.id,
                status: "verified",
                summary: `${entries.length} item${entries.length === 1 ? "" : "s"} in ${proj.name}`,
              },
            )}`,
          };
        }
        case "create_file": {
          if (!layout.activeProjectId) {
            return {
              ok: false,
              markdown: "No project is currently open. Create or open a project before creating files.",
            };
          }
          const created = await editor.createEntry(
            layout.activeProjectId,
            call.path,
            call.kind ?? "file",
            call.content ?? "",
          );
          if (!created) {
            return {
              ok: false,
              markdown: `Could not create \`${call.path}\`. Check the path or whether it already exists.\n\n${formatEditorEventBlock(
                {
                  type: "create_file",
                  path: call.path,
                  status: "failed",
                  summary: "File creation failed.",
                },
              )}`,
            };
          }
          setProjectHubOpen(false);
          if (created.kind === "file") {
            dispatchLayout({ type: "OPEN_FILE", path: created.path, openPanel: true });
          } else {
            dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
            dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          }
          return {
            ok: true,
            markdown: `Created ${created.kind} \`${created.path}\` and opened it in the editor.\n\n${formatEditorEventBlock(
              {
                type: "create_file",
                projectId: created.projectId,
                path: created.path,
                kind: created.kind,
                status: "verified",
                summary: created.syncStatus === "synced" ? "Saved to cloud" : "Saved locally",
              },
            )}`,
          };
        }
        case "read_file": {
          if (!layout.activeProjectId) {
            return {
              ok: false,
              markdown: "No project is currently open. Create or open a project first.",
            };
          }
          const loaded = await editor.ensureFileLoaded(layout.activeProjectId, call.path);
          if (!loaded || loaded.kind === "folder") {
            return {
              ok: false,
              markdown: `File \`${call.path}\` was not found in the active project.`,
            };
          }
          setProjectHubOpen(false);
          dispatchLayout({ type: "OPEN_FILE", path: loaded.path, openPanel: true });
          const preview = loaded.content.slice(0, 6000);
          const truncated = loaded.content.length > 6000 ? "\n…(truncated)" : "";
          return {
            ok: true,
            markdown: `Opened \`${loaded.path}\` (r${loaded.revision}, ${loaded.byteSize} bytes):\n\n\`\`\`${loaded.language}\n${preview}${truncated}\n\`\`\`\n\n${formatEditorEventBlock(
              {
                type: "open_file",
                projectId: loaded.projectId,
                path: loaded.path,
                status: "verified",
                summary: `Read r${loaded.revision}`,
              },
            )}`,
          };
        }
        case "edit_file": {
          if (!layout.activeProjectId) {
            return {
              ok: false,
              markdown: "No project is currently open. Create or open a project first.",
            };
          }
          const existing = await editor.ensureFileLoaded(layout.activeProjectId, call.path);
          if (!existing || existing.kind === "folder") {
            const created = await editor.createEntry(
              layout.activeProjectId,
              call.path,
              "file",
              call.content,
            );
            if (!created) {
              return {
                ok: false,
                markdown: `Could not update or create \`${call.path}\`.`,
              };
            }
            setProjectHubOpen(false);
            dispatchLayout({ type: "OPEN_FILE", path: created.path, openPanel: true });
            return {
              ok: true,
              markdown: `Created and saved \`${created.path}\`.\n\n${formatEditorEventBlock({
                type: "edit_file",
                projectId: created.projectId,
                path: created.path,
                status: "verified",
                summary: `Saved r${created.revision}`,
              })}`,
            };
          }
          editor.updateFileContent(layout.activeProjectId, call.path, call.content);
          const saved = await editor.persistFileNow(layout.activeProjectId, call.path);
          if (!saved.ok) {
            return {
              ok: false,
              markdown: `Updated \`${call.path}\` locally, but could not verify save: ${saved.error ?? "unknown error"}.`,
            };
          }
          setProjectHubOpen(false);
          dispatchLayout({ type: "OPEN_FILE", path: call.path, openPanel: true });
          return {
            ok: true,
            markdown: `Updated and saved \`${call.path}\` (${saved.mode === "cloud" ? "cloud" : "local"} r${saved.file?.revision ?? existing.revision}).\n\n${formatEditorEventBlock(
              {
                type: "edit_file",
                projectId: layout.activeProjectId,
                path: call.path,
                status: "verified",
                summary: `Saved to ${saved.mode ?? "local"} storage`,
              },
            )}`,
          };
        }
        case "rename_file": {
          if (!layout.activeProjectId) {
            return { ok: false, markdown: "No project is currently open." };
          }
          const moved = await editor.renamePath(
            layout.activeProjectId,
            call.oldPath,
            call.newPath,
          );
          if (!moved) {
            return {
              ok: false,
              markdown: `Could not rename \`${call.oldPath}\` to \`${call.newPath}\`.`,
            };
          }
          dispatchLayout({ type: "RENAME_PATH", oldPath: call.oldPath, newPath: moved });
          return {
            ok: true,
            markdown: `Renamed \`${call.oldPath}\` → \`${moved}\`.\n\n${formatEditorEventBlock(
              {
                type: "rename_file",
                projectId: layout.activeProjectId,
                oldPath: call.oldPath,
                newPath: moved,
                status: "verified",
                summary: "Renamed and updated open tabs",
              },
            )}`,
          };
        }
        case "delete_file": {
          if (!layout.activeProjectId) {
            return { ok: false, markdown: "No project is currently open." };
          }
          const prepared = await editor.prepareProposal(layout.activeProjectId, {
            summary: `Delete ${call.path}`,
            changes: [{ path: call.path, operation: "delete" }],
          });
          setPendingProposal(prepared);
          setProjectHubOpen(false);
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          if (isMobileEditor) setCodingPane("editor");
          return {
            ok: true,
            markdown: `Prepared deletion proposal for \`${call.path}\`. Review and confirm in the Diff Review panel.\n\n${formatEditorEventBlock(
              {
                type: "propose_edits",
                proposalId: prepared.id,
                projectId: layout.activeProjectId,
                summary: prepared.summary,
                changes: [{ path: call.path, operation: "delete" }],
                status: "suggested",
              },
            )}`,
          };
        }
        case "save_file": {
          if (!layout.activeProjectId) {
            return {
              ok: false,
              markdown: "No project is currently open.",
            };
          }
          if (call.path) {
            const res = await editor.persistFileNow(layout.activeProjectId, call.path);
            if (!res.ok) {
              return {
                ok: false,
                markdown: `Could not save \`${call.path}\`: ${res.error ?? "unknown error"}.`,
              };
            }
            return {
              ok: true,
              markdown: `Saved \`${call.path}\` to ${res.mode === "cloud" ? "cloud" : "local"} storage.\n\n${formatEditorEventBlock(
                {
                  type: "save_file",
                  projectId: layout.activeProjectId,
                  path: call.path,
                  status: "verified",
                  summary: `Saved r${res.file?.revision ?? 1}`,
                },
              )}`,
            };
          }
          const flush = await editor.flushAllDirty();
          if (!flush.ok) {
            return {
              ok: false,
              markdown: `Some files failed to save:\n${flush.errors.map((e) => `- ${e}`).join("\n")}`,
            };
          }
          return {
            ok: true,
            markdown:
              flush.savedPaths.length === 0
                ? "All files are already saved."
                : `Saved ${flush.savedPaths.length} file${flush.savedPaths.length === 1 ? "" : "s"}: ${flush.savedPaths.map((p) => `\`${p}\``).join(", ")}.\n\n${formatEditorEventBlock(
                    {
                      type: "save_file",
                      projectId: layout.activeProjectId,
                      status: "verified",
                      summary: `Saved ${flush.savedPaths.length} file(s)`,
                    },
                  )}`,
          };
        }
        case "run_file": {
          if (!layout.activeProjectId) {
            return { ok: false, markdown: "No project is currently open." };
          }
          const projectId = layout.activeProjectId;
          const projectFiles = editor.files.filter(
            (f) => f.projectId === projectId && f.kind === "file",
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
          return { ok: res.ok, markdown: parts.join("") };
        }
        case "run_tests": {
          if (!layout.activeProjectId) {
            return { ok: false, markdown: "No project is currently open." };
          }
          const projectId = layout.activeProjectId;
          const projectFiles = editor.files.filter(
            (f) => f.projectId === projectId && f.kind === "file",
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
            return {
              ok: false,
              markdown: "No test files (`*.test.js`, `*.test.ts`, `*.spec.js`, `*.spec.ts`, or `*.blood` with `test` blocks) were found in this project.",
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
          return {
            ok: report.ok,
            markdown: `${summaryLines.join("\n")}${details.length > 0 ? `\n\n${details.join("\n")}` : ""}\n\n${formatEditorEventBlock({
              type: "run_tests",
              projectId,
              status: report.ok && jsRes.length > 0 ? "verified" : report.ok ? "suggested" : "failed",
              summary: `${report.totalPassed} passed, ${report.totalFailed} failed`,
            })}`,
          };
        }
      }
    },
    [editor, layout.activeProjectId, dispatchLayout, isMobileEditor],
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

  const editorHooks = useMemo(
    () => isCoding ? { getEditorContext, executeEditorCommand } : undefined,
    [isCoding, getEditorContext, executeEditorCommand],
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

