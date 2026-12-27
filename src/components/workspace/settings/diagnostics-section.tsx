"use client";

import { useEffect, useState } from "react";
import { fetchRuntimeHealth } from "@/lib/orivelo-service";
import { getActiveSession, listActiveSessionKeys } from "@/lib/linux-engine/lifecycle";
import type { OriveloState } from "@/lib/workspace";

type Health = { network: string; api: string; latencyMs: number | null; checkedAt: string };
type RuntimeMetric = { state: string; storage: string; bootMs: number | null; commandMs: number | null; memoryMb: number; recoveries: number };

export function DiagnosticsSection({ user, state, syncState }: { user: string; state: OriveloState; syncState: string }) {
  const [health, setHealth] = useState<Health>({ network: "Checking", api: "Checking", latencyMs: null, checkedAt: "" });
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
      } catch { /* Show unavailable, never fabricate success. */ }
      finally {
        clearTimeout(timeout);
        controller = undefined;
      }
      if (!active) return;
      setHealth({ network: navigator.onLine ? "Online" : "Offline", api, latencyMs: Math.round(performance.now() - start), checkedAt: new Date().toISOString() });
      setRuntimes(listActiveSessionKeys().filter((key) => key.startsWith(user + "::")).flatMap((key) => {
        const snap = getActiveSession(key)?.getSnapshot();
        return snap ? [{ state: snap.state, storage: snap.storageBackend, bootMs: snap.metrics.bootTimeMs, commandMs: snap.metrics.lastCommandLatencyMs, memoryMb: snap.metrics.allocatedMemoryMb, recoveries: snap.metrics.recoveryCount }] : [];
      }));
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    window.addEventListener("online", refresh);
    window.addEventListener("offline", refresh);
    return () => { active = false; controller?.abort(); clearInterval(timer); window.removeEventListener("online", refresh); window.removeEventListener("offline", refresh); };
  }, [user]);
  const executions = state.conversations.flatMap((c) => c.messages).filter((m) => m.executionTimeline?.length);
  const recent = executions.slice(-10).reverse().map((m) => ({ at: new Date(m.createdAt).toISOString(), steps: m.executionTimeline!.map((step) => ({ status: step.status, durationMs: step.durationMs ?? null })) }));
  const failed = executions.filter((m) => m.executionTimeline?.some((step) => step.status === "failed")).length;
  // Allow-list numeric/categorical fields only. No prompts, file paths, IDs, raw logs, or tokens.
  const report = { ...health, syncState, runtimes, trackedExecutions: executions.length, failedExecutions: failed, recent };
  function exportReport() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url; link.download = "orivelo-diagnostics.json"; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return <div className="settings-section">
    <h3>Diagnostics</h3>
    <p className="muted">Account-local runtime measurements and authenticated API reachability. Refreshes every 5 seconds while visible.</p>
    {[
      ["Network", health.network],
      ["Runtime API", health.api + (health.latencyMs === null ? "" : ` · ${health.latencyMs} ms`)],
      ["Workspace sync", syncState],
      ["Linux sessions", runtimes.length ? runtimes.map((r) => `${r.state} · ${r.memoryMb} MB · ${r.storage} · boot ${r.bootMs ?? "—"} ms · command ${r.commandMs ?? "—"} ms · recoveries ${r.recoveries}`).join("; ") : "No local Linux session"],
      ["Agent execution history", `${executions.length} tracked runs · ${failed} with failed steps`],
    ].map(([label, value]) => <div className="settings-row" key={label}><div className="settings-row-info"><strong>{label}</strong><span>{value}</span></div></div>)}
    <h4>Recent execution stages</h4>
    {recent.length ? recent.map((run, i) => <p key={i} className="muted">{run.at} · {run.steps.map((step) => step.status + (step.durationMs === null ? "" : ` ${step.durationMs}ms`)).join(" / ")}</p>) : <p className="muted">No saved execution timelines.</p>}
    <button type="button" className="pill" onClick={exportReport}>Export sanitized diagnostics</button>
    <p className="muted">API reachability does not prove model availability. Browser-local work cannot continue after the browser is closed.</p>
  </div>;
}
