"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/cloud";

interface UsagePayload {
  calls: number;
  recentCalls: number;
  reportedTokens: number;
  account?: {
    dailyUsed: number;
    dailyLimit: number;
    dailyResetsAt: string | null;
    minuteUsed: number;
    minuteLimit: number;
    minuteResetsAt: string | null;
    concurrentUsed: number;
    concurrentLimit: number;
    iterationsDailyUsed?: number;
    iterationsDailyLimit?: number;
    iterationsDailyResetsAt?: string | null;
    iterationsMinuteUsed?: number;
    iterationsMinuteLimit?: number;
    completed24h?: number;
    failed24h?: number;
    cancelled24h?: number;
    staleRunning?: number;
    providerCalls24h?: number;
    reportedTokens24h?: number;
    limitScope?: "per-user" | "global-default";
  } | null;
  workersAi?: {
    configured: boolean;
    model: string;
    freeOnly: boolean;
    verified: boolean;
    usedNeurons: number;
    maxDailyNeurons: number;
    remainingNeurons: number;
    requestCount: number;
    maxDailyRequests: number;
    source: string;
    resetsAt: string;
  };
  note?: string;
}

function formatReset(iso: string | null | undefined): string {
  if (!iso) return "00:00 UTC";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "00:00 UTC";
  const diffMin = Math.max(1, Math.ceil((ts - Date.now()) / 60_000));
  if (diffMin < 60) return `in ${diffMin}m`;
  const hrs = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  return `in ${hrs}h${mins > 0 ? ` ${mins}m` : ""} (${new Date(ts).toISOString().slice(11, 16)} UTC)`;
}

function pct(used: number, limit: number): number {
  if (!limit || limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((used / limit) * 100)));
}

export function UsageSection({ usage, userId }: { usage: string; userId?: string }) {
  const [data, setData] = useState<UsagePayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);

  async function loadQuota() {
    if (!userId) return;
    setLoading(true);
    setLoadError(false);
    try {
      const payload = (await api(userId, "usage", "GET")) as UsagePayload;
      setData(payload);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!userId) return;
    let active = true;
    api(userId, "usage", "GET")
      .then((payload) => {
        if (active && payload) {
          setLoadError(false);
          setData(payload as UsagePayload);
        }
      })
      .catch(() => {
        if (active) setLoadError(true);
      });
    return () => {
      active = false;
    };
  }, [userId]);

  const w = data?.workersAi;
  const acct = data?.account;

  return (
    <div className="settings-section">
      <div className="settings-head-row">
        <div>
          <h3>Usage</h3>
          <p className="muted">
            Actual completed requests, account quotas, and Cloudflare Workers AI free-tier status.
          </p>
        </div>
        {userId && (
          <Button variant="outline" size="sm" disabled={loading} onClick={() => void loadQuota()}>
            <RefreshCw size={12} />
            {loading ? "Refreshing…" : "Refresh"}
          </Button>
        )}
      </div>

      {loadError && !data && (
        <p role="alert" className="auth-status is-error" style={{ margin: "0 0 8px" }}>
          Usage details are unavailable right now. Try refreshing when connected.
        </p>
      )}

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Provider calls &amp; tokens</strong>
          <span>
            {data
              ? `${data.calls} total call${data.calls === 1 ? "" : "s"}${typeof acct?.providerCalls24h === "number" ? ` (${acct.providerCalls24h} in 24h)` : ""} · ${typeof acct?.reportedTokens24h === "number" ? acct.reportedTokens24h : data.reportedTokens} reported tokens`
              : loadError
                ? "Unavailable"
                : usage}
          </span>
        </div>
        <span className="pill">{data ? "Reported" : loadError ? "Offline" : "…"}</span>
      </div>

      {acct && (
        <>
          <div className="settings-row settings-row-meter">
            <div className="settings-row-info" style={{ flex: 1 }}>
              <strong>User requests (24h)</strong>
              <span>
                {acct.dailyUsed} / {acct.dailyLimit} used
                {acct.dailyResetsAt ? ` · resets ${formatReset(acct.dailyResetsAt)}` : " · rolling 24h window"}
                {acct.limitScope === "per-user" ? " · custom limit" : ""}
              </span>
              <div className="quota-meter" role="progressbar" aria-valuenow={acct.dailyUsed} aria-valuemin={0} aria-valuemax={acct.dailyLimit} aria-label="Daily user requests">
                <span style={{ width: `${pct(acct.dailyUsed, acct.dailyLimit)}%` }} />
              </div>
            </div>
            <span className={`pill ${acct.dailyUsed >= acct.dailyLimit ? "pill-warning" : ""}`}>
              {acct.dailyUsed >= acct.dailyLimit ? "Internal limit" : "Active"}
            </span>
          </div>
          {typeof acct.iterationsDailyUsed === "number" &&
            typeof acct.iterationsDailyLimit === "number" && (
              <div className="settings-row">
                <div className="settings-row-info">
                  <strong>Agent iterations (24h)</strong>
                  <span>
                    {acct.iterationsDailyUsed} / {acct.iterationsDailyLimit} used
                    {typeof acct.iterationsMinuteUsed === "number" &&
                    typeof acct.iterationsMinuteLimit === "number"
                      ? ` · ${acct.iterationsMinuteUsed} / ${acct.iterationsMinuteLimit} per min`
                      : ""}
                  </span>
                </div>
                <span className="pill">Separated</span>
              </div>
            )}
          {typeof acct.completed24h === "number" && (
            <div className="settings-row">
              <div className="settings-row-info">
                <strong>Task lifecycle (24h)</strong>
                <span>
                  {acct.completed24h} completed · {acct.failed24h ?? 0} failed ·{" "}
                  {acct.cancelled24h ?? 0} cancelled
                  {acct.staleRunning ? ` · ${acct.staleRunning} stale pending reap` : ""}
                </span>
              </div>
              <span className="pill">Tracked</span>
            </div>
          )}
          <div className="settings-row">
            <div className="settings-row-info">
              <strong>Rate &amp; concurrency</strong>
              <span>
                {acct.minuteUsed} / {acct.minuteLimit} req/min · {acct.concurrentUsed} / {acct.concurrentLimit} active
              </span>
            </div>
            <span className="pill">Protected</span>
          </div>
        </>
      )}

      {w && (
        <div className="settings-row settings-row-meter">
          <div className="settings-row-info" style={{ flex: 1 }}>
            <strong>Workers AI free-tier quota</strong>
            <span>
              {w.usedNeurons} / {w.maxDailyNeurons} neurons today ({w.remainingNeurons} remaining) ·{" "}
              {w.requestCount} / {w.maxDailyRequests} requests · resets {formatReset(w.resetsAt)}
            </span>
            <div className="quota-meter" role="progressbar" aria-valuenow={w.usedNeurons} aria-valuemin={0} aria-valuemax={w.maxDailyNeurons} aria-label="Workers AI daily neurons">
              <span style={{ width: `${pct(w.usedNeurons, w.maxDailyNeurons)}%` }} />
            </div>
          </div>
          <span className={`pill ${w.remainingNeurons <= 0 || w.requestCount >= w.maxDailyRequests ? "pill-warning" : "pill-success"}`}>
            {w.remainingNeurons <= 0 || w.requestCount >= w.maxDailyRequests
              ? "Provider limit"
              : w.verified
                ? "Verified"
                : "Guarded"}
          </span>
        </div>
      )}

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Billing policy</strong>
          <span>
            Qwen 3.8 27B free-tier mode is active. Inference runs strictly through the
            Cloudflare AI binding. Clearing chat data never resets usage quotas.
          </span>
        </div>
        <span className="pill">Free-only</span>
      </div>
    </div>
  );
}
