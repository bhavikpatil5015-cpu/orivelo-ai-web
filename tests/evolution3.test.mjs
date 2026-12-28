import { test } from "node:test";
import assert from "node:assert/strict";
import { requestedLinks, missingLinks, resolveLocalReference, recordExecutionEvent, relevantFileContext } from "../src/lib/engine/completion.ts";

const forward = { from: "index.html", to: "checkout.html" };
const reverse = { from: "checkout.html", to: "index.html" };
test("explicit store navigation cannot pass without the edit", () => {
  const expected = requestedLinks('Only edit index.html and add a link href="checkout.html"');
  assert.deepEqual(expected, [forward]);
  assert.deepEqual(missingLinks(new Map([["index.html", "<h1>Shop</h1>"]]), expected), [forward]);
});
test("verified checkout link clears the requirement", () => {
  assert.deepEqual(missingLinks(new Map([["index.html", '<a href="./checkout.html?cart=1">Checkout</a>']]), [forward]), []);
});
test("bidirectional links must both exist", () => {
  const links = requestedLinks("Add navigation from index.html to checkout.html with back-to-store link");
  assert.deepEqual(links, [forward, reverse]);
  assert.deepEqual(missingLinks(new Map([["index.html", '<a href="checkout.html">Checkout</a>']]), links), [reverse]);
});
test("nested pages resolve within project", () => {
  assert.equal(resolveLocalReference("pages/cart.html", "../index.html"), "index.html");
  assert.equal(resolveLocalReference("pages/cart.html", "/index.html"), "index.html");
});
test("external and escaping paths rejected", () => {
  for (const ref of ["../../index.html", "//example.org/index.html", "javascript:index.html", "https://example.org/index.html"]) assert.equal(resolveLocalReference("pages/cart.html", ref), null);
});
test("hidden links do not pass", () => {
  assert.deepEqual(missingLinks(new Map([["index.html", '<a hidden href="checkout.html">Checkout</a>']]), [forward]), [forward]);
});
test("comments and scripts cannot count as links", () => {
  assert.deepEqual(missingLinks(new Map([["index.html", '<!-- <a href="checkout.html">Checkout</a> --><script>let x=\'<a href="checkout.html">Checkout</a>\'</script>']]), [forward]), [forward]);
});
test("unrelated or removal prompts do not impose navigation", () => {
  assert.deepEqual(requestedLinks("Improve index.html and checkout.html layout"), []);
  assert.deepEqual(requestedLinks("Remove link from index.html to checkout.html"), []);
});
test("journal is bounded and sequence monotonic", () => {
  const events = [];
  for (let i = 0; i < 100; i++) recordExecutionEvent(events, "file.committed", "x".repeat(500));
  assert.equal(events.length, 64);
  assert.equal(events[0].seq, 37);
  assert.equal(events.at(-1).seq, 100);
  assert.equal(events[0].detail.length, 240);
});
test("context uses actual files, prioritizes named files and stays bounded", () => {
  const files = new Map([["other.js", "x".repeat(5000)], ["index.html", "<p>updated</p>"]]);
  const ctx = relevantFileContext(files, "edit index.html", 100);
  assert.match(ctx, /updated/);
  assert.ok(ctx.length <= 100);
});

test("Agent continues after an early summary until directed navigation exists", async () => {
  const { runLinuxChatAgent } = await import("../src/lib/linux-chat-agent.ts");
  const requests = [];
  const write = (path, content) => ({id:path, type:"function", function:{name:"write_file",arguments:JSON.stringify({path,content})}});
  const result = await runLinuxChatAgent({
    userId: "qa-evolution", conversationId: "navigation", sessionId: crypto.randomUUID(),
    prompt: "Build index.html and checkout.html with a link from index.html to checkout.html",
    signal: new AbortController().signal, onProgress: () => {},
    runtimeOverride:{getSnapshot:()=>({state:"uninitialized",metrics:{}})},
    fetchImpl:async (_, init) => {
      requests.push(JSON.parse(init.body));
      const calls = requests.length===1 ? [write("index.html","<h1>Store</h1>")]
        : requests.length===2 ? [write("checkout.html","<h1>Checkout</h1>")]
        : requests.length===4 ? [write("index.html",'<h1>Store</h1><a href="checkout.html">Checkout</a>')] : [];
      return Response.json({ok:true,text:calls.length?"":"Done",toolCalls:calls});
    },
  });
  assert.ok(requests.length >= 5);
  assert.match(JSON.stringify(requests[3].messages), /navigation|checkout\.html/);
  assert.ok(result.artifacts.some(a=>a.kind==="preview"&&a.status==="ready"));
});
