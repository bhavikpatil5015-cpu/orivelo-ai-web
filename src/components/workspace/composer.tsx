import { useEffect, useRef, type RefObject } from "react";
import { ArrowUp, Code2, FileCode2, Paperclip, Plus, Square, X } from "lucide-react";
import type { Chat } from "./use-conversations";
import { MAX_PROMPT_CHARS, type Mode } from "@/lib/workspace";
import { baseName } from "@/lib/editor/paths";
import type { EditorFileRef, EditorSelectionRef } from "@/lib/editor/types";
import { ModelPickerButton } from "./model-picker";

const MAX_FILES = 3;
const MAX_FILE_BYTES = 65536;
const FILE_NAME_RE = /^([\p{L}\p{N}_ -]{1,100})\.(txt|csv|md)$/iu;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function Attachments({
  files,
  setFiles,
}: {
  files: File[];
  setFiles: (files: File[]) => void;
}) {
  if (!files.length) return null;
  return (
    <div className="composer-attachments" aria-label="Attached files">
      {files.map((f, i) => (
        <span className="attachment" key={`${f.name}-${f.size}-${i}`}>
          <Paperclip size={11} aria-hidden="true" />
          <span className="attachment-name" title={f.name}>
            {f.name}
          </span>
          <span className="attachment-size">{formatFileSize(f.size)}</span>
          <button
            type="button"
            className="iconbtn attachment-remove"
            aria-label={`Remove ${f.name}`}
            onClick={() => setFiles(files.filter((_, n) => n !== i))}
          >
            <X size={11} />
          </button>
        </span>
      ))}
    </div>
  );
}

export function Composer({
  chat,
  view,
  onModeChange,
  inputRef,
  editorFileRefs,
  editorSelection,
  onRemoveEditorRef,
  onRemoveEditorSelection,
}: {
  chat: Chat;
  view: Mode;
  onModeChange?: (mode: Mode) => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
  editorFileRefs?: EditorFileRef[];
  editorSelection?: EditorSelectionRef | null;
  onRemoveEditorRef?: (path: string) => void;
  onRemoveEditorSelection?: () => void;
}) {
  const {
    draft: { text: draft, files },
    busy,
    edit,
    flash,
    handleSend,
  } = chat;
  const setDraft = (text: string) => edit({ text });
  const setFiles = (nextFiles: File[]) => edit({ files: nextFiles });
  const fileRef = useRef<HTMLInputElement>(null);
  const localTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = inputRef ?? localTextareaRef;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 168) + "px";
  }, [draft, textareaRef]);

  function handleFileSelection(selected: File[]) {
    if (!selected.length) return;
    const accepted: File[] = [...files];
    let rejectedReason = "";

    for (const file of selected) {
      if (accepted.length >= MAX_FILES) {
        rejectedReason = `You can attach up to ${MAX_FILES} files per message.`;
        break;
      }
      if (!file.size || file.size > MAX_FILE_BYTES) {
        rejectedReason = `"${file.name}" must be nonempty and at most 64 KiB.`;
        continue;
      }
      if (!FILE_NAME_RE.test(file.name)) {
        rejectedReason = `"${file.name}" must be a TXT, MD, or CSV file with a simple filename.`;
        continue;
      }
      const duplicate = accepted.some(
        (existing) => existing.name === file.name && existing.size === file.size,
      );
      if (duplicate) continue;
      accepted.push(file);
    }

    setFiles(accepted);
    if (rejectedReason) flash(rejectedReason);
  }

  const nearLimit = draft.length >= MAX_PROMPT_CHARS - 8000;
  const canSend = Boolean(draft.trim()) && !busy;

  const hasEditorChips = Boolean(editorSelection || (editorFileRefs && editorFileRefs.length > 0));

  return (
    <div className="composer">
      <div className="composer-box cmp-unified">
        {hasEditorChips && (
          <div className="cmp-editor-chips" aria-label="Attached editor context">
            {editorSelection && (
              <span className="cmp-ed-chip" title={`Selected code from ${editorSelection.filePath}`}>
                <Code2 size={11} aria-hidden="true" />
                <span className="cmp-ed-chip-label">
                  {baseName(editorSelection.filePath)}:{editorSelection.startLine}-{editorSelection.endLine}
                </span>
                {onRemoveEditorSelection && (
                  <button
                    type="button"
                    className="iconbtn cmp-ed-chip-remove"
                    aria-label="Remove selected code"
                    onClick={onRemoveEditorSelection}
                  >
                    <X size={10} />
                  </button>
                )}
              </span>
            )}
            {editorFileRefs?.map((ref) => (
              <span className="cmp-ed-chip" key={ref.filePath} title={ref.filePath}>
                <FileCode2 size={11} aria-hidden="true" />
                <span className="cmp-ed-chip-label">@{baseName(ref.filePath)}</span>
                {onRemoveEditorRef && (
                  <button
                    type="button"
                    className="iconbtn cmp-ed-chip-remove"
                    aria-label={`Remove ${ref.filePath}`}
                    onClick={() => onRemoveEditorRef(ref.filePath)}
                  >
                    <X size={10} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        <Attachments files={files} setFiles={setFiles} />
        <textarea
          ref={textareaRef}
          rows={1}
          dir="auto"
          aria-label="Message"
          maxLength={MAX_PROMPT_CHARS}
          placeholder={
            view === "agent"
              ? "Describe a task for Agent mode…"
              : "Ask anything…"
          }
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229 &&
              !e.repeat
            ) {
              e.preventDefault();
              if (canSend) handleSend();
            }
          }}
        />
        <div className="cmp-toolbar">
          <div className="cmp-left">
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.md,.csv,text/plain,text/markdown,text/csv"
              multiple
              hidden
              onChange={(e) => {
                handleFileSelection(Array.from(e.target.files || []));
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className="cmp-icon-btn"
              aria-label="Attach files"
              title="Attach TXT, MD, or CSV (max 3 files, 64 KiB each)"
              disabled={files.length >= MAX_FILES}
              onClick={() => fileRef.current?.click()}
            >
              <Plus size={16} strokeWidth={1.9} />
            </button>

            {onModeChange && (
              <div
                className="cmp-mode-segmented"
                role="group"
                aria-label="Conversation mode"
              >
                <button
                  type="button"
                  className={`cmp-mode-btn ${view === "assistant" ? "active" : ""}`}
                  aria-pressed={view === "assistant"}
                  disabled={busy}
                  onClick={() => {
                    if (view !== "assistant") onModeChange("assistant");
                  }}
                >
                  Assistant
                </button>
                <button
                  type="button"
                  className={`cmp-mode-btn ${view === "agent" ? "active" : ""}`}
                  aria-pressed={view === "agent"}
                  disabled={busy}
                  onClick={() => {
                    if (view !== "agent") onModeChange("agent");
                  }}
                >
                  Agent
                </button>
              </div>
            )}

            <ModelPickerButton />
          </div>

          <div className="cmp-right">
            {nearLimit && (
              <span
                className={`cmp-char-count ${draft.length >= MAX_PROMPT_CHARS ? "is-limit" : ""}`}
                aria-live="polite"
              >
                {draft.length.toLocaleString()}/{MAX_PROMPT_CHARS.toLocaleString()}
              </span>
            )}
            {busy ? (
              <button
                type="button"
                className="composer-send-btn active is-stop"
                onClick={chat.stop}
                aria-label="Stop generation"
                title="Stop generating"
              >
                <Square size={10} fill="currentColor" className="cmp-action-icon" />
              </button>
            ) : (
              <button
                type="button"
                className={`composer-send-btn is-send ${canSend ? "active" : ""}`}
                disabled={!canSend}
                onClick={() => handleSend()}
                aria-label="Send message"
                title="Send message"
              >
                <ArrowUp size={14} strokeWidth={2.3} className="cmp-action-icon" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
