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