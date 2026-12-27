"use client";

import { useEffect, useState } from "react";
import { RefreshCw, Terminal, Globe } from "lucide-react";
import { Button } from "@/components/ui/button";

interface IntegrationStatus {
  agentEngine?: {
    id: string;
    label: string;
    status: string;
    tools: string[];
    note: string;
  };
  workersAi?: {
    configured: boolean;
    binding: string;
    model: string;
    freeOnly: boolean;
    requiresExternalKey: boolean;
    quota?: {
      usedNeurons: number;
      maxDailyNeurons: number;
      remainingNeurons: number;
      exhausted: boolean;
    };
    accountQuota?: {
      verified: boolean;
      usedNeurons: number;
      maxDailyNeurons: number;
      remainingNeurons: number;
      source: string;
    } | null;
  };

}

export function IntegrationsSection({ userId: _userId }: { userId: string }) {
  void _userId;
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [testingWorkersAi, setTestingWorkersAi] = useState(false);
  const [workersAiTestMsg, setWorkersAiTestMsg] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/integrations", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data?.workersAi) setStatus(data);
      })
      .catch(() => {
        /* Leave honest unavailable state */
      });
    return () => {
      active = false;
    };
  }, []);

  async function testWorkersAi() {
    setTestingWorkersAi(true);
    setWorkersAiTestMsg("");
    try {
      const res = await fetch("/api/integrations?check=1", { cache: "no-store" });
      if (!res.ok) throw Error("Check failed");
      const data = (await res.json()) as IntegrationStatus;
      setStatus(data);
      const w = data.workersAi;
      if (!w?.configured) {
        setWorkersAiTestMsg("Workers AI binding (AI) is not available in this environment.");
      } else if (w.accountQuota && !w.accountQuota.verified) {
        setWorkersAiTestMsg("Binding active, but account-wide quota check failed (fail-closed enabled).");
      } else if (w.accountQuota) {
        setWorkersAiTestMsg(
          `Bound: ${w.model} · ${w.accountQuota.usedNeurons}/${w.accountQuota.maxDailyNeurons} neurons today (${w.accountQuota.source}).`,
        );
      } else {
        setWorkersAiTestMsg(`Bound: ${w.model}.`);
      }
    } catch {
      setWorkersAiTestMsg("Unable to reach Workers AI status check.");
    } finally {
      setTestingWorkersAi(false);
    }
  }

  const displayedQuota = status?.workersAi?.accountQuota?.verified
    ? status.workersAi.accountQuota
    : status?.workersAi?.quota;

  return (
    <div className="settings-section" style={{ gap: 18 }}>
      <div>
        <h3>Integrations</h3>
        <p className="muted">
          Manage Orivelo Agent Engine and free-tier model providers.
        </p>
      </div>

      {/* Card A — Orivelo Agent Engine */}
      <div className="card task-panel" style={{ display: "grid", gap: 0 }}>
        <div className="settings-row" style={{ borderTop: 0, paddingTop: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Terminal size={17} aria-hidden="true" />
            <div className="settings-row-info">
              <strong>{status?.agentEngine?.label ?? "Orivelo Agent Engine"}</strong>
              <span>Native orchestration, validated structured actions, and browser Linux runtime.</span>
            </div>
          </div>
          <span className="pill">Active</span>
        </div>
        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Tools ({status?.agentEngine?.tools.length ?? 10})</strong>
            <span>
              {status?.agentEngine?.tools.join(", ") ||
                "write_file, patch_file, delete_file, read_file, list_files, exec, install_deps, run_tests, start_dev_server, preview_url"}
            </span>
          </div>
        </div>
      </div>

      {/* Card B — Cloudflare Workers AI */}
      <div className="card task-panel" style={{ display: "grid", gap: 0 }}>
        <div className="settings-row" style={{ borderTop: 0, paddingTop: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Globe size={17} aria-hidden="true" />
            <div className="settings-row-info">
              <strong>Cloudflare Workers AI</strong>
              <span>{status?.workersAi?.model ?? "@cf/qwen/qwen3.8-27b"} via existing AI binding.</span>
            </div>
          </div>
          <span className="pill">
            {status?.workersAi?.configured
              ? status.workersAi.quota?.exhausted
                ? "Daily cap"
                : "Bound"
              : "Unavailable"}
          </span>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Free-only guard</strong>
            <span>
              {displayedQuota
                ? `${displayedQuota.usedNeurons} / ${displayedQuota.maxDailyNeurons} estimated neurons today (resets 00:00 UTC). Fails closed if unverifiable.`
                : "Account-wide UTC-daily neuron ceiling enforced (<= 10,000/day). Fails closed if unverifiable."}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={testingWorkersAi}
            onClick={() => void testWorkersAi()}
          >
            <RefreshCw size={12} />
            {testingWorkersAi ? "Checking…" : "Test"}
          </Button>
        </div>

        {workersAiTestMsg && (
          <p className="muted" style={{ fontSize: 12, margin: "8px 0 4px" }}>
            {workersAiTestMsg}
          </p>
        )}
      </div>

    </div>
  );
}
