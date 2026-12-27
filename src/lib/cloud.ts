import { decode, storageKey } from "./storage.ts";
import { initialState, type Message, type OriveloState } from "./workspace.ts";

export type SyncState = "loading" | "synced" | "error" | "saving" | "offline";

export interface ConversationTombstones {
  deletedIds: Record<string, number>;
  clearedAllAt: number;
}

function tombstonesKey(user: string) {
  return `forge:deleted-conversations:${user}`;
}

export function readConversationTombstones(user: string): ConversationTombstones {
  if (typeof localStorage === "undefined") return { deletedIds: {}, clearedAllAt: 0 };
  try {
    const raw = localStorage.getItem(tombstonesKey(user));
    if (!raw) return { deletedIds: {}, clearedAllAt: 0 };
    const parsed = JSON.parse(raw) as Partial<ConversationTombstones>;
    const deletedIds =
      parsed.deletedIds && typeof parsed.deletedIds === "object"
        ? parsed.deletedIds
        : {};
    const clearedAllAt =
      typeof parsed.clearedAllAt === "number" && Number.isFinite(parsed.clearedAllAt)
        ? parsed.clearedAllAt
        : 0;
    return { deletedIds, clearedAllAt };
  } catch {
    return { deletedIds: {}, clearedAllAt: 0 };
  }
}

function writeConversationTombstones(user: string, data: ConversationTombstones) {
  if (typeof localStorage === "undefined") return;
  try {
    const entries = Object.entries(data.deletedIds)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 500);
    localStorage.setItem(
      tombstonesKey(user),
      JSON.stringify({
        deletedIds: Object.fromEntries(entries),
        clearedAllAt: data.clearedAllAt,
      }),
    );
  } catch {
    /* Ignore storage errors */
  }
}

export function recordDeletedConversation(user: string, conversationId: string, now = Date.now()) {
  const current = readConversationTombstones(user);
  current.deletedIds[conversationId] = Math.max(current.deletedIds[conversationId] ?? 0, now);
  writeConversationTombstones(user, current);
}

export function recordClearedConversations(user: string, now = Date.now()) {
  const current = readConversationTombstones(user);
  current.clearedAllAt = Math.max(current.clearedAllAt, now);
  current.deletedIds = {};
  writeConversationTombstones(user, current);
}

export function isConversationDeleted(
  conversation: { id: string; updatedAt: number },
  tombstones?: ConversationTombstones,
): boolean {
  if (!tombstones) return false;
  if (tombstones.clearedAllAt > 0 && conversation.updatedAt <= tombstones.clearedAllAt) {
    return true;
  }
  const deletedAt = tombstones.deletedIds[conversation.id];
  return typeof deletedAt === "number" && conversation.updatedAt <= deletedAt;
}

export function mergeWorkspaceStates(
  remote: OriveloState,
  local: OriveloState,
  tombstones?: ConversationTombstones,
): OriveloState {
  const convMap = new Map(
    remote.conversations
      .filter((c) => !isConversationDeleted(c, tombstones))
      .map((c) => [c.id, c]),
  );
  for (const lc of local.conversations) {
    if (isConversationDeleted(lc, tombstones)) continue;
    const rc = convMap.get(lc.id);
    if (!rc) {
      convMap.set(lc.id, lc);
      continue;
    }
    const msgIds = new Set(rc.messages.map((m) => m.id));
    const mergedMessages = [
      ...rc.messages,
      ...lc.messages.filter((m) => !msgIds.has(m.id)),
    ].sort((a, b) => a.createdAt - b.createdAt);
    const localNewer = lc.updatedAt >= rc.updatedAt;
    convMap.set(lc.id, {
      ...(localNewer ? lc : rc),
      messages: mergedMessages,
      updatedAt: Math.max(rc.updatedAt, lc.updatedAt),
    });
  }
  const taskMap = new Map(remote.tasks.map((t) => [t.id, t]));
  for (const lt of local.tasks) {
    if (!taskMap.has(lt.id)) taskMap.set(lt.id, lt);
  }
  return {
    ...remote,
    conversations: [...convMap.values()].sort((a, b) => b.updatedAt - a.updatedAt),
    tasks: [...taskMap.values()],
  };
}

// Agent artifacts contain browser-local project data. The existing database message
// contract intentionally stores only chat fields. Keep a bounded per-user local cache
// and reattach metadata only to matching authenticated conversation/message IDs.
type LocalExecution = { conversationId: string; messageId: string; artifacts?: Message["artifacts"]; executionTimeline?: Message["executionTimeline"] };

export function collectLocalExecution(state: OriveloState): LocalExecution[] {
  const records = state.conversations.flatMap(c => c.messages
    .filter(m => m.role === "assistant" && (m.artifacts?.length || m.executionTimeline?.length))
    .map(m => ({ conversationId: c.id, messageId: m.id, artifacts: m.artifacts, executionTimeline: m.executionTimeline, createdAt: m.createdAt })))
    .sort((a, b) => b.createdAt - a.createdAt);
  let remaining = 1_000_000;
  const result: LocalExecution[] = [];
  for (const record of records.slice(0, 30)) {
    const { conversationId, messageId, artifacts, executionTimeline } = record;
    let entry: LocalExecution = { conversationId, messageId, artifacts, executionTimeline };
    let size = JSON.stringify(entry).length;
    if (size > remaining) {
      entry = { conversationId, messageId, executionTimeline };
      size = JSON.stringify(entry).length;
    }
    if (size > remaining) continue;
    result.push(entry);
    remaining -= size;
  }
  return result;
}

export function restoreLocalExecution(state: OriveloState, entries: LocalExecution[]): OriveloState {
  const byMessage = new Map(entries.map(e => [JSON.stringify([e.conversationId, e.messageId]), e]));
  return { ...state, conversations: state.conversations.map(c => ({ ...c, messages: c.messages.map(m => {
    if (m.role !== "assistant") return m;
    const entry = byMessage.get(JSON.stringify([c.id, m.id]));
    if (!entry) return m;
    return {
      ...m,
      ...(!m.artifacts?.length && entry.artifacts?.length ? { artifacts: entry.artifacts } : {}),
      ...(!m.executionTimeline?.length && entry.executionTimeline?.length
        ? { executionTimeline: entry.executionTimeline }
        : {}),
    };
  }) })) };
}

export function stripLocalExecution(state: OriveloState): OriveloState {
  return { ...state, conversations: state.conversations.map(c => ({ ...c, messages: c.messages.map(m => {
    const { artifacts: _artifacts, executionTimeline: _timeline, ...rest } = m;
    void _artifacts; void _timeline;
    return rest;
  }) })) };
}

export function localExecutionKey(user: string) { return `forge:chat-execution:${user}`; }
export function clearLocalExecution(user: string) {
  if (typeof localStorage === "undefined") return;
  try { localStorage.removeItem(localExecutionKey(user)); } catch { /* Ignore */ }
}
export function pruneLocalExecution(user: string, removedConversationId: string) {
  if (typeof localStorage === "undefined") return;
  try {
    const raw = localStorage.getItem(localExecutionKey(user));
    if (!raw) return;
    const entries = JSON.parse(raw) as LocalExecution[];
    if (!Array.isArray(entries)) return;
    const kept = entries.filter((e) => e.conversationId !== removedConversationId);
    localStorage.setItem(localExecutionKey(user), JSON.stringify(kept));
  } catch { /* Ignore */ }
}
function cacheLocalExecution(user: string, state: OriveloState) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(localExecutionKey(user), JSON.stringify(collectLocalExecution(state)));
  } catch { /* In-memory artifacts and project storage remain available. */ }
}
function readLocalExecution(user: string, state: OriveloState): OriveloState {
  if (typeof localStorage === "undefined") return state;
  try {
    const entries = JSON.parse(localStorage.getItem(localExecutionKey(user)) ?? "[]") as LocalExecution[];
    return Array.isArray(entries) ? restoreLocalExecution(state, entries) : state;
  } catch { return state; }
}

function offlineKey(user: string) {
  return `forge:offline:${user}`;
}

function saveOfflineSnapshot(user: string, state: OriveloState, baseRevision: number) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      offlineKey(user),
      JSON.stringify({ state, baseRevision, savedAt: Date.now() }),
    );
  } catch {
    /* Ignore quota / private browsing errors */
  }
}

function readOfflineSnapshot(
  user: string,
): { state: OriveloState; baseRevision: number; savedAt: number } | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(offlineKey(user));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      state?: unknown;
      baseRevision?: unknown;
      savedAt?: unknown;
    };
    if (!parsed.state || typeof parsed.state !== "object") return null;
    return {
      state: parsed.state as OriveloState,
      baseRevision:
        typeof parsed.baseRevision === "number" ? parsed.baseRevision : -1,
      savedAt: typeof parsed.savedAt === "number" ? parsed.savedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function clearOfflineSnapshot(user: string) {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.removeItem(offlineKey(user));
  } catch {
    /* Ignore */
  }
}

export type ApiOptions = {
  redirectOnAuthError?: boolean;
};

let authRetryPending: Promise<boolean> | null = null;

async function confirmAuthExpired(
  user: string,
  path: string,
  method: string,
  data?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  if (!authRetryPending) {
    authRetryPending = new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(true), 150);
    }).finally(() => {
      authRetryPending = null;
    });
  }
  await authRetryPending;
  return fetch("/api/" + path, {
    method,
    cache: "no-store",
    headers: {
      "x-forge-user": user,
      "Content-Type": "application/json",
      ...headers,
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
}

async function parseJsonSafe(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function api(
  user: string,
  path: string,
  method = "GET",
  data?: unknown,
  headers: Record<string, string> = {},
  options: ApiOptions = {},
) {
  const { redirectOnAuthError = true } = options;
  const isIdempotentRead = method.toUpperCase() === "GET" || method.toUpperCase() === "HEAD";
  const maxAttempts = isIdempotentRead ? 2 : 1;
  let response: Response | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      response = await fetch("/api/" + path, {
        method,
        cache: "no-store",
        headers: {
          "x-forge-user": user,
          "Content-Type": "application/json",
          ...headers,
        },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      if (
        isIdempotentRead &&
        attempt + 1 < maxAttempts &&
        (response.status === 502 || response.status === 503 || response.status === 504)
      ) {
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
        continue;
      }
      break;
    } catch (err) {
      if (isIdempotentRead && attempt + 1 < maxAttempts && err instanceof TypeError) {
        await new Promise((r) => setTimeout(r, 400 * Math.pow(2, attempt)));
        continue;
      }
      throw Object.assign(
        new Error(
          err instanceof Error && err.message
            ? "Network error: unable to reach server."
            : "Request failed.",
        ),
        { cause: err },
      );
    }
  }
  if (!response) throw new Error("Request failed.");
  if (response.status === 412 && redirectOnAuthError) {
    if (typeof window !== "undefined") window.location.replace("/auth");
  } else if (response.status === 401 && redirectOnAuthError) {
    // Retry once after a short delay in case a concurrent request just rotated the refresh cookie.
    try {
      response = await confirmAuthExpired(user, path, method, data, headers);
    } catch {
      throw Object.assign(new Error("Network error while verifying session."), {
        status: 401,
      });
    }
    if (
      (response.status === 412 || response.status === 401) &&
      typeof window !== "undefined"
    ) {
      window.location.replace("/auth");
    }
  }
  const result = await parseJsonSafe(response);
  const errorObj =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {};
  if (!response.ok) {
    const fallbackMsg =
      response.status === 502 || response.status === 504
        ? `Service temporarily unavailable (HTTP ${response.status}).`
        : "Request failed.";
    throw Object.assign(
      new Error(typeof errorObj.error === "string" ? errorObj.error : fallbackMsg),
      {
        status: response.status,
        ...(typeof errorObj.code === "string" ? { code: errorObj.code } : {}),
        ...(typeof errorObj.scope === "string" ? { scope: errorObj.scope } : {}),
      },
    );
  }
  return result as Awaited<ReturnType<Response["json"]>>;
}
type Edit = (state: OriveloState) => OriveloState;
type Remote = { state: OriveloState; revision: number; imported: boolean };
export class CloudStore {
  private user: string;
  private listeners = new Set<() => void>();
  private edits: Edit[] = [];
  private localEdits: Edit[] = [];
  private saving?: Promise<void>;
  private loaded = false;
  private reading?: Promise<void>;
  private invalidated = false;
  private importing = false;
  private retryCount = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private onlineHandler?: () => void;
  private offlineReconciled = false;
  private remote: Remote = {
    state: initialState,
    revision: -1,
    imported: false,
  };
  private snapshot: {
    state: OriveloState;
    warning: string;
    syncError: string;
    syncState: SyncState;
    ready: boolean;
    saving: boolean;
    imported: boolean;
  } = {
    state: initialState,
    warning: "",
    syncError: "",
    syncState: "loading",
    ready: false,
    saving: false,
    imported: false,
  };
  constructor(user: string) {
    this.user = user;
    if (typeof window !== "undefined") {
      this.onlineHandler = () => {
        this.retryCount = 0;
        this.clearRetry();
        if (this.edits.length || this.localEdits.length) void this.flush();
        else void this.refresh();
      };
      window.addEventListener("online", this.onlineHandler);
    }
  }
  dispose = () => {
    this.clearRetry();
    if (typeof window !== "undefined" && this.onlineHandler) {
      window.removeEventListener("online", this.onlineHandler);
      this.onlineHandler = undefined;
    }
  };
  private clearRetry() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
  }
  private scheduleRetry() {
    if (this.retryTimer || this.retryCount >= 6) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    const delay = Math.min(30_000, 1000 * Math.pow(2, this.retryCount));
    this.retryCount++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      if (this.edits.length) void this.flush();
      else void this.refresh();
    }, delay);
  }
  persistOffline = () => {
    if (this.edits.length || this.localEdits.length) {
      saveOfflineSnapshot(this.user, this.snapshot.state, this.remote.revision);
    }
  };
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  read = () => this.snapshot;
  private publish(warning = "", syncState?: SyncState, syncError = "") {
    const base = this.localEdits.reduce(
      (s, edit) => edit(s),
      this.remote.state,
    );
    const derivedState: SyncState =
      syncState ??
      (this.edits.length
        ? "saving"
        : warning
          ? "error"
          : this.loaded
            ? "synced"
            : "loading");
    this.snapshot = {
      state: this.edits.reduce((s, edit) => edit(s), base),
      ready: true,
      warning,
      syncError: syncError || warning,
      syncState: derivedState,
      saving: !!this.edits.length,
      imported: this.remote.imported,
    };
    this.listeners.forEach((fn) => fn());
  }
  refresh = async (): Promise<void> => {
    if (this.saving || this.edits.length || this.reading) {
      this.invalidated = true;
      return this.reading;
    }
    this.invalidated = false;
    this.reading = this.pull().finally(() => {
      this.reading = undefined;
      if (this.invalidated && !this.edits.length) void this.refresh();
    });
    return this.reading;
  };
  private async pull() {
    try {
      const next: Remote = await api(
        this.user,
        "workspace?revision=" + this.remote.revision,
      );
      if (
        next.state &&
        next.revision > this.remote.revision &&
        !this.edits.length
      ) {
        this.remote = { ...next, state: readLocalExecution(this.user, next.state) };
        this.retryCount = 0;
        this.clearRetry();
        // Reconcile any durably saved offline edits from an earlier session once,
        // while honoring deletion tombstones so deleted chats never reappear.
        if (!this.offlineReconciled) {
          this.offlineReconciled = true;
          const offline = readOfflineSnapshot(this.user);
          const tombstones = readConversationTombstones(this.user);
          const filteredRemote = {
            ...this.remote.state,
            conversations: this.remote.state.conversations.filter(
              (c) => !isConversationDeleted(c, tombstones),
            ),
          };
          if (offline && offline.state.conversations.length) {
            const merged = mergeWorkspaceStates(
              filteredRemote,
              offline.state,
              tombstones,
            );
            const changed =
              JSON.stringify(merged) !== JSON.stringify(this.remote.state);
            if (changed) {
              this.edits.push(() => merged);
            } else {
              clearOfflineSnapshot(this.user);
            }
          } else if (
            filteredRemote.conversations.length !== this.remote.state.conversations.length
          ) {
            this.edits.push(() => filteredRemote);
          } else if (offline) {
            clearOfflineSnapshot(this.user);
          }
        }
        // Rebase temporary startup edits onto the authenticated cloud snapshot.
        // Do not replace the remote history with the initial placeholder state.
        this.edits.push(...this.localEdits);
        this.localEdits = [];
        this.loaded = true;
        if (this.edits.length) {
          this.publish("", "saving", "");
          await this.flush();
        } else {
          this.publish("", "synced", "");
        }
      } else if (next.revision === this.remote.revision && !this.edits.length) {
        this.loaded = true;
        this.retryCount = 0;
        this.clearRetry();
        this.publish("", "synced", "");
      }
    } catch (error) {
      const offline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      const detail =
        error instanceof Error && error.message
          ? error.message
          : "Cloud sync unavailable.";
      this.publish(
        offline ? "Offline — changes saved locally" : "Cloud sync unavailable",
        offline ? "offline" : "error",
        detail,
      );
      this.scheduleRetry();
    }
  }
  update = (edit: Edit) => {
    if (!this.loaded) {
      // Keep the workspace responsive and durably persist edits locally until cloud sync reconnects.
      this.localEdits.push(edit);
      const offline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      this.publish(
        offline ? "Offline — changes saved locally" : "Cloud sync unavailable",
        offline ? "offline" : "error",
        this.snapshot.syncError ||
          "Changes are saved locally in this browser and will sync automatically when reconnected.",
      );
      saveOfflineSnapshot(this.user, this.snapshot.state, this.remote.revision);
      this.scheduleRetry();
      return Promise.resolve();
    }
    this.edits.push(edit);
    this.publish("", "saving", "");
    cacheLocalExecution(this.user, this.snapshot.state);
    return this.flush();
  };
  importLegacy = async () => {
    if (
      this.remote.imported ||
      this.importing ||
      !this.loaded ||
      this.edits.length
    )
      return;
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) throw Error();
      const legacy = decode(raw).state;
      this.importing = true;
      await this.update((s) => ({
        ...s,
        ...(this.remote.revision === 0
          ? { theme: legacy.theme, name: legacy.name }
          : {}),
        conversations: [
          ...s.conversations,
          ...legacy.conversations.filter(
            (c) => !s.conversations.some((x) => x.id === c.id),
          ),
        ],
        tasks:
          this.remote.revision === 0
            ? legacy.tasks
            : [
                ...s.tasks,
                ...legacy.tasks.filter(
                  (t) => !s.tasks.some((x) => x.id === t.id),
                ),
              ],
      }));
    } catch {
      this.publish(
        "No readable local workspace found. Existing data was left untouched.",
        "error",
      );
    }
  };
  flush = (): Promise<void> => {
    if (!this.saving)
      this.saving = this.save().finally(() => {
        this.saving = undefined;
        if (this.invalidated && !this.edits.length) void this.refresh();
      });
    return this.saving;
  };
  private async save() {
    // Coalesce rapid preference edits before serializing the workspace.
    await new Promise((resolve) => setTimeout(resolve, 100));
    let conflicts = 0,
      skipped = false;
    try {
      while (this.edits.length) {
        const batch = this.edits.slice();
        const state = batch.reduce((s, edit) => {
          const value = edit(s);
          if (value === s) skipped = true;
          return value;
        }, this.remote.state);
        try {
          cacheLocalExecution(this.user, state);
          const { revision } = await api(this.user, "workspace", "PUT", {
            revision: this.remote.revision,
            state: stripLocalExecution(state),
            importing: this.importing,
          });
          const hadDeletion =
            state.conversations.length < this.remote.state.conversations.length;
          this.remote = {
            state,
            revision,
            imported: this.remote.imported || this.importing,
          };
          this.importing = false;
          this.edits.splice(0, batch.length);
          if (!this.edits.length || hadDeletion) {
            clearOfflineSnapshot(this.user);
            this.retryCount = 0;
            this.clearRetry();
          }
          this.publish(
            skipped
              ? "A newer change was kept. Review the item before retrying."
              : "",
            skipped ? "error" : "synced",
          );
        } catch (error) {
          if ((error as { status?: number }).status !== 409 || ++conflicts > 3)
            throw error;
          const latest: Remote = await api(this.user, "workspace");
          if (this.importing && latest.imported) {
            this.edits.shift();
            this.importing = false;
          }
          this.remote = { ...latest, state: readLocalExecution(this.user, latest.state) };
          this.publish("", "saving", "");
        }
      }
    } catch (error) {
      saveOfflineSnapshot(this.user, this.snapshot.state, this.remote.revision);
      const offline =
        typeof navigator !== "undefined" && navigator.onLine === false;
      const detail =
        error instanceof Error && error.message
          ? error.message
          : "Unsaved changes saved locally. Retrying automatically.";
      this.publish(
        offline ? "Offline — changes saved locally" : "Unsaved changes",
        offline ? "offline" : "error",
        detail,
      );
      this.scheduleRetry();
    }
  }
}
