import test from "node:test";
import assert from "node:assert/strict";
import { needsPublicLookup, researchIntent } from "../src/lib/router.ts";

test("implicit discovery and live information route to public web search", () => {
  for (const query of [
    "Find shoes for me under ₹1000 in India",
    "Recommend laptops under 50000",
    "Suggest restaurants near me",
    "Hotels in Goa price",
    "What is official pricing of the API?",
    "Find scholarship courses in India",
    "Show movies in theaters today",
    "Phone offers batao",
    "Best shoes under 1000",
  ]) {
    assert.equal(needsPublicLookup(query), true, query);
    assert.equal(researchIntent(query)?.browser, false, query);
  }
});

test("private, creative, and offline requests do not trigger implicit external lookup", () => {
  for (const query of [
    "Recommend shoes under ₹1000 without web",
    "Find my account transactions",
    "Find my files about products",
    "Design a product landing page",
    "Find a bug in my code",
    "Generate a list of restaurants for my fictional game",
    "What is a shoe?",
    "Hello",
    "Find shoes using my password abc",
  ]) {
    assert.equal(needsPublicLookup(query), false, query);
    assert.equal(researchIntent(query), undefined, query);
  }
});

test("implicit web search can be disabled for attached/private context", () => {
  assert.equal(researchIntent("Find shoes under ₹1000", {allowImplicit:false}), undefined);
  assert.equal(researchIntent("Search the web for shoes", {allowImplicit:false})?.browser,false);
});

import { parseSourceCards, sourceCardsBlock } from "../src/lib/grounded-response.ts";
test("source cards accept bounded HTTPS evidence and reject unsafe or invented fields", () => {
  const good = {version:1,sources:[{url:"https://example.org/item",title:"Example",excerpt:"Public excerpt"}]};
  assert.deepEqual(parseSourceCards(JSON.stringify(good)),good);
  for (const url of ["javascript:alert(1)","http://example.org/item","https://user:pw@example.org","https://127.0.0.1/"]) {
    assert.equal(parseSourceCards(JSON.stringify({...good,sources:[{...good.sources[0],url}]})),null);
  }
  assert.equal(parseSourceCards(JSON.stringify({...good,sources:[{...good.sources[0],price:123}]})),null);
  const block = sourceCardsBlock([{url:"https://example.org/item",title:"Example",passage:"public excerpt \`\`\`"}]);
  assert.ok(block.includes("orivelo-sources"));
  assert.equal(block.match(/\x60{3}/g)?.length,2);
  assert.equal(parseSourceCards("invalid"),null);
});
