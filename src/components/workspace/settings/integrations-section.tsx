"use client";

import { useEffect, useState } from "react";
import { ChevronDown, RefreshCw, Terminal, Globe } from "lucide-react";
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
  kado: {
    configured: boolean;
    keyStatus: "configured-server" | "missing";
    activeProvider: string;
    freeOnly: boolean;
    defaultModel: string | null;
    source: string | null;
    availableModelCount: number | null;
    checks?: {
      apiKey: string;
      catalog: string;
      nativeToolCalling: string;
      authenticatedInference: string;
      streaming: string;
      sandboxExecution: string;
    };
  };
}

export function IntegrationsSection({ userId: _userId }: { userId: string }) {
  void _userId;
  const [status, setStatus] = useState<IntegrationStatus | null>(null);
  const [testingWorkersAi, setTestingWorkersAi] = useState(false);
  const [testingKado, setTestingKado] = useState(false);
  const [workersAiTestMsg, setWorkersAiTestMsg] = useState("");
  const [kadoTestMsg, setKadoTestMsg] = useState("");
  const [kadoAdvanced, setKadoAdvanced] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/integrations", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data?.kado) setStatus(data);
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

  async function testKado() {
    setTestingKado(true);
    setKadoTestMsg("");
    try {
      const res = await fetch("/api/integrations?check=1", { cache: "no-store" });
      if (!res.ok) throw Error("Check failed");
      const data = (await res.json()) as IntegrationStatus;
      setStatus(data);
      const count = data.kado.availableModelCount ?? 0;
      setKadoTestMsg(
        data.kado.configured
          ? `Kado configured (${count} available model${count === 1 ? "" : "s"}).`
          : "KADO_API_KEY is not configured on the server.",
      );
    } catch {
      setKadoTestMsg("Unable to reach Kado status check.");
    } finally {
      setTestingKado(false);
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

      {/* Card C — Kado Model Provider */}
      <div className="card task-panel" style={{ display: "grid", gap: 0 }}>
        <div className="settings-row" style={{ borderTop: 0, paddingTop: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <Globe size={17} aria-hidden="true" />
            <div className="settings-row-info">
              <strong>Kado</strong>
              <span>Preserved Kado Managed Free inference provider.</span>
            </div>
          </div>
          <span className="pill">
            {status?.kado.configured ? "Connected" : "No key"}
          </span>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>API key status</strong>
            <span>
              {status?.kado.keyStatus === "configured-server"
                ? "Server-managed KADO_API_KEY configured (never exposed to browser)."
                : "Set KADO_API_KEY in server/Cloudflare environment secrets."}
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            disabled={testingKado}
            onClick={() => void testKado()}
          >
            <RefreshCw size={12} />
            {testingKado ? "Checking…" : "Test"}
          </Button>
        </div>

        <div className="settings-row">
          <div className="settings-row-info">
            <strong>Execution mode</strong>
            <span>
              Preferred for general conversation and automatic free fallback for Workers AI.
            </span>
          </div>
          <span className="pill">Free-only</span>
        </div>

        {kadoTestMsg && (
          <p className="muted" style={{ fontSize: 12, margin: "8px 0 4px" }}>
            {kadoTestMsg}
          </p>
        )}

        <button
          type="button"
          className="settings-row"
          style={{
            background: "transparent",
            borderLeft: 0,
            borderRight: 0,
            borderBottom: 0,
            cursor: "pointer",
            width: "100%",
            textAlign: "left",
          }}
          aria-expanded={kadoAdvanced}
          onClick={() => setKadoAdvanced((v) => !v)}
        >
          <span style={{ fontSize: 12.5, fontWeight: 500, color: "var(--color-muted)" }}>
            Advanced configuration
          </span>
          <ChevronDown
            size={14}
            style={{
              color: "var(--color-muted)",
              transform: kadoAdvanced ? "rotate(180deg)" : "none",
            }}
          />
        </button>

        {kadoAdvanced && (
          <div style={{ paddingTop: 8, fontSize: 12, color: "var(--color-muted)", display: "grid", gap: 6 }}>
            <p style={{ margin: 0 }}>
              Active provider: {status?.kado.activeProvider ?? "none"}
            </p>
            <p style={{ margin: 0 }}>
              Default model: {status?.kado.defaultModel ?? "Not configured"}
            </p>
            {status?.kado.checks && (
              <p style={{ margin: 0 }}>
                Checks · key: {status.kado.checks.apiKey} · catalog:{" "}
                {status.kado.checks.catalog} · inference:{" "}
                {status.kado.checks.authenticatedInference} · streaming:{" "}
                {status.kado.checks.streaming} · actions:{" "}
                {status.kado.checks.nativeToolCalling}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
