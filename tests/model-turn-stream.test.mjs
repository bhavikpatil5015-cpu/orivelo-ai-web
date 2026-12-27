import test from "node:test";
import assert from "node:assert/strict";
import { MODEL_TURN_STREAM, readModelTurn, streamModelTurn } from "../src/lib/model-turn-stream.ts";

const errorInfo = (err) => ({ error: err.message, status: 503 });
const signal = new AbortController().signal;

test("model turn sends heartbeat before inference completes and returns one final result", async () => {
  let finish;
  let calls = 0;
  const response = streamModelTurn(signal, () => {
    calls += 1;
    return new Promise(resolve => { finish = resolve; });
  }, errorInfo, 5);
  assert.match(response.headers.get("Content-Type"), /text\/event-stream/);
  let heartbeats = 0;
  const expected = { ok: true, toolCalls: [{ id: "write-1" }] };
  const result = await readModelTurn(response, signal, () => {
    if (++heartbeats === 2) finish(expected);
  });
  assert.deepEqual(result, expected);
  assert.equal(calls, 1);
  assert.ok(heartbeats >= 2);
});

test("model runtime errors and interrupted streams are not mistaken for success", async () => {
  const error = streamModelTurn(signal, async () => { throw new Error("Free quota exhausted"); }, errorInfo);
  await assert.rejects(readModelTurn(error, signal), /Free quota exhausted/);
  const incomplete = new Response('data: {"type":"heartbeat"}\n\n', {headers: {"Content-Type": MODEL_TURN_STREAM}});
  await assert.rejects(readModelTurn(incomplete, signal), /before a complete result/);
});

test("disconnect cancels the outstanding turn", async () => {
  let innerSignal;
  const response = streamModelTurn(signal, async (inner) => {
    innerSignal = inner;
    await new Promise(resolve => inner.addEventListener("abort", resolve, {once:true}));
    return {ok:true};
  }, errorInfo);
  // Let the inference callback start before cancelling.
  await Promise.resolve();
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  assert.equal(innerSignal.aborted, true);
});

test("existing JSON clients and HTTP error handling stay compatible", async () => {
  assert.deepEqual(await readModelTurn(Response.json({ ok: true }), signal), { ok: true });
  await assert.rejects(readModelTurn(Response.json({ error: "Unauthorized" }, { status: 401 }), signal), /Unauthorized/);
  await assert.rejects(readModelTurn(new Response("bad gateway", {status:502}), signal), /HTTP 502/);
});
