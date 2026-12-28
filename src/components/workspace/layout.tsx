"use client";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useRef, useState } from "react";
import { Menu, RefreshCw, WifiOff, X } from "lucide-react";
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
  const menuButton = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const isChat = view === "assistant" || view === "agent";

  const closeMenu = useCallback(() => {
    setMobile(false);
    requestAnimationFrame(() => {
      if (menuButton.current?.getClientRects().length) menuButton.current.focus();
    });
  }, []);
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
      if (fresh || ((v === "assistant" || v === "agent") && current?.mode !== v)) {
        setCurrentId(null);
      }
      setView(v);
      if (mobile) closeMenu();
    },
    [current?.mode, setCurrentId, setView, discard, mobile, closeMenu],
  );

  const handleModeChange = useCallback(
    (nextMode: Mode) => {
      if (current && current.mode !== nextMode) {
        setCurrentId(null);
      }
      setView(nextMode);
      setMobile(false);
    },
    [current, setCurrentId, setView],
  );

  const choose = useCallback(
    (c: Conversation) => {
      setCurrentId(c.id);
      setView(c.mode);
      if (mobile) closeMenu();
    },
    [setCurrentId, setView, mobile, closeMenu],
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
    drawer.current?.querySelector<HTMLButtonElement>(".drawer-close")?.focus();
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMenu();
      }
      if (e.key !== "Tab" || !drawer.current) return;
      const controls = [...drawer.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled)',
      )].filter((el) => el.getClientRects().length > 0);
      const first = controls[0];
      const last = controls.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
    const desktop = window.matchMedia("(min-width: 1025px)");
    function onResize() {
      if (desktop.matches) setMobile(false);
    }
    function onPopState() {
      setMobile(false);
    }
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("popstate", onPopState);
    desktop.addEventListener("change", onResize);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("popstate", onPopState);
      desktop.removeEventListener("change", onResize);
    };
  }, [mobile, closeMenu]);

  const title =
    (view === "agent" || view === "assistant") && current?.title
      ? current.title
      : view === "assistant" || view === "agent"
        ? view === "agent"
          ? "New agent task"
          : "New chat"
        : names[view];

  return (
    <div className={`workspace ${isChat ? "workspace-chat" : "workspace-module"}`}>
      <div
        className={`overlay ${mobile ? "show" : ""}`}
        onClick={closeMenu}
        aria-hidden="true"
      />
      <div
        className={`workspace-nav-shell ${mobile ? "mobile-open" : ""}`}
        id="workspace-navigation"
        ref={drawer}
        role={mobile ? "dialog" : undefined}
        aria-modal={mobile ? true : undefined}
        aria-label={mobile ? "Workspace menu" : undefined}
      >
        <div className="drawer-header">
          <strong>Orivelo AI</strong>
          <button type="button" className="iconbtn drawer-close" aria-label="Close menu" onClick={closeMenu}>
            <X size={18} />
          </button>
        </div>
        <div className="workspace-nav-content">
        <NavRail
          view={view}
          navigate={navigate}
          avatarUrl={avatarUrl}
          name={state.name}
        />
        {isChat && (
          <Sidebar
            {...{ mobile, view, mode, state, update, navigate, choose, remove }}
            onModeChange={handleModeChange}
            currentId={current?.id ?? null}
          />
        )}
        </div>
      </div>

      <div className="app-main" inert={mobile}>
        <header className="app-top">
          <div className="app-top-left">
            <button
              type="button"
              className="iconbtn mobile-menu"
              ref={menuButton}
              aria-label="Open menu"
              aria-expanded={mobile}
              aria-controls="workspace-navigation"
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
                displayName={state.name}
                onModeChange={handleModeChange}
                onOpenAutomations={() => navigate("automations")}
              />
            ) : view === "agent" ? (
              <AgentWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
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
