/**
 * Orivelo AI — Isolated Browser Regression Test Executor
 *
 * Runs bundled multi-file JS test suites inside an opaque-origin, zero-network
 * sandboxed iframe (`sandbox="allow-scripts"`) reusing `buildRunnerDocument`.
 * Clearly distinguished from static-preflight validation.
 */

import { buildRunnerDocument, readRunnerMessage } from "./preview.ts";
import type { IsolatedScriptExecutor } from "./regression-runner.ts";

/**
 * Creates a browser-safe `IsolatedScriptExecutor` backed by a transient
 * opaque-origin iframe + Web Worker with strict CSP and hard timeout.
 */
export function createBrowserIsolatedExecutor(): IsolatedScriptExecutor {
  return async (bundledSource: string, timeoutMs = 4_000) => {
    if (typeof document === "undefined" || typeof window === "undefined") {
      return { ok: false, error: "Browser sandbox unavailable in this runtime." };
    }
    const runId = crypto.randomUUID();
    let srcDoc: string;
    try {
      srcDoc = buildRunnerDocument(runId, bundledSource);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to prepare sandboxed test runner.",
      };
    }

    return new Promise((resolve) => {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("aria-hidden", "true");
      iframe.style.display = "none";
      const logs: string[] = [];
      let settled = false;

      const finish = (result: { ok: boolean; error?: string; logs: string[] }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        iframe.remove();
        resolve(result);
      };

      const onMessage = (event: MessageEvent) => {
        if (event.origin !== "null" || event.source !== iframe.contentWindow) return;
        const msg = readRunnerMessage(event.data, runId);
        if (!msg) return;
        if (msg.kind === "done") {
          finish({ ok: true, logs });
        } else if (msg.kind === "failed") {
          finish({ ok: false, error: msg.text, logs });
        } else if (logs.length < 100) {
          logs.push(msg.text);
        }
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: `Test timed out after ${timeoutMs}ms.`, logs });
      }, Math.max(500, Math.min(timeoutMs, 7_000)));

      window.addEventListener("message", onMessage);
      iframe.srcdoc = srcDoc;
      document.body.appendChild(iframe);
    });
  };
}
