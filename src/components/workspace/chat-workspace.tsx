import type { Conversation, Mode } from "@/lib/workspace";
import { MessageList } from "./messages";
import { Composer } from "./composer";
import type { Chat } from "./use-conversations";

type Props = {
  current?: Conversation;
  chat: Chat;
  userId?: string;
  onModeChange: (mode: Mode) => void;
  onOpenAutomations?: () => void;
};

export function AssistantWorkspace(props: Props) {
  return <ChatWorkspace {...props} view="assistant" />;
}

export function AgentWorkspace(props: Props) {
  return <ChatWorkspace {...props} view="agent" />;
}

function ChatWorkspace({
  view,
  current,
  chat,
  userId,
  onModeChange,
  onOpenAutomations,
}: { view: Mode } & Props) {
  const { busy, regenerate, flash } = chat;
  const isAgent = view === "agent";
  const isEmpty = !current?.messages.length && !busy && !chat.progress;

  const welcome = (
    <div className="empty-chat">
      <h1>{isAgent ? "Agent mode" : "How can I help today?"}</h1>
    </div>
  );

  const composer = (
    <Composer
      view={view}
      chat={chat}
      onModeChange={onModeChange}
    />
  );

  if (isEmpty) {
    return (
      <div className="chat-shell is-empty">
        <div className="chat-empty-stage">
          {welcome}
          {composer}
        </div>
      </div>
    );
  }

  return (
    <div className="chat-shell">
      <div className="chat-feed">
        {!current?.messages.length && !busy && !chat.progress ? (
          welcome
        ) : (
          <MessageList
            key={current?.id ?? "pending"}
            messages={current?.messages ?? []}
            busy={busy}
            regenerate={regenerate}
            flash={flash}
            retry={chat.retry}
            streaming={busy}
            progress={chat.progress}
            onStop={chat.stop}
            userId={userId}
            onOpenAutomations={onOpenAutomations}
          />
        )}
      </div>

      {composer}
    </div>
  );
}
