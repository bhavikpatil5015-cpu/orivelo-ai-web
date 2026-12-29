import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { assertPreviewFile, resolvePreviewPath, previewFileOptions, buildRunnerDocument, readRunnerMessage, RUNNER_WORKER_SOURCE, PREVIEW_LIMITS } from "../src/lib/editor/preview.ts";
import { prepareMultiFileProposal, validatePreparedChanges } from "../src/lib/editor/patch-engine.ts";

const file = (path, content = "", extra = {}) => ({ id: path, projectId: "project", path, kind: "file", language: "plaintext", content, revision: 1, byteSize: Buffer.byteLength(content), contentHash: "", updatedAt: "", loaded: true, ...extra });
test("Phase 7.4: preview paths stay within the project and only loaded, scoped files are accepted", () => {
  assert.equal(resolvePreviewPath("pages/main.html", "../styles.css"), "styles.css");
  for (const path of ["../../styles.css","https://example.com/a.css","//example.com/a.css","/root.css","%2e%2e/a.css","a.css?secret=x","a\\b.css"]) assert.equal(resolvePreviewPath("pages/main.html", path), null);
  const files = [file("index.html"), file("app.js"), file("other.html","",{projectId:"other"}),file("folder.html","",{kind:"folder"})];
  assert.deepEqual(previewFileOptions("project", files, "html").map(f=>f.path), ["index.html"]);
  assert.throws(() => assertPreviewFile(file("index.html","",{loaded:false}),"project","index.html"));
  assert.throws(() => assertPreviewFile(files[2],"project","other.html"));
  assert.throws(() => assertPreviewFile(file("index.html","x".repeat(PREVIEW_LIMITS.sourceBytes+1)),"project","index.html"));
});
test("Phase 7.4: runner document escapes source and validates message identity and limits", () => {
  const id = "deafbeef-0000-4000-8000-000000000001";
  const html = buildRunnerDocument(id, 'console.log("</script><script>injected</script>")');
  assert.equal((html.match(/<script/g)??[]).length, 1);
  assert.equal((html.match(/<\/script>/g)??[]).length, 1);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /worker-src blob:/);
  assert.equal(readRunnerMessage({type:"orivelo-local-run",runId:"wrong",kind:"done",text:"fake"},id),null);
  assert.equal(readRunnerMessage({type:"orivelo-local-run",runId:id,kind:"other",text:"fake"},id),null);
  assert.equal(readRunnerMessage({type:"orivelo-local-run",runId:id,kind:"log",text:"x".repeat(3000)},id).text.length,1000);
});
test("Phase 7.4: execute the worker program with synthetic import and verify real outputs, errors and cap", () => {
  const run = source => {
    const out = [];
    const context = vm.createContext({ console: {}, fetch: () => {}, Worker: () => {}, indexedDB: {}, postMessage: () => {} });
    vm.runInContext("self = globalThis;",context);
    context.importScripts = () => vm.runInContext(source,context,{timeout:500});
    vm.runInContext(RUNNER_WORKER_SOURCE, context);
    context.onmessage({ports:[{postMessage:v=>out.push({kind:v.kind,text:v.text})}],data:{url:"synthetic"}});
    return out;
  };
  assert.deepEqual(run('console.log(6*7, typeof fetch, typeof Worker, typeof indexedDB)'),[
    {kind:"log",text:"42 undefined undefined undefined"},{kind:"done",text:"Synchronous script finished."}
  ]);
  assert.deepEqual(run('throw new Error("actual error")'), [{kind:"failed",text:"actual error"}]);
  const lines = run('for(let i=0;i<200;i++) console.log("x".repeat(2000))');
  assert.equal(lines.length, 101);
  assert.equal(lines[0].text.length, 1000);
});
test("Phase 7.3 regression: re-review after revision/content/dirty drift and reject folder or unloaded proposals", () => {
  const files = [file("src/a.js","before"),file("src/b.js","b"),file("folder","",{kind:"folder"}),file("unloaded.js","",{loaded:false})];
  const prepare = changes => prepareMultiFileProposal({proposalId:"p",projectId:"project",projectRevision:1,summary:"edit",changes,files});
  const p=prepare([{path:"src/a.js",operation:"modify",proposedContent:"after"}]);
  assert.equal(validatePreparedChanges("project",p.prepared,files),null);
  for (const newer of [{revision:2},{content:"other"},{dirty:true}])
    assert.match(validatePreparedChanges("project",p.prepared,[{...files[0],...newer},...files.slice(1)]),/changed since review/);
  assert.equal(prepare([{path:"folder",operation:"delete"},{path:"unloaded.js",operation:"delete"},{path:"SRC/A.js",operation:"create"}]).prepared.length,0);
  const conflicting=prepare([{path:"src/a.js",operation:"rename",targetPath:"new.js"},{path:"new.js",operation:"create",proposedContent:"x"}]);
  assert.match(validatePreparedChanges("project",conflicting.prepared,files),/Overlapping/);
});
