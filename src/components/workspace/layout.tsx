"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Code2, Menu, RefreshCw, WifiOff, X } from "lucide-react";
import {
  initialState,
  type Conversation,
  type Mode,
  type View,
} from "@/lib/workspace";
import {
  formatEditorEventBlock,
  parseEditorCommand,
  type EditorToolCall,
} from "@/lib/editor/agent-tools";
import {
  detectEditorIntent,
  shouldAutoOpenEditor,
  type EditorEvent,
} from "@/lib/editor/events";
import type {
  EditorChatContext,
  EditorFileEntry,
  EditorFileRef,
  EditorSelectionRef,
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
  EXPLORER_MIN_WIDTH,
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
    mode,
    warning,
    update,
  } = useWorkspace(userId);
  const [mobile, setMobile] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const editorHandleRef = useRef<CodeEditorHandle | null>(null);
  const isChat = view === "assistant" || view === "agent";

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
    applyIntent,
    isMobilePortrait,
  } = useWorkspaceLayout(userId);

  const [editorSelection, setEditorSelection] = useState<EditorSelectionRef | null>(null);
  const [attachedSelection, setAttachedSelection] = useState<EditorSelectionRef | null>(null);
  const [attachedFileRefs, setAttachedFileRefs] = useState<EditorFileRef[]>([]);
  const [projectHubOpen, setProjectHubOpen] = useState(false);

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
      enabled: layout.panelOpen || Boolean(layout.activeProjectId),
      onProjectIdReplaced: (oldId, newId) =>
        dispatchLayout({ type: "REPLACE_PROJECT_ID", oldId, newId }),
    },
  );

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

  const onPromptIntent = useCallback(
    (promptText: string) => {
      const intent = detectEditorIntent(promptText);
      if (intent !== "general_chat") {
        applyIntent(intent, shouldAutoOpenEditor(intent));
      }
    },
    [applyIntent],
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
          dispatchLayout({ type: "SET_TAB", tab: "files" });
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
          dispatchLayout({ type: "SET_TAB", tab: "files" });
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
            dispatchLayout({ type: "SET_TAB", tab: "files" });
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
      }
    },
    [editor, layout.activeProjectId, dispatchLayout],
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
    () => ({ getEditorContext, onPromptIntent, executeEditorCommand }),
    [getEditorContext, onPromptIntent, executeEditorCommand],
  );

  const chat = useConversations(
    state.conversations,
    current,
    mode,
    update,
    userId,
    setCurrentId,
    editorHooks,
  );
  const { notice, discard, flash } = chat;
  useEffect(() => {
    flashRef.current = flash;
  }, [flash]);

  const openEditorFromRail = useCallback(() => {
    if (view !== "assistant" && view !== "agent") {
      setView(mode);
    }
    setProjectHubOpen(true);
    dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
    if (mobile) {
      setMobile(false);
    }
  }, [view, setView, mode, dispatchLayout, mobile]);

  const navigate = useCallback(
    (v: View, fresh = false) => {
      if (fresh) {
        discard("new:assistant");
        discard("new:agent");
      }
      if (fresh || ((v === "assistant" || v === "agent") && current?.mode !== v)) {
        setCurrentId(null);
      }
      setView(v);
      if (mobile) closeMenu();
    },
    [current?.mode, setCurrentId, setView, discard, mobile, closeMenu],
  );

  const handleModeChange = useCallback(
    (nextMode: Mode) => {
      if (current && current.mode !== nextMode) {
        setCurrentId(null);
      }
      setView(nextMode);
      setMobile(false);
    },
    [current, setCurrentId, setView],
  );

  const choose = useCallback(
    (c: Conversation) => {
      setCurrentId(c.id);
      setView(c.mode);
      if (mobile) closeMenu();
    },
    [setCurrentId, setView, mobile, closeMenu],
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
      if (isMobilePortrait) {
        dispatchLayout({ type: "SET_OPEN", open: false, manual: true });
      }
    },
    [flash, isMobilePortrait, dispatchLayout],
  );

  const handleAttachSelectionToChat = useCallback(
    (sel: EditorSelectionRef) => {
      setAttachedSelection(sel);
      flash(`Attached ${sel.filePath}:${sel.startLine}-${sel.endLine} to chat.`);
      if (isMobilePortrait) {
        dispatchLayout({ type: "SET_OPEN", open: false, manual: true });
      }
    },
    [flash, isMobilePortrait, dispatchLayout],
  );

  const handleEditorEvent = useCallback(
    (event: EditorEvent) => {
      if (event.type === "navigate_panel") {
        if (event.panel === "chat") {
          dispatchLayout({ type: "SET_OPEN", open: false, manual: true });
        } else if (event.panel === "fullscreen") {
          dispatchLayout({ type: "SET_FULLSCREEN", fullscreen: true });
        } else if (event.panel === "files") {
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_EXPLORER_OPEN", open: true });
          dispatchLayout({ type: "SET_TAB", tab: "files" });
        } else {
          dispatchLayout({ type: "SET_OPEN", open: true, manual: true });
          dispatchLayout({ type: "SET_TAB", tab: "editor" });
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
      if (event.type === "open_file") {
        const targetProject = event.projectId ?? layout.activeProjectId;
        if (event.projectId && event.projectId !== layout.activeProjectId) {
          dispatchLayout({ type: "SET_PROJECT", projectId: event.projectId });
        }
        setProjectHubOpen(false);
        dispatchLayout({ type: "OPEN_FILE", path: event.path, openPanel: true });
        if (targetProject) {
          void editor.ensureFileLoaded(targetProject, event.path);
        }
        if (event.line) {
          setTimeout(() => editorHandleRef.current?.jumpToLine(event.line!), 160);
        }
      }
    },
    [dispatchLayout, runEditorTool, layout.activeProjectId, editor],
  );

  // Sync activeProjectId to first available project when panel opens with none selected
  useEffect(() => {
    if (
      layout.panelOpen &&
      !layout.activeProjectId &&
      editor.projects.length > 0 &&
      !editor.loadingProjects
    ) {
      dispatchLayout({ type: "SET_PROJECT", projectId: editor.projects[0].id });
    }
  }, [layout.panelOpen, layout.activeProjectId, editor.projects, editor.loadingProjects, dispatchLayout]);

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
    (view === "agent" || view === "assistant") && current?.title
      ? current.title
      : view === "assistant" || view === "agent"
        ? view === "agent"
          ? "New agent task"
          : "New chat"
        : names[view];

  const showEditorPanel = isChat && layout.panelOpen;

  return (
    <div className={`workspace ${isChat ? "workspace-chat" : "workspace-module"}`}>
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
          editorOpen={showEditorPanel}
          onOpenEditor={openEditorFromRail}
          onCloseMobile={() => setMobile(false)}
          avatarUrl={avatarUrl}
          name={state.name}
        />
        {isChat && (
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
          {isChat && (
            <div className="app-top-right">
              <button
                type="button"
                className={`ed-toggle-btn ${showEditorPanel ? "is-active" : ""}`}
                aria-label={showEditorPanel ? "Close code editor" : "Open code editor"}
                aria-pressed={showEditorPanel}
                title="Toggle AI Code Editor"
                onClick={() => {
                  if (showEditorPanel) setProjectHubOpen(false);
                  dispatchLayout({ type: "TOGGLE_OPEN" });
                }}
              >
                <Code2 size={14} aria-hidden="true" />
                <span className="ed-toggle-label">Editor</span>
                {editor.hasDirtyFiles && (
                  <span className="ed-toggle-dot" aria-label="Unsaved changes" />
                )}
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

        <div
          className={`app-workspace-row ${isResizing ? "is-resizing" : ""} ${
            showEditorPanel && layout.panelFullscreen && !isMobilePortrait
              ? "has-fullscreen-editor"
              : ""
          }`}
        >
          <main className="app-content">
            {!ready ? null : view === "assistant" ? (
              <AssistantWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
                editorFileRefs={attachedFileRefs}
                editorSelection={attachedSelection}
                onRemoveEditorRef={(path) =>
                  setAttachedFileRefs((prev) => prev.filter((r) => r.filePath !== path))
                }
                onRemoveEditorSelection={() => setAttachedSelection(null)}
                onEditorEvent={handleEditorEvent}
              />
            ) : view === "agent" ? (
              <AgentWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
                editorFileRefs={attachedFileRefs}
                editorSelection={attachedSelection}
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

          {showEditorPanel && !isMobilePortrait && !layout.panelFullscreen && (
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
              className="ed-panel-slot"
              style={
                isMobilePortrait
                  ? { display: "contents" }
                  : {
                      width: effectivePanelWidth,
                      minWidth: layout.panelFullscreen ? 0 : EXPLORER_MIN_WIDTH + 140,
                      display: "flex",
                      flex: layout.panelFullscreen ? "1 1 100%" : "0 0 auto",
                      minHeight: 0,
                    }
              }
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
                onClose={() => {
                  setProjectHubOpen(false);
                  dispatchLayout({ type: "SET_OPEN", open: false, manual: true });
                }}
                onToggleFullscreen={() => dispatchLayout({ type: "TOGGLE_FULLSCREEN" })}
                onToggleLocked={() => dispatchLayout({ type: "TOGGLE_LOCKED" })}
                onToggleExplorer={() => dispatchLayout({ type: "TOGGLE_EXPLORER" })}
                onSetTab={(tab) => dispatchLayout({ type: "SET_TAB", tab })}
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
                  await editor.deletePath(layout.activeProjectId, path);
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
