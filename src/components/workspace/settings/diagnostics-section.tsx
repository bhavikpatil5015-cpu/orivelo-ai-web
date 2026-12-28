"use client";

import { useEffect, useState } from "react";
import { BUILD_META } from "@/lib/build-meta.generated";
import type { OriveloState } from "@/lib/workspace";

type HealthData = {
  network: string;
  status: string;
  ai: string;
  supabase: string;
  webSearch: string;
  browserResearch: string;
  latencyMs: number | null;
};

export function DiagnosticsSection({
  state,
  syncState,
}: {
  user?: string;
  state: OriveloState;
  syncState: string;
}) {
  const [health, setHealth] = useState<HealthData>({
    network: "Checking",
    status: "Checking",
    ai: "Checking",
    supabase: "Checking",
    webSearch: "Checking",
    browserResearch: "Checking",
    latencyMs: null,
  });

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (document.hidden) return;
      const start = performance.now();
      let next: Omit<HealthData, "network" | "latencyMs"> = {
        status: "unavailable",
        ai: "unavailable",
        supabase: "unavailable",
        webSearch: "unknown",
        browserResearch: "unknown",
      };
      try {
        const res = await fetch("/api/health", { cache: "no-store" });
        const data = (await res.json()) as {
          status?: string;
          checks?: {
            ai?: string;
            supabase?: string;
            webSearch?: string;
            browserResearch?: string;
          };
        };
        if (data?.status) {
          next = {
            status: data.status,
            ai: data.checks?.ai ?? "unknown",
            supabase: data.checks?.supabase ?? "unknown",
            webSearch: data.checks?.webSearch ?? "unknown",
            browserResearch: data.checks?.browserResearch ?? "unknown",
          };
        }
      } catch {
        /* Report unavailable honestly */
      }
      if (!active) return;
      setHealth({
        ...next,
        network: navigator.onLine ? "Online" : "Offline",
        latencyMs: Math.round(performance.now() - start),
      });
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 15000);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
    };
  }, []);

  const versionLabel = `v${BUILD_META.version} · ${BUILD_META.shortCommit} · ${BUILD_META.environment}`;
  const overallHealth =
    health.network === "Offline" || health.status === "unavailable"
      ? "Unavailable"
      : health.status === "degraded" || syncState === "error"
        ? "Degraded"
        : health.status === "Checking"
          ? "Checking"
          : "Healthy";

  const messageCount = state.conversations.reduce(
    (sum, c) => sum + c.messages.length,
    0,
  );

  return (
    <div className="settings-section">
      <h3>Diagnostics</h3>
      <p className="muted">
        Live service health from <code>/api/health</code> and workspace sync status. Refreshes every 15 seconds while visible.
      </p>
      {[
        ["Overall health", overallHealth],
        ["Application version", versionLabel],
        ["Network", health.network],
        [
          "Health API latency",
          health.latencyMs === null ? "Checking" : `${health.latencyMs} ms`,
        ],
        ["Qwen Workers AI", health.ai],
        ["Supabase auth/DB", `${health.supabase} · sync: ${syncState}`],
        ["Web search (Tavily)", health.webSearch],
        ["Browser research", health.browserResearch],
        [
          "Saved workspace",
          `${state.conversations.length} conversation(s) · ${messageCount} message(s)`,
        ],
      ].map(([label, value]) => (
        <div className="settings-row" key={label}>
          <div className="settings-row-info">
            <strong>{label}</strong>
            <span>{value}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
