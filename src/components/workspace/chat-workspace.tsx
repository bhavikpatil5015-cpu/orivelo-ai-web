import { useRef, useState } from "react";
import { ArrowUpRight, BookOpen, ListChecks, Search, Scale, ShieldCheck, Sparkles } from "lucide-react";
import { OriveloLogo } from "@/components/orivelo-logo";
import { formatWelcomeGreeting, hasCommittedReply, type Conversation, type Mode } from "@/lib/workspace";
import { MessageList } from "./messages";
import { Composer } from "./composer";
import type { Chat } from "./use-conversations";
import type { EditorEvent } from "@/lib/editor/events";
import type { EditorFileRef, EditorSelectionRef } from "@/lib/editor/types";

type Props = {
  current?: Conversation;
  chat: Chat;
  userId?: string;
  displayName?: string;
  onModeChange?: (mode: Mode) => void;
  codingWorkspace?: boolean;
  onOpenAutomations?: () => void;
  editorFileRefs?: EditorFileRef[];
  editorSelection?: EditorSelectionRef | null;
  onRemoveEditorRef?: (path: string) => void;
  onRemoveEditorSelection?: () => void;
  onEditorEvent?: (event: EditorEvent) => void;
};

export function AssistantWorkspace(props: Props) {
  return <ChatWorkspace {...props} view="assistant" />;
}

export function AgentWorkspace(props: Props) {
  return <ChatWorkspace {...props} view="agent" />;
}

const assistantSuggestions = [
  { label: "Explore ideas", icon: Sparkles, prompt: "Help me brainstorm creative, practical ideas for a new project. Start by asking what I want to achieve." },
  { label: "Learn something", icon: BookOpen, prompt: "Help me learn a new topic step by step. Ask which topic I want to understand." },
  { label: "Make a plan", icon: ListChecks, prompt: "Help me create a clear, actionable plan. Ask me about my goal and timeline first." },
];

const agentSuggestions = [
  { label: "Deep research", icon: Search, prompt: "Help me research a topic thoroughly using credible sources. Ask me for the topic first." },
  { label: "Compare options", icon: Scale, prompt: "Help me compare options with evidence, strengths, limitations, and a recommendation. Ask what I want to compare." },
  { label: "Verify a claim", icon: ShieldCheck, prompt: "Help me fact-check a claim against reliable sources and explain the evidence. Ask which claim I want to verify." },
];

function WelcomeSymbol() {
  return (
    <div className="welcome-symbol" aria-hidden="true">
      <svg className="welcome-orbits" viewBox="0 0 144 144" fill="none">
        <circle cx="72" cy="72" r="58" className="welcome-guide" />
        <g className="welcome-orbit welcome-orbit-a">
          <ellipse cx="72" cy="72" rx="64" ry="33" transform="rotate(-35 72 72)" />
          <circle cx="124.4" cy="35.3" r="3" className="welcome-orbit-dot" />
        </g>
        <g className="welcome-orbit welcome-orbit-b">
          <ellipse cx="72" cy="72" rx="64" ry="33" transform="rotate(35 72 72)" />
          <circle cx="19.6" cy="35.3" r="2.4" className="welcome-orbit-dot" />
        </g>
      </svg>
      <div className="welcome-symbol-core"><OriveloLogo size={48} /></div>
    </div>
  );
}

function ChatWorkspace({
  view,
  current,
  chat,
  userId,
  displayName,
  onModeChange,
  codingWorkspace = false,
  onOpenAutomations,
  editorFileRefs,
  editorSelection,
  onRemoveEditorRef,
  onRemoveEditorSelection,
  onEditorEvent,
}: { view: Mode } & Props) {
  const { busy, regenerate, flash } = chat;
  const composerInput = useRef<HTMLTextAreaElement>(null);
  const [hour] = useState(() => new Date().getHours());
  const isAgent = view === "agent";
  const isEmpty = !current?.messages.length && !busy && !chat.progress;

  const suggestions = codingWorkspace
    ? [
        { label: "Review project", icon: Search, prompt: "Review the active project and identify issues. Do not modify files yet." },
        { label: "Fix a bug", icon: ListChecks, prompt: "Help me diagnose a bug in the active project." },
        { label: "Explain code", icon: BookOpen, prompt: "Explain the active project's architecture and important files." },
      ]
    : isAgent ? agentSuggestions : assistantSuggestions;
  const replyCommitted = Boolean(chat.progress?.promptId && hasCommittedReply(
    current?.messages ?? [], chat.progress.promptId, chat.progress.replacingId,
  ));
  const hasDraft = Boolean(chat.draft.text.trim());
  const welcome = (
    <div className="empty-chat welcome-intro">
      <WelcomeSymbol />
      <p className="welcome-greeting" dir="auto">{formatWelcomeGreeting(displayName, hour)}</p>
      <h1>{codingWorkspace ? "What are we building?" : isAgent ? "What shall we investigate?" : "What will we explore today?"}</h1>
      <p className="welcome-subtitle">{codingWorkspace ? "Ask the Agent to work with your active project." : isAgent ? "Research, compare and verify with Agent." : "Intelligence without boundaries."}</p>
    </div>
  );

  const activeRecoverable =
    codingWorkspace && !busy
      ? (chat.recoverableRuns.find((r) => r.conversationId === current?.id) ??
        chat.recoverableRuns[0])
      : undefined;

  const recoveryBanner = activeRecoverable ? (
    <div
      className="ed-notice-bar"
      role="status"
      aria-label="Interrupted coding task recovery"
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        marginBottom: 8,
      }}
    >
      <span style={{ fontSize: 12 }}>
        <strong>
          {activeRecoverable.checkpoint.state.terminalStatus === "awaiting_approval"
            ? "Awaiting approval"
            : activeRecoverable.checkpoint.state.terminalStatus === "blocked"
              ? "Blocked task"
              : "Interrupted task"}
        </strong>
        {": "}
        {activeRecoverable.checkpoint.completedStepIds.length} verified step
        {activeRecoverable.checkpoint.completedStepIds.length === 1 ? "" : "s"} saved
        {activeRecoverable.lockedByOtherTab ? " · active in another tab" : ""}
      </span>
      <span style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
        <button
          type="button"
          className="btn btn-sm btn-accent"
          disabled={Boolean(activeRecoverable.lockedByOtherTab)}
          onClick={() => void chat.resumeRun(activeRecoverable.conversationId)}
        >
          Resume
        </button>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          disabled={Boolean(activeRecoverable.lockedByOtherTab)}
          onClick={() => void chat.retryRun(activeRecoverable.conversationId)}
        >
          Retry
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost"
          onClick={() => void chat.cancelRecoverableRun(activeRecoverable.conversationId)}
        >
          Cancel
        </button>
      </span>
    </div>
  ) : null;

  const composer = (
    <>
      {recoveryBanner}
      <Composer
        view={view}
        chat={chat}
        onModeChange={codingWorkspace ? undefined : onModeChange}
        inputRef={composerInput}
        editorFileRefs={editorFileRefs}
        editorSelection={editorSelection}
        onRemoveEditorRef={onRemoveEditorRef}
        onRemoveEditorSelection={onRemoveEditorSelection}
      />
    </>
  );

  if (isEmpty) {
    return (
      <div className="chat-shell is-empty">
        <div className="chat-empty-stage">
          {welcome}
          {composer}
          <div className="welcome-suggestions" role="group" aria-label="Prompt suggestions">
            {suggestions.map(({ label, icon: Icon, prompt }) => (
              <button
                type="button"
                className="welcome-suggestion"
                key={label}
                disabled={hasDraft}
                onClick={() => {
                  if (chat.draft.text.trim()) return;
                  chat.edit({ text: prompt });
                  composerInput.current?.focus();
                }}
              >
                <Icon size={15} aria-hidden="true" />
                <span>{label}</span>
                <ArrowUpRight size={13} className="welcome-suggestion-arrow" aria-hidden="true" />
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="chat-shell">
      <div className="chat-feed">
        <MessageList
            key={current?.id ?? "pending"}
            messages={current?.messages ?? []}
            busy={busy}
            regenerate={regenerate}
            flash={flash}
            retry={chat.retry}
            streaming={busy && !replyCommitted}
            progress={replyCommitted ? undefined : chat.progress}
            onStop={chat.stop}
            userId={userId}
            onOpenAutomations={onOpenAutomations}
            onEditorEvent={onEditorEvent}
          />
      </div>

      {composer}
    </div>
  );
}
