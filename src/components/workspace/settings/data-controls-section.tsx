"use client";

import { useState } from "react";
import { Trash2, RotateCcw, HardDrive, MessageSquare, FolderX, Eraser, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/cloud";
import {
  DEFAULT_PREFERENCES,
  clearAllConversationsLocal,
  clearUserArtifactsLocal,
  clearUserCacheAndRuntimeLocal,
  clearUserLinuxRuntimeLocal,
  clearUserLocalCacheLocal,
  deleteAllUserProjectsLocal,
  onConversationDeletedLocal,
  resetUserPreferencesLocal,
} from "@/lib/data-controls";
import type { Conversation, OriveloState, Update } from "@/lib/workspace";

type ConfirmKind =
  | null
  | { type: "single_chat"; conversation: Conversation }
  | { type: "all_chats" }
  | { type: "all_projects" }
  | { type: "artifacts" }
  | { type: "cache" }
  | { type: "linux_runtime" }
  | { type: "preferences" }
  | { type: "all_data" };

export function DataControlsSection({
  user,
  state,
  update,
  onDeleteConversation,
  onClearConversations,
  onProjectsDeleted,
}: {
  user: string;
  state: OriveloState;
  update: Update;
  onDeleteConversation?: (id: string) => void | Promise<void>;
  onClearConversations?: () => void | Promise<void>;
  onProjectsDeleted?: () => void;
}) {
  const [confirm, setConfirm] = useState<ConfirmKind>(null);
  const [typedConfirm, setTypedConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const openConfirm = (next: ConfirmKind) => {
    setConfirm(next);
    setTypedConfirm("");
    setStatus(null);
  };

  async function runConfirmed() {
    if (!confirm || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      if (confirm.type === "single_chat") {
        const id = confirm.conversation.id;
        onConversationDeletedLocal(user, id);
        if (onDeleteConversation) {
          await onDeleteConversation(id);
        } else {
          await update((s) => ({
            ...s,
            conversations: s.conversations.filter((c) => c.id !== id),
          }));
        }
        setStatus({ kind: "ok", text: `Deleted "${confirm.conversation.title}".` });
      } else if (confirm.type === "all_chats") {
        clearAllConversationsLocal(user);
        if (onClearConversations) {
          await onClearConversations();
        } else {
          await update((s) => ({ ...s, conversations: [], tasks: [] }));
        }
        setStatus({ kind: "ok", text: "All chat history cleared from cloud and this browser." });
      } else if (confirm.type === "all_projects") {
        await api(user, "records?scope=projects", "DELETE", {
          confirm: "DELETE_ALL_PROJECTS",
        });
        await deleteAllUserProjectsLocal(user);
        onProjectsDeleted?.();
        setStatus({ kind: "ok", text: "All saved projects deleted from cloud, localStorage, IndexedDB, and OPFS." });
      } else if (confirm.type === "artifacts") {
        await api(user, "records?scope=artifacts", "DELETE", {
          confirm: "CLEAR_EXECUTION_HISTORY",
        });
        clearUserArtifactsLocal(user);
        await update((s) => ({
          ...s,
          conversations: s.conversations.map((c) => ({
            ...c,
            messages: c.messages.map((m) => {
              const { artifacts: _a, executionTimeline: _t, ...rest } = m;
              void _a;
              void _t;
              return rest;
            }),
          })),
        }));
        setStatus({ kind: "ok", text: "Generated artifacts and execution history cleared. AI usage quotas are unchanged." });
      } else if (confirm.type === "cache") {
        const result = await clearUserLocalCacheLocal(user);
        setStatus({
          kind: "ok",
          text: `Local cache cleared (${result.cachesDeleted ? "asset cache removed" : "no asset cache"} · ${result.idbEntriesRemoved} package cache entries).`,
        });
      } else if (confirm.type === "linux_runtime") {
        const result = await clearUserLinuxRuntimeLocal(user);
        setStatus({
          kind: "ok",
          text: `Linux runtime data cleared (${result.idbEntriesRemoved} IndexedDB, ${result.opfsEntriesRemoved} OPFS entries).`,
        });
      } else if (confirm.type === "preferences") {
        resetUserPreferencesLocal(user);
        await update((s) => ({
          ...s,
          theme: DEFAULT_PREFERENCES.theme,
          language: DEFAULT_PREFERENCES.language,
          instructions: DEFAULT_PREFERENCES.instructions,
          shareContext: DEFAULT_PREFERENCES.shareContext,
        }));
        setStatus({ kind: "ok", text: "Application preferences reset to defaults." });
      } else if (confirm.type === "all_data") {
        if (typedConfirm.trim().toUpperCase() !== "CLEAR") {
          setBusy(false);
          return;
        }
        await Promise.all([
          api(user, "records?scope=projects", "DELETE", {
            confirm: "DELETE_ALL_PROJECTS",
          }),
          api(user, "records?scope=artifacts", "DELETE", {
            confirm: "CLEAR_EXECUTION_HISTORY",
          }),
        ]);
        clearAllConversationsLocal(user);
        await deleteAllUserProjectsLocal(user);
        clearUserArtifactsLocal(user);
        await clearUserCacheAndRuntimeLocal(user);
        resetUserPreferencesLocal(user);
        await update((s) => ({
          ...s,
          ...DEFAULT_PREFERENCES,
          conversations: [],
          tasks: [],
        }));
        onProjectsDeleted?.();
        setStatus({
          kind: "ok",
          text: "All application data cleared. Your account remains signed in and AI usage quotas were not reset.",
        });
      }
      setConfirm(null);
      setTypedConfirm("");
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Data operation failed. Please retry.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="settings-section" style={{ gap: 16 }}>
      <div>
        <h3>Data Controls</h3>
        <p className="muted">
          Manage saved chats, projects, generated artifacts, and browser storage for this account.
          Authentication stays active, and clearing data never resets genuine AI usage quotas.
        </p>
      </div>

      {status && (
        <p
          role={status.kind === "error" ? "alert" : "status"}
          className={`auth-status ${status.kind === "error" ? "is-error" : ""}`}
          style={{ margin: 0 }}
        >
          {status.text}
        </p>
      )}

      {confirm && (
        <div
          role="alertdialog"
          aria-modal="false"
          aria-label="Confirm destructive action"
          className="card task-panel"
          style={{
            borderColor: "var(--color-danger, #b91c1c)",
            display: "grid",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <AlertTriangle size={15} aria-hidden="true" />
            <strong style={{ fontSize: 13.5 }}>
              {confirm.type === "single_chat"
                ? `Delete "${confirm.conversation.title}"?`
                : confirm.type === "all_chats"
                  ? "Clear all chat history?"
                  : confirm.type === "all_projects"
                    ? "Delete all saved projects?"
                    : confirm.type === "artifacts"
                      ? "Clear generated artifacts and execution history?"
                      : confirm.type === "cache"
                        ? "Clear local cache?"
                        : confirm.type === "linux_runtime"
                          ? "Clear Linux runtime data?"
                          : confirm.type === "preferences"
                            ? "Reset application preferences?"
                            : "Clear all application data?"}
            </strong>
          </div>
          <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
            {confirm.type === "all_data"
              ? "This deletes all conversations, saved projects, generated artifacts, execution logs, local caches, and resets preferences for this account only. Your login stays active and AI provider usage quotas remain unchanged. Type CLEAR below to confirm."
              : "This action cannot be undone. Deletions apply only to this signed-in account and never reset AI usage quotas."}
          </p>
          {confirm.type === "all_data" && (
            <input
              className="field"
              aria-label="Type CLEAR to confirm"
              placeholder="Type CLEAR"
              value={typedConfirm}
              onChange={(e) => setTypedConfirm(e.target.value)}
            />
          )}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button
              variant="danger"
              size="sm"
              disabled={
                busy ||
                (confirm.type === "all_data" &&
                  typedConfirm.trim().toUpperCase() !== "CLEAR")
              }
              onClick={() => void runConfirmed()}
            >
              {busy ? "Working…" : "Confirm"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setConfirm(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}

      {/* 1. Individual Conversations */}
      <div className="card task-panel" style={{ display: "grid", gap: 10 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <div className="settings-row-info">
            <strong>Conversations ({state.conversations.length})</strong>
            <span>Delete individual conversations permanently across cloud sync and local storage.</span>
          </div>
        </div>
        {state.conversations.length === 0 ? (
          <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
            No saved conversations.
          </p>
        ) : (
          <div
            className="file-list"
            style={{ maxHeight: 240, overflowY: "auto" }}
          >
            {state.conversations.map((conv) => (
              <div className="file-row" key={conv.id}>
                <div className="file-row-meta" style={{ minWidth: 0 }}>
                  <MessageSquare size={14} aria-hidden="true" style={{ flex: "none" }} />
                  <div style={{ minWidth: 0 }}>
                    <div className="file-row-name">{conv.title}</div>
                    <div className="file-row-size">
                      {conv.mode === "agent" ? "Agent" : "Assistant"} · {conv.messages.length} msg
                      {conv.messages.length === 1 ? "" : "s"}
                    </div>
                  </div>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={`Delete conversation ${conv.title}`}
                  onClick={() => openConfirm({ type: "single_chat", conversation: conv })}
                >
                  <Trash2 size={13} /> Delete
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2–7. Bulk Data Controls */}
      <div className="card task-panel" style={{ display: "grid", gap: 0 }}>
        <div className="settings-row" style={{ borderTop: 0, paddingTop: 0 }}>
          <div className="settings-row-info">
            <strong>Clear all chat history</strong>
            <span>Deletes all conversations from Supabase, localStorage, and offline sync snapshots.</span>
          </div>
          <Button
            variant="danger"
            size="sm"
            disabled={busy || state.conversations.length === 0}
            onClick={() => openConfirm({ type: "all_chats" })}
          >
            <Eraser size={13} /> Clear chats
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Delete all saved projects</strong>
            <span>Removes IDE projects, Studio snapshots, and cloud project records for this account.</span>
          </div>
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "all_projects" })}
          >
            <FolderX size={13} /> Delete projects
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Clear generated artifacts &amp; execution history</strong>
            <span>Removes execution events, terminal logs, and local artifact caches. Preserves usage quotas.</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "artifacts" })}
          >
            <Trash2 size={13} /> Clear history
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Clear local cache</strong>
            <span>Clears offline sync snapshot, Linux asset cache, and package download cache for this account.</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "cache" })}
          >
            <HardDrive size={13} /> Clear cache
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Clear Linux runtime data</strong>
            <span>Removes browser Linux filesystem, Alpine disk blocks, OPFS snapshots, and session state for this account.</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "linux_runtime" })}
          >
            <HardDrive size={13} /> Clear Linux
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Reset application preferences</strong>
            <span>Restores default theme, language, instructions, context sharing, and local selection.</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "preferences" })}
          >
            <RotateCcw size={13} /> Reset prefs
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Clear all application data</strong>
            <span>Deletes chats, projects, artifacts, and local caches, and resets preferences. Keeps login active.</span>
          </div>
          <Button
            variant="danger"
            size="sm"
            disabled={busy}
            onClick={() => openConfirm({ type: "all_data" })}
          >
            <Trash2 size={13} /> Clear all data
          </Button>
        </div>
      </div>
    </div>
  );
}
