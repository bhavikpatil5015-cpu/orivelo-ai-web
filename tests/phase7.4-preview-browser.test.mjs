import assert from "node:assert/strict";
import test from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { buildRunnerDocument } from "../src/lib/editor/preview.ts";

const chrome = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
  .find(name => spawnSync(name, ["--version"], { timeout: 3000, stdio: "ignore" }).status === 0);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(fn, ms = 15000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try { const result = await fn(); if (result) return result; } catch {}
    await delay(100);
  }
  throw Error("Timed out waiting for browser evidence.");
}

test("Phase 7.4 real Chromium: inert HTML, linked CSS, isolated JS output, error and timeout", { skip: !chrome, timeout: 45000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orivelo-preview-"));
  let proc, socket;
  try {
    const paths = await readFile(resolve("src/lib/editor/paths.ts"),"utf8");
    const preview = await readFile(resolve("src/lib/editor/preview.ts"),"utf8");
    const code = stripTypeScriptTypes(paths + "\n" + preview
      .replace('import { validateEditorPath, utf8ByteLength } from "./paths.ts";',""), { mode:"strip" })
      .replace(/^export /gm,"");
    await writeFile(join(dir,"harness.mjs"),code + `
      const make = (path,content) => ({projectId:"p",path,kind:"file",content,loaded:true});
      const files = {"index.html": make("index.html", '<h1 id="target">Preview QA</h1><link rel="stylesheet" href="style.css"><script>parent.postMessage("UNSAFE","*")<\/script><img src="https://invalid.example/secret"><iframe src="https://invalid.example/"></iframe><a href="https://invalid.example">Blocked</a>'), "style.css": make("style.css", "#target{color:rgb(12,34,56)}")};
      window.previewResult = await buildStaticPreview("p","index.html",async path=>files[path]??null,document);
    `);
    // A tiny loopback server gives the harness a normal origin. No external requests.
    const { createServer } = await import("node:http");
    const server = createServer(async (req,res) => {
      if(req.url === "/harness.mjs") { res.setHeader("content-type","text/javascript"); res.end(await readFile(join(dir,"harness.mjs"))); }
      else { res.setHeader("content-type","text/html"); res.end('<!doctype html><script type="module" src="/harness.mjs"></script><iframe id="preview" sandbox=""></iframe><iframe id="runner" sandbox="allow-scripts"></iframe>'); }
    });
    await new Promise((ok,fail)=>{server.once("error",fail);server.listen(0,"127.0.0.1",ok);});
    try {
      proc=spawn(chrome,["--headless","--no-sandbox","--disable-dev-shm-usage","--disable-background-networking","--no-first-run","--remote-debugging-port=0","--user-data-dir="+dir+"/profile","about:blank"],{stdio:"ignore"});
      const port = await eventually(async()=> (await readFile(join(dir,"profile","DevToolsActivePort"),"utf8")).split("\n")[0]);
      const target=await eventually(async()=> (await (await fetch("http://127.0.0.1:"+port+"/json/list")).json()).find(t=>t.type==="page"));
      socket = new WebSocket(target.webSocketDebuggerUrl);
      await new Promise((ok,fail)=>{socket.addEventListener("open",ok,{once:true});socket.addEventListener("error",fail,{once:true});});
      let count=0;
      const pending=new Map();
      socket.addEventListener("message",ev=>{const msg=JSON.parse(ev.data);if(msg.id&&pending.has(msg.id)){const [ok,fail]=pending.get(msg.id);pending.delete(msg.id);if(msg.error)fail(Error(msg.error.message));else ok(msg.result);}});
      const cdp=(method,params={})=>new Promise((ok,fail)=>{const id=++count;pending.set(id,[ok,fail]);socket.send(JSON.stringify({id,method,params}));});
      const evaluate=async expression=>{const r=await cdp("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.text);return r.result.value;};
      await cdp("Page.enable");
      await cdp("Page.navigate",{url:"http://127.0.0.1:"+server.address().port+"/"});
      const result=await eventually(()=>evaluate("window.previewResult"));
      assert.match(result.srcDoc,/Preview QA/);
      assert.match(result.srcDoc,/#target\{color:rgb\(12,34,56\)\}/);
      assert.doesNotMatch(result.srcDoc, /<script|<iframe|invalid\.example|UNSAFE/);
      await evaluate("document.querySelector('#preview').srcdoc = window.previewResult.srcDoc");
      await evaluate("window.messages=[]; addEventListener('message', e => { if (e.origin==='null' && e.source===document.querySelector('#runner').contentWindow) messages.push(e.data); }); true");
      const run = async source => {
        const id=crypto.randomUUID();
        const html=buildRunnerDocument(id,source);
        await evaluate("messages=[]; document.querySelector('#runner').srcdoc="+JSON.stringify(html));
        const messages=await eventually(()=>evaluate("messages.some(m=>m.kind==='done'||m.kind==='failed') ? messages : null"),10000);
        assert.ok(messages.every(m=>m.runId===id));
        return messages;
      };
      const normal=await run('console.log(6*7, typeof fetch, typeof Worker, typeof indexedDB);');
      assert.deepEqual(normal.map(m=>[m.kind,m.text]),[["log","42 undefined undefined undefined"],["done","Synchronous script finished."]]);
      const failed=await run('throw new Error("QA failure")');
      assert.equal(failed.at(-1).kind,"failed");
      assert.equal(failed.at(-1).text,"QA failure");
      const loop=await run('while(true){}');
      assert.equal(loop.at(-1).kind,"failed");
      assert.match(loop.at(-1).text,/timed out/);
    } finally { server.close(); }
  } finally {
    socket?.close();
    if(proc){const killed=new Promise(ok=>proc.once("exit",ok));proc.kill("SIGKILL");await Promise.race([killed,delay(1500)]);}
    await rm(dir,{recursive:true,force:true}).catch(()=>{});
  }
});
