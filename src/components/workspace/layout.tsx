"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import { Menu, RefreshCw, WifiOff } from "lucide-react";
import {
  initialState,
  type Conversation,
  type Mode,
  type View,
} from "@/lib/workspace";
import { NavRail } from "./nav-rail";
import { Sidebar, names } from "./sidebar";
import { useWorkspace } from "./use-workspace";
import { useConversations } from "./use-conversations";
import { clearAllConversationsLocal, onConversationDeletedLocal } from "@/lib/data-controls";
import { AgentWorkspace, AssistantWorkspace } from "./chat-workspace";

const Modules = dynamic(() => import("./modules").then((m) => m.Modules), {
  loading: () => (
    <div className="muted" style={{ padding: 24, fontSize: 13 }} role="status" aria-busy="true">
      Loading view…
    </div>
  ),
});

export function Workspace({
  userId,
  isAdmin,
  email = "",
  avatarUrl = null,
}: {
  userId: string;
  isAdmin: boolean;
  email?: string;
  avatarUrl?: string | null;
}) {
  const {
    ready,
    imported,
    importLegacy,
    retry,
    syncState,
    syncError,
    state,
    view,
    setView,
    current,
    setCurrentId,
    mode,
    warning,
    update,
  } = useWorkspace(userId);
  const [mobile, setMobile] = useState(false);
  const chat = useConversations(
    state.conversations,
    current,
    mode,
    update,
    userId,
    setCurrentId,
  );
  const { notice, discard } = chat;

  const navigate = useCallback(
    (v: View, fresh = false) => {
      if (fresh) {
        discard("new:assistant");
        discard("new:agent");
      }
      if (v !== "settings" && v !== "profile") setCurrentId(null);
      setView(v);
      setMobile(false);
    },
    [setCurrentId, setView, discard],
  );

  const handleModeChange = useCallback(
    (nextMode: Mode) => {
      if (current && current.mode !== nextMode) {
        setCurrentId(null);
      }
      setView(nextMode);
    },
    [current, setCurrentId, setView],
  );

  const choose = useCallback(
    (c: Conversation) => {
      setCurrentId(c.id);
      setView(c.mode);
      setMobile(false);
    },
    [setCurrentId, setView],
  );

  const remove = useCallback(
    async (id: string) => {
      const selected = state.conversations.find((c) => c.id === id);
      onConversationDeletedLocal(userId, id);
      await update((s) =>
        JSON.stringify(s.conversations.find((c) => c.id === id)) !==
        JSON.stringify(selected)
          ? s
          : {
              ...s,
              conversations: s.conversations.filter((c) => c.id !== id),
            },
      );
      discard(id);
      setCurrentId((active) => (active === id ? null : active));
    },
    [discard, update, setCurrentId, state.conversations, userId],
  );

  async function clear() {
    clearAllConversationsLocal(userId);
    await update((s) =>
      JSON.stringify([s.conversations, s.tasks]) !==
      JSON.stringify([state.conversations, state.tasks])
        ? s
        : {
            ...s,
            conversations: [],
            tasks: initialState.tasks,
          },
    );
    setCurrentId(null);
    chat.clearDrafts();
  }

  useEffect(() => {
    if (!mobile) return;
    function escape(e: KeyboardEvent) {
      if (e.key === "Escape") setMobile(false);
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [mobile]);

  useEffect(() => {
    if (!mobile) return;
    const marker = "orivelo-drawer";
    if (window.history.state?.[marker]) return;
    try {
      window.history.pushState(
        { ...(window.history.state ?? {}), [marker]: true },
        "",
        window.location.href,
      );
    } catch {
      return;
    }
    function onPopState() {
      setMobile(false);
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [mobile]);

  const title =
    (view === "agent" || view === "assistant") && current?.title
      ? current.title
      : view === "assistant" || view === "agent"
        ? view === "agent"
          ? "New agent task"
          : "New chat"
        : names[view];

  return (
    <div className="workspace">
      <div
        className={`overlay ${mobile ? "show" : ""}`}
        onClick={() => setMobile(false)}
      />
      <div className={`workspace-nav-shell ${mobile ? "mobile-open" : ""}`}>
        <NavRail
          view={view}
          navigate={navigate}
          avatarUrl={avatarUrl}
          name={state.name}
        />
        <Sidebar
          {...{ mobile, view, mode, state, update, navigate, choose, remove }}
          onModeChange={handleModeChange}
          currentId={current?.id ?? null}
        />
      </div>

      <div className="app-main">
        <header className="app-top">
          <div className="app-top-left">
            <button
              type="button"
              className="iconbtn mobile-menu"
              aria-label="Open menu"
              onClick={() => setMobile(true)}
            >
              <Menu size={18} />
            </button>
            <strong className="app-top-title">{ready ? title : ""}</strong>
          </div>
        </header>

        {warning && (syncState === "error" || syncState === "offline") && (
          <div
            className={`sync-banner ${syncState === "offline" ? "is-offline" : ""}`}
            role="status"
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              {syncState === "offline" && <WifiOff size={13} aria-hidden="true" />}
              {syncError || "Cloud sync unavailable."} Working locally until
              reconnected.
            </span>
            <button type="button" className="sync-retry-btn" onClick={retry}>
              <RefreshCw size={11} />
              Retry
            </button>
          </div>
        )}

        <div className="app-workspace-row">
          <main className="app-content">
            {!ready ? null : view === "assistant" ? (
              <AssistantWorkspace
                current={current}
                chat={chat}
                userId={userId}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
              />
            ) : view === "agent" ? (
              <AgentWorkspace
                current={current}
                chat={chat}
                userId={userId}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
              />
            ) : (
              <Modules
                user={userId}
                {...{
                  view,
                  state,
                  update,
                  clear,
                  onDeleteConversation: remove,
                  isAdmin,
                  importLegacy,
                  imported,
                  email,
                  avatarUrl,
                  syncState,
                  syncError,
                  onRetrySync: retry,
                }}
              />
            )}
          </main>
        </div>

        {notice && (
          <div role="status" className="workspace-toast">
            {notice}
          </div>
        )}
      </div>
    </div>
  );
}
