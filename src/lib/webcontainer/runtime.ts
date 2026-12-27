/**
 * Orivelo AI — Singleton Browser-Native WebContainer Runtime Manager
 *
 * Uses the official `@webcontainer/api` package via lazy dynamic import so
 * SSR, Cloudflare Workers bundles, and non-isolated pages pay zero bundle cost.
 *
 * Safeguards:
 * - Strictly gated by feature flag + `crossOriginIsolated` + browser checks.
 * - Singleton instance (only one WebContainer can exist per browser context).
 * - Dependency manifest hashing avoids redundant `npm install` runs.
 * - Idle timer releases resources automatically on mobile/low-memory browsers.
 * - Validates and normalizes all mounted paths; blocks sensitive paths.
 */

import type {
  FileSystemTree,
  WebContainer,
  WebContainerProcess,
} from "@webcontainer/api";
import { normalizePath } from "../dev-workspace.ts";
import { isSensitivePath } from "../dev-tools.ts";
import {
  WEBCONTAINER_LICENSE_INFO,
  detectWebContainerSupport,
  type WebContainerSupportReport,
} from "./config.ts";

export type WebContainerState =
  | "idle"
  | "booting"
  | "ready"
  | "installing"
  | "running"
  | "error"
  | "disposed";

export interface WebContainerSnapshot {
  state: WebContainerState;
  projectId: string | null;
  previewUrl: string | null;
  previewPort: number | null;
  depsHash: string | null;
  bootDurationMs: number | null;
  evaluationMode: boolean;
  error: string | null;
  lastActivityAt: number;
}

export interface WebContainerExecResult {
  ok: boolean;
  exitCode: number | null;
  output: string;
  durationMs: number;
  error?: string;
}

export interface WebContainerProjectFile {
  path: string;
  content: string;
}

export type WebContainerApiLoader = () => Promise<{
  WebContainer: typeof WebContainer;
}>;

const DEFAULT_IDLE_RELEASE_MS = 10 * 60 * 1000; // 10 minutes
const MAX_OUTPUT_CHARS = 64_000;

export function buildFileSystemTree(
  files: ReadonlyArray<WebContainerProjectFile>,
): { tree: FileSystemTree; skipped: string[] } {
  const root: FileSystemTree = {};
  const skipped: string[] = [];

  for (const file of files) {
    const clean = normalizePath(file.path);
    if (!clean || isSensitivePath(clean) || clean.startsWith("node_modules/")) {
      skipped.push(file.path);
      continue;
    }
    const parts = clean.split("/");
    let cursor = root;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const isLast = i === parts.length - 1;
      if (isLast) {
        cursor[part] = {
          file: { contents: file.content },
        };
      } else {
        const existing = cursor[part];
        if (!existing || !("directory" in existing)) {
          cursor[part] = { directory: {} };
        }
        cursor = (cursor[part] as { directory: FileSystemTree }).directory;
      }
    }
  }

  return { tree: root, skipped };
}

export function computeManifestHash(files: ReadonlyArray<WebContainerProjectFile>): string | null {
  const relevant = files
    .filter((f) => {
      const lower = f.path.toLowerCase();
      return (
        lower === "package.json" ||
        lower === "package-lock.json" ||
        lower === "pnpm-lock.yaml" ||
        lower === "yarn.lock"
      );
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  if (!relevant.length) return null;
  let hash = 2166136261;
  const payload = relevant.map((f) => `${f.path}:${f.content}`).join("\0");
  for (let i = 0; i < payload.length; i++) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `wc_${(hash >>> 0).toString(16)}`;
}

const defaultApiLoader: WebContainerApiLoader = async () => {
  const mod = await import("@webcontainer/api");
  return { WebContainer: mod.WebContainer };
};

export class WebContainerManager {
  private instance: WebContainer | null = null;
  private bootPromise: Promise<WebContainer> | null = null;
  private activeProcesses = new Set<WebContainerProcess>();
  private devServerProcess: WebContainerProcess | null = null;
  private unsubscribers: Array<() => void> = [];
  private listeners = new Set<(snapshot: WebContainerSnapshot) => void>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private apiLoader: WebContainerApiLoader;
  private supportProvider: () => WebContainerSupportReport;
  private idleReleaseMs: number;

  private snapshot: WebContainerSnapshot = {
    state: "idle",
    projectId: null,
    previewUrl: null,
    previewPort: null,
    depsHash: null,
    bootDurationMs: null,
    evaluationMode: true,
    error: null,
    lastActivityAt: Date.now(),
  };

  constructor(options?: {
    apiLoader?: WebContainerApiLoader;
    supportProvider?: () => WebContainerSupportReport;
    idleReleaseMs?: number;
  }) {
    this.apiLoader = options?.apiLoader ?? defaultApiLoader;
    this.supportProvider = options?.supportProvider ?? (() => detectWebContainerSupport());
    this.idleReleaseMs = options?.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS;
  }

  getSnapshot(): WebContainerSnapshot {
    return { ...this.snapshot };
  }

  subscribe(listener: (snapshot: WebContainerSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private updateSnapshot(patch: Partial<WebContainerSnapshot>) {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      lastActivityAt: Date.now(),
    };
    for (const listener of this.listeners) {
      try {
        listener(this.getSnapshot());
      } catch {
        // Subscriber errors must not break runtime lifecycle.
      }
    }
    this.resetIdleTimer();
  }

  private resetIdleTimer() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (!this.instance || this.snapshot.state === "installing" || this.snapshot.state === "running") {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.teardown();
    }, this.idleReleaseMs);
  }

  /**
   * Boots (or returns the active singleton) WebContainer instance.
   */
  async ensureBooted(
    projectId: string,
    onServerReady?: (port: number, url: string) => void,
  ): Promise<{ ok: true; instance: WebContainer } | { ok: false; error: string }> {
    const support = this.supportProvider();
    if (!support.supported) {
      const msg = support.reason ?? "WebContainer is not supported in this environment.";
      this.updateSnapshot({ state: "error", error: msg, evaluationMode: support.evaluationMode });
      return { ok: false, error: msg };
    }

    if (this.instance) {
      this.updateSnapshot({
        projectId,
        evaluationMode: support.evaluationMode,
        error: null,
      });
      return { ok: true, instance: this.instance };
    }

    if (!this.bootPromise) {
      const startedAt = Date.now();
      this.updateSnapshot({
        state: "booting",
        projectId,
        evaluationMode: support.evaluationMode,
        error: null,
      });
      this.bootPromise = (async () => {
        const { WebContainer: WC } = await this.apiLoader();
        const instance = await WC.boot({
          coep: support.coepMode,
          workdirName: "orivelo-project",
          forwardPreviewErrors: "exceptions-only",
        });

        this.unsubscribers.push(
          instance.on("server-ready", (port, url) => {
            this.updateSnapshot({
              state: "running",
              previewPort: port,
              previewUrl: url,
              error: null,
            });
            onServerReady?.(port, url);
          }),
          instance.on("error", (err) => {
            this.updateSnapshot({
              state: "error",
              error: err.message || "WebContainer internal error.",
            });
          }),
          instance.on("port", (port, type) => {
            if (type === "close" && this.snapshot.previewPort === port) {
              this.updateSnapshot({ previewPort: null, previewUrl: null });
            }
          }),
        );

        this.instance = instance;
        this.updateSnapshot({
          state: "ready",
          projectId,
          bootDurationMs: Date.now() - startedAt,
          error: null,
        });
        return instance;
      })().catch((err) => {
        this.bootPromise = null;
        this.instance = null;
        const msg = err instanceof Error ? err.message : "Failed to boot WebContainer.";
        this.updateSnapshot({ state: "error", error: msg });
        throw err;
      });
    }

    try {
      const instance = await this.bootPromise;
      return { ok: true, instance };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : "Failed to boot WebContainer.",
      };
    }
  }

  /**
   * Mounts a complete project snapshot into the singleton WebContainer.
   */
  async mountProject(
    projectId: string,
    files: ReadonlyArray<WebContainerProjectFile>,
  ): Promise<{ ok: boolean; mounted: number; skipped: string[]; error?: string }> {
    const boot = await this.ensureBooted(projectId);
    if (!boot.ok) {
      return { ok: false, mounted: 0, skipped: [], error: boot.error };
    }
    const { tree, skipped } = buildFileSystemTree(files);
    try {
      await boot.instance.mount(tree);
      this.updateSnapshot({ projectId, state: this.devServerProcess ? "running" : "ready", error: null });
      return { ok: true, mounted: files.length - skipped.length, skipped };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to mount project files.";
      this.updateSnapshot({ state: "error", error: msg });
      return { ok: false, mounted: 0, skipped, error: msg };
    }
  }

  /**
   * Writes or updates individual files without remounting `node_modules`.
   */
  async syncFiles(
    files: ReadonlyArray<WebContainerProjectFile>,
  ): Promise<{ ok: boolean; synced: string[]; skipped: string[]; error?: string }> {
    if (!this.instance) {
      return { ok: false, synced: [], skipped: [], error: "WebContainer is not booted." };
    }
    const synced: string[] = [];
    const skipped: string[] = [];
    try {
      for (const file of files) {
        const clean = normalizePath(file.path);
        if (!clean || isSensitivePath(clean) || clean.startsWith("node_modules/")) {
          skipped.push(file.path);
          continue;
        }
        const slash = clean.lastIndexOf("/");
        if (slash > 0) {
          await this.instance.fs.mkdir(clean.slice(0, slash), { recursive: true });
        }
        await this.instance.fs.writeFile(clean, file.content);
        synced.push(clean);
      }
      return { ok: true, synced, skipped };
    } catch (err) {
      return {
        ok: false,
        synced,
        skipped,
        error: err instanceof Error ? err.message : "Failed to sync files to WebContainer.",
      };
    }
  }

  async readFile(path: string): Promise<{ ok: boolean; content?: string; error?: string }> {
    if (!this.instance) return { ok: false, error: "WebContainer is not booted." };
    const clean = normalizePath(path);
    if (!clean || isSensitivePath(clean)) return { ok: false, error: `Invalid or sensitive path: ${path}` };
    try {
      const content = await this.instance.fs.readFile(clean, "utf-8");
      return { ok: true, content };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Read failed." };
    }
  }

  async exec(
    command: string,
    args: string[] = [],
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
      onOutput?: (chunk: string) => void;
    },
  ): Promise<WebContainerExecResult> {
    if (!this.instance) {
      return {
        ok: false,
        exitCode: null,
        output: "",
        durationMs: 0,
        error: "WebContainer is not booted.",
      };
    }
    const startedAt = Date.now();
    const timeoutMs = options?.timeoutMs ?? 120_000;
    let output = "";
    let proc: WebContainerProcess | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const onAbort = () => {
      try {
        proc?.kill();
      } catch {
        // Ignore kill error on completed process.
      }
    };

    try {
      options?.signal?.throwIfAborted();
      proc = await this.instance.spawn(command, args, {
        cwd: options?.cwd,
        env: options?.env,
      });
      this.activeProcesses.add(proc);

      if (options?.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(onAbort, timeoutMs);

      const reader = proc.output.getReader();
      const readLoop = (async () => {
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (typeof value === "string") {
              output = (output + value).slice(-MAX_OUTPUT_CHARS);
              options?.onOutput?.(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
      })();

      const exitCode = await proc.exit;
      await readLoop.catch(() => {});

      return {
        ok: exitCode === 0,
        exitCode,
        output,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      return {
        ok: false,
        exitCode: null,
        output,
        durationMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : "WebContainer command failed.",
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (options?.signal) options.signal.removeEventListener("abort", onAbort);
      if (proc) this.activeProcesses.delete(proc);
      this.resetIdleTimer();
    }
  }

  /**
   * Installs npm dependencies only when the manifest hash changes (avoids
   * redundant installs across reloads, follow-up edits, and checkpoints).
   */
  async installDependencies(
    files: ReadonlyArray<WebContainerProjectFile>,
    options?: {
      force?: boolean;
      signal?: AbortSignal;
      onOutput?: (chunk: string) => void;
    },
  ): Promise<WebContainerExecResult & { skipped?: boolean; hash?: string | null }> {
    const hash = computeManifestHash(files);
    if (!hash) {
      return { ok: true, exitCode: 0, output: "", durationMs: 0, skipped: true, hash: null };
    }
    if (!options?.force && this.snapshot.depsHash === hash && this.instance) {
      return {
        ok: true,
        exitCode: 0,
        output: "Dependencies already installed (manifest unchanged).",
        durationMs: 0,
        skipped: true,
        hash,
      };
    }

    this.updateSnapshot({ state: "installing", error: null });
    const res = await this.exec("npm", ["install", "--no-audit", "--no-fund"], {
      signal: options?.signal,
      timeoutMs: 180_000,
      onOutput: options?.onOutput,
    });
    if (res.ok) {
      this.updateSnapshot({ state: "ready", depsHash: hash, error: null });
    } else {
      this.updateSnapshot({
        state: "error",
        error: res.error || `npm install failed (exit ${res.exitCode ?? "?"}).`,
      });
    }
    return { ...res, skipped: false, hash };
  }

  async startDevServer(options?: {
    command?: string;
    args?: string[];
    onOutput?: (chunk: string) => void;
    onServerReady?: (port: number, url: string) => void;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; url?: string; port?: number; error?: string }> {
    if (!this.instance) {
      return { ok: false, error: "WebContainer is not booted." };
    }
    this.stopDevServer();

    const cmd = options?.command ?? "npm";
    const args = options?.args ?? ["run", "dev"];
    const timeoutMs = options?.timeoutMs ?? 60_000;

    return new Promise((resolve) => {
      let settled = false;
      let offReady: (() => void) | null = null;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          offReady?.();
          resolve({ ok: false, error: "Dev server did not emit server-ready within timeout." });
        }
      }, timeoutMs);

      offReady = this.instance!.on("server-ready", (port, url) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          offReady?.();
          this.updateSnapshot({ state: "running", previewPort: port, previewUrl: url, error: null });
          options?.onServerReady?.(port, url);
          resolve({ ok: true, url, port });
        }
      });

      this.instance!.spawn(cmd, args)
        .then((proc) => {
          this.devServerProcess = proc;
          this.activeProcesses.add(proc);
          this.updateSnapshot({ state: "running", error: null });

          const reader = proc.output.getReader();
          void (async () => {
            try {
              while (true) {
                const { value, done } = await reader.read();
                if (done) break;
                if (typeof value === "string") options?.onOutput?.(value);
              }
            } finally {
              reader.releaseLock();
            }
          })();

          void proc.exit.then(() => {
            this.activeProcesses.delete(proc);
            if (this.devServerProcess === proc) {
              this.devServerProcess = null;
              this.updateSnapshot({ state: "ready", previewPort: null, previewUrl: null });
            }
          });
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            offReady?.();
            resolve({
              ok: false,
              error: err instanceof Error ? err.message : "Failed to start dev server.",
            });
          }
        });
    });
  }

  stopDevServer() {
    if (this.devServerProcess) {
      try {
        this.devServerProcess.kill();
      } catch {
        // Process may already have exited.
      }
      this.activeProcesses.delete(this.devServerProcess);
      this.devServerProcess = null;
      if (this.instance) {
        this.updateSnapshot({ state: "ready", previewPort: null, previewUrl: null });
      }
    }
  }

  teardown() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.stopDevServer();
    for (const proc of this.activeProcesses) {
      try {
        proc.kill();
      } catch {
        // Ignore teardown process errors.
      }
    }
    this.activeProcesses.clear();
    for (const unsub of this.unsubscribers.splice(0)) {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe errors.
      }
    }
    if (this.instance) {
      try {
        this.instance.teardown();
      } catch {
        // Ignore teardown failures.
      }
      this.instance = null;
    }
    this.bootPromise = null;
    this.updateSnapshot({
      state: "disposed",
      previewUrl: null,
      previewPort: null,
      depsHash: null,
    });
  }

  static getLicenseInfo() {
    return WEBCONTAINER_LICENSE_INFO;
  }
}

let singletonManager: WebContainerManager | null = null;

export function getSingletonWebContainerManager(): WebContainerManager {
  if (!singletonManager) {
    singletonManager = new WebContainerManager();
  }
  return singletonManager;
}

export function resetSingletonWebContainerManagerForTests() {
  if (singletonManager) {
    singletonManager.teardown();
    singletonManager = null;
  }
}
