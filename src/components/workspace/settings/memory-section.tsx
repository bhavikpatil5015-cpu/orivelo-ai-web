"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Download, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { api } from "@/lib/cloud";
import type { MemoryKind, MemoryRecord } from "@/lib/memory";

export function MemorySection({ user }: { user: string }) {
  const [memories, setMemories] = useState<MemoryRecord[]>([]);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<MemoryKind>("fact");
  const [content, setContent] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editKind, setEditKind] = useState<MemoryKind>("fact");
  const [editImportance, setEditImportance] = useState(3);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    };
  }, []);

  const loadMemories = useCallback(
    async (q = "") => {
      try {
        const endpoint = q.trim()
          ? `memory?q=${encodeURIComponent(q.trim())}`
          : "memory";
        const res = await api(user, endpoint, "GET");
        setMemories(Array.isArray(res?.memories) ? res.memories : []);
      } catch {
        setStatus({ kind: "error", text: "Unable to load memories right now." });
      } finally {
        setLoading(false);
      }
    },
    [user],
  );

  useEffect(() => {
    let active = true;
    api(user, "memory", "GET")
      .then((res) => {
        if (!active) return;
        setMemories(Array.isArray(res?.memories) ? res.memories : []);
      })
      .catch(() => {
        if (active) {
          setStatus({ kind: "error", text: "Unable to load memories right now." });
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [user]);

  async function addMemory() {
    if (!content.trim() || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      await api(user, "memory", "POST", {
        kind,
        content: content.trim(),
        importance: kind === "constraint" || kind === "preference" ? 4 : 3,
      });
      setContent("");
      setStatus({ kind: "ok", text: "Memory saved." });
      await loadMemories(query);
    } catch (err) {
      setStatus({
        kind: "error",
        text: err instanceof Error ? err.message : "Could not save memory.",
      });
    } finally {
      setBusy(false);
    }
  }

  async function exportMemories() {
    try {
      const response = await fetch("/api/memory?export=1", {
        headers: { "x-forge-user": user },
        cache: "no-store",
      });
      if (!response.ok) throw Error();
      const href = URL.createObjectURL(await response.blob());
      const a = document.createElement("a");
      a.href = href;
      a.download = "orivelo-memories.json";
      a.click();
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch {
      setStatus({ kind: "error", text: "Memory export failed." });
    }
  }

  return (
    <div className="settings-section" style={{ gap: 16 }}>
      <div>
        <h3>Memory &amp; Context</h3>
        <p className="muted">
          User-controlled persistent notes retrieved only when relevant to your prompt. Secrets and
          API keys are automatically blocked.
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

      <div className="card task-panel" style={{ display: "grid", gap: 10 }}>
        <strong>Add Memory</strong>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <select
            className="field"
            style={{ width: 150, flex: "none" }}
            aria-label="Memory type"
            value={kind}
            onChange={(e) => setKind(e.target.value as MemoryKind)}
          >
            <option value="fact">Fact</option>
            <option value="preference">Preference</option>
            <option value="project">Project</option>
            <option value="decision">Decision</option>
            <option value="constraint">Constraint</option>
          </select>
          <input
            className="field"
            style={{ flex: 1, minWidth: 200 }}
            maxLength={1000}
            placeholder="e.g. Prefer concise TypeScript examples with strict typing."
            value={content}
            onChange={(e) => setContent(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void addMemory();
              }
            }}
          />
          <Button size="sm" disabled={busy || !content.trim()} onClick={() => void addMemory()}>
            <Plus size={13} /> Save
          </Button>
        </div>
      </div>

      <div className="card task-panel" style={{ display: "grid", gap: 10 }}>
        <div className="file-toolbar">
          <div style={{ position: "relative", flex: 1, minWidth: 160 }}>
            <Search
              size={14}
              aria-hidden="true"
              style={{
                position: "absolute",
                left: 10,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--muted)",
                pointerEvents: "none",
              }}
            />
            <input
              className="field"
              style={{ paddingLeft: 32 }}
              aria-label="Search memories"
              placeholder="Search memories…"
              value={query}
              onChange={(e) => {
                const next = e.target.value;
                setQuery(next);
                if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
                searchTimerRef.current = setTimeout(() => {
                  void loadMemories(next);
                }, 250);
              }}
            />
          </div>
          <Button variant="outline" size="sm" onClick={() => void exportMemories()}>
            <Download size={13} /> Export
          </Button>
          {memories.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setConfirmClear(true)}
            >
              <Trash2 size={13} /> Clear all
            </Button>
          )}
        </div>

        {loading ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>Loading memories…</p>
        ) : memories.length === 0 ? (
          <p className="muted" style={{ fontSize: 13, margin: 0 }}>
            No memories saved yet.
          </p>
        ) : (
          <div className="file-list">
            {memories.map((m) => (
              <div className="file-row" key={m.id} style={{ flexWrap: "wrap", gap: 8 }}>
                {editingId === m.id ? (
                  <div style={{ display: "grid", gap: 6, width: "100%" }}>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      <select
                        className="field"
                        style={{ width: 140 }}
                        aria-label="Edit memory type"
                        value={editKind}
                        onChange={(e) => setEditKind(e.target.value as MemoryKind)}
                      >
                        <option value="fact">Fact</option>
                        <option value="preference">Preference</option>
                        <option value="project">Project</option>
                        <option value="decision">Decision</option>
                        <option value="constraint">Constraint</option>
                      </select>
                      <select
                        className="field"
                        style={{ width: 120 }}
                        aria-label="Edit priority"
                        value={editImportance}
                        onChange={(e) => setEditImportance(Number(e.target.value))}
                      >
                        {[1, 2, 3, 4, 5].map((n) => (
                          <option key={n} value={n}>Priority {n}/5</option>
                        ))}
                      </select>
                    </div>
                    <input
                      className="field"
                      maxLength={1000}
                      aria-label="Edit memory content"
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                    />
                    <div style={{ display: "flex", gap: 6 }}>
                      <Button
                        size="sm"
                        disabled={busy || !editContent.trim()}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await api(user, "memory", "PATCH", {
                              id: m.id,
                              kind: editKind,
                              content: editContent.trim(),
                              importance: editImportance,
                            });
                            setEditingId(null);
                            setStatus({ kind: "ok", text: "Memory updated." });
                            await loadMemories(query);
                          } catch (err) {
                            setStatus({
                              kind: "error",
                              text: err instanceof Error ? err.message : "Update failed.",
                            });
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Check size={13} /> Save
                      </Button>
                      <Button variant="outline" size="sm" onClick={() => setEditingId(null)}>
                        <X size={13} /> Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <div className="file-row-meta" style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="file-row-name" style={{ whiteSpace: "normal" }}>
                          {m.content}
                        </div>
                        <div className="file-row-size">
                          {m.kind} · priority {m.importance}/5 · {m.source}
                        </div>
                      </div>
                    </div>
                    <div className="file-row-actions">
                      <button
                        type="button"
                        className="iconbtn"
                        title="Edit memory"
                        aria-label={`Edit memory ${m.content.slice(0, 32)}`}
                        onClick={() => {
                          setEditingId(m.id);
                          setEditKind(m.kind);
                          setEditContent(m.content);
                          setEditImportance(m.importance);
                        }}
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        type="button"
                        className="iconbtn"
                        title="Delete memory"
                        aria-label={`Delete memory ${m.content.slice(0, 32)}`}
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          setStatus(null);
                          try {
                            await api(user, "memory", "DELETE", { id: m.id });
                            setStatus({ kind: "ok", text: "Memory deleted." });
                            await loadMemories(query);
                          } catch (err) {
                            setStatus({
                              kind: "error",
                              text: err instanceof Error ? err.message : "Delete failed.",
                            });
                          } finally {
                            setBusy(false);
                          }
                        }}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmClear}
        title="Clear all memories?"
        description="This permanently deletes all saved memories from your account and cannot be undone."
        confirmLabel="Clear all"
        destructive
        onCancel={() => setConfirmClear(false)}
        onConfirm={async () => {
          setConfirmClear(false);
          setBusy(true);
          setStatus(null);
          try {
            await api(user, "memory", "DELETE", { clearAll: true });
            setStatus({ kind: "ok", text: "All memories cleared." });
            setQuery("");
            await loadMemories("");
          } catch (err) {
            setStatus({
              kind: "error",
              text: err instanceof Error ? err.message : "Failed to clear memories.",
            });
          } finally {
            setBusy(false);
          }
        }}
      />
    </div>
  );
}
