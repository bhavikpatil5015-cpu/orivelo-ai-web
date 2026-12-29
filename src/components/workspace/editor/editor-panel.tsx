"use client";

import { useMemo, useRef, useState } from "react";
import {
  Check,
  Code2,
  Download,
  FolderKanban,
  FolderOpen,
  History,
  Lock,
  Maximize2,
  MessageSquare,
  Minimize2,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Unlock,
  Upload,
  X,
} from "lucide-react";
import { PROJECT_TEMPLATES, type ProjectTemplateId } from "@/lib/editor/templates";
import { baseName, languageDisplayLabel } from "@/lib/editor/paths";
import type {
  EditorFileEntry,
  EditorFileRef,
  EditorFileRevision,
  EditorProject,
  EditorScrollPosition,
  EditorSelectionRef,
  WorkspaceLayoutMode,
  WorkspacePanelState,
} from "@/lib/editor/types";
import type { EditorSyncMode } from "./use-editor-store";
import { CodeEditor, type CodeEditorHandle, type CursorStatus } from "./code-editor";
import { FileExplorer } from "./file-explorer";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export interface EditorPanelProps {
  theme: "light" | "dark";
  layout: WorkspacePanelState;
  layoutMode: WorkspaceLayoutMode;
  projects: EditorProject[];
  files: EditorFileEntry[];
  loadingProjects: boolean;
  loadingFiles: boolean;
  syncMode: EditorSyncMode;
  cloudNotice: string;
  hasDirtyFiles: boolean;
  revisions: EditorFileRevision[];
  loadingRevisions: boolean;
  selection: EditorSelectionRef | null;
  attachedRefs: EditorFileRef[];
  projectHubOpen?: boolean;
  onSetProjectHubOpen?: (open: boolean) => void;
  onClose: () => void;
  onToggleFullscreen: () => void;
  onToggleLocked: () => void;
  onToggleExplorer: () => void;
  onSetTab: (tab: "editor" | "files") => void;
  onSelectProject: (projectId: string) => void;
  onCreateProject: (name: string, template: ProjectTemplateId, description?: string) => Promise<void>;
  onRenameProject?: (projectId: string, newName: string) => Promise<boolean>;
  onDeleteProject: (projectId: string) => Promise<void>;
  onSelectFile: (path: string) => void;
  onCloseFile: (path: string) => void;
  onChangeFile: (path: string, content: string) => void;
  onSaveFile: (path: string) => void;
  onCreateEntry: (path: string, kind: "file" | "folder") => Promise<unknown>;
  onRenamePath: (oldPath: string, newPath: string) => Promise<unknown>;
  onDeletePath: (path: string) => Promise<unknown>;
  onDuplicatePath?: (path: string) => Promise<string | null>;
  onCopyPathTo?: (sourcePath: string, targetFolder: string) => Promise<string | null>;
  onResolveConflictLoadCloud?: (path: string) => Promise<boolean>;
  onResolveConflictOverwriteCloud?: (path: string) => Promise<boolean>;
  onImportZip: (file: File) => Promise<void>;
  onImportProjectZip?: (file: File) => Promise<void>;
  onExportZip: () => Promise<void>;
  onLoadRevisions: (path: string) => Promise<void>;
  onRestoreRevision: (path: string, revision: number) => Promise<boolean>;
  onSelectionChange: (sel: EditorSelectionRef | null) => void;
  onAttachFileToChat: (file: EditorFileEntry) => void;
  onAttachSelectionToChat: (sel: EditorSelectionRef) => void;
  onScrollSave: (path: string, pos: EditorScrollPosition) => void;
  editorHandleRef?: React.MutableRefObject<CodeEditorHandle | null>;
}

export function EditorPanel({
  theme,
  layout,
  layoutMode,
  projects,
  files,
  loadingProjects,
  loadingFiles,
  syncMode,
  cloudNotice,
  hasDirtyFiles,
  revisions,
  loadingRevisions,
  selection,
  attachedRefs,
  projectHubOpen = false,
  onSetProjectHubOpen,
  onClose,
  onToggleFullscreen,
  onToggleLocked,
  onToggleExplorer,
  onSetTab,
  onSelectProject,
  onCreateProject,
  onRenameProject,
  onDeleteProject,
  onSelectFile,
  onCloseFile,
  onChangeFile,
  onSaveFile,
  onCreateEntry,
  onRenamePath,
  onDeletePath,
  onDuplicatePath,
  onCopyPathTo,
  onResolveConflictLoadCloud,
  onResolveConflictOverwriteCloud,
  onImportZip,
  onImportProjectZip,
  onExportZip,
  onLoadRevisions,
  onRestoreRevision,
  onSelectionChange,
  onAttachFileToChat,
  onAttachSelectionToChat,
  onScrollSave,
  editorHandleRef,
}: EditorPanelProps) {
  const localHandleRef = useRef<CodeEditorHandle | null>(null);
  const handleRef = editorHandleRef ?? localHandleRef;
  const zipInputRef = useRef<HTMLInputElement>(null);
  const importProjectInputRef = useRef<HTMLInputElement>(null);
  const recentSectionRef = useRef<HTMLDivElement>(null);

  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState("");
  const [newProjectTemplate, setNewProjectTemplate] = useState<ProjectTemplateId>("typescript");
  const [creatingProject, setCreatingProject] = useState(false);
  const [renamingProject, setRenamingProject] = useState<{ id: string; name: string } | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState(false);
  const [confirmCloseDirtyTab, setConfirmCloseDirtyTab] = useState<string | null>(null);
  const [historyOpenKey, setHistoryOpenKey] = useState<string | null>(null);
  const [cursor, setCursor] = useState<CursorStatus>({
    line: 1,
    column: 1,
    selectedChars: 0,
    lineCount: 1,
  });
  const [importingZip, setImportingZip] = useState(false);
  const [zipError, setZipError] = useState("");
  const [openPickerHint, setOpenPickerHint] = useState(false);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === layout.activeProjectId) ?? null,
    [projects, layout.activeProjectId],
  );

  const recentProjects = useMemo(
    () =>
      [...projects].sort((a, b) =>
        (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt),
      ),
    [projects],
  );

  const showProjectHub = !activeProject || projectHubOpen;

  const activeFile = useMemo(
    () => files.find((f) => f.path === layout.activeFilePath && f.kind === "file") ?? null,
    [files, layout.activeFilePath],
  );

  const activeHistoryKey = activeProject && activeFile ? `${activeProject.id}:${activeFile.path}` : null;
  const historyOpen = Boolean(activeHistoryKey && historyOpenKey === activeHistoryKey);

  const isMobilePortrait = layoutMode === "mobile-portrait";
  const isCompactSplit =
    layoutMode === "laptop" ||
    layoutMode === "tablet" ||
    layoutMode === "mobile-landscape-split";
  const showExplorerSidebar =
    Boolean(activeProject) &&
    !isMobilePortrait &&
    layout.explorerOpen &&
    !isCompactSplit;
  const showExplorerDrawer =
    Boolean(activeProject) &&
    !isMobilePortrait &&
    layout.explorerOpen &&
    isCompactSplit;

  async function submitNewProject(e: React.FormEvent) {
    e.preventDefault();
    const clean = newProjectName.trim();
    if (!clean || creatingProject) return;
    setCreatingProject(true);
    try {
      await onCreateProject(clean, newProjectTemplate);
      setNewProjectName("");
      setNewProjectOpen(false);
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleZipSelected(file: File | undefined) {
    if (!file || !activeProject) return;
    setZipError("");
    setImportingZip(true);
    try {
      await onImportZip(file);
    } catch (err) {
      setZipError(err instanceof Error ? err.message : "ZIP import failed.");
    } finally {
      setImportingZip(false);
    }
  }

  async function handleProjectZipSelected(file: File | undefined) {
    if (!file) return;
    setZipError("");
    setImportingZip(true);
    try {
      if (onImportProjectZip) {
        await onImportProjectZip(file);
      } else if (activeProject) {
        await onImportZip(file);
        onSetProjectHubOpen?.(false);
      }
    } catch (err) {
      setZipError(err instanceof Error ? err.message : "Project import failed.");
    } finally {
      setImportingZip(false);
    }
  }

  function handleOpenProjectAction() {
    if (recentProjects.length === 0) {
      setOpenPickerHint(true);
      return;
    }
    setOpenPickerHint(false);
    recentSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    recentSectionRef.current?.querySelector<HTMLButtonElement>(".ed-recent-item")?.focus();
  }

  const hasConflict = useMemo(
    () => syncMode === "conflict" || files.some((f) => f.syncStatus === "conflict"),
    [syncMode, files],
  );

  const syncLabel =
    hasConflict
      ? "Conflict"
      : syncMode === "syncing"
        ? "Saving…"
        : hasDirtyFiles
          ? "Unsaved"
          : syncMode === "cloud"
            ? "Synced"
            : syncMode === "local"
              ? "Local"
              : syncMode === "offline"
                ? "Offline"
                : "Sync error";

  const isFileAttached = Boolean(
    activeFile && attachedRefs.some((r) => r.filePath === activeFile.path),
  );

  return (
    <aside
      className={`ed-panel ${layout.panelFullscreen || isMobilePortrait ? "is-fullscreen" : ""} mode-${layoutMode}`}
      aria-label="Orivelo AI Code Editor"
    >
      {/* Top Toolbar */}
      <div className="ed-topbar">
        <div className="ed-topbar-left">
          {isMobilePortrait && (
            <button
              type="button"
              className="btn btn-sm btn-outline ed-mobile-back"
              onClick={onClose}
              aria-label="Switch back to chat"
            >
              <MessageSquare size={13} aria-hidden="true" />
              <span>Chat</span>
            </button>
          )}
          {activeProject && !isMobilePortrait && (
            <button
              type="button"
              className={`iconbtn ed-top-btn ${layout.explorerOpen ? "is-active" : ""}`}
              onClick={onToggleExplorer}
              title={layout.explorerOpen ? "Hide file explorer" : "Show file explorer"}
              aria-label={layout.explorerOpen ? "Hide file explorer" : "Show file explorer"}
              aria-pressed={layout.explorerOpen}
            >
              <PanelLeft size={15} />
            </button>
          )}

          <div className="ed-project-picker">
            <select
              className="ed-project-select"
              aria-label="Select project"
              value={activeProject?.id ?? ""}
              onChange={(e) => {
                const id = e.target.value;
                if (id === "__new__") {
                  setNewProjectOpen(true);
                  return;
                }
                if (id) onSelectProject(id);
              }}
            >
              {!projects.length && <option value="">No projects</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.localOnly ? " (local)" : ""}
                </option>
              ))}
              <option value="__new__">+ New project…</option>
            </select>
          </div>

          <button
            type="button"
            className="iconbtn ed-top-btn"
            title="New project"
            aria-label="New project"
            onClick={() => setNewProjectOpen((v) => !v)}
          >
            <Plus size={15} />
          </button>
          {activeProject && onRenameProject && (
            <button
              type="button"
              className="iconbtn ed-top-btn"
              title="Rename project"
              aria-label="Rename project"
              onClick={() =>
                setRenamingProject({ id: activeProject.id, name: activeProject.name })
              }
            >
              <Pencil size={13} />
            </button>
          )}
          {activeProject && onSetProjectHubOpen && (
            <button
              type="button"
              className={`iconbtn ed-top-btn ${showProjectHub ? "is-active" : ""}`}
              title="Projects hub"
              aria-label="Projects hub"
              aria-pressed={showProjectHub}
              onClick={() => onSetProjectHubOpen(!projectHubOpen)}
            >
              <FolderKanban size={14} />
            </button>
          )}
        </div>

        <div className="ed-topbar-right">
          <span
            className={`ed-sync-pill is-${hasConflict ? "error" : hasDirtyFiles ? "dirty" : syncMode}`}
            title={cloudNotice || syncLabel}
            aria-live="polite"
          >
            {syncLabel}
          </span>

          {activeProject && (
            <>
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip,application/zip"
                hidden
                onChange={(e) => {
                  void handleZipSelected(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className="iconbtn ed-top-btn"
                title="Import ZIP archive"
                aria-label="Import ZIP archive"
                disabled={importingZip}
                onClick={() => zipInputRef.current?.click()}
              >
                <Upload size={14} />
              </button>
              <button
                type="button"
                className="iconbtn ed-top-btn"
                title="Export project as ZIP"
                aria-label="Export project as ZIP"
                disabled={!files.some((f) => f.kind === "file")}
                onClick={() => void onExportZip()}
              >
                <Download size={14} />
              </button>
              <button
                type="button"
                className="iconbtn ed-top-btn"
                title="Delete project"
                aria-label="Delete project"
                onClick={() => setConfirmDeleteProject(true)}
              >
                <Trash2 size={14} />
              </button>
            </>
          )}

          {!isMobilePortrait && (
            <>
              <button
                type="button"
                className={`iconbtn ed-top-btn ${layout.panelLocked ? "is-active" : ""}`}
                title={
                  layout.panelLocked
                    ? "Unlock panel (allow auto-open/resize)"
                    : "Lock panel (prevent auto-override)"
                }
                aria-label={layout.panelLocked ? "Unlock panel" : "Lock panel"}
                aria-pressed={layout.panelLocked}
                onClick={onToggleLocked}
              >
                {layout.panelLocked ? <Lock size={14} /> : <Unlock size={14} />}
              </button>
              <button
                type="button"
                className="iconbtn ed-top-btn"
                title={layout.panelFullscreen ? "Exit fullscreen" : "Fullscreen editor"}
                aria-label={layout.panelFullscreen ? "Exit fullscreen" : "Fullscreen editor"}
                aria-pressed={layout.panelFullscreen}
                onClick={onToggleFullscreen}
              >
                {layout.panelFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
              <button
                type="button"
                className="iconbtn ed-top-btn"
                title="Close editor panel"
                aria-label="Close editor panel"
                onClick={onClose}
              >
                <X size={15} />
              </button>
            </>
          )}
        </div>
      </div>

      {/* Mobile Portrait Instant 3-Way Fullscreen Switcher */}
      {isMobilePortrait && activeProject && !showProjectHub && (
        <div className="ed-mobile-tabs" role="tablist" aria-label="Workspace views">
          <button
            type="button"
            role="tab"
            aria-selected={false}
            className="ed-mobile-tab"
            onClick={onClose}
          >
            <MessageSquare size={14} aria-hidden="true" />
            <span>Chat</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={layout.activeTab === "files"}
            className={`ed-mobile-tab ${layout.activeTab === "files" ? "is-active" : ""}`}
            onClick={() => onSetTab("files")}
          >
            <FolderKanban size={14} aria-hidden="true" />
            <span>Files ({files.filter((f) => f.kind === "file").length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={layout.activeTab === "editor"}
            className={`ed-mobile-tab ${layout.activeTab === "editor" ? "is-active" : ""}`}
            onClick={() => onSetTab("editor")}
          >
            <Code2 size={14} aria-hidden="true" />
            <span className="ed-mobile-tab-label">
              {activeFile ? baseName(activeFile.path) : "Editor"}
            </span>
          </button>
        </div>
      )}

      {/* Inline New Project Sheet */}
      {newProjectOpen && (
        <form className="ed-new-project-bar" onSubmit={(e) => void submitNewProject(e)}>
          <input
            type="text"
            className="field ed-np-input"
            aria-label="Project name"
            placeholder="Project name (e.g. my-app)"
            maxLength={120}
            autoFocus
            value={newProjectName}
            onChange={(e) => setNewProjectName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setNewProjectOpen(false);
            }}
          />
          <select
            className="field ed-np-select"
            aria-label="Project template"
            value={newProjectTemplate}
            onChange={(e) => setNewProjectTemplate(e.target.value as ProjectTemplateId)}
          >
            {PROJECT_TEMPLATES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
          <button
            type="submit"
            className="btn btn-sm btn-accent"
            disabled={!newProjectName.trim() || creatingProject}
          >
            {creatingProject ? "Creating…" : "Create"}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setNewProjectOpen(false)}
          >
            Cancel
          </button>
        </form>
      )}

      {/* Inline Rename Project Sheet */}
      {renamingProject && onRenameProject && (
        <form
          className="ed-new-project-bar"
          onSubmit={async (e) => {
            e.preventDefault();
            const clean = renamingProject.name.trim();
            if (!clean) return;
            const ok = await onRenameProject(renamingProject.id, clean);
            if (ok) setRenamingProject(null);
          }}
        >
          <input
            type="text"
            className="field ed-np-input"
            aria-label="Rename project"
            placeholder="Project name"
            maxLength={120}
            autoFocus
            value={renamingProject.name}
            onChange={(e) =>
              setRenamingProject({ ...renamingProject, name: e.target.value })
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") setRenamingProject(null);
            }}
          />
          <button
            type="submit"
            className="btn btn-sm btn-accent"
            disabled={!renamingProject.name.trim()}
          >
            Rename
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setRenamingProject(null)}
          >
            Cancel
          </button>
        </form>
      )}

      {(zipError || cloudNotice) && (
        <div className={`ed-notice-bar ${zipError ? "is-error" : ""}`} role="status">
          <span>{zipError || cloudNotice}</span>
          {zipError && (
            <button
              type="button"
              className="iconbtn ed-mini-btn"
              aria-label="Dismiss message"
              onClick={() => setZipError("")}
            >
              <X size={12} />
            </button>
          )}
        </div>
      )}

      {/* Main Body */}
      <input
        ref={importProjectInputRef}
        type="file"
        accept=".zip,application/zip"
        hidden
        aria-label="Import project ZIP archive"
        onChange={(e) => {
          void handleProjectZipSelected(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
      {showProjectHub ? (
        <div className="ed-empty-state">
          <div className="ed-empty-icon">
            <Code2 size={24} strokeWidth={1.6} aria-hidden="true" />
          </div>
          <h2>AI Code Editor</h2>
          <p className="muted">
            {loadingProjects
              ? "Loading your projects…"
              : "Create, open, or import a project to edit files alongside chat."}
          </p>
          <div className="ed-hub-actions">
            <button
              type="button"
              className="btn btn-accent"
              onClick={() => {
                setOpenPickerHint(false);
                setNewProjectOpen(true);
              }}
            >
              <Plus size={14} aria-hidden="true" />
              <span>New Project</span>
            </button>
            <button
              type="button"
              className="btn btn-outline"
              onClick={handleOpenProjectAction}
            >
              <FolderOpen size={14} aria-hidden="true" />
              <span>Open Project</span>
            </button>
            <button
              type="button"
              className="btn btn-outline"
              disabled={importingZip}
              onClick={() => {
                setOpenPickerHint(false);
                importProjectInputRef.current?.click();
              }}
            >
              <Upload size={14} aria-hidden="true" />
              <span>{importingZip ? "Importing…" : "Import Project"}</span>
            </button>
          </div>
          {activeProject && onSetProjectHubOpen && (
            <button
              type="button"
              className="btn btn-sm btn-ghost ed-hub-resume"
              onClick={() => onSetProjectHubOpen(false)}
            >
              <Code2 size={13} aria-hidden="true" />
              <span>Resume {activeProject.name}</span>
            </button>
          )}
          {openPickerHint && recentProjects.length === 0 && (
            <p className="muted ed-hub-hint" role="status">
              No saved projects yet. Create a new project or import a ZIP archive.
            </p>
          )}

          <div className="ed-recent-section" ref={recentSectionRef}>
            <div className="ed-recent-head">
              <h3>Recent Projects</h3>
              {recentProjects.length > 0 && (
                <span className="muted">{recentProjects.length}</span>
              )}
            </div>
            {loadingProjects && recentProjects.length === 0 ? (
              <p className="muted ed-recent-empty">Loading recent projects…</p>
            ) : recentProjects.length === 0 ? (
              <p className="muted ed-recent-empty">
                No recent projects yet.
              </p>
            ) : (
              <ul className="ed-recent-list" aria-label="Recent projects">
                {recentProjects.slice(0, 8).map((p) => {
                  const isCurrent = p.id === activeProject?.id;
                  return (
                    <li key={p.id} className="ed-recent-row">
                      <button
                        type="button"
                        className={`ed-recent-item ${isCurrent ? "is-current" : ""}`}
                        onClick={() => {
                          onSelectProject(p.id);
                          onSetProjectHubOpen?.(false);
                        }}
                      >
                        <FolderKanban size={15} strokeWidth={1.75} aria-hidden="true" />
                        <span className="ed-recent-meta">
                          <strong>{p.name}</strong>
                          <span>
                            {new Date(p.updatedAt || p.createdAt).toLocaleString(undefined, {
                              dateStyle: "medium",
                              timeStyle: "short",
                            })}
                            {p.localOnly ? " · Local" : ""}
                            {isCurrent ? " · Active" : ""}
                          </span>
                        </span>
                      </button>
                      {onRenameProject && (
                        <button
                          type="button"
                          className="iconbtn ed-mini-btn ed-recent-rename"
                          title={`Rename ${p.name}`}
                          aria-label={`Rename ${p.name}`}
                          onClick={() => setRenamingProject({ id: p.id, name: p.name })}
                        >
                          <Pencil size={12} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {recentProjects.length === 0 && (
            <div className="ed-template-grid">
              {PROJECT_TEMPLATES.slice(0, 4).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className="ed-template-card"
                  onClick={() => {
                    setNewProjectTemplate(t.id);
                    setNewProjectName(`${t.label.split(" ")[0]} Starter`);
                    setNewProjectOpen(true);
                  }}
                >
                  <strong>{t.label}</strong>
                  <span>{t.description}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="ed-body">
          {/* Desktop / Large Desktop Explorer */}
          {showExplorerSidebar && (
            <div
              className="ed-explorer-pane"
              style={{ width: `${layout.explorerWidth}px` }}
            >
              <FileExplorer
                files={files}
                activeFilePath={layout.activeFilePath}
                loading={loadingFiles}
                onSelectFile={onSelectFile}
                onCreateEntry={onCreateEntry}
                onRenamePath={onRenamePath}
                onDeletePath={onDeletePath}
                onDuplicatePath={onDuplicatePath}
                onCopyPathTo={onCopyPathTo}
              />
            </div>
          )}

          {/* Laptop / Tablet / Landscape Overlay Explorer Drawer */}
          {showExplorerDrawer && (
            <div className="ed-explorer-drawer" role="dialog" aria-label="File explorer">
              <FileExplorer
                files={files}
                activeFilePath={layout.activeFilePath}
                loading={loadingFiles}
                onSelectFile={(path) => {
                  onSelectFile(path);
                  onToggleExplorer();
                }}
                onCreateEntry={onCreateEntry}
                onRenamePath={onRenamePath}
                onDeletePath={onDeletePath}
                onDuplicatePath={onDuplicatePath}
                onCopyPathTo={onCopyPathTo}
              />
            </div>
          )}

          {/* Mobile Portrait Full Files View */}
          {isMobilePortrait && layout.activeTab === "files" ? (
            <div className="ed-mobile-files-view">
              <FileExplorer
                files={files}
                activeFilePath={layout.activeFilePath}
                loading={loadingFiles}
                onSelectFile={(path) => {
                  onSelectFile(path);
                  onSetTab("editor");
                }}
                onCreateEntry={onCreateEntry}
                onRenamePath={onRenamePath}
                onDeletePath={onDeletePath}
                onDuplicatePath={onDuplicatePath}
                onCopyPathTo={onCopyPathTo}
              />
            </div>
          ) : (
            <div className="ed-editor-column">
              {/* Multi-file Tabs */}
              <div className="ed-tabs-bar" role="tablist" aria-label="Open files">
                {layout.openFilePaths.map((path) => {
                  const entry = files.find((f) => f.path === path);
                  const active = layout.activeFilePath === path;
                  return (
                    <div
                      key={path}
                      className={`ed-tab ${active ? "is-active" : ""}`}
                      role="presentation"
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className="ed-tab-btn"
                        title={path}
                        onClick={() => onSelectFile(path)}
                      >
                        <span className="ed-tab-label">{baseName(path)}</span>
                        {entry?.dirty && (
                          <span className="ed-dirty-dot" aria-label="Unsaved" />
                        )}
                      </button>
                      <button
                        type="button"
                        className="iconbtn ed-tab-close"
                        aria-label={`Close ${baseName(path)}`}
                        onClick={() => {
                          if (entry?.dirty) {
                            setConfirmCloseDirtyTab(path);
                          } else {
                            onCloseFile(path);
                          }
                        }}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>

              {/* Editor Action Sub-bar */}
              {activeFile && (
                <div className="ed-subbar">
                  <span className="ed-breadcrumb" title={activeFile.path}>
                    {activeFile.path}
                  </span>
                  <div className="ed-subbar-actions">
                    <button
                      type="button"
                      className="ed-chip-btn"
                      title="Find and replace (Ctrl/Cmd+F)"
                      aria-label="Find and replace"
                      onClick={() => handleRef.current?.openSearch()}
                    >
                      <Search size={12} aria-hidden="true" />
                      <span>Find</span>
                    </button>
                    <button
                      type="button"
                      className={`ed-chip-btn ${isFileAttached ? "is-active" : ""}`}
                      title="Attach this file as chat context"
                      onClick={() => onAttachFileToChat(activeFile)}
                    >
                      {isFileAttached ? <Check size={12} /> : <MessageSquare size={12} />}
                      <span>{isFileAttached ? "In chat" : "Add to chat"}</span>
                    </button>
                    {selection && selection.filePath === activeFile.path && (
                      <button
                        type="button"
                        className="ed-chip-btn is-accent"
                        title="Attach selected lines to chat"
                        onClick={() => onAttachSelectionToChat(selection)}
                      >
                        <Code2 size={12} aria-hidden="true" />
                        <span>
                          Lines {selection.startLine}–{selection.endLine}
                        </span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="iconbtn ed-mini-btn"
                      title="Save file (Ctrl/Cmd+S)"
                      aria-label="Save file"
                      onClick={() => onSaveFile(activeFile.path)}
                    >
                      <Save size={13} />
                    </button>
                    <button
                      type="button"
                      className={`iconbtn ed-mini-btn ${historyOpen ? "is-active" : ""}`}
                      title="File revision history"
                      aria-label="File revision history"
                      aria-pressed={historyOpen}
                      onClick={() => {
                        const next = !historyOpen;
                        setHistoryOpenKey(next ? activeHistoryKey : null);
                        if (next) void onLoadRevisions(activeFile.path);
                      }}
                    >
                      <History size={13} />
                    </button>
                  </div>
                </div>
              )}

              {/* Revision History Drawer */}
              {historyOpen && activeFile && (
                <div className="ed-history-drawer" role="region" aria-label="Revision history">
                  <div className="ed-history-head">
                    <strong>Revisions · {baseName(activeFile.path)}</strong>
                    <button
                      type="button"
                      className="iconbtn ed-mini-btn"
                      aria-label="Close revisions"
                      onClick={() => setHistoryOpenKey(null)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                  {loadingRevisions ? (
                    <p className="muted ed-history-note">Loading revisions…</p>
                  ) : revisions.length === 0 ? (
                    <p className="muted ed-history-note">
                      {activeProject.localOnly || syncMode === "local"
                        ? "Revision history is stored in Supabase once the editor migration is applied."
                        : "No previous revisions recorded yet. Edit and save to create history."}
                    </p>
                  ) : (
                    <ul className="ed-history-list">
                      {revisions.map((rev) => (
                        <li key={rev.id} className="ed-history-item">
                          <div>
                            <strong>r{rev.revision}</strong>
                            <span className="muted">
                              {new Date(rev.createdAt).toLocaleString()} · {formatBytes(rev.byteSize)}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm btn-outline"
                            onClick={async () => {
                              const ok = await onRestoreRevision(activeFile.path, rev.revision);
                              if (ok) setHistoryOpenKey(null);
                            }}
                          >
                            Restore
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Conflict Resolution Banner */}
              {activeFile?.syncStatus === "conflict" && (
                <div className="ed-conflict-bar" role="alert">
                  <span>
                    Revision conflict on <strong>{baseName(activeFile.path)}</strong> — modified elsewhere.
                  </span>
                  <div className="ed-conflict-actions">
                    {onResolveConflictLoadCloud && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline"
                        onClick={() => void onResolveConflictLoadCloud(activeFile.path)}
                      >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>Load Cloud</span>
                      </button>
                    )}
                    {onResolveConflictOverwriteCloud && (
                      <button
                        type="button"
                        className="btn btn-sm btn-accent"
                        onClick={() => void onResolveConflictOverwriteCloud(activeFile.path)}
                      >
                        <span>Overwrite Cloud</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* CodeMirror 6 Host */}
              <div className="ed-editor-stage">
                {activeFile ? (
                  activeFile.loaded === false && !activeFile.dirty ? (
                    <div className="ed-placeholder">Loading file content…</div>
                  ) : (
                    <CodeEditor
                      key={`${activeProject.id}:${activeFile.path}`}
                      filePath={activeFile.path}
                      value={activeFile.content}
                      language={activeFile.language}
                      theme={theme}
                      initialScroll={layout.scrollPositions[activeFile.path]}
                      onChange={(next) => onChangeFile(activeFile.path, next)}
                      onSave={() => onSaveFile(activeFile.path)}
                      onCursorChange={setCursor}
                      onSelectionChange={onSelectionChange}
                      onScrollSave={onScrollSave}
                      handleRef={handleRef}
                    />
                  )
                ) : (
                  <div className="ed-placeholder">
                    <p className="muted">Select a file from the explorer or create a new file.</p>
                    {!layout.explorerOpen && !isMobilePortrait && (
                      <button
                        type="button"
                        className="btn btn-sm btn-outline"
                        onClick={onToggleExplorer}
                      >
                        <PanelLeft size={13} aria-hidden="true" />
                        <span>Open Explorer</span>
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Honest Minimal Status Bar */}
              <div className="ed-statusbar" aria-label="Editor status">
                <div className="ed-status-left">
                  <span>{activeFile ? languageDisplayLabel(activeFile.language) : "Ready"}</span>
                  {activeFile && (
                    <>
                      <span>
                        Ln {cursor.line}, Col {cursor.column}
                      </span>
                      <span>{cursor.lineCount} {cursor.lineCount === 1 ? "line" : "lines"}</span>
                      {cursor.selectedChars > 0 && (
                        <span>({cursor.selectedChars} sel)</span>
                      )}
                    </>
                  )}
                </div>
                <div className="ed-status-right">
                  <span className="ed-status-sync">{syncLabel}</span>
                  {activeFile && <span>{formatBytes(activeFile.byteSize)}</span>}
                  {activeFile && activeFile.revision > 0 && (
                    <span>r{activeFile.revision}</span>
                  )}
                  <span>UTF-8</span>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmDeleteProject}
        title="Delete project?"
        description={`Permanently delete "${activeProject?.name ?? ""}" and all of its files and revisions?`}
        confirmLabel="Delete project"
        destructive
        onCancel={() => setConfirmDeleteProject(false)}
        onConfirm={async () => {
          setConfirmDeleteProject(false);
          if (activeProject) await onDeleteProject(activeProject.id);
        }}
      />
      <ConfirmDialog
        open={Boolean(confirmCloseDirtyTab)}
        title="Unsaved changes"
        description={`"${confirmCloseDirtyTab ? baseName(confirmCloseDirtyTab) : ""}" has unsaved changes. Save before closing, or discard?`}
        confirmLabel="Save & Close"
        onCancel={() => setConfirmCloseDirtyTab(null)}
        onConfirm={async () => {
          const path = confirmCloseDirtyTab;
          setConfirmCloseDirtyTab(null);
          if (path) {
            onSaveFile(path);
            onCloseFile(path);
          }
        }}
      />
    </aside>
  );
}
