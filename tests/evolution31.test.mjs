import test from "node:test";
import assert from "node:assert/strict";
import { ForgeKernel, lockedNpmArtifacts, builtPreviewFiles } from "../src/lib/engine/forge-kernel.ts";
import { buildLivePreview } from "../src/lib/preview.ts";

test("kernel preserves files when guest reconciliation expects a complete snapshot", async () => {
  const files = new Map([["index.html", "<h1>One</h1>"], ["app.js", "let a=1"]]);
  let guest = [];
  const kernel = new ForgeKernel({
    runtime: { getSnapshot:()=>({state:"ready"}), syncFilesToGuest:async entries=>{ guest=entries; return {ok:true,synced:entries.map(e=>e.path)}; } },
    files, signal:new AbortController().signal, initialGuest:true,
    safePath: p=>!p.includes(".."), unsaved:()=>false, writeLocal:()=>{throw Error("Unexpected local write");}, onPromoted:()=>{},
  });
  assert.equal((await kernel.write("styles.css","h1{}")).ok,true);
  assert.deepEqual(guest.map(x=>x.path),["index.html","app.js","styles.css"]);
  assert.equal((await kernel.write("../outside","x")).ok,false);
});
test("offline package bridge accepts only pinned npm registry artifacts", () => {
  const lock = (resolved)=>JSON.stringify({lockfileVersion:3,packages:{"":{},"node_modules/demo":{resolved,integrity:"sha512-YQ=="}}});
  assert.deepEqual(lockedNpmArtifacts(lock("https://registry.npmjs.org/demo/-/demo-1.0.0.tgz")),["https://registry.npmjs.org/demo/-/demo-1.0.0.tgz"]);
  assert.throws(()=>lockedNpmArtifacts(lock("https://127.0.0.1/demo/-/demo.tgz")));
});
test("compiled output is isolated from source and local TS modules compile", () => {
  assert.deepEqual(builtPreviewFiles([{path:"src/main.js",content:"source"},{path:"dist/index.html",content:"<h1>Build</h1>"}]),[{path:"index.html",content:"<h1>Build</h1>"}]);
  const files=[{path:"index.html",content:'<script type="module" src="main.ts"></script>'},{path:"main.ts",content:'import {n} from "./math"; document.body.textContent=String(n)'},{path:"math.ts",content:"export const n: number=42"}].map(f=>({...f,updatedAt:0}));
  const preview=buildLivePreview(files);
  assert.deepEqual(preview.missing,[]);
  assert.match(preview.html,/factories\["math.ts"\]/);
  assert.throws(()=>buildLivePreview(files.map(f=>f.path==="main.ts"?{...f,content:'import React from "react"; console.log(React)'}:f)),/bundled dependency/);
});
