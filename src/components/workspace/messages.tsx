import { parseSourceCards } from "@/lib/grounded-response";
import { memo, useRef, useEffect, useMemo, useState, createContext, useContext } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  BrowserActivityCard,
  BrowserLivePanel,
} from "./browser/browser-activity-card";
import { AgentApprovalCard } from "./agent-approval-card";
import { ArtifactCard } from "./artifact-card";
import {
  Paperclip,
  Copy,
  Check,
  RefreshCw,
  Pencil,
  RotateCcw,
  ArrowDown,
  ChevronRight,
} from "lucide-react";
import { MAX_PROMPT_CHARS, copyResponse, type Message } from "@/lib/workspace";
import { tokenizeCode } from "@/lib/code-highlight";
import {
  closeIncompleteMarkdown,
  splitMarkdownBlocks,
} from "@/lib/stream-markdown";
import { OriveloLogo } from "@/components/orivelo-logo";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { Progress } from "@/lib/orivelo-service";
import type { Chat } from "./use-conversations";

const REMARK_PLUGINS = [remarkGfm];
const DISALLOWED_ELEMENTS = ["img"];
const STREAM_HIGHLIGHT_LIMIT = 4000;
const STATIC_HIGHLIGHT_LIMIT = 24000;
const AUTO_SCROLL_THRESHOLD_PX = 96;

const HIDDEN_STAGE_PATTERNS = [
  /^starting\b/i,
  /^task started\b/i,
  /^context retrieved\b/i,
  /^assistant$/i,
  /^validating response\b/i,
  /^responding\b/i,
  /^completed$/i,
  /^cancelled$/i,
  /^initializing\b/i,
  /^planned\s+\d+/i,
  /^route:/i,
];

function isNoiseStage(stage: string): boolean {
  const s = stage.trim();
  if (!s) return true;
  return HIDDEN_STAGE_PATTERNS.some((re) => re.test(s));
}

function humanizeStage(stage?: string): string {
  const raw = (stage ?? "").trim();
  if (!raw || /^starting\b/i.test(raw) || /^task started\b/i.test(raw) || /^assistant$/i.test(raw)) {
    return "Thinking…";
  }
  if (/^context retrieved\b/i.test(raw)) return "Reviewing the conversation…";
  if (/^reading attachment/i.test(raw)) return "Reading attachments…";
  if (/^uploading\b/i.test(raw)) return raw;
  if (/^(?:reviewing|checking)\b/i.test(raw)) return raw;
  if (/search|tavily|browse|research/i.test(raw)) return "Searching the web…";
  if (/plan/i.test(raw)) return "Preparing plan…";
  if (/analysis|analyz/i.test(raw)) return "Analyzing request…";
  if (/processing/i.test(raw)) return "Processing task…";
  if (/verif/i.test(raw)) return "Verifying response…";
  return raw;
}

const BrowserCardContext = createContext<{
  userId?: string;
  allowDirectiveCards?: boolean;
}>({});

const CodeBlock = memo(function CodeBlock({
  children,
  streaming = false,
}: {
  children?: React.ReactNode;
  streaming?: boolean;
}) {
  const browserCtx = useContext(BrowserCardContext);
  const [copied, setCopied] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  let language = "code";
  let rawCode = "";
  if (
    children &&
    typeof children === "object" &&
    "props" in children &&
    children.props &&
    typeof children.props === "object"
  ) {
    if (
      "className" in children.props &&
      typeof children.props.className === "string"
    ) {
      const match = /language-([\w+-]+)/.exec(children.props.className);
      if (match) language = match[1];
    }
    if (
      "children" in children.props &&
      typeof children.props.children === "string"
    ) {
      rawCode = children.props.children;
    }
  }

  const limit = streaming ? STREAM_HIGHLIGHT_LIMIT : STATIC_HIGHLIGHT_LIMIT;
  const highlighted = useMemo(() => {
    if (
      language === "orivelo-browser" ||
      language === "orivelo-approval" ||
      language === "orivelo-artifact" ||
      language === "orivelo-sources" ||
      !rawCode ||
      rawCode.length > limit
    ) {
      return null;
    }
    return tokenizeCode(rawCode);
  }, [language, rawCode, limit]);

  async function handleCopy() {
    const text = preRef.current?.textContent ?? "";
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  const allowCards = browserCtx.allowDirectiveCards !== false;

  if (allowCards && language === "orivelo-sources") {
    const payload = streaming ? null : parseSourceCards(rawCode.trim());
    if (!payload) return null;
    return (
      <section aria-label="Source excerpts" className="source-cards">
        <strong className="source-cards-heading">Sources</strong>
        {payload.sources.map((source, index) => {
          let host = "";
          try {
            host = new URL(source.url).hostname;
          } catch {
            host = "";
          }
          return (
            <article key={source.url} className="source-card">
              <a
                href={source.url}
                target="_blank"
                rel="noopener noreferrer"
                className="source-card-link"
              >
                {index + 1}. {source.title}
              </a>
              {host && <div className="source-card-host">{host}</div>}
              {source.excerpt && <p className="source-card-excerpt">{source.excerpt}</p>}
            </article>
          );
        })}
      </section>
    );
  }

  if (allowCards && language === "orivelo-browser" && rawCode.trim()) {
    return (
      <BrowserActivityCard rawJson={rawCode.trim()} userId={browserCtx.userId} />
    );
  }

  if (allowCards && language === "orivelo-approval" && rawCode.trim()) {
    return (
      <AgentApprovalCard rawJson={rawCode.trim()} userId={browserCtx.userId} />
    );
  }

  if (allowCards && language === "orivelo-artifact" && rawCode.trim()) {
    return (
      <ArtifactCard rawJson={rawCode.trim()} userId={browserCtx.userId} />
    );
  }

  return (
    <div className="code-shell" dir="ltr">
      <div className="code-header">
        <span>{language}</span>
        <button
          type="button"
          className="code-copy-btn"
          onClick={() => void handleCopy()}
          aria-label="Copy code"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre ref={preRef} className="code-block">
        {highlighted ? (
          <code>
            {highlighted.map((tok, i) =>
              tok.kind === "plain" ? (
                tok.text
              ) : (
                <span key={i} className={`tok-${tok.kind}`}>
                  {tok.text}
                </span>
              ),
            )}
          </code>
        ) : (
          children
        )}
      </pre>
    </div>
  );
});

const staticMarkdownComponents = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      href={href?.startsWith("https://") ? href : undefined}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
    </a>
  ),
  pre: ({ children }: { children?: React.ReactNode }) => (
    <CodeBlock>{children}</CodeBlock>
  ),
  table: ({ children }: { children?: React.ReactNode }) => (
    <div
      className="table-shell"
      dir="ltr"
      tabIndex={0}
      role="region"
      aria-label="Scrollable data table"
    >
      <table>{children}</table>
    </div>
  ),
};

const streamingMarkdownComponents = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a
      href={href?.startsWith("https://") ? href : undefined}
      rel="noopener noreferrer"
      target="_blank"
    >
      {children}
    </a>
  ),
  pre: ({ children }: { children?: React.ReactNode }) => (
    <CodeBlock streaming>{children}</CodeBlock>
  ),
  table: ({ children }: { children?: React.ReactNode }) => (
    <div
      className="table-shell"
      dir="ltr"
      tabIndex={0}
      role="region"
      aria-label="Scrollable data table"
    >
      <table>{children}</table>
    </div>
  ),
};

const MarkdownBlock = memo(function MarkdownBlock({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  return (
    <ReactMarkdown
      skipHtml
      disallowedElements={DISALLOWED_ELEMENTS}
      components={
        streaming ? streamingMarkdownComponents : staticMarkdownComponents
      }
      remarkPlugins={REMARK_PLUGINS}
    >
      {content}
    </ReactMarkdown>
  );
});

const Markdown = memo(function Markdown({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  const { stableBlocks, activeBlock } = useMemo(
    () => splitMarkdownBlocks(content),
    [content],
  );

  const safeActive = useMemo(
    () => (streaming ? closeIncompleteMarkdown(activeBlock) : activeBlock),
    [activeBlock, streaming],
  );

  if (!content) return null;

  return (
    <>
      {stableBlocks.map((block, i) => (
        <MarkdownBlock key={i} content={block} streaming={streaming && /^(?:\s*)(?:`{3,}|~{3,})\s*orivelo-sources\b/i.test(block)} />
      ))}
      {safeActive && (
        <div
          key={`active-${stableBlocks.length}`}
          className={streaming ? "stream-block-active" : undefined}
        >
          <MarkdownBlock content={safeActive} streaming={streaming} />
        </div>
      )}
    </>
  );
});

type Actions = Pick<Chat, "busy" | "regenerate" | "flash" | "retry">;

const MessageRenderer = memo(function MessageRenderer({
  m,
  busy,
  hasFollowingMessages,
  deferred = false,
  regenerate,
  retry,
  flash,
  onRequestConfirm,
}: Actions & {
  m: Message;
  hasFollowingMessages: boolean;
  deferred?: boolean;
  onRequestConfirm: (opts: {
    title: string;
    description: string;
    confirmLabel: string;
    action: () => void;
  }) => void;
}) {
  const isUser = m.role === "user";
  const browserCtx = useContext(BrowserCardContext);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(m.content);
  const [copied, setCopied] = useState(false);
  const editAreaRef = useRef<HTMLTextAreaElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!editing) return;
    const el = editAreaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 260) + "px";
  }, [editing]);

  function startEdit() {
    setEditDraft(m.content);
    setEditing(true);
  }

  function submitEdit() {
    const clean = editDraft.trim();
    if (!clean || clean.length > MAX_PROMPT_CHARS) return;
    if (clean === m.content.trim()) {
      setEditing(false);
      return;
    }
    const run = () => {
      setEditing(false);
      retry(m, clean);
    };
    if (hasFollowingMessages) {
      onRequestConfirm({
        title: "Replace message and later replies?",
        description:
          "Editing this message removes the replies that followed it and generates a new response.",
        confirmLabel: "Replace & resend",
        action: run,
      });
    } else {
      run();
    }
  }

  function handleRetry() {
    if (hasFollowingMessages) {
      onRequestConfirm({
        title: "Retry from this message?",
        description:
          "Retrying this earlier message removes the replies that followed it and generates a fresh response.",
        confirmLabel: "Retry",
        action: () => retry(m),
      });
    } else {
      retry(m);
    }
  }

  async function handleCopy() {
    const result = await copyResponse(m.content);
    flash(result);
    if (result === "Copied response") {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }
  }

  return (
    <div
      className={`message ${isUser ? "user" : "assistant"}${deferred && !editing ? " msg-deferred" : ""}`}
    >
      {!isUser && (
        <span className="assistant-avatar" aria-hidden="true">
          <OriveloLogo size={18} />
        </span>
      )}
      <div
        className={isUser ? `user-bubble${editing ? " is-editing" : ""}` : "assistant-body"}
        dir="auto"
      >
        {m.attachments && m.attachments.length > 0 && (
          <div className="message-attachments">
            {m.attachments.map((a, i) => (
              <div className="attachment" key={i}>
                <Paperclip size={11} aria-hidden="true" />
                <span className="attachment-name">{a}</span>
              </div>
            ))}
          </div>
        )}
        {editing ? (
          <div className="msg-edit-box">
            <textarea
              ref={editAreaRef}
              className="msg-edit-textarea"
              dir="auto"
              aria-label="Edit message"
              maxLength={MAX_PROMPT_CHARS}
              value={editDraft}
              onChange={(e) => {
                setEditDraft(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height = Math.min(e.target.scrollHeight, 260) + "px";
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setEditing(false);
                } else if (
                  e.key === "Enter" &&
                  (e.metaKey || e.ctrlKey || (!e.shiftKey && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229))
                ) {
                  e.preventDefault();
                  submitEdit();
                }
              }}
            />
            <div className="msg-edit-actions">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setEditing(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={!editDraft.trim() || busy}
                onClick={submitEdit}
              >
                Save &amp; resend
              </button>
            </div>
          </div>
        ) : (
          <div className="markdown" dir="auto">
            {isUser ? (
              <BrowserCardContext.Provider
                value={{ userId: browserCtx.userId, allowDirectiveCards: false }}
              >
                <Markdown content={m.content} />
              </BrowserCardContext.Provider>
            ) : (
              <Markdown content={m.content} />
            )}
          </div>
        )}
        {!editing && (
          <div className="message-actions">
            {isUser ? (
              <>
                <button
                  type="button"
                  className="iconbtn msg-action-btn"
                  disabled={busy}
                  onClick={startEdit}
                  aria-label="Edit message"
                  title="Edit"
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="iconbtn msg-action-btn"
                  disabled={busy}
                  onClick={handleRetry}
                  aria-label="Retry message"
                  title="Retry"
                >
                  <RotateCcw size={13} />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="iconbtn msg-action-btn"
                  aria-label={copied ? "Copied" : "Copy response"}
                  title={copied ? "Copied" : "Copy"}
                  onClick={() => void handleCopy()}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />}
                </button>
                <button
                  type="button"
                  className="iconbtn msg-action-btn"
                  aria-label="Regenerate response"
                  title="Regenerate"
                  disabled={busy}
                  onClick={() => regenerate(m)}
                >
                  <RefreshCw size={13} />
                </button>
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

const StreamingMessage = memo(function StreamingMessage({
  busy,
  progress,
  onStop,
  userId,
}: {
  busy: boolean;
  progress?: Progress;
  onStop?: () => void;
  userId?: string;
}) {
  const hasContent = Boolean(progress?.content);
  const stageText = humanizeStage(progress?.stage);
  const meaningfulSteps = useMemo(
    () => (progress?.steps ?? []).filter((s) => !isNoiseStage(s)),
    [progress?.steps],
  );
  const showThinking = busy && !hasContent;

  return (
    <div className="message assistant stream-card" aria-live="polite">
      <span className="assistant-avatar" aria-hidden="true">
        <OriveloLogo size={18} />
      </span>
      <div className="assistant-body" dir="auto">
        {showThinking && (
          <div className="thinking-row" role="status">
            <span className="thinking-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span key={stageText} className="thinking-status-text">
              {stageText}
            </span>
          </div>
        )}
        {(meaningfulSteps.length > 0 || progress?.route || progress?.trace) && (
          <details className="run-log">
            <summary className="run-log-summary">
              <ChevronRight size={12} className="run-log-chevron" aria-hidden="true" />
              <span>Activity</span>
              {progress?.route?.category && (
                <span className="run-trace-chip">{progress.route.category.replace(/_/g, " ")}</span>
              )}
              {typeof progress?.trace?.durationMs === "number" && (
                <span className="run-trace-chip run-trace-mono">
                  {(progress.trace.durationMs / 1000).toFixed(1)}s
                </span>
              )}
            </summary>
            {progress?.route && (
              <div className="run-trace-meta">
                <span>Route: {progress.route.pipeline}</span>
                {progress.route.complexity && <span>Complexity: {progress.route.complexity}</span>}
                {typeof progress.route.routingOverheadMs === "number" && (
                  <span>Plan: {progress.route.routingOverheadMs}ms</span>
                )}
                {progress.route.selectedLabel && <span>Model: {progress.route.selectedLabel}</span>}
                {progress.grounding && (
                  <span>
                    Grounding: {progress.grounding.groundedPct}%
                    {progress.grounding.ungroundedCount > 0
                      ? ` (${progress.grounding.ungroundedCount} unverified)`
                      : ""}
                  </span>
                )}
              </div>
            )}
            {meaningfulSteps.length > 0 && (
              <ol>
                {meaningfulSteps.map((stage, i) => (
                  <li key={i}>{humanizeStage(stage)}</li>
                ))}
              </ol>
            )}
          </details>
        )}
        {progress?.browser ? (
          <BrowserLivePanel
            state={progress.browser}
            userId={userId}
            onStop={onStop}
          />
        ) : (
          progress?.site && (
            <div className="run-log">
              {progress.site}
              {progress.image && (
                <details className="browser-frame">
                  <summary>
                    Browser capture
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      alt="Rendered page capture"
                      src={"data:image/jpeg;base64," + progress.image}
                    />
                  </summary>
                </details>
              )}
            </div>
          )
        )}
        {progress?.plan && progress.plan.length > 0 && (
          <div className="run-log agent-plan-panel" role="status" aria-label="Agent execution plan">
            <div className="agent-plan-head">
              <strong>Agent plan</strong>
              {progress.lifecycle && (
                <span className="agent-plan-status" data-status={progress.lifecycle}>
                  {progress.lifecycle.replace(/_/g, " ")}
                </span>
              )}
            </div>
            <ul className="agent-plan-list">
              {progress.plan.map((s) => (
                <li key={s.id} className="agent-plan-step">
                  <span className="agent-plan-status" data-status={s.status}>
                    {s.status.replace(/_/g, " ")}
                  </span>
                  <span className="agent-plan-title">{s.title}</span>
                  {typeof s.durationMs === "number" && (
                    <span className="agent-plan-duration">{s.durationMs}ms</span>
                  )}
                </li>
              ))}
            </ul>
            {progress.replanReason && (
              <div className="agent-plan-replan">Replan: {progress.replanReason}</div>
            )}
          </div>
        )}
        {hasContent && progress?.content && (
          <div className="markdown stream-markdown" dir="auto">
            <Markdown content={progress.content} streaming={busy} />
          </div>
        )}
      </div>
    </div>
  );
});

export const MessageList = memo(function MessageList({
  messages,
  streaming,
  progress,
  userId,
  ...actions
}: Actions & {
  messages: Message[];
  streaming?: boolean;
  progress?: Progress;
  onStop?: () => void;
  userId?: string;
}) {
  const browserCtxValue = useMemo(() => ({ userId }), [userId]);
  const containerRef = useRef<HTMLDivElement>(null);
  const autoScrollRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastTouchYRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [confirmState, setConfirmState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    action: () => void;
  } | null>(null);
  const lastMsg = messages.at(-1);
  const lastMsgId = lastMsg?.id;
  const lastMsgRole = lastMsg?.role;
  const streamLen = progress?.content?.length ?? 0;

  useEffect(() => {
    const el = containerRef.current;
    const scroller = el?.closest<HTMLElement>(".chat-feed");
    if (!scroller) return;

    lastScrollTopRef.current = scroller.scrollTop;

    const updateIntent = () => {
      const top = scroller.scrollTop;
      const distance = scroller.scrollHeight - top - scroller.clientHeight;
      if (top < lastScrollTopRef.current - 4) {
        autoScrollRef.current = false;
      } else if (distance <= AUTO_SCROLL_THRESHOLD_PX) {
        autoScrollRef.current = true;
      }
      setShowScrollBottom(distance > 140);
      lastScrollTopRef.current = top;
    };

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) autoScrollRef.current = false;
    };

    const onTouchStart = (e: TouchEvent) => {
      lastTouchYRef.current = e.touches[0]?.clientY ?? null;
    };

    const onTouchMove = (e: TouchEvent) => {
      const nextY = e.touches[0]?.clientY;
      if (lastTouchYRef.current !== null && nextY !== undefined && nextY > lastTouchYRef.current + 6) {
        autoScrollRef.current = false;
      }
      if (nextY !== undefined) lastTouchYRef.current = nextY;
    };

    const onTouchEnd = () => {
      lastTouchYRef.current = null;
    };

    scroller.addEventListener("scroll", updateIntent, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      scroller.removeEventListener("scroll", updateIntent);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (lastMsgRole === "user") {
      autoScrollRef.current = true;
    }
    if (!autoScrollRef.current) return;
    const el = containerRef.current;
    const scroller = el?.closest<HTMLElement>(".chat-feed");
    if (!scroller) return;

    const distance =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    if (distance > 16) {
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroller.scrollTo({
        top: scroller.scrollHeight,
        behavior: reduced ? "auto" : "smooth",
      });
    }
  }, [lastMsgId, lastMsgRole]);

  useEffect(() => {
    if (!streaming && !progress) return;
    if (!autoScrollRef.current) return;
    if (scrollRafRef.current !== null) return;

    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (!autoScrollRef.current) return;
      const scroller = containerRef.current?.closest(".chat-feed");
      if (!scroller) return;
      const target = scroller.scrollHeight - scroller.clientHeight;
      if (target > scroller.scrollTop) {
        scroller.scrollTop = target;
        lastScrollTopRef.current = scroller.scrollTop;
      }
    });
  }, [streaming, progress, streamLen]);

  function scrollToBottom() {
    const scroller = containerRef.current?.closest<HTMLElement>(".chat-feed");
    if (!scroller) return;
    autoScrollRef.current = true;
    setShowScrollBottom(false);
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: reduced ? "auto" : "smooth",
    });
  }

  const deferThreshold = Math.max(0, messages.length - 6);

  return (
    <BrowserCardContext.Provider value={browserCtxValue}>
      <div ref={containerRef} className="message-stream">
        {messages.map((m, idx) => (
          <MessageRenderer
            key={m.id}
            m={m}
            hasFollowingMessages={idx < messages.length - 1}
            deferred={idx < deferThreshold}
            onRequestConfirm={setConfirmState}
            {...actions}
          />
        ))}
        {(streaming || progress) && (
          <StreamingMessage
            busy={Boolean(streaming)}
            progress={progress}
            onStop={actions.onStop}
            userId={userId}
          />
        )}
        {showScrollBottom && (
          <div className="scroll-bottom-anchor">
            <button
              type="button"
              className="scroll-bottom-btn"
              onClick={scrollToBottom}
              aria-label="Scroll to latest message"
              title="Scroll to bottom"
            >
              <ArrowDown size={15} strokeWidth={2} />
            </button>
          </div>
        )}
      </div>
      <ConfirmDialog
        open={Boolean(confirmState)}
        title={confirmState?.title ?? ""}
        description={confirmState?.description ?? ""}
        confirmLabel={confirmState?.confirmLabel ?? "Confirm"}
        destructive
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          const run = confirmState?.action;
          setConfirmState(null);
          run?.();
        }}
      />
    </BrowserCardContext.Provider>
  );
});
