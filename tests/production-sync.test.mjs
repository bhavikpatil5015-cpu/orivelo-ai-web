import test from "node:test";
import assert from "node:assert/strict";
import { openAgentProject, pendingFiles, requestedFiles } from "../src/lib/engine/execution-core.ts";

test("recover ambiguous cloud commit without repeating the file mutation", async () => {
  const original = globalThis.fetch;
  const local = new Map();
  let snapshot = { revision: 0, files: {} };
  let posts = 0;
  globalThis.fetch = async (_, init) => {
    if (init.method === "GET") return Response.json(snapshot);
    const data = JSON.parse(init.body);
    if (++posts === 1) {
      snapshot = { revision: 1, files: { "index.html": { content: "<h1>Store</h1>" } } };
      throw new TypeError("connection lost after commit");
    }
    assert.equal(data.revision, 1);
    assert.deepEqual(data.changes, {});
    return Response.json({ revision: 1, checkpointSaved: true });
  };
  try {
    const cloud = await openAgentProject("user", "project", "session", "Store", new AbortController().signal, local, () => true);
    local.set("index.html", "<h1>Store</h1>");
    await cloud.save("static", [], true);
    assert.equal(posts, 2);
  } finally { globalThis.fetch = original; }
});

test("do not retry a mutation over another session's concurrent edit", async () => {
  const original = globalThis.fetch;
  const local = new Map([["index.html", "original"]]);
  let snapshot = { revision: 1, files: { "index.html": { content: "original" } } };
  let posts = 0;
  globalThis.fetch = async (_, init) => {
    if (init.method === "GET") return Response.json(snapshot);
    posts++;
    snapshot = { revision: 2, files: { "index.html": { content: "other session edit" } } };
    return new Response(null, { status: 409 });
  };
  try {
    const cloud = await openAgentProject("user", "project", "session", "Store", new AbortController().signal, local, () => true);
    local.set("index.html", "local edit");
    await assert.rejects(cloud.save("static", [], true), /Conflicting cloud edit/);
    assert.equal(posts, 1);
    assert.equal(local.get("index.html"), "local edit");
  } finally { globalThis.fetch = original; }
});

test("extensionless local imports use a compilable file target", () => {
  assert.deepEqual(requestedFiles("Create main.ts, app.jsx and package.json"), ["main.ts", "app.jsx", "package.json"]);
  const files = new Map([["main.ts", 'import { value } from "./math"']]);
  assert.deepEqual(pendingFiles(files, []), ["math.ts"]);
  files.set("math.ts", "export const value = 1");
  assert.deepEqual(pendingFiles(files, []), []);
});
