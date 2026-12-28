import test from "node:test";
import assert from "node:assert/strict";
import { routeIntent } from "../src/lib/router.ts";

test("Auto router handles English greetings and simple Q&A as assistant", () => {
  const hi = routeIntent("Hello!");
  assert.equal(hi.intent, "assistant");
  assert.equal(hi.executionMode, "assistant");

  const qa = routeIntent("What is server-side rendering?");
  assert.equal(qa.intent, "assistant");
  assert.equal(qa.executionMode, "assistant");
});

test("Auto router classifies multi-step planning and attachments as agent", () => {
  const plan = routeIntent("Create a step-by-step roadmap for beta launch");
  assert.equal(plan.intent, "agent");
  assert.equal(plan.executionMode, "agent");

  const withFile = routeIntent("Summarize this", { hasFiles: true });
  assert.equal(withFile.intent, "agent");
  assert.equal(withFile.executionMode, "agent");
});

test("Auto router supports web research queries", () => {
  const web = routeIntent("Search the web for latest React 19 release notes");
  assert.equal(web.intent, "agent");
  assert.equal(web.executionMode, "agent");
  assert.match(web.label, /Web Search/);
});

test("Auto router supports Hinglish and Hindi (Devanagari) planning requests", () => {
  const hinglishPlan = routeIntent("Beta launch ke liye poora plan banao");
  assert.equal(hinglishPlan.intent, "agent");

  const hindiPlan = routeIntent("इस प्रोजेक्ट के लिए एक विस्तृत योजना बनाइए");
  assert.equal(hindiPlan.intent, "agent");
});

test("Auto router handles empty prompts cleanly", () => {
  const empty = routeIntent("   ");
  assert.equal(empty.intent, "assistant");
  assert.equal(empty.executionMode, "assistant");
});
