/** Local project preview. No server execution, external requests or credentials. */
import { validateEditorPath, utf8ByteLength } from "./paths.ts";
import { bundleMultiFileModules } from "./module-runtime.ts";
import type { EditorFileEntry } from "./types.ts";

export const PREVIEW_LIMITS = {
  sourceBytes: 512 * 1024,
  totalCssBytes: 512 * 1024,
  cssFiles: 12,
  nodes: 10_000,
  depth: 80,
  outputLines: 100,
  outputLineChars: 1_000,
  runMs: 5_000,
} as const;

export type PreviewSourceLoader = (path: string) => Promise<EditorFileEntry | null>;
export type RunnerMessage = { kind: "log" | "warn" | "error" | "done" | "failed"; text: string };

export function resolvePreviewPath(entry: string, href: string): string | null {
  const relative = href.trim();
  if (!relative || /[\\:%?#\u0000-\u001f\u007f]/.test(relative) || relative.startsWith("/")) return null;
  const validEntry = validateEditorPath(entry);
  if (!validEntry.ok) return null;
  const parts = validEntry.path.split("/").slice(0, -1);
  for (const segment of relative.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(segment);
  }
  const result = validateEditorPath(parts.join("/"));
  return result.ok ? result.path : null;
}

export function previewFileOptions(projectId: string, files: ReadonlyArray<EditorFileEntry>, extension: "html" | "js"): EditorFileEntry[] {
  const pattern = extension === "html" ? /\.html?$/i : /\.js$/i;
  return files.filter((f) => f.projectId === projectId && f.kind === "file" && pattern.test(f.path) && validateEditorPath(f.path).ok);
}

export function assertPreviewFile(file: EditorFileEntry | null, projectId: string, path: string): EditorFileEntry {
  if (!file || file.projectId !== projectId || file.path !== path || file.kind !== "file" ||
      (!file.loaded && !file.dirty) || utf8ByteLength(file.content) > PREVIEW_LIMITS.sourceBytes) {
    throw new Error("The selected file could not be loaded or exceeds the preview size limit.");
  }
  return file;
}

const ALLOWED_TAGS = new Set(
  ("a abbr address article aside b blockquote br button caption cite code col colgroup dd del details dfn div dl dt em fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr i img input kbd label legend li main mark menu meter nav ol optgroup option output p picture pre progress q rp rt ruby s samp section select small span strong sub summary sup table tbody td textarea tfoot th thead time tr u ul var wbr").split(" "),
);
const ALLOWED_ATTRS = new Set(
  ("id class style title lang dir role aria-label aria-hidden aria-describedby aria-labelledby aria-expanded aria-live alt width height colspan rowspan scope datetime open value type disabled checked selected placeholder min max step rows cols for name multiple size").split(" "),
);
const HTML_NS = "http://www.w3.org/1999/xhtml";
const STATIC_CSP = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

function safeStyle(css: string): string {
  // HTML raw-text elements must never contain an interpolated closing tag.
  return css.replace(/<\//g, "<\\/");
}

export async function buildStaticPreview(
  projectId: string,
  entryPath: string,
  loadFile: PreviewSourceLoader,
  documentContext: Document,
): Promise<{ srcDoc: string; warnings: string[] }> {
  if (!/\.html?$/i.test(entryPath) || !validateEditorPath(entryPath).ok) throw new Error("Select a project HTML file.");
  const source = assertPreviewFile(await loadFile(entryPath), projectId, entryPath);
  // Template contents are inert and never connected to the app document. Do not use
  // DOMParser or mount the original source in the main document before sanitizing it.
  const template = documentContext.createElement("template");
  template.innerHTML = source.content;
  const warnings = new Set<string>();
  const styles: string[] = [];
  let cssBytes = 0;
  let cssFiles = 0;
  let nodes = 0;
  const appendStyle = (css: string) => {
    const bytes = utf8ByteLength(css);
    if (cssBytes + bytes > PREVIEW_LIMITS.totalCssBytes) throw new Error("Linked and inline CSS exceed the preview size limit.");
    cssBytes += bytes;
    styles.push(safeStyle(css));
  };
  async function sanitize(parent: ParentNode, depth: number) {
    if (depth > PREVIEW_LIMITS.depth) throw new Error("HTML nesting is too deep for preview.");
    for (const node of Array.from(parent.childNodes)) {
      if (++nodes > PREVIEW_LIMITS.nodes) throw new Error("HTML contains too many nodes for preview.");
      if (node.nodeType === 3) continue;
      if (node.nodeType !== 1) { node.parentNode?.removeChild(node); continue; }
      const el = node as Element;
      const tag = el.localName.toLowerCase();
      if (el.namespaceURI !== HTML_NS) { el.remove(); warnings.add("SVG and other active embedded documents are not supported."); continue; }
      if (tag === "style") {
        appendStyle(el.textContent ?? "");
        el.remove();
        continue;
      }
      if (tag === "link" && el.getAttribute("rel")?.toLowerCase() === "stylesheet") {
        const path = resolvePreviewPath(entryPath, el.getAttribute("href") ?? "");
        if (!path || !/\.css$/i.test(path)) warnings.add("External stylesheets and invalid paths are blocked.");
        else {
          if (++cssFiles > PREVIEW_LIMITS.cssFiles) throw new Error("Too many linked stylesheets.");
          const cssFile = await loadFile(path);
          if (cssFile && cssFile.projectId === projectId && cssFile.path === path && cssFile.kind === "file" && (cssFile.loaded || cssFile.dirty)) {
            appendStyle(cssFile.content);
          } else warnings.add("A linked local stylesheet could not be loaded.");
        }
        el.remove();
        continue;
      }
      if (tag === "script") { warnings.add("HTML scripts are disabled. Run standalone JavaScript separately."); el.remove(); continue; }
      if (!ALLOWED_TAGS.has(tag)) {
        if (["meta", "title", "base"].includes(tag)) { el.remove(); continue; }
        warnings.add("Unsupported active or embedded elements were removed.");
        el.remove();
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const key = attr.name.toLowerCase();
        if (key === "href" && tag === "a" && /^#[a-z0-9_.:-]*$/i.test(attr.value)) continue;
        if (key === "src" && tag === "img" && /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=]+$/i.test(attr.value) && attr.value.length <= 128 * 1024) continue;
        if (!ALLOWED_ATTRS.has(key)) el.removeAttribute(attr.name);
      }
      if (tag === "input" && el.getAttribute("type")?.toLowerCase() === "file") el.setAttribute("type", "text");
      await sanitize(el, depth + 1);
    }
  }
  await sanitize(template.content, 0);
  const head = '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' + STATIC_CSP + '">';
  const css = ["html{font-family:system-ui,sans-serif;color:#171717;background:#fff}body{margin:8px}", ...styles].join("\n");
  return { srcDoc: '<!doctype html><html><head>' + head + "<style>" + css + "</style></head><body>" + template.innerHTML + "</body></html>", warnings: [...warnings] };
}

function safeScriptJson(value: string): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** Worker program is trusted; the reviewed source is imported from a separate local blob. */
export const RUNNER_WORKER_SOURCE = `
self.onmessage = function init(event) {
  self.onmessage = null;
  const port = event.ports[0];
  const send = port.postMessage.bind(port);
  const importLocal = self.importScripts.bind(self);
  const limit = 100;
  let lines = 0;
  const format = value => {
    if (typeof value === "string") return value.slice(0, 1000);
    if (value === undefined) return "undefined";
    if (value === null) return "null";
    if (typeof value === "object") {
      try { return JSON.stringify(value).slice(0, 1000); } catch { return "[object]"; }
    }
    return String(value).slice(0, 1000);
  };
  for (const level of ["log", "info", "debug", "warn", "error"]) {
    console[level] = (...args) => {
      if (lines++ >= limit) return;
      let text;
      try { text = args.slice(0, 12).map(format).join(" ").slice(0, 1000); } catch { text = "[unprintable value]"; }
      send({kind: level === "warn" ? "warn" : level === "error" ? "error" : "log", text});
    };
  }
  // Defense in depth; opaque origin and CSP are the actual isolation boundary.
  for (const key of ["fetch","XMLHttpRequest","WebSocket","EventSource","WebTransport","Worker","SharedWorker","BroadcastChannel","indexedDB","caches","postMessage","importScripts"]) {
    try { Object.defineProperty(self, key, { value: undefined, configurable: false, writable: false }); } catch {}
  }
  try {
    importLocal(event.data.url);
    send({kind:"done",text:"Synchronous script finished."});
  } catch (error) {
    let text = "Script failed.";
    try { text = (error && error.message ? String(error.message) : String(error)).slice(0, 1000); } catch {}
    send({kind:"failed",text});
  }
};
`;

/** The runner iframe gets only the selected JS file. It has an opaque origin, no network, and no DOM access from the worker. */
export function buildRunnerDocument(runId: string, source: string): string {
  if (!/^[a-f0-9-]{16,64}$/i.test(runId) || utf8ByteLength(source) > PREVIEW_LIMITS.sourceBytes) throw new Error("Invalid run or script exceeds the size limit.");
  const csp = "default-src 'none'; script-src 'nonce-" + runId + "' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  const bootstrap = `
(() => {
  const runId = ${safeScriptJson(runId)};
  const send = (kind, text) => parent.postMessage({type:"orivelo-local-run",runId,kind,text},"*");
  let worker, workerUrl, userUrl, channel, timer, finished = false;
  let count = 0;
  function finish(kind, text) {
    if (finished) return; finished = true;
    clearTimeout(timer);
    if (worker) worker.terminate();
    if (channel) channel.port1.close();
    if (workerUrl) URL.revokeObjectURL(workerUrl);
    if (userUrl) URL.revokeObjectURL(userUrl);
    send(kind, text);
  }
  try {
    workerUrl = URL.createObjectURL(new Blob([${safeScriptJson(RUNNER_WORKER_SOURCE)}], {type:"text/javascript"}));
    userUrl = URL.createObjectURL(new Blob([${safeScriptJson(source)}], {type:"text/javascript"}));
    worker = new Worker(workerUrl);
    channel = new MessageChannel();
    channel.port1.onmessage = event => {
      const data = event.data;
      if (!data || typeof data.text !== "string") return;
      const text = data.text.slice(0, 1000);
      if (data.kind === "done" || data.kind === "failed") finish(data.kind, text);
      else if (["log","warn","error"].includes(data.kind) && count++ < 100) send(data.kind,text);
    };
    worker.onerror = () => finish("failed", "JavaScript could not be started or parsed.");
    timer = setTimeout(() => finish("failed", "Execution timed out (5 seconds)."), ${PREVIEW_LIMITS.runMs});
    worker.postMessage({url:userUrl}, [channel.port2]);
  } catch { finish("failed", "This browser could not start the isolated worker."); }
  addEventListener("pagehide", () => { if (worker) worker.terminate(); }, {once:true});
})();
`;
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="Content-Security-Policy" content="' + csp + '"></head><body><script nonce="' + runId + '">' + bootstrap + '</script></body></html>';
}

export function readRunnerMessage(data: unknown, runId: string): RunnerMessage | null {
  if (!data || typeof data !== "object") return null;
  const item = data as Record<string, unknown>;
  if (item.type !== "orivelo-local-run" || item.runId !== runId || typeof item.text !== "string" ||
      (item.kind !== "log" && item.kind !== "warn" && item.kind !== "error" && item.kind !== "done" && item.kind !== "failed")) return null;
  return { kind: item.kind, text: item.text.slice(0, PREVIEW_LIMITS.outputLineChars) };
}

/**
 * Multi-file ES module runner document using the exact same opaque-origin,
 * strict-CSP, zero-network Web Worker isolation as `buildRunnerDocument`.
 */
export function buildMultiFileRunnerDocument(
  runId: string,
  entryPath: string,
  files: ReadonlyArray<Pick<EditorFileEntry, "path" | "content" | "kind"> | { path: string; content: string }>,
): { ok: true; srcDoc: string; modules: string[]; hasCycle: boolean; warnings: string[] } | { ok: false; error: string } {
  const bundled = bundleMultiFileModules(entryPath, files);
  if (!bundled.ok) {
    return { ok: false, error: bundled.message };
  }
  return {
    ok: true,
    srcDoc: buildRunnerDocument(runId, bundled.bundleSource),
    modules: bundled.modules,
    hasCycle: bundled.hasCycle,
    warnings: bundled.warnings,
  };
}
