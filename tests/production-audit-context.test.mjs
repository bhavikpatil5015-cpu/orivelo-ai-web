import test from "node:test";
import assert from "node:assert/strict";
import { execute, fitAgentContext, job } from "../src/server/agent.ts";
import { Problem } from "../src/server/security.ts";

const bytes = (turns) => new TextEncoder().encode(JSON.stringify(turns)).length;
const content = (docs, omitted) => JSON.stringify({ request: "मराठीत उत्तर द्या", docs, omitted });

test("serialized context budget keeps full prompt, recent history and attached documents", () => {
  const history = [
    { role: "user", content: "अ".repeat(1000) },
    { role: "assistant", content: "旧".repeat(1000) },
    { role: "user", content: "recent question" },
  ];
  const docs = ["code: " + '\\\"'.repeat(80)];
  const actual = fitAgentContext("system", history, docs, content, false, 1400);
  assert.ok(bytes(actual) <= 1400);
  assert.equal(actual[1].content, "recent question");
  assert.deepEqual(JSON.parse(actual.at(-1).content).docs, docs);
  assert.equal(JSON.parse(actual.at(-1).content).request, "मराठीत उत्तर द्या");
});

test("oversize documents omitted explicitly, verified research not silently dropped", () => {
  const docs = ["small", "ગુજરાતી".repeat(1000)];
  const actual = fitAgentContext("system", [], docs, content, false, 400);
  assert.ok(bytes(actual) <= 400);
  assert.deepEqual(JSON.parse(actual.at(-1).content).docs, ["small"]);
  assert.equal(JSON.parse(actual.at(-1).content).omitted, true);
  assert.throws(() => fitAgentContext("system", [], docs, content, true, 400), { code: "context_too_large" });
});

test("an interrupted visible stream is not retried, idle transient failure still is", async () => {
  const input = job.parse({
    request: "00000000-0000-4000-8000-000000000001",
    kind: "assistant", prompt: "Hello", conversation: "conv-1", promptId: "msg-1",
  });
  let runs = 0;
  await assert.rejects(execute(input, [], [], "", new AbortController().signal, async () => {
    runs++;
    throw new Problem(502, "Partial output", { code: "partial_stream_interrupted" });
  }, true), { code: "partial_stream_interrupted" });
  assert.equal(runs, 1);
  runs = 0;
  assert.equal(await execute(input, [], [], "", new AbortController().signal, async () => {
    if (++runs === 1) throw new Problem(503, "Transient failure");
    return "ok";
  }, true), "ok");
  assert.equal(runs, 2);
});

test("custom preference text is passed as data, not system instructions", async () => {
  const input = job.parse({
    request: "00000000-0000-4000-8000-000000000001",
    kind: "assistant", prompt: "Hello", conversation: "conv-1", promptId: "msg-1",
  });
  const preferences = "USER_PREF_TEST_SENTINEL";
  await execute(input, [], [], preferences, new AbortController().signal, async (_label, messages) => {
    assert.ok(!messages[0].content.includes(preferences));
    assert.equal(JSON.parse(messages.at(-1).content).preferences, preferences);
    return "ok";
  }, true);
});
