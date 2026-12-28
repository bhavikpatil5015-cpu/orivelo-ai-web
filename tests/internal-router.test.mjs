import test from "node:test";
import assert from "node:assert/strict";
import { routeInternalCapabilities } from "../src/lib/internal-router.ts";

test("Simple conversation activates zero unnecessary tools or skills", () => {
  const plan = routeInternalCapabilities("Hi, how are you today?");
  assert.equal(plan.kind, "simple");
  assert.deepEqual(plan.capabilities, []);
  assert.deepEqual(plan.skills, []);
  assert.deepEqual(plan.statuses, []);
});

test("Debugging request activates debugging and coding skills", () => {
  const plan = routeInternalCapabilities("Fix the login crash error in auth.ts");
  assert.equal(plan.kind, "analysis");
  assert.ok(plan.skills.some((s) => s.id === "debugging"));
  assert.ok(plan.skills.some((s) => s.id === "coding"));
  assert.equal(plan.skills.some((s) => s.id === "research"), false);
});

test("Research request activates Research Engine and compact Research skill", () => {
  const plan = routeInternalCapabilities("Search the web for current React 19 documentation");
  assert.equal(plan.kind, "research");
  assert.deepEqual(plan.capabilities, ["research_engine", "skills_engine"]);
  assert.deepEqual(plan.skills.map((s) => s.id), ["research"]);
  assert.ok(plan.statuses.includes("Researching web sources"));
});

test("Planning request activates planning skill", () => {
  const plan = routeInternalCapabilities("Create a step-by-step roadmap for launch");
  assert.equal(plan.kind, "planning");
  assert.ok(plan.skills.some((s) => s.id === "planning"));
});

test("Review request activates review skill", () => {
  const plan = routeInternalCapabilities("Review this architecture for security issues");
  assert.equal(plan.kind, "analysis");
  assert.deepEqual(plan.skills.map((s) => s.id), ["code_review"]);
});

test("Writing request activates writing skill", () => {
  const plan = routeInternalCapabilities("Draft a concise summary email");
  assert.equal(plan.kind, "writing");
  assert.deepEqual(plan.skills.map((s) => s.id), ["writing"]);
});
