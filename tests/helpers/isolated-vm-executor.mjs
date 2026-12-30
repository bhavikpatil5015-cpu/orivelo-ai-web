/**
 * Test-only isolated Node.js `vm` executor.
 * NEVER import this module inside `src/` so Cloudflare Workers bundles remain clean.
 *
 * Enforces zero access to Node globals (`process`, `require`, `fs`, `Buffer`,
 * `fetch`, `WebSocket`, `setTimeout`), strict hard CPU timeout, output caps,
 * and separate `stdout` / `stderr` capture.
 */

import vm from "node:vm";

export function createIsolatedVmExecutor(options = {}) {
  const maxLines = options?.maxOutputLines ?? 100;
  const maxChars = options?.maxOutputChars ?? 1_000;

  return async (bundledSource, timeoutMs = 2_000) => {
    const stdout = [];
    const stderr = [];
    const logs = [];
    const push = (arr, kind, args) => {
      if (logs.length >= maxLines) return;
      const text = args
        .slice(0, 12)
        .map((v) => {
          if (typeof v === "string") return v.slice(0, maxChars);
          if (v === undefined) return "undefined";
          if (v === null) return "null";
          if (typeof v === "object") {
            try {
              return JSON.stringify(v).slice(0, maxChars);
            } catch {
              return "[object]";
            }
          }
          return String(v).slice(0, maxChars);
        })
        .join(" ")
        .slice(0, maxChars);
      arr.push(text);
      logs.push(kind === "log" ? text : `[${kind}] ${text}`);
    };

    const sandbox = Object.create(null);
    sandbox.console = Object.freeze({
      log: (...a) => push(stdout, "log", a),
      info: (...a) => push(stdout, "log", a),
      debug: (...a) => push(stdout, "log", a),
      warn: (...a) => push(stderr, "warn", a),
      error: (...a) => push(stderr, "error", a),
    });
    for (const blocked of [
      "process",
      "require",
      "module",
      "exports",
      "global",
      "Buffer",
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "EventSource",
      "Worker",
      "SharedWorker",
      "BroadcastChannel",
      "indexedDB",
      "caches",
      "importScripts",
      "eval",
      "Function",
    ]) {
      Object.defineProperty(sandbox, blocked, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    }

    const ctx = vm.createContext(sandbox, {
      codeGeneration: { strings: false, wasm: false },
    });

    try {
      vm.runInContext(bundledSource, ctx, {
        timeout: Math.max(100, Math.min(timeoutMs, 5_000)),
        breakOnSigint: true,
      });
      return { ok: true, stdout, stderr, logs };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stderr.push(msg.slice(0, maxChars));
      return { ok: false, error: msg.slice(0, maxChars), stdout, stderr, logs };
    }
  };
}
