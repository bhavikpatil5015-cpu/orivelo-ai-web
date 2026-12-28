"use client";

import { useEffect, useState } from "react";
import { BUILD_META } from "@/lib/build-meta.generated";
import type { OriveloState } from "@/lib/workspace";

type Health = {
  network: string;
  api: string;
  latencyMs: number | null;
  checkedAt: string;
};

export function DiagnosticsSection({
  state,
  syncState,
}: {
  user?: string;
  state: OriveloState;
  syncState: string;
}) {
  const [health, setHealth] = useState<Health>({
    network: "Checking",
    api: "Checking",
    latencyMs: null,
    checkedAt: "",
  });

  useEffect(() => {
    let active = true;
    const refresh = async () => {
      if (document.hidden) return;
      const start = performance.now();
      let apiStatus = "Unavailable";
      try {
        const res = await fetch("/api/models", { cache: "no-store" });
        if (res.ok) apiStatus = "Reachable";
      } catch {
        /* Report unavailable honestly */
      }
      if (!active) return;
      setHealth({
        network: navigator.onLine ? "Online" : "Offline",
        api: apiStatus,
        latencyMs: Math.round(performance.now() - start),
        checkedAt: new Date().toISOString(),
      });
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 10000);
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
    health.network === "Offline" || health.api === "Unavailable"
      ? "Degraded"
      : syncState === "error"
        ? "Attention needed"
        : health.api === "Checking"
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
        Lightweight API reachability and workspace sync status. Refreshes every 10 seconds while visible.
      </p>
      {[
        ["Overall health", overallHealth],
        ["Application version", versionLabel],
        ["Network", health.network],
        [
          "Models API",
          health.api + (health.latencyMs === null ? "" : ` · ${health.latencyMs} ms`),
        ],
        ["Database sync", syncState],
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
