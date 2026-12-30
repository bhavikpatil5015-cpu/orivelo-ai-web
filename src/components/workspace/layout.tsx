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
    lastChatFor,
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
  const { notice, discard, clearDrafts, flash } = chat;

  const navigate = useCallback(
    (next: View, fresh = false) => {
      setView(next);
      setMobile(false);
      if (next === "assistant" || next === "agent") {
        setCurrentId(fresh ? null : lastChatFor(next));
      } else {
        setCurrentId(null);
      }
    },
    [setView, setCurrentId, lastChatFor],
  );

  const handleModeChange = useCallback(
    (nextMode: Mode) => {
      if (current) {
        void update(
          (s) => ({
            ...s,
            conversations: s.conversations.map((c) =>
              c.id === current.id ? { ...c, mode: nextMode } : c,
            ),
          }),
          { immediate: true },
        );
        setView(nextMode);
      } else {
        setView(nextMode);
      }
    },
    [current, update, setView],
  );

  const choose = useCallback(
    (c: Conversation) => {
      setView(c.mode);
      setCurrentId(c.id);
      setMobile(false);
    },
    [setView, setCurrentId],
  );

  const remove = useCallback(
    async (id: string) => {
      await update((s) => ({
        ...s,
        conversations: s.conversations.filter((c) => c.id !== id),
      }));
      onConversationDeletedLocal(userId, id);
      discard(id);
      if (current?.id === id) setCurrentId(null);
      flash("Conversation deleted.");
    },
    [update, userId, discard, current?.id, setCurrentId, flash],
  );

  const clear = useCallback(async () => {
    await update(() => ({ ...initialState, theme: state.theme, name: state.name }), {
      immediate: true,
    });
    clearAllConversationsLocal(userId);
    clearDrafts();
    setCurrentId(null);
    flash("All conversations cleared.");
  }, [update, state.theme, state.name, userId, clearDrafts, setCurrentId, flash]);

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
            onCloseMobile={() => setMobile(false)}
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
              />
            ) : view === "agent" ? (
              <AgentWorkspace
                current={current}
                chat={chat}
                userId={userId}
                displayName={state.name}
                onModeChange={handleModeChange}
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
