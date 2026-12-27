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

export function UsageSection({ usage, userId }: { usage: string; userId?: string }) {
  const [data, setData] = useState<UsagePayload | null>(null);
  const [loading, setLoading] = useState(false);

  async function loadQuota() {
    if (!userId) return;
    setLoading(true);
    try {
      const payload = (await api(userId, "usage", "GET")) as UsagePayload;
      setData(payload);
    } catch {
      /* Fallback to summary prop */
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!userId) return;
    let active = true;
    api(userId, "usage", "GET")
      .then((payload) => {
        if (active && payload) setData(payload as UsagePayload);
      })
      .catch(() => {
        /* Fallback to summary prop */
      });
    return () => {
      active = false;
    };
  }, [userId]);

  const w = data?.workersAi;
  const acct = data?.account;

  return (
    <div className="settings-section">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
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

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Recent completed calls</strong>
          <span>
            {data
              ? `${data.calls} total call${data.calls === 1 ? "" : "s"} · ${data.reportedTokens} reported tokens (last ${data.recentCalls})`
              : usage}
          </span>
        </div>
        <span className="pill">Reported</span>
      </div>

      {acct && (
        <>
          <div className="settings-row">
            <div className="settings-row-info">
              <strong>Account 24h requests</strong>
              <span>
                {acct.dailyUsed} / {acct.dailyLimit} used
                {acct.dailyResetsAt ? ` · resets ${formatReset(acct.dailyResetsAt)}` : " · rolling 24h window"}
              </span>
            </div>
            <span className="pill">
              {acct.dailyUsed >= acct.dailyLimit ? "Limited" : "Active"}
            </span>
          </div>
          <div className="settings-row">
            <div className="settings-row-info">
              <strong>Rate &amp; concurrency</strong>
              <span>
                {acct.minuteUsed} / {acct.minuteLimit} per min · {acct.concurrentUsed} / {acct.concurrentLimit} active
              </span>
            </div>
            <span className="pill">Protected</span>
          </div>
        </>
      )}

      {w && (
        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Workers AI free-tier quota</strong>
            <span>
              {w.usedNeurons} / {w.maxDailyNeurons} neurons today ({w.remainingNeurons} remaining) ·{" "}
              {w.requestCount} / {w.maxDailyRequests} requests · resets {formatReset(w.resetsAt)}
            </span>
          </div>
          <span className="pill">
            {w.remainingNeurons <= 0 || w.requestCount >= w.maxDailyRequests
              ? "Cap reached"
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
