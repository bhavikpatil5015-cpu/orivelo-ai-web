import type { ExecutionEvent } from "./completion.ts";
import { detectMissingProjectReferences } from "./task-graph.ts";

export function pendingFiles(files: ReadonlyMap<string, string>, planned: readonly string[]) {
  const targets = detectMissingProjectReferences(files).map(r => r.kind === "js-import" && !/\.[\w]+$/.test(r.target)
    ? r.target + (/\.tsx?$/i.test(r.from) ? ".ts" : ".js") : r.target);
  return [...new Set([...planned, ...targets])].filter(path => !files.get(path)?.trim());
}

export function requestedFiles(prompt: string) {
  return [...new Set(prompt.match(/\b[\w-]+(?:\/[\w-]+)*\.(?:html|css|js|mjs|ts|tsx|jsx|json)\b/gi) ?? [])];
}

type Snapshot = {
  revision: number;
  files: Record<string, { content: string }>;
  title?: string;
  pending?: string[];
};

export async function openAgentProject(
  userId: string, project: string, session: string, title: string, signal: AbortSignal,
  local: Map<string, string>, safe: (path: string) => boolean,
) {
  const headers = { "x-forge-user": userId, "content-type": "application/json" };
  const url = "/api/agent-project?project=" + encodeURIComponent(project);
  const request = async (url: string, data?: object) => {
    const response = await fetch(url, {
      headers, method: data ? "POST" : "GET", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      body: data ? JSON.stringify(data) : undefined,
    });
    if (!response.ok) throw Object.assign(new Error("Cloud sync unavailable or conflicting."), { status: response.status });
    return response.json();
  };
  const readSnapshot = async (): Promise<Snapshot> => {
    const value: Snapshot = await request(url);
    if (!Number.isSafeInteger(value.revision) || !value.files) throw new Error("Invalid cloud snapshot.");
    return value;
  };
  const snapshot = await readSnapshot();
  const restored = [];
  const baseline = new Map<string, string>();
  for (const [path, file] of Object.entries(snapshot.files)) {
    if (!safe(path) || typeof file.content !== "string") continue;
    if (local.has(path) && local.get(path) !== file.content) throw new Error("Conflicting local edit.");
    if (!local.has(path)) restored.push({ path, content: file.content });
    baseline.set(path, file.content);
  }
  let revision = snapshot.revision;
  return {
    restored,
    pending: Array.isArray(snapshot.pending) ? snapshot.pending.filter(p => typeof p === "string" && safe(p)) : [],
    async save(runtime: string, pending: string[], complete: boolean, events?: ExecutionEvent[]) {
      const changes = Object.create(null) as Record<string, string | null>;
      for (const [path, content] of local) {
        if (safe(path) && baseline.get(path) !== content) changes[path] = content;
      }
      for (const path of baseline.keys()) if (!local.has(path)) changes[path] = null;
      // A timed-out POST may already have committed. Re-read before retrying:
      // never replay a deletion or overwrite a concurrent edit blindly.
      const desired = new Map(baseline);
      for (const [path, value] of Object.entries(changes)) {
        if (value === null) desired.delete(path);
        else desired.set(path, value);
      }
      const matches = (remote: Snapshot, expected: ReadonlyMap<string, string>) => {
        const entries = Object.entries(remote.files);
        return entries.length === expected.size && entries.every(([path, file]) =>
          safe(path) && expected.has(path) && expected.get(path) === file.content);
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await request("/api/agent-project", {
            project, session, title: snapshot.title || title, revision, runtime, changes, pending, complete, ...(events?.length ? { events } : {}),
          });
          if (!Number.isSafeInteger(result.revision)) throw new Error("Invalid cloud revision.");
          revision = result.revision;
          for (const [path, value] of Object.entries(changes)) {
            if (value === null) baseline.delete(path);
            else baseline.set(path, value);
          }
          if (result.checkpointSaved) return;
          // Files are already committed; retry only the checkpoint.
          for (const path of Object.keys(changes)) delete changes[path];
          if (attempt === 1) throw new Error("Checkpoint unavailable.");
        } catch (error) {
          signal.throwIfAborted();
          const status = (error as { status?: number }).status;
          if (attempt === 1 || (status !== undefined && ![409, 502, 503, 504].includes(status))) throw error;
          const latest = await readSnapshot();
          if (matches(latest, desired)) {
            baseline.clear();
            for (const [path, content] of desired) baseline.set(path, content);
            for (const path of Object.keys(changes)) delete changes[path];
          } else if (latest.revision !== revision || !matches(latest, baseline)) {
            throw Object.assign(new Error("Conflicting cloud edit; local files retained."), { status: 409 });
          }
          revision = latest.revision;
        }
      }

    },
  };
}

// Run only compiled, network-restricted preview markup in an opaque origin.
// This verifies startup, not user interactions or the truth of generated output.
export async function checkPreviewStartup(html: string, nonce: string, signal: AbortSignal) {
  if (typeof document === "undefined" || !document.body) return false;
  signal.throwIfAborted();
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("sandbox", "allow-scripts");
  frame.referrerPolicy = "no-referrer";
  await new Promise<void>((resolve, reject) => {
    let settle: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(() => finish(new Error("Preview startup timed out")), 4500);
    function finish(error?: Error) {
      clearTimeout(timeout);
      clearTimeout(settle);
      frame.onload = null;
      window.removeEventListener("message", onMessage);
      signal.removeEventListener("abort", cancel);
      frame.remove();
      if (error) reject(error);
      else resolve();
    }
    function cancel() { finish(new Error("Preview cancelled")); }
    function onMessage(event: MessageEvent) {
      if (event.source !== frame.contentWindow || event.origin !== "null") return;
      const data = event.data;
      if (data?.source === "orivelo-preview" && data.nonce === nonce && data.level === "error") {
        finish(new Error("Preview startup error: " + String(data.text).slice(0, 200)));
      }
    }
    signal.addEventListener("abort", cancel, { once: true });
    window.addEventListener("message", onMessage);
    frame.onload = () => { settle = setTimeout(() => finish(), 180); };
    frame.srcdoc = html;
    document.body.append(frame);
  });
  return true;
}

