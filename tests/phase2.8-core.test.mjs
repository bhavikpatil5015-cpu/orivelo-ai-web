import test from "node:test";
import assert from "node:assert/strict";
import { pendingFiles, requestedFiles, openAgentProject } from "../src/lib/engine/execution-core.ts";

test("scheduler targets missing files in order and rechecks local links", () => {
  const plan = requestedFiles("Create index.html, styles.css, app.js");
  const files = new Map([["index.html", '<a href="checkout.html">Pay</a><script src="app.js"></script>']]);
  assert.deepEqual(pendingFiles(files, plan), ["styles.css", "app.js", "checkout.html"]);
  files.set("app.js", "console.log(1)");
  assert.deepEqual(pendingFiles(files, plan), ["styles.css", "checkout.html"]);
});

test("cloud resume uses revision guarded deltas and rejects conflicting edits", async t => {
  const local = new Map();
  const writes = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    if (init.method === "GET") return Response.json({ revision: 7, files: { "index.html": { content: "one" } }, pending: ["app.js"] });
    writes.push(JSON.parse(init.body));
    return Response.json({ revision: 8, checkpointSaved: true });
  });
  const open = () => openAgentProject("owner","project","session","QA",new AbortController().signal,local,()=>true);
  const cloud = await open();
  assert.deepEqual(cloud.pending, ["app.js"]);
  for (const f of cloud.restored) local.set(f.path, f.content);
  local.set("app.js", "two");
  await cloud.save("static", [], false);
  await cloud.save("static", [], true);
  assert.deepEqual(writes.map(w => w.revision), [7,8]);
  assert.deepEqual(writes.map(w => w.changes), [{"app.js":"two"},{}]);
  local.set("index.html","unsaved");
  await assert.rejects(open, /Conflicting/);
});
test("agent recovers empty stop after index and resumes at the missing script", async () => {
  const { runLinuxChatAgent } = await import("../src/lib/linux-chat-agent.ts");
  const requests = [];
  const result = await runLinuxChatAgent({
    userId: "qa", conversationId: "recovery", sessionId: crypto.randomUUID(),
    prompt: "Build a static website with index.html and app.js",
    signal: new AbortController().signal, onProgress: () => {},
    runtimeOverride: { getSnapshot: () => ({ state: "uninitialized", metrics: {} }) },
    fetchImpl: async (_, init) => {
      const req = JSON.parse(init.body);
      requests.push(req);
      if (requests.length === 2) return Response.json({error:"Incomplete response from Workers AI (finish_reason=stop). Retry shortly."}, {status:500});
      const file = requests.length === 1 ? {path:"index.html",content:'<script src="app.js"></script>'}
        : requests.length === 3 ? {path:"app.js",content:"console.log(1)"} : null;
      return Response.json({ok:true,text:file ? "" : "Saved",toolCalls:file ? [
        {id:file.path,type:"function",function:{name:"write_file",arguments:JSON.stringify(file)}}] : []});
    }
  });
  assert.deepEqual(result.changedFiles, ["index.html","app.js"]);
  assert.equal(requests[0].nativeActions, true);
  assert.equal(requests[2].nativeActions, false);
  assert.match(requests[2].messages.at(-1).content,/app\.js/);
});
