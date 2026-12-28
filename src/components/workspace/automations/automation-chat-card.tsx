"use client";

import { useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Play,
  ShieldAlert,
  Workflow,
} from "lucide-react";
import { api } from "@/lib/cloud";

interface AutomationCardPayload {
  state: "created" | "awaiting_confirmation" | "error";
  id?: string;
  name: string;
  templateId?: string | null;
  status?: string;
  triggerType?: string;
  scheduleLabel?: string;
  timezone?: string;
  nextRunAt?: string | null;
  targetUrl?: string | null;
  ambiguousFields?: string[];
  sensitivePermissions?: string[];
  requiresAi?: boolean;
  error?: string;
  draft?: Record<string, unknown> | null;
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
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string>("");
  const [confirmedId, setConfirmedId] = useState<string | null>(null);
  const [confirmedStatus, setConfirmedStatus] = useState<string | null>(null);

  let data: AutomationCardPayload | null = null;
  try {
    data = JSON.parse(rawJson) as AutomationCardPayload;
  } catch {
    return null;
  }
  if (!data || !data.name) return null;

  const activeId = confirmedId ?? data.id ?? null;
  const activeState = confirmedId ? "created" : data.state;

  async function handleConfirm() {
    if (!userId || !data?.draft) return;
    setBusy(true);
    setFeedback("");
    try {
      const res = (await api(userId, "automations", "POST", {
        action: "create",
        automation: { ...data.draft, status: "active" },
      })) as { automation?: { id?: string; status?: string } };
      setConfirmedId(res.automation?.id ?? null);
      setConfirmedStatus(res.automation?.status ?? "active");
      setFeedback("Activated.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Failed to activate.");
    } finally {
      setBusy(false);
    }
  }

  async function handleRunNow() {
    if (!userId || !activeId) return;
    setBusy(true);
    setFeedback("");
    try {
      const res = (await api(
        userId,
        `automations/${activeId}/run`,
        "POST",
        { idempotencyKey: `chat:${activeId}:${crypto.randomUUID()}` },
      )) as { status?: string; run?: { status?: string } };
      setFeedback(`Run status: ${res.status ?? res.run?.status ?? "queued"}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Run failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auto-chat-card" role="region" aria-label={`Automation: ${data.name}`}>
      <div className="auto-chat-card-head">
        <div className="auto-chat-card-title">
          <Workflow size={14} aria-hidden="true" />
          <strong>{data.name}</strong>
        </div>
        <span
          className={`pill ${
            activeState === "created"
              ? "pill-success"
              : activeState === "error"
                ? "pill-danger"
                : "pill-warning"
          }`}
        >
          {activeState === "created"
            ? confirmedStatus ?? data.status ?? "active"
            : activeState === "error"
              ? "error"
              : "needs confirmation"}
        </span>
      </div>

      <div className="auto-chat-card-meta">
        {data.scheduleLabel && (
          <span>
            <Clock size={12} aria-hidden="true" />
            {data.scheduleLabel}
          </span>
        )}
        <span>{data.requiresAi ? "Hybrid / Qwen" : "Deterministic · 0 neurons"}</span>
        {data.nextRunAt && (
          <span>
            Next: {new Date(data.nextRunAt).toLocaleString()}
          </span>
        )}
      </div>

      {data.targetUrl && (
        <div className="auto-chat-card-detail">
          Target: <code>{data.targetUrl}</code>
        </div>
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

      {data.error && (
        <div className="auto-chat-card-error">{data.error}</div>
      )}

      {feedback && (
        <div className="auto-chat-card-feedback">
          <CheckCircle2 size={12} aria-hidden="true" />
          <span>{feedback}</span>
        </div>
      )}

      <div className="auto-chat-card-actions">
        {activeState === "awaiting_confirmation" && data.draft && userId && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={() => void handleConfirm()}
          >
            {busy ? "Activating…" : "Confirm & Activate"}
          </button>
        )}
        {activeState === "created" && activeId && userId && (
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
