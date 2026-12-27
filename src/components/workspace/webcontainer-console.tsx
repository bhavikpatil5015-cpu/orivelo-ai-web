"use client";

import { useSyncExternalStore } from "react";
import Link from "next/link";
import {
  WEBCONTAINER_LICENSE_INFO,
  detectWebContainerSupport,
  type WebContainerSupportReport,
} from "@/lib/webcontainer/config";

const noopSubscribe = () => () => {};
let cachedReport: WebContainerSupportReport | null = null;

function getClientReport(): WebContainerSupportReport {
  if (!cachedReport) {
    cachedReport = detectWebContainerSupport();
  }
  return cachedReport;
}

export function WebContainerConsole() {
  const report = useSyncExternalStore(noopSubscribe, getClientReport, () => null);

  return (
    <main
      style={{
        minHeight: "100dvh",
        background: "var(--color-bg, #0b0b0c)",
        color: "var(--color-text, #f4f4f5)",
        padding: "32px 20px",
        fontFamily: "var(--font-red-hat-text, system-ui, sans-serif)",
      }}
    >
      <div style={{ maxWidth: 760, margin: "0 auto", display: "grid", gap: 20 }}>
        <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600 }}>WebContainer Runtime Shell</h1>
            <p style={{ margin: "6px 0 0", fontSize: 13, opacity: 0.72 }}>
              Cross-origin isolated route (<code>COOP: same-origin</code> + <code>COEP: credentialless</code>) for evaluation.
            </p>
          </div>
          <Link
            href="/workspace"
            style={{
              padding: "8px 14px",
              borderRadius: 8,
              border: "1px solid rgba(255,255,255,0.16)",
              color: "inherit",
              textDecoration: "none",
              fontSize: 13,
            }}
          >
            Back to Workspace
          </Link>
        </header>

        <section
          style={{
            border: "1px solid rgba(255,255,255,0.12)",
            borderRadius: 12,
            padding: 18,
            display: "grid",
            gap: 10,
            fontSize: 13,
          }}
        >
          <strong style={{ fontSize: 14 }}>Licensing Notice</strong>
          <p style={{ margin: 0, opacity: 0.85 }}>
            {WEBCONTAINER_LICENSE_INFO.packageName}@{WEBCONTAINER_LICENSE_INFO.version} ({WEBCONTAINER_LICENSE_INFO.vendor}) is{" "}
            {WEBCONTAINER_LICENSE_INFO.licenseType}. {WEBCONTAINER_LICENSE_INFO.freeUse}. {WEBCONTAINER_LICENSE_INFO.commercialUse}.
          </p>
        </section>

        <section
          style={{
            border: "1px solid rgba(255,255,255,0.12)",
            borderRadius: 12,
            padding: 18,
            display: "grid",
            gap: 8,
            fontSize: 13,
          }}
        >
          <strong style={{ fontSize: 14 }}>Environment Compatibility</strong>
          {!report ? (
            <p style={{ margin: 0, opacity: 0.7 }}>Checking browser isolation and runtime support…</p>
          ) : (
            <>
              <p style={{ margin: 0 }}>
                Status: <strong>{report.supported ? "Ready (evaluation mode)" : "Unavailable / gated"}</strong>
              </p>
              {report.reason && (
                <p style={{ margin: 0, opacity: 0.8 }}>{report.reason}</p>
              )}
              <ul style={{ margin: "6px 0 0", paddingLeft: 18, display: "grid", gap: 4, opacity: 0.82 }}>
                <li>Feature flag enabled: {String(report.featureEnabled)}</li>
                <li>Cross-origin isolated: {String(report.crossOriginIsolated)}</li>
                <li>SharedArrayBuffer: {String(report.sharedArrayBuffer)}</li>
                <li>Service Worker: {String(report.serviceWorker)}</li>
                <li>WebAssembly: {String(report.webAssembly)}</li>
                <li>Android browser: {String(report.isAndroid)}</li>
                <li>Mobile low-memory risk: {String(report.lowMemoryRisk)}</li>
              </ul>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
