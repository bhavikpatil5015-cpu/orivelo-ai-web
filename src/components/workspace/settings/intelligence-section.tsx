"use client";

import { useEffect, useState } from "react";

interface ModelStatus {
  activeProvider: string;
  freeOnly: boolean;
  source: string;
  defaultModel: string | null;
  freeCount: number;
}

export function IntelligenceSection({
  shareContext,
  onToggleContext,
  usage,
}: {
  shareContext: boolean;
  onToggleContext: (next: boolean) => void;
  usage: string;
}) {
  const [status, setStatus] = useState<ModelStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/models", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("unavailable");
        return r.json();
      })
      .then((data) => {
        if (!active) return;
        setStatus({
          activeProvider: String(data?.activeProvider ?? "none"),
          freeOnly: Boolean(data?.freeOnly),
          source: String(data?.source ?? "unconfigured"),
          defaultModel: data?.defaultModel ?? null,
          freeCount: Array.isArray(data?.models)
            ? data.models.filter((m: { free?: boolean }) => m.free).length
            : 0,
        });
      })
      .catch(() => {
        if (active) setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const providerDetail = loadFailed
    ? "Provider status unavailable right now."
    : status
      ? status.activeProvider === "cloudflare-workers-ai"
        ? `Cloudflare Workers AI (${status.defaultModel ?? "@cf/qwen/qwen3.8-27b"}) active via AI binding (${status.freeCount} free model${status.freeCount === 1 ? "" : "s"})`
        : status.activeProvider === "none"
          ? "No inference provider configured in this environment."
          : `${status.activeProvider} active`
      : "Checking provider status…";

  return (
    <div className="card task-panel">
      <h3>Intelligence</h3>
      <p className="muted">
        Online Qwen inference, free-only protection, and context privacy.
      </p>

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Inference provider</strong>
          <span>{providerDetail}</span>
        </div>
        <span className="pill">
          {loadFailed ? "Unavailable" : status?.freeOnly ? "Free-only" : status ? "Standard" : "Checking…"}
        </span>
      </div>

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Modes</strong>
          <span>
            Assistant (direct chat, reasoning, web research) and Agent (sequential
            planning, research, and task reports directly in chat).
          </span>
        </div>
        <span className="pill">Server-managed</span>
      </div>

      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Recent usage</strong>
          <span>{usage}</span>
        </div>
      </div>

      <div className="settings-row">
        <div className="settings-row-info">
          <strong id="share-context-label">Share conversation context</strong>
          <span>
            Include recent messages and thread context when generating replies.
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={shareContext}
          aria-labelledby="share-context-label"
          className={`toggle-switch ${shareContext ? "is-on" : ""}`}
          onClick={() => onToggleContext(!shareContext)}
        >
          <span className="toggle-thumb" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
