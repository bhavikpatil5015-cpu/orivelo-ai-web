"use client";

import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FileJson,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  Pencil,
  Search,
  Trash2,
  Check,
  X,
  CornerUpRight,
} from "lucide-react";
import {
  buildFileTree,
  isDescendantPath,
  parentDir,
  validateEditorPath,
} from "@/lib/editor/paths";
import type { EditorFileEntry, EditorTreeNode } from "@/lib/editor/types";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

function fileIcon(name: string, lang?: string) {
  if (lang === "json" || name.endsWith(".json")) {
    return <FileJson size={13} className="ed-tree-icon" aria-hidden="true" />;
  }
  if (lang === "markdown" || lang === "plaintext" || name.endsWith(".md")) {
    return <FileText size={13} className="ed-tree-icon" aria-hidden="true" />;
  }
  return <FileCode2 size={13} className="ed-tree-icon" aria-hidden="true" />;
}

export function FileExplorer({
  files,
  activeFilePath,
  loading,
  onSelectFile,
  onCreateEntry,
  onRenamePath,
  onDeletePath,
}: {
  files: EditorFileEntry[];
  activeFilePath: string | null;
  loading: boolean;
  onSelectFile: (path: string) => void;
  onCreateEntry: (path: string, kind: "file" | "folder") => Promise<unknown>;
  onRenamePath: (oldPath: string, newPath: string) => Promise<unknown>;
  onDeletePath: (path: string) => Promise<unknown>;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ src: true });
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState<{
    kind: "file" | "folder";
    parent: string;
    name: string;
  } | null>(null);
  const [renaming, setRenaming] = useState<{ oldPath: string; value: string } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ path: string; kind: "file" | "folder" } | null>(null);
  const [dragPath, setDragPath] = useState<string | null>(null);
  const [dropFolder, setDropFolder] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState("");

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.path.toLowerCase().includes(q));
  }, [files, query]);

  const tree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);

  const folderPaths = useMemo(() => {
    const set = new Set<string>([""]);
    for (const f of files) {
      if (f.kind === "folder") set.add(f.path);
      const p = parentDir(f.path);
      if (p) set.add(p);
    }
    return Array.from(set).sort();
  }, [files]);

  function toggleFolder(path: string) {
    setExpanded((prev) => ({ ...prev, [path]: !(prev[path] ?? false) }));
  }

  async function submitCreate() {
    if (!creating) return;
    const rawName = creating.name.trim();
    if (!rawName) {
      setCreating(null);
      return;
    }
    const targetPath = creating.parent ? `${creating.parent}/${rawName}` : rawName;
    const check = validateEditorPath(targetPath);
    if (!check.ok) {
      setErrorMsg(check.reason);
      return;
    }
    setErrorMsg("");
    await onCreateEntry(check.path, creating.kind);
    if (creating.kind === "folder") {
      setExpanded((prev) => ({ ...prev, [check.path]: true }));
    } else {
      const p = parentDir(check.path);
      if (p) setExpanded((prev) => ({ ...prev, [p]: true }));
      onSelectFile(check.path);
    }
    setCreating(null);
  }

  async function submitRename() {
    if (!renaming) return;
    const val = renaming.value.trim();
    if (!val || val === renaming.oldPath) {
      setRenaming(null);
      setErrorMsg("");
      return;
    }
    const check = validateEditorPath(val);
    if (!check.ok) {
      setErrorMsg(check.reason);
      return;
    }
    setErrorMsg("");
    await onRenamePath(renaming.oldPath, check.path);
    setRenaming(null);
  }

  async function handleDropOnFolder(targetFolder: string) {
    setDropFolder(null);
    if (!dragPath) return;
    const moving = dragPath;
    setDragPath(null);
    if (moving === targetFolder || isDescendantPath(targetFolder, moving)) return;
    const base = moving.split("/").pop() ?? moving;
    const nextPath = targetFolder ? `${targetFolder}/${base}` : base;
    if (nextPath !== moving) {
      await onRenamePath(moving, nextPath);
      if (targetFolder) setExpanded((prev) => ({ ...prev, [targetFolder]: true }));
    }
  }

  function renderNode(node: EditorTreeNode, depth: number) {
    const isFolder = node.kind === "folder";
    const isOpen = isFolder && (Boolean(query.trim()) || (expanded[node.path] ?? depth < 1));
    const isActive = !isFolder && activeFilePath === node.path;
    const isRenaming = renaming?.oldPath === node.path;
    const isDropTarget = isFolder && dropFolder === node.path;

    if (isRenaming) {
      return (
        <form
          key={node.path}
          className="ed-tree-input-row"
          style={{ paddingInlineStart: `${8 + depth * 12}px` }}
          onSubmit={(e) => {
            e.preventDefault();
            void submitRename();
          }}
        >
          <input
            type="text"
            className="ed-inline-input"
            aria-label={`Rename ${node.name}`}
            value={renaming.value}
            autoFocus
            onChange={(e) => setRenaming({ ...renaming, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setRenaming(null);
                setErrorMsg("");
              }
            }}
          />
          <button type="submit" className="iconbtn ed-mini-btn" aria-label="Confirm rename">
            <Check size={12} />
          </button>
          <button
            type="button"
            className="iconbtn ed-mini-btn"
            aria-label="Cancel rename"
            onClick={() => {
              setRenaming(null);
              setErrorMsg("");
            }}
          >
            <X size={12} />
          </button>
        </form>
      );
    }

    return (
      <div
        key={node.path}
        onDragOver={(e) => {
          if (!isFolder || !dragPath) return;
          e.preventDefault();
          setDropFolder(node.path);
        }}
        onDragLeave={() => {
          if (dropFolder === node.path) setDropFolder(null);
        }}
        onDrop={(e) => {
          if (!isFolder) return;
          e.preventDefault();
          e.stopPropagation();
          void handleDropOnFolder(node.path);
        }}
      >
        <div
          className={`ed-tree-row ${isActive ? "is-active" : ""} ${isDropTarget ? "is-drop-target" : ""}`}
          style={{ paddingInlineStart: `${8 + depth * 12}px` }}
          draggable
          onDragStart={(e) => {
            setDragPath(node.path);
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", node.path);
          }}
          onDragEnd={() => {
            setDragPath(null);
            setDropFolder(null);
          }}
        >
          <button
            type="button"
            className="ed-tree-btn"
            onClick={() => (isFolder ? toggleFolder(node.path) : onSelectFile(node.path))}
            title={node.path}
            aria-current={isActive ? "true" : undefined}
            aria-expanded={isFolder ? isOpen : undefined}
          >
            {isFolder ? (
              <>
                {isOpen ? (
                  <ChevronDown size={12} className="ed-tree-chevron" aria-hidden="true" />
                ) : (
                  <ChevronRight size={12} className="ed-tree-chevron" aria-hidden="true" />
                )}
                {isOpen ? (
                  <FolderOpen size={13} className="ed-tree-icon" aria-hidden="true" />
                ) : (
                  <Folder size={13} className="ed-tree-icon" aria-hidden="true" />
                )}
              </>
            ) : (
              <>
                <span className="ed-tree-spacer" aria-hidden="true" />
                {fileIcon(node.name, node.language)}
              </>
            )}
            <span className="ed-tree-label">{node.name}</span>
            {node.dirty && (
              <span className="ed-dirty-dot" title="Unsaved changes" aria-label="Unsaved" />
            )}
          </button>

          <div className="ed-tree-actions">
            {isFolder && (
              <button
                type="button"
                className="iconbtn ed-mini-btn"
                title={`New file in ${node.name}`}
                aria-label={`New file in ${node.name}`}
                onClick={() => {
                  setExpanded((prev) => ({ ...prev, [node.path]: true }));
                  setCreating({ kind: "file", parent: node.path, name: "" });
                  setErrorMsg("");
                }}
              >
                <FilePlus2 size={11} />
              </button>
            )}
            <button
              type="button"
              className="iconbtn ed-mini-btn"
              title={`Rename or move ${node.name}`}
              aria-label={`Rename or move ${node.name}`}
              onClick={() => {
                setRenaming({ oldPath: node.path, value: node.path });
                setErrorMsg("");
              }}
            >
              <Pencil size={11} />
            </button>
            <button
              type="button"
              className="iconbtn ed-mini-btn"
              title={`Delete ${node.name}`}
              aria-label={`Delete ${node.name}`}
              onClick={() => setDeleteTarget({ path: node.path, kind: node.kind })}
            >
              <Trash2 size={11} />
            </button>
          </div>
        </div>

        {isFolder && isOpen && (
          <div role="group">
            {node.children.map((child) => renderNode(child, depth + 1))}
          </div>
        )}
      </div>
    );
  }

  return (
    <div
      className={`ed-explorer ${dropFolder === "" ? "is-drop-root" : ""}`}
      aria-label="Project files"
      onDragOver={(e) => {
        if (!dragPath) return;
        e.preventDefault();
        setDropFolder("");
      }}
      onDrop={(e) => {
        e.preventDefault();
        void handleDropOnFolder("");
      }}
    >
      <div className="ed-explorer-head">
        <span className="ed-explorer-title">Files</span>
        <div className="ed-explorer-head-actions">
          <button
            type="button"
            className="iconbtn ed-mini-btn"
            title="New file"
            aria-label="New file"
            onClick={() => {
              setCreating({ kind: "file", parent: "", name: "" });
              setErrorMsg("");
            }}
          >
            <FilePlus2 size={14} />
          </button>
          <button
            type="button"
            className="iconbtn ed-mini-btn"
            title="New folder"
            aria-label="New folder"
            onClick={() => {
              setCreating({ kind: "folder", parent: "", name: "" });
              setErrorMsg("");
            }}
          >
            <FolderPlus size={14} />
          </button>
        </div>
      </div>

      <div className="ed-explorer-search">
        <Search size={12} aria-hidden="true" className="ed-search-icon" />
        <input
          type="text"
          className="ed-search-input"
          aria-label="Filter project files"
          placeholder="Filter files…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query && (
          <button
            type="button"
            className="iconbtn ed-mini-btn"
            aria-label="Clear filter"
            onClick={() => setQuery("")}
          >
            <X size={11} />
          </button>
        )}
      </div>

      {errorMsg && (
        <p className="ed-explorer-error" role="alert">
          {errorMsg}
        </p>
      )}

      {creating && (
        <form
          className="ed-create-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCreate();
          }}
        >
          <div className="ed-create-meta">
            <CornerUpRight size={11} aria-hidden="true" />
            <span>
              New {creating.kind}
              {creating.parent ? ` in ${creating.parent}/` : ""}
            </span>
          </div>
          {folderPaths.length > 1 && (
            <select
              className="ed-inline-select"
              aria-label="Target folder"
              value={creating.parent}
              onChange={(e) => setCreating({ ...creating, parent: e.target.value })}
            >
              {folderPaths.map((fp) => (
                <option key={fp || "__root"} value={fp}>
                  {fp || "/ (root)"}
                </option>
              ))}
            </select>
          )}
          <div className="ed-tree-input-row">
            <input
              type="text"
              className="ed-inline-input"
              aria-label={`New ${creating.kind} path`}
              placeholder={creating.kind === "file" ? "src/utils.ts" : "src/components"}
              value={creating.name}
              autoFocus
              onChange={(e) => setCreating({ ...creating, name: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setCreating(null);
                  setErrorMsg("");
                }
              }}
            />
            <button type="submit" className="iconbtn ed-mini-btn" aria-label="Create">
              <Check size={12} />
            </button>
            <button
              type="button"
              className="iconbtn ed-mini-btn"
              aria-label="Cancel create"
              onClick={() => {
                setCreating(null);
                setErrorMsg("");
              }}
            >
              <X size={12} />
            </button>
          </div>
        </form>
      )}

      <div className="ed-tree-scroll" role="tree" aria-label="File tree">
        {loading && !files.length ? (
          <p className="ed-tree-empty">Loading files…</p>
        ) : tree.length === 0 ? (
          <p className="ed-tree-empty">
            {query.trim() ? "No matching files." : "No files yet. Create one above."}
          </p>
        ) : (
          tree.map((node) => renderNode(node, 0))
        )}
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={`Delete ${deleteTarget?.kind === "folder" ? "folder" : "file"}?`}
        description={
          deleteTarget?.kind === "folder"
            ? `Delete "${deleteTarget.path}" and everything inside it? This cannot be undone.`
            : `Delete "${deleteTarget?.path}" from this project?`
        }
        confirmLabel="Delete"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          const t = deleteTarget;
          setDeleteTarget(null);
          if (t) await onDeletePath(t.path);
        }}
      />
    </div>
  );
}
