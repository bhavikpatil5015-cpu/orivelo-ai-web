import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
const persist=await mkdtemp(join(tmpdir(),"orivelo-pi-"));
const create=()=>new Miniflare({host:"127.0.0.1",port:0,cf:false,enableDevRegistry:false,resourcePersistencePath:persist,telemetry:{enabled:false},workers:[{config:{
 name:"orivelo-pi-offline-benchmark",compatibilityDate:"2026-12-16",compatibilityFlags:["nodejs_compat","global_fetch_strictly_public"],
 manifest:{mainModule:"worker.js",modules:{"worker.js":{type:"esm",contents:readFileSync("dist/worker.js","utf8")}}},
 env:{BENCHMARK:{type:"durable-object",worker:"orivelo-pi-offline-benchmark",exportName:"BenchmarkAgent"}},
 exports:{BenchmarkAgent:{type:"durable-object",storage:"sqlite"}}
}}]});
test("real workerd Pi harness: tool loop, duplicate submit, atomic replay, persisted session and isolation", {timeout:90000},async()=>{
  let mf=await create();const start=performance.now();
  const req=async(path,body)=>{
    const r=await mf.dispatchFetch("http://localhost"+path,body?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{});
    const s=await r.text();assert.equal(r.status,200,s);return JSON.parse(s);
  };
  try{
    const model=await req("/a/model");
    console.log("MODEL",model);
    assert.equal(model.id,"@cf/qwen/qwen3.8-27b");
    const before=await req("/a/snapshot");assert.equal(before.file.revision,1);assert.ok(before.tests.failed>0);
    const first=await req("/a/submit",{id:"repair-1",prompt:"repair"});
    const duplicate=await req("/a/submit",{id:"repair-1",prompt:"repair"});
    console.log("SUBMISSION",first,duplicate);
    assert.equal(first.accepted,true);assert.equal(duplicate.accepted,false);
    const result=await req("/a/wait",{id:"repair-1"});
    console.log("RESULT",result);
    assert.equal(result.status,"done");
    const after=await req("/a/snapshot");assert.equal(after.file.revision,2);assert.equal(after.receipts,1);assert.equal(after.tests.passed,3);assert.equal(after.tests.failed,0);
    assert.equal(after.file.content,"export const sum = (a,b) => a+b;");
    const mod=await import("data:text/javascript,"+encodeURIComponent(after.file.content));
    assert.equal(mod.sum(2,3),5);assert.equal(mod.sum(-1,1),0);assert.equal(mod.sum(0,7),7);
    const other=await req("/b/snapshot");assert.equal(other.file.revision,1);assert.equal(other.receipts,0);
    console.log("TOOL_LOOP_MS",Math.round(performance.now()-start),JSON.stringify(after));
    await mf.dispose(); mf=await create();
    const resumed=await req("/a/wait",{id:"repair-1"});assert.equal(resumed.status,"done");
    const persisted=await req("/a/snapshot");assert.deepEqual(persisted,after);
    const again=await req("/a/submit",{id:"repair-1",prompt:"repair"});assert.equal(again.accepted,false);
    console.log("PERSISTED_RESTART_MS",Math.round(performance.now()-start));
    await req("/c/submit",{id:"budget-1",prompt:"budget"});
    const budget=await req("/c/wait",{id:"budget-1"});console.log("BUDGET",budget);
    assert.equal(budget.status,"unanswered");assert.equal(budget.reason,"turn_limit");
    const interruptedAt=performance.now();
    await req("/d/submit",{id:"interrupt-1",prompt:"repair"});
    await mf.dispose();mf=await create();
    const interrupted=await req("/d/wait",{id:"interrupt-1"});
    console.log("INTERRUPTED",interrupted,"RECOVERY_MS",Math.round(performance.now()-interruptedAt));
    assert.equal(interrupted.status,"done");
    const restored=await req("/d/snapshot");assert.equal(restored.file.revision,2);assert.equal(restored.receipts,1);assert.equal(restored.tests.failed,0);
  }finally{await mf.dispose();await rm(persist,{recursive:true,force:true});}
});
