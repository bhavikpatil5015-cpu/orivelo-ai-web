import { watchWorkspace } from "./realtime";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { CloudStore } from "@/lib/cloud";
import { conversationView, modeForView, restoreSelection, type View } from "@/lib/workspace";

function readStoredSelection(key: string): {
  view?: string;
  chat?: string;
  assistantChat?: string;
  agentChat?: string;
  editorChat?: string;
} {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      view: typeof parsed.view === "string" ? parsed.view : undefined,
      chat: typeof parsed.chat === "string" ? parsed.chat : undefined,
      assistantChat: typeof parsed.assistantChat === "string" ? parsed.assistantChat : undefined,
      agentChat: typeof parsed.agentChat === "string" ? parsed.agentChat : undefined,
      editorChat: typeof parsed.editorChat === "string" ? parsed.editorChat : undefined,
    };
  } catch {
    return {};
  }
}

export function useWorkspace(userId: string) {
  const [store] = useState(() => new CloudStore(userId));
  const {
    state,
    warning,
    syncError,
    syncState,
    saving,
    imported,
  } = useSyncExternalStore(store.subscribe, store.read, store.read);
  const prefix = "forge:" + userId + ":";
  const selectionKey = prefix + "selection";
  const [view, setView] = useState<View>("assistant");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [sessionWarning, setSessionWarning] = useState("");
  useEffect(() => {
    let active = true;
    function sync() {
      if (!document.hidden) void store.refresh();
    }
    void store.refresh().then(() => {
      if (!active) return;
      try {
        const urlParams = new URLSearchParams(window.location.search);
        const saved = readStoredSelection(selectionKey);
        const selected = restoreSelection(store.read().state, {
          urlView: urlParams.get("view"),
          urlChat: urlParams.get("chat"),
          sessionView: sessionStorage.getItem(prefix + "mode"),
          sessionChat: sessionStorage.getItem(prefix + "current"),
          localView: saved.view,
          localChat: saved.chat,
        });
        setCurrentId(selected.id);
        setView(selected.view);
      } catch {
        setSessionWarning("Session selection could not be restored.");
      }
      setReady(true);
    });
    const stopWatching = watchWorkspace(userId, sync);
    const channel =
      typeof BroadcastChannel !== "undefined"
        ? new BroadcastChannel("orivelo-web-auth")
        : null;
    if (channel)
      channel.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string } | string | null;
        const type = typeof data === "object" && data ? data.type : data;
        if (type === "signed-out") {
          window.location.replace("/auth");
        } else {
          window.location.replace(
            window.location.pathname + window.location.search,
          );
        }
      };
    function restore(e: PageTransitionEvent) {
      if (e.persisted) {
        // Re-verify session and sync workspace without discarding in-memory drafts.
        sync();
      }
    }
    function handleVisibility() {
      if (document.hidden) {
        store.persistOffline();
      } else {
        void store.refresh();
      }
    }
    function handlePageHide() {
      store.persistOffline();
    }
    window.addEventListener("pageshow", restore);
    window.addEventListener("focus", sync);
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibility);

    function protect(e: BeforeUnloadEvent) {
      if (store.read().saving) {
        store.persistOffline();
        e.preventDefault();
        e.returnValue = true;
      }
    }
    window.addEventListener("beforeunload", protect);
    return () => {
      active = false;
      channel?.close();
      window.removeEventListener("pageshow", restore);
      stopWatching();
      window.removeEventListener("focus", sync);
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibility);
      window.removeEventListener("beforeunload", protect);
      store.dispose();
    };
  }, [store, prefix, selectionKey, userId]);
  const current = state.conversations.find((c) => c.id === currentId);
  const mode = modeForView(view);
  const lastChatFor = useCallback((nextView: "assistant" | "agent" | "editor") => {
    const saved = readStoredSelection(selectionKey);
    const id = saved[`${nextView}Chat`];
    return state.conversations.find((c) => c.id === id && conversationView(c) === nextView)?.id ?? null;
  }, [selectionKey, state.conversations]);
  useEffect(() => {
    if (!ready) return;
    const activeId = current?.id ?? "";
    const activeView: View = view;
    try {
      sessionStorage.setItem(prefix + "current", activeId);
      sessionStorage.setItem(prefix + "mode", activeView);
    } catch {
      const timer = setTimeout(
        () => setSessionWarning("This tab’s selection cannot be saved."),
        0,
      );
      return () => clearTimeout(timer);
    }
    try {
      const prev = readStoredSelection(selectionKey);
      const nextPayload = {
        view: activeView,
        chat: activeId,
        assistantChat:
          activeView === "assistant"
            ? activeId
            : prev.assistantChat ?? "",
        agentChat:
          activeView === "agent"
            ? activeId
            : prev.agentChat ?? "",
        editorChat: activeView === "editor" ? activeId : prev.editorChat ?? "",
      };
      localStorage.setItem(selectionKey, JSON.stringify(nextPayload));
    } catch {
      /* Ignore storage quota or private browsing errors for convenience state. */
    }
    try {
      const url = new URL(window.location.href);
      if (activeView === "assistant" && !activeId) {
        url.searchParams.delete("view");
        url.searchParams.delete("chat");
      } else {
        url.searchParams.set("view", activeView);
        if (activeId) url.searchParams.set("chat", activeId);
        else url.searchParams.delete("chat");
      }
      const next = url.pathname + url.search + url.hash;
      const currentHref =
        window.location.pathname +
        window.location.search +
        window.location.hash;
      if (next !== currentHref) {
        window.history.replaceState(window.history.state, "", next);
      }
    } catch {
      /* Ignore History API restrictions. */
    }
  }, [prefix, selectionKey, ready, current?.id, view]);
  useEffect(() => {
    const isDark = state.theme === "dark";
    document.documentElement.classList.toggle("dark", isDark);
    const metaTheme = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]:not([media])',
    );
    const color = isDark ? "#0b0b0c" : "#fafafa";
    if (metaTheme) {
      metaTheme.content = color;
    } else {
      const created = document.createElement("meta");
      created.name = "theme-color";
      created.content = color;
      document.head.appendChild(created);
    }
    return () => {
      document.documentElement.classList.remove("dark");
    };
  }, [state.theme]);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const syncViewport = () => {
      document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
      const keyboardOpen = window.innerHeight - vv.height > 120;
      document.documentElement.classList.toggle("kb-open", keyboardOpen);
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
      document.documentElement.style.removeProperty("--vvh");
      document.documentElement.classList.remove("kb-open");
    };
  }, []);
  return {
    ready,
    saving,
    syncState,
    syncError: syncError || sessionWarning,
    imported,
    importLegacy: store.importLegacy,
    retry: saving ? () => store.flush(true) : store.refresh,
    state,
    warning: warning || sessionWarning,
    update: store.update,
    view,
    setView,
    mode,
    current,
    setCurrentId,
    lastChatFor,
  };
}
