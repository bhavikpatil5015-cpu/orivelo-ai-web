"use client";

import { useEffect, useState } from "react";
import { Check, ShieldAlert, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/cloud";
import type { ToolPendingApproval } from "@/lib/tools";
import { ArtifactCard, type ArtifactCardPayload } from "./artifact-card";

export function AgentApprovalCard({
  rawJson,
  userId,
}: {
  rawJson: string;
  userId?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [outcome, setOutcome] = useState<{
    status: "ok" | "denied" | "error";
    text: string;
    continuationResults?: Array<{ toolName: string; status: string; summary: string }>;
    artifacts?: ArtifactCardPayload[];
    nextPendingApproval?: ToolPendingApproval;
  } | null>(null);

  let approval: ToolPendingApproval | null = null;
  try {
    const parsed = JSON.parse(rawJson) as ToolPendingApproval;
    if (parsed && typeof parsed.approvalId === "string" && typeof parsed.toolName === "string") {
      approval = parsed;
    }
  } catch {
    approval = null;
  }

  const hasApproval = Boolean(approval);
  const expiresAtMs = approval ? Date.parse(approval.expiresAt) : NaN;
  const expired = Number.isFinite(expiresAtMs) && expiresAtMs <= now;
  const remainingSec = Number.isFinite(expiresAtMs)
    ? Math.max(0, Math.ceil((expiresAtMs - now) / 1000))
    : null;

  useEffect(() => {
    if (!hasApproval || outcome || !Number.isFinite(expiresAtMs) || expiresAtMs <= now) return;
    const msLeft = expiresAtMs - now;
    const delay = msLeft < 15_000 ? msLeft + 50 : 15_000;
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [hasApproval, expiresAtMs, now, outcome]);

  if (!approval) {
    return (
      <div className="card task-panel" style={{ fontSize: 12.5 }}>
        Invalid approval request payload.
      </div>
    );
  }

  async function decide(decision: "approve" | "deny") {
    if (!approval || !userId || busy || outcome) return;
    setBusy(true);
    try {
      const res = await api(userId, "agent/approve", "POST", {
        approvalId: approval.approvalId,
        decision,
      });
      if (decision === "deny") {
        setOutcome({ status: "denied", text: `Denied ${approval.toolName}. No action ran.` });
      } else if (res?.ok) {
        setOutcome({
          status: "ok",
          text: res.summary || `Executed ${approval.toolName} (${res.durationMs ?? 0}ms).`,
          continuationResults: Array.isArray(res.continuationResults)
            ? res.continuationResults
            : undefined,
          artifacts: Array.isArray(res.artifacts) ? res.artifacts : undefined,
          nextPendingApproval: res.nextPendingApproval,
        });
      } else {
        setOutcome({
          status: "error",
          text: res?.error || `Execution ended with status: ${res?.status ?? "error"}.`,
          continuationResults: Array.isArray(res?.continuationResults)
            ? res.continuationResults
            : undefined,
        });
      }
    } catch (err) {
      setOutcome({
        status: "error",
        text: err instanceof Error ? err.message : "Approval request failed.",
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className="card task-panel"
      role="region"
      aria-label={`Tool approval request for ${approval.toolName}`}
      style={{ display: "grid", gap: 10, margin: "8px 0" }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <strong style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13 }}>
          <ShieldAlert size={14} aria-hidden="true" />
          Approval required · <code>{approval.toolName}</code>
        </strong>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          {!outcome && !expired && remainingSec !== null && (
            <span className="muted" aria-live="off" style={{ fontSize: 11.5 }}>
              {remainingSec >= 60 ? `${Math.ceil(remainingSec / 60)}m left` : `${remainingSec}s left`}
            </span>
          )}
          <span className="pill">{approval.riskLevel} risk</span>
        </div>
      </div>
      <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
        {approval.reason}
      </p>
      {approval.argsPreview && Object.keys(approval.argsPreview).length > 0 && (
        <pre
          className="code-block"
          dir="ltr"
          style={{
            margin: 0,
            padding: 8,
            fontSize: 11.5,
            border: "1px solid var(--color-rule)",
            borderRadius: "var(--r-md)",
          }}
        >
          {JSON.stringify(approval.argsPreview, null, 2)}
        </pre>
      )}
      {outcome ? (
        <div style={{ display: "grid", gap: 8 }}>
          <p
            role="status"
            style={{
              margin: 0,
              fontSize: 12.5,
              color: outcome.status === "error" ? "var(--danger)" : "inherit",
            }}
          >
            {outcome.text}
          </p>
          {outcome.continuationResults && outcome.continuationResults.length > 0 && (
            <div style={{ display: "grid", gap: 4, fontSize: 12 }}>
              <strong className="muted">Continued steps</strong>
              {outcome.continuationResults.map((c, idx) => (
                <div key={`${c.toolName}-${idx}`} className="muted">
                  [{c.status}] <code>{c.toolName}</code> — {c.summary}
                </div>
              ))}
            </div>
          )}
          {outcome.artifacts &&
            outcome.artifacts.map((art) => (
              <ArtifactCard key={art.artifactId} data={art} userId={userId} />
            ))}
          {outcome.nextPendingApproval && (
            <AgentApprovalCard
              rawJson={JSON.stringify(outcome.nextPendingApproval)}
              userId={userId}
            />
          )}
        </div>
      ) : expired ? (
        <p className="muted" role="status" style={{ margin: 0, fontSize: 12.5 }}>
          This single-use approval request has expired. Re-run the task to request a new one.
        </p>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          <Button
            size="sm"
            aria-label={`Approve and run ${approval.toolName} once (${approval.riskLevel} risk)`}
            disabled={busy || !userId}
            onClick={() => void decide("approve")}
          >
            <Check size={13} aria-hidden="true" /> {busy ? "Working…" : "Approve & Run Once"}
          </Button>
          <Button
            variant="outline"
            size="sm"
            aria-label={`Deny ${approval.toolName}`}
            disabled={busy || !userId}
            onClick={() => void decide("deny")}
          >
            <X size={13} aria-hidden="true" /> Deny
          </Button>
        </div>
      )}
    </div>
  );
}
