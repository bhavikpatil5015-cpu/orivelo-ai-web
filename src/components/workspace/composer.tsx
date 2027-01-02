import { useEffect, useRef, type RefObject } from "react";
import { ArrowUp, Paperclip, Plus, Square, X } from "lucide-react";
import type { Chat } from "./use-conversations";
import {
  ALL_SUPPORTED_EXTS,
  classifyFileKind,
  isSafeAttachmentFilename,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_TEXT_FILE_BYTES,
} from "@/lib/file-intelligence";
import { MAX_PROMPT_CHARS, type Mode } from "@/lib/workspace";
import { ModelPickerButton } from "./model-picker";

const MAX_FILES = 3;
const ACCEPT_ATTR = ALL_SUPPORTED_EXTS.map((e) => `.${e}`).join(",");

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
    <div className="composer-attachments" aria-label="Attached files" aria-live="polite">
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
}: {
  chat: Chat;
  view: Mode;
  onModeChange?: (mode: Mode) => void;
  inputRef?: RefObject<HTMLTextAreaElement | null>;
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
      if (!isSafeAttachmentFilename(file.name)) {
        rejectedReason = `"${file.name}" is not a supported document, code, or image file.`;
        continue;
      }
      const kind = classifyFileKind(file.name);
      const maxBytes =
        kind === "image"
          ? MAX_IMAGE_BYTES
          : kind === "pdf" || kind === "docx" || kind === "xlsx"
            ? MAX_DOCUMENT_BYTES
            : MAX_TEXT_FILE_BYTES;
      if (!file.size || file.size > maxBytes) {
        rejectedReason = `"${file.name}" must be nonempty and at most ${Math.round(maxBytes / 1024)} KiB.`;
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

  return (
    <div className="composer">
      <div className="composer-box cmp-unified" aria-busy={busy}>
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
              aria-label="Choose files to attach"
              accept={ACCEPT_ATTR}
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
              title="Attach PDF, DOCX, XLSX, CSV, JSON, MD, code, or images (max 3 files)"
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

            <ModelPickerButton selectedModel={chat.selectedModel} onSelect={chat.setSelectedModel} />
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
