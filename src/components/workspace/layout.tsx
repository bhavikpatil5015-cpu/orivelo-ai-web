"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Menu, RefreshCw } from "lucide-react";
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
import { projectMemory } from "@/lib/project-memory";
import { setPendingIdeOpen } from "@/lib/ide/sync-bridge";

const IdeWorkspace = dynamic(
  () => import("./ide/ide-workspace").then((m) => m.IdeWorkspace),
  {
    ssr: false,
    loading: () => (
      <div className="ide-loading" role="status" aria-busy="true">
        Loading Orivelo IDE…
      </div>
    ),
  },
);

const Modules = dynamic(() => import("./modules").then((m) => m.Modules), {
  loading: () => (
    <div className="ide-loading" role="status" aria-busy="true">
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
  const [memory] = useState(projectMemory);
  const [mobile, setMobile] = useState(false);
  const [ideRetained, setIdeRetained] = useState(false);
  const [ideOpenRequest, setIdeOpenRequest] = useState(0);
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
      if (v !== "settings" && v !== "profile" && v !== "studio") setCurrentId(null);
      setView(v);
      setMobile(false);
    },
    [setCurrentId, setView, discard],
  );

  const handleOpenIde = useCallback(
    (projectId: string, filePath?: string) => {
      setPendingIdeOpen(userId, projectId, filePath);
      setIdeOpenRequest((n) => n + 1);
      navigate("studio");
    },
    [userId, navigate],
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
    <div className={`workspace${view === "studio" ? " workspace-ide-focus" : ""}`}>
      {view !== "studio" && <>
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
      </>}

      <div className="app-main">
        <header className="app-top">
          <div className="app-top-left">
            {view === "studio" ? (
              <button type="button" className="iconbtn" aria-label="Back to Chat" title="Back to Chat"
                onClick={() => { setIdeRetained(true); setView(current?.mode ?? "assistant"); }}>
                <ArrowLeft size={18} />
              </button>
            ) : <button
              type="button"
              className="iconbtn mobile-menu"
              aria-label="Open menu"
              onClick={() => setMobile(true)}
            >
              <Menu size={18} />
            </button>}
            {view === "studio" && <span>Back to Chat</span>}
            <strong className="app-top-title">{ready ? title : ""}</strong>
          </div>
        </header>

        {warning && syncState === "error" && (
          <div className="sync-banner" role="status">
            <span>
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
            {ready && (view === "studio" || ideRetained) && <div style={{ display: view === "studio" ? "flex" : "none", flex: 1, minHeight: 0, minWidth: 0, flexDirection: "column" }}><IdeWorkspace memory={memory} key={userId} userId={userId} openRequest={ideOpenRequest} /></div>}
            {!ready || view === "studio" ? null : view === "assistant" ? (
              <AssistantWorkspace
                userId={userId}
                current={current}
                chat={chat}
                onModeChange={handleModeChange}
                onOpenStudio={() => navigate("studio")}
                onOpenIde={handleOpenIde}
              />
            ) : view === "agent" ? (
              <AgentWorkspace
                userId={userId}
                current={current}
                chat={chat}
                onModeChange={handleModeChange}
                onOpenStudio={() => navigate("studio")}
                onOpenIde={handleOpenIde}
              />
            ) : view === "team" || view === "operations" ? (
              <AgentWorkspace
                userId={userId}
                current={current}
                chat={chat}
                onModeChange={handleModeChange}
                onOpenStudio={() => navigate("studio")}
                onOpenIde={handleOpenIde}
              />
            ) : view === "lab" || view === "skills" ? (
              <AssistantWorkspace
                userId={userId}
                current={current}
                chat={chat}
                onModeChange={handleModeChange}
                onOpenStudio={() => navigate("studio")}
                onOpenIde={handleOpenIde}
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
