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
      const stdout: string[] = [];
      const stderr: string[] = [];
      let settled = false;

      const finish = (result: { ok: boolean; error?: string; logs: string[]; stdout: string[]; stderr: string[] }) => {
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
          finish({ ok: true, logs, stdout, stderr });
        } else if (msg.kind === "failed") {
          stderr.push(msg.text);
          finish({ ok: false, error: msg.text, logs, stdout, stderr });
        } else if (logs.length < 100) {
          logs.push(msg.text);
          if (msg.kind === "log") stdout.push(msg.text);
          else stderr.push(msg.text);
        }
      };

      const timer = setTimeout(() => {
        const msg = `Test timed out after ${timeoutMs}ms.`;
        stderr.push(msg);
        finish({ ok: false, error: msg, logs, stdout, stderr });
      }, Math.max(500, Math.min(timeoutMs, 7_000)));

      window.addEventListener("message", onMessage);
      iframe.srcdoc = srcDoc;
      document.body.appendChild(iframe);
    });
  };
}
