import test from "node:test";
import assert from "node:assert/strict";
import { orchestrate } from "../src/server/agent.ts";
import { complete, context } from "../src/server/intelligence.ts";
import { setWorkersAiBindingForTests } from "../src/server/workers-ai.ts";

test("orchestrate connects internal-router for selective role & skill activation", () => {
  const simple = orchestrate(
    {
      request: "00000000-0000-4000-8000-000000000001",
      kind: "assistant",
      prompt: "Hello there",
      files: [],
      steps: [],
      approved: false,
      structured: false,
    },
    [],
  );
  assert.equal(simple.internalPlan.kind, "simple");
  assert.equal(simple.internalPlan.capabilities.length, 0);

  const bug = orchestrate(
    {
      request: "00000000-0000-4000-8000-000000000002",
      kind: "agent",
      prompt: "Fix the failing login error in src/app/auth/page.tsx",
      files: [],
      steps: [],
      approved: false,
      structured: false,
    },
    [],
  );
  assert.equal(bug.internalPlan.kind, "bug_fix");
  assert.ok(bug.internalPlan.roles.includes("Debugger"));
  assert.ok(bug.internalPlan.skills.some((s) => s.id === "debugging"));
});

test("context compacts older turns via conversation-budget summarizer", () => {
  const turns = Array.from({ length: 22 }, (_, i) => ({
    role: i % 2 === 0 ? "user" : "assistant",
    content: `Turn ${i}: Keep migration src/server/api/check.ts error check strict.`,
  }));
  const packed = context(turns, 1800, "migration");
  assert.ok(packed.length >= 1);
  assert.ok(packed[0].content.includes("Earlier context"));
});

test("complete accumulates streaming tool_calls through Qwen binding", async (t) => {
  let attempts = 0;
  t.after(() => setWorkersAiBindingForTests(undefined));
  setWorkersAiBindingForTests({ run: async (model) => {
    assert.equal(model, "@cf/qwen/qwen3.8-27b");
    attempts++;
    const sse = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_","arguments":"{\\"path\\":\\""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"file","arguments":"index.html\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    return new Response(sse).body;
  }});

  const res = await complete(
    [{ role: "user", content: "Read index.html" }],
    new AbortController().signal,
    () => {},
    false,
    undefined,
    undefined,
    {
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object", properties: { path: { type: "string" } } },
          },
        },
      ],
    },
  );
  assert.equal(attempts, 1);
  assert.equal(res.toolCalls.length, 1);
  assert.equal(res.toolCalls[0].id, "call_1");
  assert.equal(res.toolCalls[0].function.name, "read_file");
  assert.equal(res.toolCalls[0].function.arguments, '{"path":"index.html"}');
});

test("complete reports Qwen rate limit without calling another provider", async (t) => {
  let attempts = 0;
  t.after(() => setWorkersAiBindingForTests(undefined));
  setWorkersAiBindingForTests({ run: async () => {
    attempts++;
    throw new Error("429 rate limited");
  }});
  await assert.rejects(complete([{ role: "user", content: "Hello" }], new AbortController().signal, () => {}), /rate limited/i);
  assert.equal(attempts, 1);
});
