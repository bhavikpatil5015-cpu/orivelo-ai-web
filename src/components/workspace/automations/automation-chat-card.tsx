"use client";

import { useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Pause,
  Play,
  ShieldAlert,
  Trash2,
  Workflow,
} from "lucide-react";
import { api } from "@/lib/cloud";

interface AutomationListItem {
  id: string;
  name: string;
  status: string;
  scheduleLabel?: string;
  lastStatus?: string | null;
}

interface AutomationCardPayload {
  state:
    | "created"
    | "updated"
    | "paused"
    | "resumed"
    | "cancelled"
    | "deleted"
    | "list"
    | "run_completed"
    | "awaiting_confirmation"
    | "confirm_delete"
    | "suggestion"
    | "dismissed"
    | "error";
  id?: string;
  fingerprint?: string;
  reason?: string;
  runId?: string | null;
  name: string;
  templateId?: string | null;
  status?: string;
  triggerType?: string;
  scheduleLabel?: string;
  timezone?: string;
  nextRunAt?: string | null;
  targetUrl?: string | null;
  outputSummary?: string | null;
  ambiguousFields?: string[];
  sensitivePermissions?: string[];
  items?: AutomationListItem[];
  requiresAi?: boolean;
  error?: string;
  draft?: Record<string, unknown> | null;
}

const STATE_PILL: Record<string, string> = {
  created: "pill-success",
  resumed: "pill-success",
  updated: "pill-accent",
  run_completed: "pill-accent",
  paused: "pill-warning",
  awaiting_confirmation: "pill-warning",
  confirm_delete: "pill-danger",
  suggestion: "pill",
  dismissed: "pill",
  cancelled: "pill-warning",
  deleted: "pill",
  error: "pill-danger",
  list: "pill",
};

function isSuggestionHidden(
  fingerprint?: string,
  userId?: string,
): boolean {
  if (typeof localStorage === "undefined") return false;
  try {
    const disabledKey = userId
      ? `orivelo:auto-suggestions-disabled:${userId}`
      : "orivelo:auto-suggestions-disabled";
    if (localStorage.getItem(disabledKey) === "1") return true;
    if (fingerprint) {
      const raw = localStorage.getItem("orivelo:dismissed-suggestions");
      const map = raw ? (JSON.parse(raw) as Record<string, number>) : {};
      if (typeof map[fingerprint] === "number" && map[fingerprint] > Date.now()) {
        return true;
      }
    }
  } catch {
    /* Ignore storage restrictions */
  }
  return false;
}

export function AutomationChatCard({
  rawJson,
  userId,
  onOpenAutomations,
}: {
  rawJson: string;
  userId?: string;
  onOpenAutomations?: () => void;
}) {
  const parsedData = (() => {
    try {
      return JSON.parse(rawJson) as AutomationCardPayload;
    } catch {
      return null;
    }
  })();

  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [overrideState, setOverrideState] = useState<AutomationCardPayload["state"] | null>(null);
  const [overrideId, setOverrideId] = useState<string | null>(null);
  const [overrideStatus, setOverrideStatus] = useState<string | null>(null);
  const [suggestionHidden] = useState(() =>
    parsedData?.state === "suggestion"
      ? isSuggestionHidden(parsedData.fingerprint, userId)
      : false,
  );

  const data = parsedData;
  if (!data || !data.name) return null;

  const activeId = overrideId ?? data.id ?? null;
  const activeState = overrideState ?? data.state;

  if (activeState === "dismissed" || (activeState === "suggestion" && suggestionHidden)) {
    return null;
  }

  const displayStatus =
    overrideStatus ??
    (activeState === "awaiting_confirmation"
      ? "needs confirmation"
      : activeState === "suggestion"
        ? "optional"
        : activeState === "confirm_delete"
          ? "confirm delete"
          : activeState === "list"
            ? `${data.items?.length ?? 0} shown`
            : data.status ?? activeState.replace(/_/g, " "));

  function handleDismissSuggestion() {
    if (data?.fingerprint && typeof localStorage !== "undefined") {
      try {
        const raw = localStorage.getItem("orivelo:dismissed-suggestions");
        const map = raw ? (JSON.parse(raw) as Record<string, number>) : {};
        map[data.fingerprint] = Date.now() + 7 * 86_400_000;
        const pruned = Object.entries(map)
          .filter(([, until]) => until > Date.now())
          .slice(-100);
        localStorage.setItem("orivelo:dismissed-suggestions", JSON.stringify(Object.fromEntries(pruned)));
      } catch {
        /* Ignore */
      }
    }
    setOverrideState("dismissed");
  }

  function handleDisableAllSuggestions() {
    if (typeof localStorage !== "undefined") {
      try {
        const disabledKey = userId ? `orivelo:auto-suggestions-disabled:${userId}` : "orivelo:auto-suggestions-disabled";
        localStorage.setItem(disabledKey, "1");
      } catch {
        /* Ignore */
      }
    }
    setOverrideState("dismissed");
  }

  async function handleConfirmCreate() {
    if (!userId || !data?.draft) return;
    setBusy(true);
    setFeedback("");
    setErrorMsg("");
    try {
      const res = (await api(userId, "automations", "POST", {
        action: "create",
        automation: { ...data.draft, status: "active" },
      })) as { automation?: { id?: string; status?: string } };
      setOverrideId(res.automation?.id ?? null);
      setOverrideState("created");
      setOverrideStatus(res.automation?.status ?? "active");
      setFeedback("Activated.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to activate.");
    } finally {
      setBusy(false);
    }
  }

  async function handleConfirmDelete() {
    if (!userId || !activeId) return;
    setBusy(true);
    setFeedback("");
    setErrorMsg("");
    try {
      await api(userId, `automations/${activeId}`, "DELETE");
      setOverrideState("deleted");
      setOverrideStatus("deleted");
      setFeedback("Automation deleted.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleStatus(next: "active" | "paused") {
    if (!userId || !activeId) return;
    setBusy(true);
    setFeedback("");
    setErrorMsg("");
    try {
      await api(userId, `automations/${activeId}`, "PATCH", { status: next });
      setOverrideState(next === "paused" ? "paused" : "resumed");
      setOverrideStatus(next);
      setFeedback(next === "paused" ? "Paused." : "Resumed.");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Update failed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRunNow() {
    if (!userId || !activeId) return;
    setBusy(true);
    setFeedback("");
    setErrorMsg("");
    try {
      const res = (await api(
        userId,
        `automations/${activeId}/run`,
        "POST",
        { idempotencyKey: `chat:${activeId}:${crypto.randomUUID()}` },
      )) as { status?: string; run?: { status?: string } };
      const st = res.status ?? res.run?.status ?? "queued";
      setFeedback(`Run status: ${st}`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Run failed.");
    } finally {
      setBusy(false);
    }
  }

  const canRun =
    Boolean(activeId && userId) &&
    ["created", "updated", "resumed", "run_completed", "cancelled"].includes(activeState);

  return (
    <div className="auto-chat-card" role="region" aria-label={`Automation: ${data.name}`}>
      <div className="auto-chat-card-head">
        <div className="auto-chat-card-title">
          <Workflow size={14} aria-hidden="true" />
          <strong>{data.name}</strong>
        </div>
        <span className={`pill ${STATE_PILL[activeState] ?? "pill"}`}>
          {displayStatus}
        </span>
      </div>

      {activeState === "list" && data.items && data.items.length > 0 && (
        <ul className="auto-chat-list">
          {data.items.map((item) => (
            <li key={item.id} className="auto-chat-list-item">
              <div className="auto-chat-list-main">
                <strong>{item.name}</strong>
                {item.scheduleLabel && <span className="muted">{item.scheduleLabel}</span>}
              </div>
              <span className="pill">{item.status}</span>
            </li>
          ))}
        </ul>
      )}

      {activeState !== "list" && (
        <div className="auto-chat-card-meta">
          {data.scheduleLabel && (
            <span>
              <Clock size={12} aria-hidden="true" />
              {data.scheduleLabel}
            </span>
          )}
          {typeof data.requiresAi === "boolean" && (
            <span>{data.requiresAi ? "Hybrid / Qwen" : "Deterministic · 0 neurons"}</span>
          )}
          {data.nextRunAt && activeState !== "paused" && activeState !== "deleted" && (
            <span>Next: {new Date(data.nextRunAt).toLocaleString()}</span>
          )}
        </div>
      )}

      {data.targetUrl && (
        <div className="auto-chat-card-detail">
          Target: <code>{data.targetUrl}</code>
        </div>
      )}

      {data.outputSummary && (
        <pre className="auto-chat-summary">{data.outputSummary.slice(0, 500)}</pre>
      )}

      {activeState === "suggestion" && data.reason && (
        <div className="auto-chat-card-detail">{data.reason}</div>
      )}

      {activeState === "awaiting_confirmation" && (
        <div className="auto-chat-card-notes">
          {Boolean(data.ambiguousFields?.length) && (
            <div className="auto-chat-note">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>Needs review: {data.ambiguousFields!.join(", ")}</span>
            </div>
          )}
          {Boolean(data.sensitivePermissions?.length) && (
            <div className="auto-chat-note">
              <ShieldAlert size={12} aria-hidden="true" />
              <span>{data.sensitivePermissions!.join(" · ")}</span>
            </div>
          )}
        </div>
      )}

      {activeState === "confirm_delete" && (
        <div className="auto-chat-note">
          <Trash2 size={12} aria-hidden="true" />
          <span>This permanently deletes the automation, its run logs, and alerts.</span>
        </div>
      )}

      {(data.error || errorMsg) && (
        <div className="auto-chat-card-error" role="alert">{errorMsg || data.error}</div>
      )}

      {feedback && (
        <div className="auto-chat-card-feedback" role="status">
          <CheckCircle2 size={12} aria-hidden="true" />
          <span>{feedback}</span>
        </div>
      )}

      <div className="auto-chat-card-actions">
        {activeState === "suggestion" && data.draft && userId && (
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={busy}
              onClick={() => void handleConfirmCreate()}
            >
              {busy ? "Enabling…" : "Enable automation"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={handleDismissSuggestion}
            >
              Dismiss
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={handleDisableAllSuggestions}
            >
              Don&apos;t suggest
            </button>
          </>
        )}
        {activeState === "awaiting_confirmation" && data.draft && userId && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void handleConfirmCreate()}
          >
            {busy ? "Activating…" : "Confirm & Activate"}
          </button>
        )}
        {activeState === "confirm_delete" && activeId && userId && (
          <>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              onClick={() => void handleConfirmDelete()}
            >
              <Trash2 size={12} aria-hidden="true" />
              {busy ? "Deleting…" : "Confirm Delete"}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => {
                setOverrideState("cancelled");
                setOverrideStatus("kept");
                setFeedback("Deletion cancelled.");
              }}
            >
              Cancel
            </button>
          </>
        )}
        {canRun && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void handleRunNow()}
          >
            <Play size={12} aria-hidden="true" />
            Run now
          </button>
        )}
        {activeId && userId && (activeState === "created" || activeState === "resumed" || activeState === "updated") && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void handleToggleStatus("paused")}
          >
            <Pause size={12} aria-hidden="true" />
            Pause
          </button>
        )}
        {activeId && userId && activeState === "paused" && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => void handleToggleStatus("active")}
          >
            <Play size={12} aria-hidden="true" />
            Resume
          </button>
        )}
        {onOpenAutomations && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onOpenAutomations}
          >
            Open Automations
            <ArrowUpRight size={12} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
}
