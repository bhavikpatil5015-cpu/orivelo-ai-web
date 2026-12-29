"use client";

import { useMemo, useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  FileCode2,
  GitCompare,
  History,
  RotateCcw,
  X,
} from "lucide-react";
import type {
  EditorCheckpoint,
  MultiFileApplyProgress,
  MultiFileEditProposal,
  PreparedFileChange,
} from "@/lib/editor/types";

export interface DiffReviewPanelProps {
  proposal: MultiFileEditProposal | null;
  progress: MultiFileApplyProgress | null;
  checkpoints: ReadonlyArray<EditorCheckpoint>;
  showCheckpoints: boolean;
  onCloseCheckpoints: () => void;
  onAcceptProposal: (
    selectedPaths: string[],
    overwriteConflicts: boolean,
  ) => void;
  onRejectProposal: () => void;
  onCancelApply: () => void;
  onRollbackCheckpoint: (checkpointId: string) => void;
  onOpenFile?: (path: string) => void;
}

const OP_LABEL: Record<PreparedFileChange["operation"], string> = {
  create: "CREATE",
  modify: "MODIFY",
  rename: "RENAME",
  delete: "DELETE",
};

export function DiffReviewPanel({
  proposal,
  progress,
  checkpoints,
  showCheckpoints,
  onCloseCheckpoints,
  onAcceptProposal,
  onRejectProposal,
  onCancelApply,
  onRollbackCheckpoint,
  onOpenFile,
}: DiffReviewPanelProps) {
  const prepared = useMemo(() => proposal?.prepared ?? [], [proposal]);
  const [selectedMap, setSelectedMap] = useState<Record<string, boolean>>({});
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const [overwriteConflicts, setOverwriteConflicts] = useState(false);

  const isSelected = (item: PreparedFileChange) =>
    selectedMap[item.path] !== undefined ? selectedMap[item.path]! : item.selected;

  const isExpanded = (item: PreparedFileChange, index: number) =>
    expandedMap[item.path] !== undefined ? expandedMap[item.path]! : index === 0;

  const selectedPaths = prepared.filter(isSelected).map((p) => p.path);
  const totalAdditions = prepared.reduce((acc, c) => acc + c.additions, 0);
  const totalDeletions = prepared.reduce((acc, c) => acc + c.deletions, 0);
  const hasOverwriteableConflicts = prepared.some(
    (p) => isSelected(p) && !p.error && (p.dirtyConflict || p.revisionConflict),
  );
  const hasHardErrors = prepared.some((p) => isSelected(p) && Boolean(p.error));
  const isApplying =
    progress?.status === "applying" || progress?.status === "rolling_back";

  if (!proposal && !showCheckpoints) return null;

  return (
    <div className="ed-diff-overlay" role="region" aria-label="Multi-file diff review and checkpoints">
      {proposal && (
        <div className="ed-diff-card">
          <div className="ed-diff-header">
            <div className="ed-diff-title-row">
              <GitCompare size={15} aria-hidden="true" />
              <strong>Proposed Multi-File Changes</strong>
              <span className="ed-diff-stats">
                {prepared.length} file{prepared.length === 1 ? "" : "s"} ·{" "}
                <span className="ed-diff-add">+{totalAdditions}</span>{" "}
                <span className="ed-diff-del">-{totalDeletions}</span>
              </span>
            </div>
            <button
              type="button"
              className="ed-mini-btn"
              onClick={onRejectProposal}
              disabled={isApplying}
              aria-label="Reject and close proposal"
              title="Reject proposal"
            >
              <X size={14} />
            </button>
          </div>

          {proposal.summary && (
            <p className="ed-diff-summary">{proposal.summary}</p>
          )}

          {(proposal.conflicts?.length ?? 0) > 0 && (
            <div className="ed-diff-conflict-box" role="alert">
              <AlertTriangle size={14} aria-hidden="true" />
              <div>
                <strong>Conflicts detected</strong>
                <ul>
                  {proposal.conflicts!.slice(0, 5).map((c, idx) => (
                    <li key={`${c.path}-${idx}`}>{c.message}</li>
                  ))}
                </ul>
                {hasOverwriteableConflicts && !hasHardErrors && (
                  <label className="ed-diff-overwrite-toggle">
                    <input
                      type="checkbox"
                      checked={overwriteConflicts}
                      onChange={(e) => setOverwriteConflicts(e.target.checked)}
                    />
                    <span>Overwrite unsaved local edits / revision mismatch</span>
                  </label>
                )}
              </div>
            </div>
          )}

          {isApplying && progress && (
            <div className="ed-progress-bar-wrap" role="status">
              <div className="ed-progress-row">
                <span>
                  {progress.status === "rolling_back"
                    ? progress.error || "Rolling back changes..."
                    : `Applying ${progress.completed + 1}/${progress.total}: ${progress.currentPath ?? ""}`}
                </span>
                {progress.status === "applying" && (
                  <button
                    type="button"
                    className="ed-chip-btn"
                    onClick={onCancelApply}
                  >
                    Cancel
                  </button>
                )}
              </div>
              <div className="ed-progress-track">
                <div
                  className="ed-progress-fill"
                  style={{
                    width: `${progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0}%`,
                  }}
                />
              </div>
            </div>
          )}

          <div className="ed-diff-files">
            {prepared.map((item, idx) => {
              const expanded = isExpanded(item, idx);
              const checked = isSelected(item);
              return (
                <div
                  key={item.path}
                  className={`ed-diff-file ${item.error ? "has-error" : ""}`}
                >
                  <div className="ed-diff-file-head">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={Boolean(item.error) || isApplying}
                      aria-label={`Include ${item.path}`}
                      onChange={(e) =>
                        setSelectedMap((prev) => ({
                          ...prev,
                          [item.path]: e.target.checked,
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="ed-diff-file-toggle"
                      onClick={() =>
                        setExpandedMap((prev) => ({
                          ...prev,
                          [item.path]: !expanded,
                        }))
                      }
                    >
                      {expanded ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )}
                      <span className={`ed-op-badge op-${item.operation}`}>
                        {OP_LABEL[item.operation]}
                      </span>
                      <span className="ed-diff-file-path">
                        {item.operation === "rename" && item.targetPath
                          ? `${item.path} → ${item.targetPath}`
                          : item.path}
                      </span>
                    </button>
                    <span className="ed-diff-file-meta">
                      {item.additions > 0 && (
                        <span className="ed-diff-add">+{item.additions}</span>
                      )}
                      {item.deletions > 0 && (
                        <span className="ed-diff-del">-{item.deletions}</span>
                      )}
                      {onOpenFile && item.operation !== "create" && (
                        <button
                          type="button"
                          className="ed-mini-btn"
                          onClick={() => onOpenFile(item.path)}
                          title={`Open ${item.path}`}
                          aria-label={`Open ${item.path}`}
                        >
                          <FileCode2 size={12} />
                        </button>
                      )}
                    </span>
                  </div>

                  {((item.impactedBy?.length ?? 0) > 0 || item.reason || item.error) && (
                    <div className="ed-diff-file-notes">
                      {item.error && (
                        <span className="ed-diff-note is-error">{item.error}</span>
                      )}
                      {item.reason && (
                        <span className="ed-diff-note">{item.reason}</span>
                      )}
                      {(item.impactedBy?.length ?? 0) > 0 && (
                        <span className="ed-diff-note is-graph">
                          CodeGraph: imported by {item.impactedBy!.slice(0, 3).join(", ")}
                          {item.impactedBy!.length > 3
                            ? ` (+${item.impactedBy!.length - 3})`
                            : ""}
                        </span>
                      )}
                    </div>
                  )}

                  {expanded && item.hunks.length > 0 && (
                    <div className="ed-diff-hunks" dir="ltr">
                      {item.hunks.map((hunk, hIdx) => (
                        <div key={hIdx} className="ed-diff-hunk">
                          <div className="ed-diff-hunk-head">
                            @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},
                            {hunk.newLines} @@
                          </div>
                          <pre className="ed-diff-hunk-lines">
                            {hunk.lines.map((line, lIdx) => {
                              const kind = line.startsWith("+")
                                ? "add"
                                : line.startsWith("-")
                                  ? "del"
                                  : "ctx";
                              return (
                                <div key={lIdx} className={`ed-diff-line is-${kind}`}>
                                  {line}
                                </div>
                              );
                            })}
                          </pre>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div className="ed-diff-actions">
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={onRejectProposal}
              disabled={isApplying}
            >
              Reject
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={
                isApplying ||
                selectedPaths.length === 0 ||
                hasHardErrors ||
                (hasOverwriteableConflicts && !overwriteConflicts)
              }
              onClick={() => onAcceptProposal(selectedPaths, overwriteConflicts)}
            >
              <Check size={13} aria-hidden="true" />
              <span>
                Apply {selectedPaths.length} Change
                {selectedPaths.length === 1 ? "" : "s"}
              </span>
            </button>
          </div>
        </div>
      )}

      {showCheckpoints && (
        <div className="ed-diff-card">
          <div className="ed-diff-header">
            <div className="ed-diff-title-row">
              <History size={15} aria-hidden="true" />
              <strong>Project Checkpoints</strong>
            </div>
            <button
              type="button"
              className="ed-mini-btn"
              onClick={onCloseCheckpoints}
              aria-label="Close checkpoints"
            >
              <X size={14} />
            </button>
          </div>
          {checkpoints.length === 0 ? (
            <p className="ed-diff-summary">
              No multi-file edit checkpoints yet. Checkpoints are created automatically before applying AI changes.
            </p>
          ) : (
            <div className="ed-checkpoint-list">
              {checkpoints.map((cp) => (
                <div key={cp.id} className="ed-checkpoint-item">
                  <div className="ed-checkpoint-info">
                    <strong>{cp.summary}</strong>
                    <span>
                      {cp.entries.length} file{cp.entries.length === 1 ? "" : "s"} ·{" "}
                      {new Date(cp.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => onRollbackCheckpoint(cp.id)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>Rollback</span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
