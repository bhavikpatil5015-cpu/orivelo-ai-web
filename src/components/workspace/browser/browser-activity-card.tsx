"use client";

import { memo, useEffect, useMemo, useState } from "react";
import {
  Globe,
  ShieldAlert,
  Square,
  Pause,
  Play,
  ChevronRight,
  ExternalLink,
  CheckCircle2,
  AlertCircle,
  Loader2,
} from "lucide-react";
import {
  browserCardPayloadSchema,
  safeHostLabel,
  type BrowserCardPayload,
  type BrowserStreamState,
} from "@/lib/browser";

function safeHttpsUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

function statusMeta(status: BrowserCardPayload["status"] | BrowserStreamState["status"]) {
  switch (status) {
    case "running":
      return { label: "Browsing", tone: "active" as const };
    case "paused":
      return { label: "Paused", tone: "muted" as const };
    case "awaiting_approval":
      return { label: "Approval required", tone: "warn" as const };
    case "awaiting_user":
      return { label: "Action needed", tone: "warn" as const };
    case "completed":
      return { label: "Verified", tone: "ok" as const };
    case "partially_completed":
      return { label: "Partial", tone: "warn" as const };
    case "blocked":
      return { label: "Blocked", tone: "warn" as const };
    case "cancelled":
      return { label: "Stopped", tone: "muted" as const };
    case "failed":
      return { label: "Failed", tone: "error" as const };
  }
}

async function postBrowserControl(
  userId: string | undefined,
  body: Record<string, unknown>,
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (userId) headers["x-forge-user"] = userId;
  const res = await fetch("/api/browser", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return res.ok;
}

export const BrowserLivePanel = memo(function BrowserLivePanel({
  state,
  userId,
  onStop,
}: {
  state: BrowserStreamState;
  userId?: string;
  onStop?: () => void;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const meta = statusMeta(state.status);
  const safeSite = safeHttpsUrl(state.currentUrl);
  const pct =
    typeof state.progressPercent === "number" && state.progressPercent > 0
      ? state.progressPercent
      : Math.min(100, Math.round((state.step / Math.max(1, state.maxSteps)) * 100));

  async function handleStop() {
    setBusyAction("cancel");
    try {
      onStop?.();
      await postBrowserControl(userId, { action: "cancel", taskId: state.taskId });
    } catch {
      // UI stop already fired via AbortController.
    } finally {
      setBusyAction(null);
    }
  }

  async function handlePause() {
    setBusyAction("pause");
    try {
      await postBrowserControl(userId, { action: "pause", taskId: state.taskId });
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="browser-card" role="region" aria-label="Browser activity">
      <div className="browser-card-header">
        <div className="browser-card-title">
          {state.status === "running" ? (
            <Loader2 size={13} className="browser-card-spin" aria-hidden="true" />
          ) : state.status === "completed" ? (
            <CheckCircle2 size={13} aria-hidden="true" />
          ) : state.status === "failed" ? (
            <AlertCircle size={13} aria-hidden="true" />
          ) : (
            <Globe size={13} aria-hidden="true" />
          )}
          <span className={`browser-card-badge is-${meta.tone}`}>{meta.label}</span>
          {safeSite && (
            <a
              href={safeSite}
              target="_blank"
              rel="noopener noreferrer"
              className="browser-card-host"
            >
              <span>{safeHostLabel(safeSite)}</span>
              <ExternalLink size={10} aria-hidden="true" />
            </a>
          )}
        </div>
        <div className="browser-card-meta">
          <span className="browser-card-step">
            Step {state.step}/{state.maxSteps}
          </span>
          {state.status === "running" && (
            <>
              <button
                type="button"
                className="browser-card-btn"
                onClick={() => void handlePause()}
                disabled={busyAction !== null}
                aria-label="Pause browser task"
                title="Pause"
              >
                <Pause size={11} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="browser-card-btn"
                onClick={() => void handleStop()}
                disabled={busyAction !== null}
                aria-label="Stop browser task"
                title="Stop"
              >
                <Square size={10} aria-hidden="true" />
                <span>Stop</span>
              </button>
            </>
          )}
        </div>
      </div>

      <div className="browser-card-bar" aria-hidden="true">
        <div className="browser-card-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      {state.actionLabel && (
        <div className="browser-card-action">{state.actionLabel}</div>
      )}

      {state.pendingApproval && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{state.pendingApproval.reason}</span>
        </div>
      )}

      {state.intervention && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{state.intervention.message}</span>
        </div>
      )}

      {state.clarification && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{state.clarification.question}</span>
        </div>
      )}

      {state.planSteps && state.planSteps.length > 0 && (
        <details className="browser-card-details">
          <summary className="browser-card-summary">
            <ChevronRight size={12} className="browser-card-chevron" aria-hidden="true" />
            <span>
              Plan ({state.planSteps.filter((p) => p.status === "completed").length}/
              {state.planSteps.length})
              {(state.recoveryCount ?? 0) > 0 ? ` · ${state.recoveryCount} recovered` : ""}
            </span>
          </summary>
          <ol className="browser-card-steps">
            {state.planSteps.map((p) => (
              <li
                key={p.id}
                className={p.status === "blocked" ? "is-error" : p.status === "completed" ? "is-ok" : "is-pending"}
              >
                <span>
                  {p.status === "completed" ? "✓ " : p.status === "blocked" ? "✗ " : p.status === "in_progress" ? "→ " : ""}
                  {p.title}
                </span>
              </li>
            ))}
          </ol>
        </details>
      )}

      {state.screenshotBase64 && (
        <details className="browser-frame browser-card-preview">
          <summary>
            <span>Preview</span>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              alt="Latest browser page screenshot"
              src={`data:image/jpeg;base64,${state.screenshotBase64}`}
            />
          </summary>
        </details>
      )}

      {(state.steps.length > 0 || (state.tabs?.length ?? 0) > 1) && (
        <details className="browser-card-details">
          <summary className="browser-card-summary">
            <ChevronRight size={12} className="browser-card-chevron" aria-hidden="true" />
            <span>
              Browser log ({state.steps.length})
              {(state.tabs?.length ?? 0) > 1 ? ` · ${state.tabs!.length} tabs` : ""}
            </span>
          </summary>
          <ol className="browser-card-steps">
            {state.steps.map((s) => (
              <li key={`${s.step}-${s.label}`} className={`is-${s.status}`}>
                <span>{s.label}</span>
                {s.url && safeHttpsUrl(s.url) && (
                  <span className="browser-card-step-host">{safeHostLabel(s.url)}</span>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
});

export const BrowserActivityCard = memo(function BrowserActivityCard({
  rawJson,
  userId,
}: {
  rawJson: string;
  userId?: string;
}) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);
  const [liveOverride, setLiveOverride] = useState<Partial<BrowserCardPayload> | null>(null);
  const baseData = useMemo<BrowserCardPayload | null>(() => {
    try {
      const parsed = JSON.parse(rawJson);
      const res = browserCardPayloadSchema.safeParse(parsed);
      return res.success ? res.data : null;
    } catch {
      return null;
    }
  }, [rawJson]);

  const data = useMemo<BrowserCardPayload | null>(
    () => (baseData ? { ...baseData, ...liveOverride } : null),
    [baseData, liveOverride],
  );

  // Sync persisted server status after a mobile reload, network reconnect, or cross-isolate cancel.
  useEffect(() => {
    if (!baseData || !userId) return;
    const currentStatus = liveOverride?.status ?? baseData.status;
    if (
      currentStatus !== "running" &&
      currentStatus !== "paused" &&
      currentStatus !== "awaiting_approval" &&
      currentStatus !== "awaiting_user"
    ) {
      return;
    }
    let cancelled = false;
    let polls = 0;
    const maxPolls = currentStatus === "running" ? 15 : 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const headers: Record<string, string> = { "x-forge-user": userId };
    const syncStatus = async () => {
      if (cancelled) return;
      polls += 1;
      try {
        const res = await fetch(
          `/api/browser?taskId=${encodeURIComponent(baseData.taskId)}`,
          { headers },
        );
        if (!res.ok || cancelled) return;
        const json = (await res.json()) as {
          task?: {
            status?: BrowserCardPayload["status"];
            outcomeKind?: BrowserCardPayload["outcomeKind"];
            step?: number;
            maxSteps?: number;
            currentUrl?: string;
            summary?: string;
            sources?: BrowserCardPayload["sources"];
            planSteps?: BrowserCardPayload["planSteps"];
            successCriteria?: BrowserCardPayload["successCriteria"];
            progressPercent?: BrowserCardPayload["progressPercent"];
            recoveryCount?: BrowserCardPayload["recoveryCount"];
            clarification?: BrowserCardPayload["clarification"];
            pendingApproval?: BrowserCardPayload["pendingApproval"];
          };
        };
        if (json.task && !cancelled) {
          setLiveOverride({
            status: json.task.status ?? baseData.status,
            outcomeKind: json.task.outcomeKind ?? baseData.outcomeKind,
            step: json.task.step ?? baseData.step,
            maxSteps: json.task.maxSteps ?? baseData.maxSteps,
            currentUrl: json.task.currentUrl ?? baseData.currentUrl,
            summary: json.task.summary ?? baseData.summary,
            sources: json.task.sources?.length ? json.task.sources : baseData.sources,
            planSteps: json.task.planSteps?.length ? json.task.planSteps : baseData.planSteps,
            successCriteria: json.task.successCriteria?.length
              ? json.task.successCriteria
              : baseData.successCriteria,
            progressPercent: json.task.progressPercent ?? baseData.progressPercent,
            recoveryCount: json.task.recoveryCount ?? baseData.recoveryCount,
            clarification: json.task.clarification ?? baseData.clarification,
            pendingApproval: json.task.pendingApproval,
          });
          if (json.task.status === "running" && polls < maxPolls) {
            timer = setTimeout(() => void syncStatus(), 4000);
          }
        }
      } catch {
        // Ignore transient offline sync failures.
      }
    };
    void syncStatus();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [baseData, liveOverride?.status, userId]);

  if (!data) return null;
  const meta = statusMeta(data.status);
  const safeSite = safeHttpsUrl(data.currentUrl);
  const durationSec =
    typeof data.durationMs === "number" && data.durationMs > 0
      ? `${(data.durationMs / 1000).toFixed(1)}s`
      : null;

  async function sendControl(
    action: "approve" | "deny" | "pause" | "resume" | "cancel",
    extra?: Record<string, unknown>,
  ) {
    if (!data) return;
    setBusyAction(action);
    setControlError(null);
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (userId) headers["x-forge-user"] = userId;
      const res = await fetch("/api/browser", {
        method: "POST",
        headers,
        body: JSON.stringify({ action, taskId: data.taskId, ...extra }),
      });
      const json = (await res.json().catch(() => ({}))) as {
        error?: string;
        card?: BrowserCardPayload;
        task?: { status?: BrowserCardPayload["status"]; step?: number };
      };
      if (!res.ok) {
        setControlError(json.error ?? "Action could not be completed.");
        return;
      }
      if (json.card) {
        setLiveOverride(json.card);
      } else if (json.task?.status) {
        setLiveOverride({
          status: json.task.status,
          step: json.task.step ?? data.step,
          pendingApproval:
            action === "deny" || action === "cancel" || action === "approve"
              ? undefined
              : data.pendingApproval,
        });
      }
    } catch {
      setControlError("Network error. Retry when connected.");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className="browser-card" role="region" aria-label="Verified browser activity">
      <div className="browser-card-header">
        <div className="browser-card-title">
          {data.status === "completed" ? (
            <CheckCircle2 size={13} aria-hidden="true" />
          ) : data.status === "failed" ? (
            <AlertCircle size={13} aria-hidden="true" />
          ) : (
            <Globe size={13} aria-hidden="true" />
          )}
          <span className={`browser-card-badge is-${meta.tone}`}>{meta.label}</span>
          {safeSite && (
            <a
              href={safeSite}
              target="_blank"
              rel="noopener noreferrer"
              className="browser-card-host"
            >
              <span>{safeHostLabel(safeSite)}</span>
              <ExternalLink size={10} aria-hidden="true" />
            </a>
          )}
        </div>
        <div className="browser-card-meta">
          <span className="browser-card-step">
            {data.step}/{data.maxSteps} steps{durationSec ? ` · ${durationSec}` : ""}
          </span>
          {data.status === "paused" && (
            <>
              <button
                type="button"
                className="browser-card-btn"
                disabled={busyAction !== null}
                onClick={() => void sendControl("resume")}
                aria-label="Resume browser task"
              >
                <Play size={10} aria-hidden="true" />
                <span>Resume</span>
              </button>
              <button
                type="button"
                className="browser-card-btn"
                disabled={busyAction !== null}
                onClick={() => void sendControl("cancel")}
                aria-label="Cancel browser task"
              >
                <Square size={10} aria-hidden="true" />
                <span>Stop</span>
              </button>
            </>
          )}
        </div>
      </div>

      {data.pendingApproval && data.status === "awaiting_approval" && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{data.pendingApproval.reason}</span>
          <button
            type="button"
            className="browser-card-btn"
            disabled={busyAction !== null}
            onClick={() =>
              void sendControl("approve", { approvalId: data.pendingApproval!.id })
            }
          >
            Approve
          </button>
          <button
            type="button"
            className="browser-card-btn"
            disabled={busyAction !== null}
            onClick={() => void sendControl("deny")}
          >
            Cancel
          </button>
        </div>
      )}

      {controlError && (
        <div className="browser-card-action">{controlError}</div>
      )}

      {data.intervention && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{data.intervention.message}</span>
        </div>
      )}

      {data.clarification && (
        <div className="browser-card-notice">
          <ShieldAlert size={13} aria-hidden="true" />
          <span>{data.clarification.question}</span>
        </div>
      )}

      {((data.planSteps && data.planSteps.length > 0) ||
        (data.successCriteria && data.successCriteria.length > 0)) && (
        <details className="browser-card-details">
          <summary className="browser-card-summary">
            <ChevronRight size={12} className="browser-card-chevron" aria-hidden="true" />
            <span>
              {data.planSteps?.length
                ? `Plan (${data.planSteps.filter((p) => p.status === "completed").length}/${data.planSteps.length})`
                : `Criteria (${data.successCriteria!.filter((c) => c.met).length}/${data.successCriteria!.length})`}
              {(data.recoveryCount ?? 0) > 0 ? ` · ${data.recoveryCount} recovered` : ""}
            </span>
          </summary>
          {data.planSteps && data.planSteps.length > 0 && (
            <ol className="browser-card-steps">
              {data.planSteps.map((p) => (
                <li
                  key={p.id}
                  className={p.status === "blocked" ? "is-error" : p.status === "completed" ? "is-ok" : "is-pending"}
                >
                  <span>
                    {p.status === "completed" ? "✓ " : p.status === "blocked" ? "✗ " : p.status === "in_progress" ? "→ " : ""}
                    {p.title}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </details>
      )}

      {data.screenshotBase64 && (
        <details className="browser-frame browser-card-preview">
          <summary>
            <span>Screenshot</span>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              alt="Captured browser page preview"
              src={`data:image/jpeg;base64,${data.screenshotBase64}`}
            />
          </summary>
        </details>
      )}

      {data.sources.length > 0 && (
        <div className="browser-card-sources">
          {data.sources.slice(0, 6).map((s) => {
            const href = safeHttpsUrl(s.url);
            if (!href) return null;
            return (
              <a
                key={href}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                className="browser-card-source-link"
              >
                <span>{s.title || safeHostLabel(href)}</span>
                <ExternalLink size={10} aria-hidden="true" />
              </a>
            );
          })}
        </div>
      )}

      {data.steps.length > 0 && (
        <details className="browser-card-details">
          <summary className="browser-card-summary">
            <ChevronRight size={12} className="browser-card-chevron" aria-hidden="true" />
            <span>Activity ({data.steps.length})</span>
          </summary>
          <ol className="browser-card-steps">
            {data.steps.map((s) => (
              <li key={`${s.step}-${s.label}`} className={`is-${s.status}`}>
                <span>{s.label}</span>
                {s.url && safeHttpsUrl(s.url) && (
                  <span className="browser-card-step-host">{safeHostLabel(s.url)}</span>
                )}
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
});
