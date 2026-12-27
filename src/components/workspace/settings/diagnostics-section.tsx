"use client";

import { useEffect, useState } from "react";
import { BUILD_META } from "@/lib/build-meta.generated";
import { fetchRuntimeHealth } from "@/lib/orivelo-service";
import { getActiveSession, listActiveSessionKeys } from "@/lib/linux-engine/lifecycle";
import type { OriveloState } from "@/lib/workspace";

type Health = {
  network: string;
  api: string;
  latencyMs: number | null;
  checkedAt: string;
};
type StorageUsage = {
  usedMb: number | null;
  quotaMb: number | null;
  status: string;
};
type RuntimeMetric = {
  state: string;
  storage: string;
  bootMs: number | null;
  commandMs: number | null;
  memoryMb: number;
  recoveries: number;
};

function readJsHeapMb(): number | null {
  try {
    const perf = performance as Performance & {
      memory?: { usedJSHeapSize?: number };
    };
    if (typeof perf.memory?.usedJSHeapSize === "number") {
      return Math.round((perf.memory.usedJSHeapSize / (1024 * 1024)) * 10) / 10;
    }
  } catch {
    // Non-Chromium browsers omit performance.memory.
  }
  return null;
}

export function DiagnosticsSection({
  user,
  state,
  syncState,
}: {
  user: string;
  state: OriveloState;
  syncState: string;
}) {
  const [health, setHealth] = useState<Health>({
    network: "Checking",
    api: "Checking",
    latencyMs: null,
    checkedAt: "",
  });
  const [storage, setStorage] = useState<StorageUsage>({
    usedMb: null,
    quotaMb: null,
    status: "Checking",
  });
  const [jsHeapMb, setJsHeapMb] = useState<number | null>(null);
  const [runtimes, setRuntimes] = useState<RuntimeMetric[]>([]);

  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    const refresh = async () => {
      if (controller || document.hidden) return;
      const current = new AbortController();
      controller = current;
      const timeout = setTimeout(() => current.abort(), 8000);
      const start = performance.now();
      let api = "Unavailable";
      try {
        const result = await fetchRuntimeHealth(user, current.signal);
        if (result?.ok) api = "Reachable";
      } catch {
        /* Show unavailable, never fabricate success. */
      } finally {
        clearTimeout(timeout);
        controller = undefined;
      }
      let nextStorage: StorageUsage = {
        usedMb: null,
        quotaMb: null,
        status: "Unavailable",
      };
      try {
        if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
          const est = await navigator.storage.estimate();
          const usedMb =
            typeof est.usage === "number"
              ? Math.round((est.usage / (1024 * 1024)) * 10) / 10
              : null;
          const quotaMb =
            typeof est.quota === "number"
              ? Math.round((est.quota / (1024 * 1024)) * 10) / 10
              : null;
          nextStorage = {
            usedMb,
            quotaMb,
            status: usedMb !== null ? "Measured" : "Unavailable",
          };
        }
      } catch {
        nextStorage = { usedMb: null, quotaMb: null, status: "Unavailable" };
      }
      if (!active) return;
      setHealth({
        network: navigator.onLine ? "Online" : "Offline",
        api,
        latencyMs: Math.round(performance.now() - start),
        checkedAt: new Date().toISOString(),
      });
      setStorage(nextStorage);
      setJsHeapMb(readJsHeapMb());
      setRuntimes(
        listActiveSessionKeys()
          .filter((key) => key.startsWith(user + "::"))
          .flatMap((key) => {
            const snap = getActiveSession(key)?.getSnapshot();
            return snap
              ? [
                  {
                    state: snap.state,
                    storage: snap.storageBackend,
                    bootMs: snap.metrics.bootTimeMs,
                    commandMs: snap.metrics.lastCommandLatencyMs,
                    memoryMb: snap.metrics.allocatedMemoryMb,
                    recoveries: snap.metrics.recoveryCount,
                  },
                ]
              : [];
          }),
      );
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => {
      active = false;
      controller?.abort();
      clearInterval(timer);
      window.removeEventListener("online", refresh);
      window.removeEventListener("offline", refresh);
    };
  }, [user]);

  const allMessages = state.conversations.flatMap((c) => c.messages);
  const executions = allMessages.filter((m) => m.executionTimeline?.length);
  const recent = executions
    .slice(-10)
    .reverse()
    .map((m) => ({
      at: new Date(m.createdAt).toISOString(),
      steps: m.executionTimeline!.map((step) => ({
        id: step.id,
        status: step.status,
        durationMs: step.durationMs ?? null,
      })),
    }));
  const failed = executions.filter((m) =>
    m.executionTimeline?.some((step) => step.status === "failed"),
  ).length;
  const totalRecoveries = runtimes.reduce((sum, r) => sum + r.recoveries, 0);
  const depStatuses = executions.flatMap((m) =>
    (m.executionTimeline ?? []).filter((s) => s.id === "deps").map((s) => s.status),
  );
  const lastDepStatus = depStatuses.at(-1) ?? "None tracked";
  const terminalEntryCount = allMessages.reduce(
    (sum, m) =>
      sum +
      (m.artifacts ?? []).reduce(
        (aSum, art) => aSum + (art.kind === "terminal" ? art.entries.length : 0),
        0,
      ),
    0,
  );
  const buildReportCount = allMessages.reduce(
    (sum, m) => sum + (m.artifacts ?? []).filter((a) => a.kind === "build").length,
    0,
  );
  const errorHistory = recent
    .filter((run) => run.steps.some((step) => step.status === "failed"))
    .map((run) => ({
      at: run.at,
      failedStages: run.steps.filter((s) => s.status === "failed").map((s) => s.id),
    }));

  const issues: string[] = [];
  if (health.network === "Offline") issues.push("Browser reports offline");
  if (health.api === "Unavailable") issues.push("Runtime API unreachable");
  if (syncState === "error") issues.push("Cloud workspace sync error");
  if (runtimes.some((r) => r.state === "error" || r.state === "unavailable")) {
    issues.push("Linux runtime reported error state");
  }
  if (failed > 0) issues.push(`${failed} tracked run(s) had failed stages`);
  const overallHealth =
    health.network === "Offline" || health.api === "Unavailable"
      ? "Degraded"
      : syncState === "error" ||
          runtimes.some((r) => r.state === "error" || r.state === "unavailable")
        ? "Attention needed"
        : health.api === "Checking"
          ? "Checking"
          : "Healthy";

  const versionLabel = `v${BUILD_META.version} · ${BUILD_META.shortCommit} · ${BUILD_META.environment}`;
  const storageLabel =
    storage.usedMb !== null
      ? `${storage.usedMb} MB used${storage.quotaMb !== null ? ` / ${storage.quotaMb} MB quota` : ""}`
      : storage.status;
  const memoryLabel = [
    jsHeapMb !== null ? `JS heap ${jsHeapMb} MB` : "JS heap unavailable",
    runtimes.length
      ? `Linux ${runtimes.reduce((sum, r) => sum + r.memoryMb, 0)} MB`
      : "No Linux RAM allocated",
  ].join(" · ");

  // Allow-list numeric/categorical fields only. No prompts, file paths, IDs, raw logs, or tokens.
  const report = {
    overallHealth,
    version: {
      app: BUILD_META.version,
      commit: BUILD_META.shortCommit,
      environment: BUILD_META.environment,
    },
    ...health,
    syncState,
    storage,
    memory: {
      jsHeapMb,
      linuxAllocatedMb: runtimes.reduce((sum, r) => sum + r.memoryMb, 0),
    },
    dependencyStatus: lastDepStatus,
    buildReportCount,
    terminalEntryCount,
    recoveryAttempts: totalRecoveries,
    runtimes,
    trackedExecutions: executions.length,
    failedExecutions: failed,
    errorHistory,
    knownIssues: issues,
    recent,
  };

  function exportReport() {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "orivelo-diagnostics.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <div className="settings-section">
      <h3>Diagnostics</h3>
      <p className="muted">
        Account-local runtime measurements and authenticated API reachability. Refreshes every 5 seconds while visible.
      </p>
      {[
        ["Overall health", overallHealth],
        ["Application version", versionLabel],
        ["Network", health.network],
        [
          "Runtime API & provider route",
          health.api + (health.latencyMs === null ? "" : ` · ${health.latencyMs} ms`),
        ],
        ["Database sync", syncState],
        ["Memory consumption", memoryLabel],
        ["Storage utilization", storageLabel],
        ["Dependency status", lastDepStatus],
        [
          "Linux sessions",
          runtimes.length
            ? runtimes
                .map(
                  (r) =>
                    `${r.state} · ${r.memoryMb} MB · ${r.storage} · boot ${r.bootMs ?? "—"} ms · command ${r.commandMs ?? "—"} ms · recoveries ${r.recoveries}`,
                )
                .join("; ")
            : "No local Linux session",
        ],
        [
          "Logs & build reports",
          `${buildReportCount} build report(s) · ${terminalEntryCount} terminal log entries (sanitized counts only)`,
        ],
        [
          "Agent execution history",
          `${executions.length} tracked runs · ${failed} with failed steps · ${totalRecoveries} recovery attempt(s)`,
        ],
        ["Known unresolved issues", issues.length ? issues.join("; ") : "None detected locally"],
      ].map(([label, value]) => (
        <div className="settings-row" key={label}>
          <div className="settings-row-info">
            <strong>{label}</strong>
            <span>{value}</span>
          </div>
        </div>
      ))}
      <h4>Recent execution stages</h4>
      {recent.length ? (
        recent.map((run, i) => (
          <p key={i} className="muted">
            {run.at} ·{" "}
            {run.steps
              .map(
                (step) =>
                  `${step.id}:${step.status}` +
                  (step.durationMs === null ? "" : ` ${step.durationMs}ms`),
              )
              .join(" / ")}
          </p>
        ))
      ) : (
        <p className="muted">No saved execution timelines.</p>
      )}
      <button type="button" className="pill" onClick={exportReport}>
        Export sanitized diagnostics
      </button>
      <p className="muted">
        API reachability does not prove live model availability. Browser-local work cannot continue after the browser is closed.
      </p>
    </div>
  );
}
