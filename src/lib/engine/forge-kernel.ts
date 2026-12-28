import type { OriveloLinuxRuntime } from "../linux-engine/runtime.ts";
import type { LinuxExecOptions, LinuxExecResult } from "../linux-engine/types.ts";
import { validateRelayUrl } from "../linux-engine/security.ts";

type File = { path: string; content: string };
type WriteResult = { ok: boolean; synced: string[]; error?: string };
type Port = Pick<OriveloLinuxRuntime, "getSnapshot" | "start" | "syncFilesToGuest" | "readFileFromGuest" | "exec"> & Partial<Pick<OriveloLinuxRuntime, "fs">>;
const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

// Only concrete lockfile artifacts may enter the offline npm cache. The
// existing authenticated relay checks origin, redirects, quotas and size.
export function lockedNpmArtifacts(raw: string): string[] {
  const lock = JSON.parse(raw) as { lockfileVersion?: number; packages?: Record<string, { resolved?: string; integrity?: string; link?: boolean }> };
  if (![2, 3].includes(lock.lockfileVersion ?? 0) || !lock.packages) throw new Error("A npm v2/v3 package-lock.json is required.");
  const urls = new Set<string>();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path) continue;
    if (!path.startsWith("node_modules/") || entry.link || !entry.resolved || !/^sha(?:512|384|256|1)-[A-Za-z0-9+/=]+$/.test(entry.integrity ?? "")) {
      throw new Error("Only integrity-pinned registry packages are supported.");
    }
    const checked = validateRelayUrl(entry.resolved);
    if (!checked.ok || !checked.url || checked.url.hostname !== "registry.npmjs.org" ||
        checked.url.search || checked.url.hash || !/^\/(?:@?[\w.-]+\/)*[\w.-]+\/-\/[\w.+-]+\.tgz$/.test(checked.url.pathname)) {
      throw new Error("Package lock contains an unsupported artifact URL.");
    }
    urls.add(checked.url.href);
    if (urls.size > 60) throw new Error("Offline package limit (60 artifacts) exceeded.");
  }
  return [...urls];
}

export function builtPreviewFiles(files: readonly File[]): File[] | null {
  // Only explicitly recognized static output directories. Keep generated
  // output separate from editable source and never publish server code.
  for (const prefix of ["dist/", "out/", "build/"]) {
    if (!files.some(f => f.path === prefix + "index.html")) continue;
    const result = files.filter(f => f.path.startsWith(prefix) && /\.(html|css|js|mjs|svg|json)$/i.test(f.path))
      .map(f => ({ path: f.path.slice(prefix.length), content: f.content }));
    if (result.length > 120 || result.reduce((n, f) => n + new TextEncoder().encode(f.content).length, 0) > 1_048_576) {
      throw new Error("Compiled preview exceeds the browser delivery limit.");
    }
    return result;
  }
  return null;
}

/** Single execution boundary for the existing real VM and lightweight workspace.
 * Process serialization, cancellation, complete snapshot writes, and package
 * transfers are centralized here. No simulated process or arbitrary network proxy.
 */
export class ForgeKernel {
  private active: boolean;
  private processTail: Promise<unknown> = Promise.resolve();
  private booting?: Promise<void>;
  private hydrated = false;
  private readonly downloaded = new Set<string>();
  private nextProcessId = 0;

  private readonly options: {
    runtime: Port;
    files: Map<string, string>;
    signal: AbortSignal;
    initialGuest: boolean;
    safePath: (path: string) => boolean;
    unsaved: (path: string) => boolean;
    writeLocal: (files: File[]) => WriteResult;
    onPromoted: () => void;
    onProcess?: (event: { id: number; state: "running" | "finished" | "failed"; exitCode?: number | null }) => void;
  };

  constructor(options: ForgeKernel["options"]) {
    this.options = options;
    this.active = options.initialGuest;
  }
  get guestActive() { return this.active; }

  async ensureGuest() {
    this.options.signal.throwIfAborted();
    if (this.booting) return this.booting;
    const rt = this.options.runtime;
    this.booting = (async () => {
      const state = rt.getSnapshot().state;
      const entries = this.entries();
      if (state !== "ready" && state !== "running") {
        const boot = await rt.start(entries.length ? { projectFiles: entries } : undefined);
        if (!boot.ok) throw new Error(boot.error || "Linux runtime could not start.");
        this.hydrated = this.active;
      }
      if (!this.hydrated) {
        if (entries.length) {
          const sync = await rt.syncFilesToGuest(entries);
          if (!sync.ok) throw new Error(sync.error || "Workspace import failed.");
        }
        this.hydrated = true;
      }
      if (!this.active) {
        this.active = true;
        this.options.onPromoted();
      }
    })();
    try { await this.booting; } finally { this.booting = undefined; }
  }

  private entries() {
    return Array.from(this.options.files, ([path, content]) => ({ path, content }));
  }

  async write(path: string, content: string): Promise<WriteResult> {
    this.options.signal.throwIfAborted();
    if (!this.options.safePath(path) || this.options.unsaved(path)) {
      return { ok: false, synced: [], error: "Unsafe path or unsaved IDE edit." };
    }
    if (!this.active) return this.options.writeLocal([{ path, content }]);
    // syncFilesToGuest is a complete-snapshot reconciliation API. Sending
    // just the new file deletes unrelated files from its IDE baseline.
    const next = new Map(this.options.files);
    next.set(path, content);
    const result = await this.options.runtime.syncFilesToGuest(Array.from(next, ([path, content]) => ({ path, content })));
    return result;
  }

  read(path: string) {
    if (!this.options.safePath(path)) return Promise.resolve({ ok: false, error: "Unsafe file path.", content: undefined });
    return this.active ? this.options.runtime.readFileFromGuest(path) :
      Promise.resolve({ ok: this.options.files.has(path), content: this.options.files.get(path), error: "File not found." });
  }

  exec(command: string, options: LinuxExecOptions = {}): Promise<LinuxExecResult> {
    const task = this.processTail.then(async () => {
      this.options.signal.throwIfAborted();
      await this.ensureGuest();
      const id = ++this.nextProcessId;
      this.options.onProcess?.({ id, state: "running" });
      try {
        const result = await this.options.runtime.exec(command, { ...options, signal: options.signal ? AbortSignal.any([options.signal, this.options.signal]) : this.options.signal });
        this.options.onProcess?.({ id, state: result.ok && result.exitCode === 0 ? "finished" : "failed", exitCode: result.exitCode });
        return result;
      } catch (error) {
        this.options.onProcess?.({ id, state: "failed" });
        throw error;
      }
    });
    this.processTail = task.catch(() => undefined);
    return task;
  }

  async installNpm(lock: string): Promise<LinuxExecResult> {
    const urls = lockedNpmArtifacts(lock);
    let result = await this.exec("alpine add nodejs npm", { approved: true });
    if (!result.ok || result.exitCode !== 0) return result;
    for (const [index, url] of urls.entries()) {
      this.options.signal.throwIfAborted();
      if (this.downloaded.has(url)) continue;
      const name = "npm-" + index + ".tgz";
      result = await this.exec("alpine fetch " + url + " " + name, { approved: true });
      if (!result.ok || result.exitCode !== 0) return result;
      result = await this.exec("alpine run npm cache add --offline --ignore-scripts " + quote("/root/orivelo-downloads/" + name), { approved: true });
      if (!result.ok || result.exitCode !== 0) return result;
      this.downloaded.add(url);
    }
    // npm ci verifies lock/manifest consistency and package integrity. Never
    // switch to uncontrolled guest network or execute package lifecycle hooks.
    return this.exec("alpine run npm ci --offline --ignore-scripts --no-audit --no-fund", { approved: true });
  }

  getBuiltPreview() {
    const files = this.options.runtime.fs?.listFiles() ?? [];
    return builtPreviewFiles(files.filter(f => this.options.safePath(f.path)));
  }
}
