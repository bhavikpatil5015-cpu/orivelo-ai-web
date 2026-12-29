export type Role = "user" | "assistant";
/** Safe prompt limit aligned with Qwen 3.8 27B 24K-token context and DB 64K-char row limit. */
export const MAX_PROMPT_CHARS = 48_000;
/** Matches the authoritative live PostgreSQL constraint in `forge_private.save_own`. */
export const MAX_INSTRUCTIONS_CHARS = 1_200;
export type Message = {
  id: string;
  role: Role;
  content: string;
  createdAt: number;
  attachments?: string[];
  fileIds?: string[];
  replyTo?: string;
};
export type Conversation = {
  id: string;
  title: string;
  mode: "assistant" | "agent";
  messages: Message[];
  updatedAt: number;
  project?: string;
  pinned?: boolean;
};
export type Task = { id: string; title: string; owner: string; done: boolean };
export type OriveloState = {
  language?: string;
  instructions?: string;
  shareContext?: boolean;
  conversations: Conversation[];
  /** Preserved for backward compatibility with existing cloud workspace records. */
  tasks: Task[];
  theme: "light" | "dark";
  name: string;
};
export const defaultTasks: Task[] = [];
export const initialState: OriveloState = {
  conversations: [],
  tasks: defaultTasks,
  theme: "dark",
  name: "Guest",
};
export type Mode = Conversation["mode"];
export type View = Mode | "editor" | "automations" | "settings" | "profile";
/** Existing conversation project metadata groups coding threads without a new DB schema. */
export const CODING_CHAT_PROJECT = "AI Code Editor";
export function conversationView(c: Conversation): Mode | "editor" {
  return c.mode === "agent" && c.project === CODING_CHAT_PROJECT ? "editor" : c.mode;
}
export function modeForView(view: View): Mode {
  return view === "agent" || view === "editor" ? "agent" : "assistant";
}
export type Update = (fn: (s: OriveloState) => OriveloState) => void;
export type Draft = { text: string; files: File[] };

export function selection(state: OriveloState, id: string | null, mode: Mode) {
  const current = state.conversations.find((c) => c.id === id);
  return { id: current?.id ?? null, mode: current?.mode ?? mode };
}

const VALID_VIEWS: ReadonlySet<string> = new Set<View>([
  "assistant",
  "agent",
  "editor",
  "automations",
  "settings",
  "profile",
]);

export function isView(value: unknown): value is View {
  return typeof value === "string" && VALID_VIEWS.has(value);
}

export function restoreSelection(
  state: OriveloState,
  sources: {
    urlView?: string | null;
    urlChat?: string | null;
    sessionView?: string | null;
    sessionChat?: string | null;
    localView?: string | null;
    localChat?: string | null;
  },
): { id: string | null; view: View } {
  const rawView =
    sources.urlView || sources.sessionView || sources.localView || null;
  const rawChat = sources.urlView === "editor"
    ? sources.urlChat || null
    : sources.urlChat || sources.sessionChat || sources.localChat || null;
  const current = rawChat
    ? state.conversations.find((c) => c.id === rawChat)
    : undefined;
  if (current) {
    const view: View =
      rawView === "automations" || rawView === "settings" || rawView === "profile"
        ? rawView
        : conversationView(current);
    if (rawView === "editor" && view !== "editor") return { id: null, view: "editor" };
    return { id: current.id, view };
  }
  const view: View = isView(rawView) ? rawView : "assistant";
  return { id: null, view };
}
export function makeId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("");
}
export function draftKey(id: string | null, mode: Mode, coding = false) {
  return id ?? (coding ? "new:editor" : "new:" + mode);
}
export function hasCommittedReply(messages: Message[], promptId: string, replacingId?: string) {
  return messages.some((m) => m.role === "assistant" && m.replyTo === promptId && m.id !== replacingId);
}
export function promptFor(messages: Message[], response: Message) {
  const index = messages.findIndex((m) => m.id === response.id);
  return messages
    .slice(0, index)
    .reverse()
    .find(
      (m) =>
        m.role === "user" && (!response.replyTo || m.id === response.replyTo),
    );
}
export function formatConversationTitle(raw: string, maxLength = 56): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#>*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "New conversation";
  if (cleaned.length <= maxLength) return cleaned;
  const slice = cleaned.slice(0, maxLength);
  const lastSpace = slice.lastIndexOf(" ");
  const boundary = lastSpace >= Math.floor(maxLength * 0.6) ? slice.slice(0, lastSpace) : slice;
  return `${boundary.replace(/[,:;.\-]+$/, "").trim()}…`;
}

export function addPrompt(
  state: OriveloState,
  id: string,
  mode: Mode,
  message: Message,
  isNew: boolean,
  project?: string,
) {
  if (
    !isNew &&
    !state.conversations.some((c) => c.id === id && c.mode === mode)
  )
    return state;
  if (
    state.conversations.some(
      (c) =>
        c.id === id && (isNew || c.messages.some((m) => m.id === message.id)),
    )
  )
    return state;
  if (isNew)
    return {
      ...state,
      conversations: [
        {
          id,
          title: formatConversationTitle(message.content),
          mode,
          ...(project ? { project } : {}),
          messages: [message],
          updatedAt: message.createdAt,
        },
        ...state.conversations,
      ],
    };
  return {
    ...state,
    conversations: state.conversations.map((c) =>
      c.id === id && c.mode === mode
        ? {
            ...c,
            messages: [...c.messages, message],
            updatedAt: Math.max(c.updatedAt, message.createdAt),
          }
        : c,
    ),
  };
}
export function deliver(
  state: OriveloState,
  id: string,
  answer: Message,
  original?: Message,
) {
  const current = state.conversations.find((c) => c.id === id);
  if (!current || current.messages.some((m) => m.id === answer.id))
    return state;
  const messages = current.messages.slice();
  const index = messages.findIndex(
    (m) => m.id === answer.replyTo && m.role === "user",
  );
  if (index < 0) return state;
  if (original) {
    const target = messages.findIndex(
      (m) =>
        m.id === original.id &&
        m.createdAt === original.createdAt &&
        m.content === original.content,
    );
    if (target <= index || promptFor(messages, original)?.id !== answer.replyTo)
      return state;
    messages[target] = answer;
  } else {
    // Prevent duplicate identical assistant replies from reconnect/stop races.
    if (
      answer.role === "assistant" &&
      answer.replyTo &&
      messages.some(
        (m) =>
          m.role === "assistant" &&
          m.replyTo === answer.replyTo &&
          m.content === answer.content,
      )
    ) {
      return state;
    }
    messages.splice(index + 1, 0, answer);
  }
  return {
    ...state,
    conversations: state.conversations.map((c) =>
      c === current
        ? { ...c, messages, updatedAt: Math.max(c.updatedAt, answer.createdAt) }
        : c,
    ),
  };
}
export function togglePin(state: OriveloState, id: string): OriveloState {
  return {
    ...state,
    conversations: state.conversations.map((c) =>
      c.id === id ? { ...c, pinned: !c.pinned } : c,
    ),
  };
}
export function setConversationProject(
  state: OriveloState,
  id: string,
  project: string | undefined,
): OriveloState {
  const clean = project?.trim() || undefined;
  return {
    ...state,
    conversations: state.conversations.map((c) =>
      c.id === id ? { ...c, project: clean } : c,
    ),
  };
}
export async function copyResponse(content: string) {
  try {
    await navigator.clipboard.writeText(content);
    return "Copied response";
  } catch {
    return "Copy failed. Select the text and copy it manually.";
  }
}
export class Pending {
  private active = new Map<string, AbortController>();
  stop(id: string) {
    this.active.get(id)?.abort();
  }
  begin(id: string) {
    if (this.active.has(id)) return;
    const controller = new AbortController();
    this.active.set(id, controller);
    return controller.signal;
  }
  finish(id: string, signal: AbortSignal) {
    if (this.active.get(id)?.signal === signal) this.active.delete(id);
  }
  cancelMissing(ids: Set<string>) {
    for (const [id, controller] of this.active)
      if (!ids.has(id)) {
        controller.abort();
        this.active.delete(id);
      }
  }
}


/** Local, display-only greeting. */
export function formatWelcomeGreeting(name: string | undefined, hour: number) {
  const greeting = hour >= 5 && hour < 12
    ? "Good morning"
    : hour >= 12 && hour < 17
      ? "Good afternoon"
      : hour >= 17 && hour < 24
        ? "Good evening"
        : "Hello";
  const firstName = name?.trim().split(/\s+/u)[0] ?? "";
  const personal = firstName && !/^(guest|user|anonymous)$/iu.test(firstName) &&
    !firstName.includes("@") ? Array.from(firstName).slice(0, 32).join("") : "";
  return personal ? `${greeting}, ${personal}.` : `${greeting}.`;
}
