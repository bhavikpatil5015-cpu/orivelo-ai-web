"use client";

import { memo, useMemo } from "react";
import { Code2, FileCode2, FolderPlus, PanelRightOpen } from "lucide-react";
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

  const icon =
    event.type === "create_project" ? (
      <FolderPlus size={14} aria-hidden="true" />
    ) : event.type === "open_file" ? (
      <FileCode2 size={14} aria-hidden="true" />
    ) : (
      <PanelRightOpen size={14} aria-hidden="true" />
    );

  const title =
    event.type === "create_project"
      ? `Create project: ${event.name}`
      : event.type === "open_file"
        ? `Open ${event.path}${event.line ? `:${event.line}` : ""}`
        : `Switch to ${event.panel} view`;

  const cta =
    event.type === "create_project"
      ? "Create in Editor"
      : event.type === "open_file"
        ? "Open File"
        : "Open Panel";

  return (
    <div className="ed-event-card" role="region" aria-label="Editor action">
      <div className="ed-event-card-info">
        <span className="ed-event-card-icon">{icon}</span>
        <div className="ed-event-card-text">
          <strong>{title}</strong>
          {event.summary && <span>{event.summary}</span>}
        </div>
      </div>
      {onAction && (
        <button
          type="button"
          className="btn btn-sm btn-outline ed-event-card-btn"
          onClick={() => onAction(event)}
        >
          <Code2 size={12} aria-hidden="true" />
          <span>{cta}</span>
        </button>
      )}
    </div>
  );
});
