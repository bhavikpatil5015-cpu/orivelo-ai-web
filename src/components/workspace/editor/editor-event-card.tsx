"use client";

import { memo, useMemo } from "react";
import {
  CheckCircle2,
  Code2,
  FileCode2,
  FilePlus2,
  FolderOpen,
  FolderPlus,
  GitCompare,
  ListTree,
  PanelRightOpen,
  Save,
  Search,
  Trash2,
  AlertCircle,
} from "lucide-react";
import { parseEditorEvent, type EditorEvent } from "@/lib/editor/events";

export const EditorEventCard = memo(function EditorEventCard({
  rawJson,
  onAction,
}: {
  rawJson: string;
  onAction?: (event: EditorEvent) => void;
}) {
  const event = useMemo(() => parseEditorEvent(rawJson), [rawJson]);
  if (!event) return null;

  const isVerified = event.status === "verified";
  const isFailed = event.status === "failed";

  const icon = isVerified ? (
    <CheckCircle2 size={14} aria-hidden="true" />
  ) : isFailed ? (
    <AlertCircle size={14} aria-hidden="true" />
  ) : event.type === "create_project" ? (
    <FolderPlus size={14} aria-hidden="true" />
  ) : event.type === "open_project" ? (
    <FolderOpen size={14} aria-hidden="true" />
  ) : event.type === "list_files" ? (
    <ListTree size={14} aria-hidden="true" />
  ) : event.type === "search_files" ? (
    <Search size={14} aria-hidden="true" />
  ) : event.type === "create_file" ? (
    <FilePlus2 size={14} aria-hidden="true" />
  ) : event.type === "propose_edits" ? (
    <GitCompare size={14} aria-hidden="true" />
  ) : event.type === "delete_file" ? (
    <Trash2 size={14} aria-hidden="true" />
  ) : event.type === "save_file" ? (
    <Save size={14} aria-hidden="true" />
  ) : event.type === "open_file" || event.type === "read_file" || event.type === "edit_file" ? (
    <FileCode2 size={14} aria-hidden="true" />
  ) : (
    <PanelRightOpen size={14} aria-hidden="true" />
  );

  const title = (() => {
    switch (event.type) {
      case "create_project":
        return isVerified ? `Project created: ${event.name}` : `Create project: ${event.name}`;
      case "open_project":
        return `Open project: ${event.name ?? event.projectId ?? "selected"}`;
      case "list_files":
        return "Project files";
      case "search_files":
        return isVerified
          ? `Searched: ${event.query}`
          : `Search: ${event.query}`;
      case "create_file":
        return isVerified ? `Created ${event.path}` : `Create ${event.path}`;
      case "read_file":
        return `Read ${event.path}`;
      case "edit_file":
        return isVerified ? `Updated ${event.path}` : `Edit ${event.path}`;
      case "rename_file":
        return isVerified
          ? `Renamed ${event.oldPath} → ${event.newPath}`
          : `Rename ${event.oldPath} → ${event.newPath}`;
      case "delete_file":
        return isVerified ? `Deleted ${event.path}` : `Delete ${event.path}`;
      case "propose_edits":
        return isVerified
          ? `Applied ${event.changes.length} file change${event.changes.length === 1 ? "" : "s"}`
          : `Proposed ${event.changes.length} file change${event.changes.length === 1 ? "" : "s"}`;
      case "save_file":
        return isVerified
          ? `Saved ${event.path ?? "changes"}`
          : `Save ${event.path ?? "changes"}`;
      case "open_file":
        return `Open ${event.path}${event.line ? `:${event.line}` : ""}`;
      case "run_file":
        return isVerified
          ? `Executed ${event.path}`
          : isFailed
            ? `Execution failed: ${event.path}`
            : `Static check / run: ${event.path}`;
      case "run_tests":
        return isVerified
          ? "Tests executed & passed"
          : isFailed
            ? "Tests failed"
            : "Static check only (not executed)";
      case "navigate_panel":
        return `Switch to ${event.panel} view`;
    }
  })();

  const cta = (() => {
    switch (event.type) {
      case "create_project":
        return isVerified ? "Open in Editor" : "Create in Editor";
      case "open_project":
        return "Open Project";
      case "list_files":
        return "Show Files";
      case "search_files":
        return "Show Files";
      case "create_file":
        return isVerified ? "Open File" : "Create File";
      case "read_file":
        return "Open File";
      case "edit_file":
        return isVerified ? "Open File" : "Apply Edit";
      case "rename_file":
        return isVerified ? "Open File" : "Rename File";
      case "delete_file":
        return isVerified ? "Open Editor" : "Review Delete";
      case "propose_edits":
        return isVerified ? "Open Editor" : "Review Diff";
      case "save_file":
        return isVerified ? "Open Editor" : "Save Now";
      case "open_file":
        return "Open File";
      case "run_file":
        return isVerified ? "Run Again" : "Run File";
      case "run_tests":
        return isVerified ? "Re-run Tests" : "Run Tests";
      case "navigate_panel":
        return "Open Panel";
    }
  })();

  const actionToRun: EditorEvent =
    isVerified && event.type === "create_project" && event.projectId
      ? { type: "open_project", projectId: event.projectId, name: event.name }
      : isVerified &&
          (event.type === "create_file" || event.type === "edit_file")
        ? { type: "open_file", projectId: event.projectId, path: event.path }
        : isVerified && event.type === "search_files"
          ? { type: "navigate_panel", panel: "files" }
        : isVerified && event.type === "rename_file"
          ? { type: "open_file", projectId: event.projectId, path: event.newPath }
          : isVerified && (event.type === "delete_file" || event.type === "propose_edits")
            ? { type: "navigate_panel", panel: "editor" }
            : event;

  return (
    <div
      className={`ed-event-card ${isVerified ? "is-verified" : isFailed ? "is-failed" : ""}`}
      role="region"
      aria-label="Editor action"
    >
      <div className="ed-event-card-info">
        <span className="ed-event-card-icon">{icon}</span>
        <div className="ed-event-card-text">
          <strong>{title}</strong>
          {event.summary && <span>{event.summary}</span>}
        </div>
      </div>
      {onAction && !isFailed && (
        <button
          type="button"
          className="btn btn-sm btn-outline ed-event-card-btn"
          onClick={() => onAction(actionToRun)}
        >
          <Code2 size={12} aria-hidden="true" />
          <span>{cta}</span>
        </button>
      )}
    </div>
  );
});
