"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { BUILD_META } from "@/lib/build-meta.generated";

interface DeployInfo {
  version: string;
  shortCommit: string;
  branch: string;
  environment: string;
  builtAt: string;
  dirty?: boolean;
}

export function AboutSection() {
  const [info, setInfo] = useState<DeployInfo | null>(null);
  const [offlineFallback, setOfflineFallback] = useState(false);

  useEffect(() => {
    let active = true;
    fetch("/api/version", { cache: "no-store" })
      .then((r) => {
        if (!r.ok) throw new Error("unavailable");
        return r.json();
      })
      .then((data) => {
        if (active && data?.version) setInfo(data);
      })
      .catch(() => {
        if (active) setOfflineFallback(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const versionText = info
    ? `v${info.version} · ${info.shortCommit}${info.dirty ? " (local edits)" : ""} · ${info.environment} · ${info.branch}`
    : offlineFallback
      ? `v${BUILD_META.version} · ${BUILD_META.shortCommit} · ${BUILD_META.environment} (cached)`
      : "Checking live build metadata…";

  return (
    <div className="card task-panel">
      <h3>About Orivelo AI</h3>
      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Version</strong>
          <span>{versionText}</span>
          {(info?.builtAt || (offlineFallback && BUILD_META.builtAt)) && (
            <span style={{ fontSize: 11.5, color: "var(--muted)" }}>
              Built {info?.builtAt ?? BUILD_META.builtAt}
            </span>
          )}
        </div>
      </div>
      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Privacy Policy</strong>
          <span>How prompts, attachments, and account data are processed.</span>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href="/privacy">View policy</Link>
        </Button>
      </div>
      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Terms of Service</strong>
          <span>Usage boundaries, account ownership, and service policy.</span>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href="/terms">View terms</Link>
        </Button>
      </div>
      <div className="settings-row">
        <div className="settings-row-info">
          <strong>Help &amp; FAQ</strong>
          <span>Runtime limits, account recovery, and troubleshooting.</span>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link href="/faq">Open FAQ</Link>
        </Button>
      </div>
    </div>
  );
}
