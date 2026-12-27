import test from "node:test";
import assert from "node:assert/strict";
import {
  LINUX_TOOL_NAMES,
  LINUX_ACTION_INSTRUCTIONS,
  normalizeSafeRelPath,
  parseLinuxStructuredActions,
} from "../src/lib/linux-actions.ts";
import { runLinuxChatAgent } from "../src/lib/linux-chat-agent.ts";

test("linux-actions parses valid <orivelo_action> blocks and blocks unsafe paths", () => {
  assert.equal(LINUX_TOOL_NAMES.includes("write_file"), true);
  assert.equal(LINUX_TOOL_NAMES.includes("exec"), true);
  assert.equal(normalizeSafeRelPath("index.html"), "index.html");
  assert.equal(normalizeSafeRelPath("../etc/passwd"), null);
  assert.equal(normalizeSafeRelPath(".env.local"), null);
  assert.doesNotMatch(LINUX_ACTION_INSTRUCTIONS, /daytona/i);

  const parsed = parseLinuxStructuredActions(`
Creating app.
<orivelo_action>{"tool":"write_file","input":{"path":"index.html","content":"<h1>Hi</h1>"}}</orivelo_action>
<orivelo_action>{"tool":"write_file","input":{"path":".env","content":"SECRET=1"}}</orivelo_action>
<orivelo_action>{"tool":"exec","input":{"cmd":"ls -la /workspace"}}</orivelo_action>
`);
  assert.equal(parsed.actions.length, 2);
  assert.equal(parsed.actions[0].tool, "write_file");
  assert.equal(parsed.actions[1].tool, "exec");
  assert.equal(parsed.actions[1].input.command, "ls -la /workspace");
  assert.equal(parsed.errors.length, 1);
  assert.match(parsed.errors[0], /Unsafe or invalid workspace path/);
});

test("runLinuxChatAgent drives file write, patch, exec, and preview against Orivelo Linux runtime", async () => {
  const files = new Map();
  const execCalls = [];
  const fakeRuntime = {
    getSnapshot: () => ({
      state: "ready",
      storageBackend: "opfs",
      metrics: { allocatedMemoryMb: 64 },
      error: null,
    }),
    start: async () => ({ ok: true }),
    syncFilesToGuest: async (entries) => {
      const synced = [];
      for (const e of entries) {
        files.set(e.path, e.content);
        synced.push(e.path);
      }
      return { ok: true, synced, skipped: [] };
    },
    readFileFromGuest: async (p) =>
      files.has(p) ? { ok: true, content: files.get(p) } : { ok: false, error: "not found" },
    exec: async (cmd) => {
      execCalls.push(cmd);
      return {
        ok: true,
        exitCode: 0,
        stdout: "index.html\n",
        stderr: "",
        durationMs: 12,
        cwd: "/workspace",
        interrupted: false,
        timedOut: false,
        truncated: false,
      };
    },
  };

  let turn = 0;
  const fakeFetch = async (url, init) => {
    assert.equal(url, "/api/runtime");
    const body = JSON.parse(init.body);
    assert.equal(body.runtimeTarget, "linux");
    turn++;
    if (turn === 1) {
      return new Response(
        JSON.stringify({
          ok: true,
          modelUsed: "test-model",
          text: "Writing index.html",
          toolCalls: [
            {
              id: "c1",
              type: "function",
              function: {
                name: "write_file",
                arguments: JSON.stringify({ path: "index.html", content: "<h1>Hello</h1>" }),
              },
            },
            {
              id: "c2",
              type: "function",
              function: {
                name: "patch_file",
                arguments: JSON.stringify({ path: "index.html", before: "Hello", after: "Orivelo" }),
              },
            },
            {
              id: "c3",
              type: "function",
              function: {
                name: "exec",
                arguments: JSON.stringify({ command: "ls /workspace" }),
              },
            },
            {
              id: "c4",
              type: "function",
              function: {
                name: "preview_url",
                arguments: JSON.stringify({ port: 3000 }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ ok: true, modelUsed: "test-model", text: "Done.", toolCalls: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  };

  const progressStages = [];
  const res = await runLinuxChatAgent({
    userId: "u1",
    conversationId: "conv1",
    sessionId: "00000000-0000-4000-8000-000000000001",
    prompt: "Build a hello page",
    signal: new AbortController().signal,
    onProgress: (p) => progressStages.push(p.stage),
    fetchImpl: fakeFetch,
    runtimeOverride: fakeRuntime,
  });

  assert.equal(files.get("index.html"), "<h1>Orivelo</h1>");
  assert.deepEqual(execCalls, ["ls /workspace"]);
  assert.equal(res.commandsExecuted, 1);
  assert.equal(res.previewUrl, null);
  assert.ok(res.artifacts.some((a) => a.kind === "files"));
  assert.ok(res.artifacts.some((a) => a.kind === "preview" && a.status === "ready"));
  assert.ok(res.artifacts.some((a) => a.kind === "terminal"));
  assert.ok(progressStages.includes("Orivelo Linux ready"));
});

test("cold static website compiles its preview without Linux boot or guest calls", async () => {
  let turns = 0;
  const never = async () => { throw new Error("Unexpected Linux operation"); };
  const runtime = {
    getSnapshot: () => ({ state: "uninitialized", storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: never, exec: never, syncFilesToGuest: never, readFileFromGuest: never,
  };
  const action = (name, input) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(input) } });
  const fetchImpl = async () => {
    turns++;
    return new Response(JSON.stringify({ ok: true, text: turns === 1 ? "" : "Preview prepared.", toolCalls: turns === 1 ? [
      action("write_file", { path: "index.html", content: "<h1>Hello</h1>" }),
      action("preview_url", { port: 3000 }),
    ] : [] }), { status: 200 });
  };
  const result = await runLinuxChatAgent({
    userId: "static-test", conversationId: "static-test", sessionId: "00000000-0000-4000-8000-000000000002",
    prompt: "Build a static HTML website", signal: new AbortController().signal,
    onProgress: () => {}, fetchImpl, runtimeOverride: runtime,
  });
  assert.equal(result.commandsExecuted, 0);
  assert.ok(result.artifacts.some((a) => a.kind === "preview" && a.status === "ready"));
  assert.match(result.text, /without starting Linux/);
});

test("cold lightweight workspace promotes only when a genuine command is requested", async () => {
  let state = "uninitialized", boots = 0, turns = 0;
  const guestFiles = new Map();
  const runtime = {
    getSnapshot: () => ({ state, storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: async () => { boots++; state = "ready"; return { ok: true }; },
    syncFilesToGuest: async (entries) => {
      entries.forEach(({ path, content }) => guestFiles.set(path, content));
      return { ok: true, synced: entries.map(({ path }) => path), skipped: [] };
    },
    exec: async () => ({ ok: true, exitCode: 0, stdout: "index.html", stderr: "", durationMs: 1 }),
  };
  const action = (name, input) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(input) } });
  const result = await runLinuxChatAgent({
    userId: "promote-test", conversationId: "promote", sessionId: "00000000-0000-4000-8000-000000000003",
    prompt: "Build a static HTML website", signal: new AbortController().signal, runtimeOverride: runtime,
    onProgress: () => {}, fetchImpl: async () => {
      turns++;
      if (turns === 1) assert.equal(boots, 0);
      return new Response(JSON.stringify({ ok: true, text: "Done.", toolCalls: turns === 1 ? [
        action("write_file", { path: "index.html", content: "<h1>Promote</h1>" }),
        action("exec", { command: "ls /workspace" }),
        action("preview_url", { port: 3000 }),
      ] : [] }));
    },
  });
  assert.equal(boots, 1);
  assert.equal(guestFiles.get("index.html"), "<h1>Promote</h1>");
  assert.equal(result.commandsExecuted, 1);
});

test("repeated identical build failure stops early via self-heal loop guard", async () => {
  let turns = 0;
  const runtime = {
    getSnapshot: () => ({ state: "ready", storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: async () => ({ ok: true }),
    syncFilesToGuest: async () => ({ ok: true, synced: ["index.html"], skipped: [] }),
    exec: async () => ({ ok: true, exitCode: 1, stdout: "", stderr: "SyntaxError: Unexpected token }", durationMs: 2 }),
  };
  const action = (name, input) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(input) } });
  await assert.rejects(
    runLinuxChatAgent({
      userId: "loop-test",
      conversationId: "loop-conv",
      sessionId: "00000000-0000-4000-8000-000000000004",
      prompt: "Build and run npm run build",
      signal: new AbortController().signal,
      runtimeOverride: runtime,
      maxErrorRetries: 4,
      onProgress: () => {},
      fetchImpl: async () => {
        turns++;
        return new Response(JSON.stringify({
          ok: true,
          text: "",
          toolCalls: [
            action("write_file", { path: "index.html", content: "<h1>Broken</h1>" }),
            action("exec", { command: "npm run build" }),
          ],
        }));
      },
    }),
    /Repeated syntax failure detected/i,
  );
  assert.equal(turns, 2);
});

test("delete_file uses safe single-quote escaping and respects unsaved IDE edits", async () => {
  const { getSharedSandboxFilesystem } = await import("../src/lib/sandbox/filesystem.ts");
  const executed = [];
  const runtime = {
    getSnapshot: () => ({ state: "ready", storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: async () => ({ ok: true }),
    syncFilesToGuest: async () => ({ ok: true, synced: ["a.js"], skipped: [] }),
    exec: async (cmd) => {
      executed.push(cmd);
      return { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    },
  };
  const projectId = "proj_delconv";
  getSharedSandboxFilesystem("del-test").setUnsavedPaths(projectId, ["locked.js"]);
  let turns = 0;
  const action = (name, input) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(input) } });
  await runLinuxChatAgent({
    userId: "del-test",
    conversationId: "delconv",
    sessionId: "00000000-0000-4000-8000-000000000005",
    projectId,
    prompt: "Remove files",
    signal: new AbortController().signal,
    runtimeOverride: runtime,
    onApprovalRequired: async () => true,
    onProgress: () => {},
    fetchImpl: async () => {
      turns++;
      return new Response(JSON.stringify({
        ok: true,
        text: "Done.",
        toolCalls: turns === 1 ? [
          action("delete_file", { path: "locked.js" }),
          action("delete_file", { path: "a$b.js" }),
          action("exec", { command: "ls /workspace" }),
        ] : [],
      }));
    },
  });
  assert.equal(executed.length, 2);
  assert.equal(executed[0], "rm -f -- '/workspace/a$b.js'");
  assert.equal(executed[1], "ls /workspace");
});

test("missing static preview asset is not marked ready after loop exit", async () => {
  let turns = 0;
  const runtime = {
    getSnapshot: () => ({ state: "uninitialized", storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: async () => { throw new Error("Unexpected Linux boot"); },
    exec: async () => { throw new Error("Unexpected Linux exec"); },
    syncFilesToGuest: async () => { throw new Error("Unexpected Linux sync"); },
    readFileFromGuest: async () => { throw new Error("Unexpected Linux read"); },
  };
  const action = (name, input) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(input) } });
  await assert.rejects(
    runLinuxChatAgent({
      userId: "missing-asset-test",
      conversationId: "missing-asset",
      sessionId: "00000000-0000-4000-8000-000000000006",
      prompt: "Build a static HTML website",
      signal: new AbortController().signal,
      runtimeOverride: runtime,
      onProgress: () => {},
      fetchImpl: async () => {
        turns++;
        return new Response(JSON.stringify({
          ok: true,
          text: "Attempted preview.",
          toolCalls: turns === 1 ? [
            action("write_file", { path: "index.html", content: '<!doctype html><script src="missing.js"></script>' }),
            action("preview_url", { port: 3000 }),
          ] : [],
        }));
      },
    }),
    /Static preview validation failed: Missing preview assets/i,
  );
});

test("sequential static files get verified without a model preview action or Linux", async () => {
  let turns = 0;
  const never = async () => { throw new Error("Unexpected Linux operation"); };
  const runtime = {
    getSnapshot: () => ({ state: "uninitialized", storageBackend: "opfs", metrics: { allocatedMemoryMb: 64 } }),
    start: never, exec: never, syncFilesToGuest: never, readFileFromGuest: never,
  };
  const files = [
    { path: "index.html", content: '<link rel="stylesheet" href="styles.css"><h1>Counter</h1><button id="increment">0</button><script src="app.js"></script>' },
    { path: "styles.css", content: "button { color: black; }" },
    { path: "app.js", content: 'document.getElementById("increment").onclick = (e) => { e.target.textContent = "1"; };' },
  ];
  const result = await runLinuxChatAgent({
    userId: "auto-preview-test", conversationId: "auto-preview", sessionId: "00000000-0000-4000-8000-000000000007",
    prompt: "Build a static counter website using exactly three files index.html, styles.css, app.js. No dependencies or Linux.", signal: new AbortController().signal,
    onProgress: () => {}, runtimeOverride: runtime, fetchImpl: async (_url, init) => {
      if (turns === 1) assert.match(init.body, /Required local preview assets are missing:.*styles.css.*app.js/);
      const file = files[turns++];
      return new Response(JSON.stringify({ ok: true, text: file ? "" : "Complete.", toolCalls: file ? [
        { id: file.path, type: "function", function: { name: "write_file", arguments: JSON.stringify(file) } },
      ] : [] }));
    },
  });
  assert.equal(turns, 4);
  assert.equal(result.commandsExecuted, 0);
  assert.equal(result.changedFiles.length, 3);
  assert.ok(result.artifacts.some((a) => a.kind === "preview" && a.status === "ready"));
  assert.match(result.text, /without starting Linux/);
});
