"use client";

import { useEffect, useRef, useState } from "react";
import { Code2, Copy, Play, RefreshCw, Square } from "lucide-react";
import {
  assertPreviewFile,
  buildRunnerDocument,
  buildStaticPreview,
  PREVIEW_LIMITS,
  previewFileOptions,
  readRunnerMessage,
  type RunnerMessage,
} from "@/lib/editor/preview";
import { buildMultiFileRunnerDocument } from "@/lib/editor/module-runtime";
import type { EditorFileEntry } from "@/lib/editor/types";

interface PreviewPanelProps {
  projectId: string;
  files: ReadonlyArray<EditorFileEntry>;
  activeFilePath: string | null;
  loadingFiles: boolean;
  onLoadFile: (projectId: string, path: string) => Promise<EditorFileEntry | null>;
}

const message = (error: unknown) => error instanceof Error ? error.message : "Operation failed.";

export function PreviewPanel({ projectId, files, activeFilePath, loadingFiles, onLoadFile }: PreviewPanelProps) {
  const htmlFiles = previewFileOptions(projectId, files, "html");
  const jsFiles = previewFileOptions(projectId, files, "js");
  const [mode, setMode] = useState<"preview" | "run">(() => /\.(?:m?js|m?ts)$/i.test(activeFilePath ?? "") && !htmlFiles.length ? "run" : "preview");
  const [selectedHtml, setSelectedHtml] = useState(activeFilePath ?? "");
  const [selectedJs, setSelectedJs] = useState(activeFilePath ?? "");
  const htmlPath = htmlFiles.find(f => f.path === selectedHtml)?.path ?? htmlFiles.find(f => f.path === "index.html")?.path ?? htmlFiles[0]?.path ?? "";
  const jsPath = jsFiles.find(f => f.path === selectedJs)?.path ?? jsFiles[0]?.path ?? "";
  const [refresh, setRefresh] = useState(0);
  const [preview, setPreview] = useState<{ srcDoc: string; warnings: string[] } | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [runner, setRunner] = useState<{ id: string; srcDoc: string } | null>(null);
  const [runStatus, setRunStatus] = useState("Ready");
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState<RunnerMessage[]>([]);
  const [copyStatus, setCopyStatus] = useState("");
  const frame = useRef<HTMLIFrameElement>(null);
  const runId = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const request = useRef(0);

  function stopRun(status: string) {
    request.current += 1;
    runId.current = null;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    setRunner(null);
    setBusy(false);
    setRunStatus(status);
  }

  useEffect(() => {
    const listener = (event: MessageEvent) => {
      const id = runId.current;
      if (!id || event.origin !== "null" || event.source !== frame.current?.contentWindow) return;
      const result = readRunnerMessage(event.data, id);
      if (!result) return;
      if (result.kind === "done" || result.kind === "failed") {
        setOutput(prev => [...prev.slice(0, PREVIEW_LIMITS.outputLines), result]);
        runId.current = null;
        if (timer.current) clearTimeout(timer.current);
        timer.current = null;
        setRunStatus(result.kind === "done" ? "Finished" : "Failed");
        setBusy(false);
        setRunner(null);
      } else {
        setOutput(prev => prev.length >= PREVIEW_LIMITS.outputLines ? prev : [...prev, result]);
      }
    };
    window.addEventListener("message", listener);
    return () => {
      window.removeEventListener("message", listener);
      request.current += 1;
      runId.current = null;
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);

  // Only the static preview auto-refreshes. Executable code always requires Run.
  useEffect(() => {
    if (mode !== "preview" || !htmlPath || loadingFiles) return;
    let cancelled = false;
    const timeout = setTimeout(() => {
      setPreviewLoading(true);
      setPreviewError("");
      const load = async (path: string) => {
        const existing = files.find(f => f.projectId === projectId && f.path === path && f.kind === "file");
        if (!existing) return null;
        if (existing.loaded === true || existing.dirty) return existing;
        return onLoadFile(projectId, path);
      };
      void buildStaticPreview(projectId, htmlPath, load, document).then(result => {
        if (!cancelled) setPreview(result);
      }, error => {
        if (!cancelled) { setPreview(null); setPreviewError(message(error)); }
      }).finally(() => { if (!cancelled) setPreviewLoading(false); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [mode, htmlPath, projectId, files, loadingFiles, refresh, onLoadFile]);

  async function runSelected() {
    if (!jsPath || busy) return;
    const token = ++request.current;
    setOutput([]);
    setCopyStatus("");
    setBusy(true);
    setRunStatus("Loading script…");
    try {
      const candidate = files.find(f => f.projectId === projectId && f.path === jsPath && f.kind === "file");
      const loaded = candidate && (candidate.loaded === true || candidate.dirty) ? candidate : await onLoadFile(projectId, jsPath);
      if (request.current !== token) return;
      const file = assertPreviewFile(loaded, projectId, jsPath);
      const id = crypto.randomUUID();
      let srcDoc: string;
      const usesModules =
        /\.(?:m?ts|cts)$/i.test(file.path) ||
        /(?:^|\n)\s*(?:import|export)\s+/m.test(file.content);
      if (usesModules) {
        const projectJsFiles: Array<{ path: string; content: string; kind: "file" }> = [];
        for (const f of files) {
          if (f.projectId !== projectId || f.kind !== "file" || !/\.(?:m?js|cjs|m?ts|cts)$/i.test(f.path)) continue;
          const entry = f.loaded === true || f.dirty ? f : await onLoadFile(projectId, f.path);
          if (request.current !== token) return;
          if (entry && (entry.loaded === true || entry.dirty)) {
            projectJsFiles.push({ path: entry.path, content: entry.content, kind: "file" });
          }
          if (projectJsFiles.length >= 64) break;
        }
        const bundled = buildMultiFileRunnerDocument(id, file.path, projectJsFiles);
        if (!bundled.ok) {
          throw new Error(bundled.error);
        }
        if (bundled.warnings.length > 0) {
          setOutput(bundled.warnings.map((w) => ({ kind: "warn" as const, text: w })));
        }
        srcDoc = bundled.srcDoc;
      } else {
        srcDoc = buildRunnerDocument(id, file.content);
      }
      runId.current = id;
      setRunner({ id, srcDoc });
      setRunStatus("Running…");
      timer.current = setTimeout(() => {
        if (runId.current === id) {
          setOutput(prev => [...prev.slice(0, PREVIEW_LIMITS.outputLines), { kind: "failed", text: "The isolated runner did not finish in time." }]);
          stopRun("Timed out");
        }
      }, PREVIEW_LIMITS.runMs + 2_000);
    } catch (error) {
      if (request.current !== token) return;
      setOutput([{ kind: "failed", text: message(error) }]);
      stopRun("Failed");
    }
  }

  return (
    <section className="ed-preview-panel" aria-label="Local preview and execution">
      <div className="ed-preview-controls">
        <div className="ed-preview-modes" aria-label="Preview mode">
          <button type="button" className={"ed-chip-btn " + (mode === "preview" ? "is-active" : "")} aria-pressed={mode === "preview"} onClick={() => { if (mode !== "preview") { stopRun("Stopped"); setMode("preview"); } }}>HTML preview</button>
          <button type="button" className={"ed-chip-btn " + (mode === "run" ? "is-active" : "")} aria-pressed={mode === "run"} onClick={() => setMode("run")}><Code2 size={14} aria-hidden="true" /> Run JS</button>
        </div>
        <div className="ed-preview-file-row">
          <select className="ed-preview-file" aria-label={mode === "preview" ? "HTML entry file" : "JavaScript entry file"}
            value={mode === "preview" ? htmlPath : jsPath}
            onChange={e => { if (mode === "preview") { setSelectedHtml(e.target.value); setPreview(null); setPreviewError(""); } else { stopRun("Ready"); setSelectedJs(e.target.value); setOutput([]); } }}
            disabled={loadingFiles || (mode === "run" && busy)}>
            {!(mode === "preview" ? htmlPath : jsPath) && <option value="">No supported files</option>}
            {(mode === "preview" ? htmlFiles : jsFiles).map(file => <option key={file.path} value={file.path}>{file.path}</option>)}
          </select>
          {mode === "preview" ?
            <button type="button" className="ed-chip-btn" disabled={!htmlPath || loadingFiles} onClick={() => setRefresh(v => v + 1)}><RefreshCw size={13} aria-hidden="true" /> Refresh</button> :
            busy ? <button type="button" className="ed-chip-btn" onClick={() => stopRun("Stopped")}><Square size={13} aria-hidden="true" /> Stop</button> :
              <button type="button" className="ed-chip-btn is-accent" disabled={!jsPath || loadingFiles} onClick={() => void runSelected()}><Play size={13} aria-hidden="true" /> Run</button>}
        </div>
        <p className="ed-preview-note">{mode === "preview" ? "Isolated HTML/CSS preview. Auto-updates from project edits. Scripts, forms and external resources are blocked." : "Isolated local JavaScript/TypeScript (multi-file relative ES modules), without DOM, network, Node or external package imports. Stops after 5 seconds."}</p>
      </div>
      {mode === "preview" ? <>
        {previewError ? <p className="ed-preview-message" role="alert">{previewError}</p> : !htmlPath ? <p className="ed-preview-message">Create an HTML file to preview your project.</p> :
          <div className="ed-preview-canvas">
            {preview && <iframe title="Project HTML preview" sandbox="" referrerPolicy="no-referrer" srcDoc={preview.srcDoc} />}
            {(previewLoading || !preview) && <div className="ed-preview-loading" role="status">Preparing preview…</div>}
          </div>}
        {!previewError && preview?.warnings.length ? <ul className="ed-preview-warnings">{preview.warnings.map(w => <li key={w}>{w}</li>)}</ul> : null}
      </> : <>
        <div className="ed-run-status"><span role="status">{runStatus}</span><button type="button" className="ed-chip-btn" disabled={!output.length} title="Copy console output" onClick={async () => {
          try { await navigator.clipboard.writeText(output.map(line => "[" + line.kind + "] " + line.text).join("\n")); setCopyStatus("Copied"); } catch { setCopyStatus("Select and copy the output manually."); }
        }}><Copy size={13} aria-hidden="true" /> {copyStatus === "Copied" ? "Copied" : "Copy"}</button></div>
        {copyStatus && copyStatus !== "Copied" && <p className="ed-preview-note" role="status">{copyStatus}</p>}
        <div className="ed-run-output" role="log" aria-label="JavaScript console output">
          {!output.length && <p className="muted">{busy ? "Waiting for output…" : "Run a .js file to see real console output."}</p>}
          {output.map((line, index) => <pre key={index} className={"ed-run-line is-" + line.kind}><span>{line.kind}</span>{" "}{line.text}</pre>)}
        </div>
        {runner && <iframe key={runner.id} ref={frame} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={runner.srcDoc} title="Isolated JavaScript runner" className="ed-run-sandbox" tabIndex={-1} aria-hidden="true" />}
      </>}
    </section>
  );
}
