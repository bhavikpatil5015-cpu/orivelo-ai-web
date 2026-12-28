import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  buildOriveloSystemPrompt,
  detectUserLanguage,
  formatCurrentTemporalContext,
  resolveTimezone,
} from "../src/lib/system-context.ts";
import { classifyPrompt } from "../src/lib/route-engine.ts";
import { execute } from "../src/server/agent.ts";

test("resolveTimezone and formatCurrentTemporalContext produce accurate dynamic time and safe UTC fallback", () => {
  assert.equal(resolveTimezone("Asia/Kolkata"), "Asia/Kolkata");
  assert.equal(resolveTimezone("Not/A_Zone"), "UTC");
  assert.equal(resolveTimezone(""), "UTC");

  const fixed = new Date("2026-12-25T06:34:37Z");
  const ist = formatCurrentTemporalContext(fixed, "Asia/Kolkata");
  assert.equal(ist.timezone, "Asia/Kolkata");
  assert.equal(ist.weekday, "Friday");
  assert.equal(ist.isoDate, "2026-12-25");
  assert.match(ist.time, /12:04\s*PM/i);

  const utc = formatCurrentTemporalContext(fixed, "invalid");
  assert.equal(utc.timezone, "UTC");
  assert.equal(utc.isoDate, "2026-12-25");
});

test("detectUserLanguage handles English, Hindi, Hinglish, and Gujarati", () => {
  assert.equal(detectUserLanguage("Aaj kya hai?"), "hinglish");
  assert.equal(detectUserLanguage("Tum kya kar sakte ho?"), "hinglish");
  assert.equal(detectUserLanguage("tum ky kr skte ho"), "hinglish");
  assert.equal(detectUserLanguage("आज क्या है?"), "hindi");
  assert.equal(detectUserLanguage("આજે શું છે?"), "gujarati");
  assert.equal(detectUserLanguage("kem cho"), "gujarati");
  assert.equal(detectUserLanguage("What day is today?"), "english");
});

test("route-engine routes prompts across languages and intents", () => {
  assert.equal(classifyPrompt({ prompt: "Aaj kya hai?" }).pipeline, "assistant");
  assert.equal(classifyPrompt({ prompt: "Tum kya kar sakte ho?" }).pipeline, "assistant");
  assert.equal(classifyPrompt({ prompt: "Hello!" }).pipeline, "assistant");
});

test("buildOriveloSystemPrompt reflects honest Assistant + Agent online platform without IDE/runtime/sandbox", () => {
  const fixed = new Date("2026-12-25T06:34:37Z");
  const prompt = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "Tum kya kar sakte ho?",
    timezone: "Asia/Kolkata",
    now: fixed,
    tools: {
      tavilyConfigured: false,
      browserEnabled: false,
      supabaseConfigured: true,
    },
  });

  assert.match(prompt, /Orivelo AI/);
  assert.match(prompt, /Qwen/);
  assert.match(prompt, /Friday, December 25, 2026/);
  assert.match(prompt, /Asia\/Kolkata/);
  assert.match(prompt, /Hinglish/);
  assert.match(prompt, /web_search=unavailable/);
  assert.match(prompt, /no IDE, terminal, sandbox, shell, or code execution/i);
  assert.doesNotMatch(prompt, /Orivelo Linux Engine|QuickJS|CodeGraph|daytona|E2B/i);
});

test("agent.execute injects unified system context consistently", async () => {
  let capturedSystem = "";
  await execute(
    {
      request: "00000000-0000-4000-8000-000000000001",
      kind: "assistant",
      prompt: "Tum kya kar sakte ho?",
      conversation: "conv-1",
      promptId: "p-1",
      files: [],
      structured: false,
      clientContext: { timezone: "Asia/Kolkata" },
    },
    [],
    [],
    "",
    new AbortController().signal,
    async (_label, messages) => {
      capturedSystem = messages[0]?.content ?? "";
      return "Main Orivelo AI hoon.";
    },
    true,
    undefined,
    undefined,
    {
      tavilyConfigured: true,
      browserEnabled: false,
      supabaseConfigured: true,
    },
  );

  assert.match(capturedSystem, /Orivelo AI/);
  assert.match(capturedSystem, /Asia\/Kolkata/);
  assert.match(capturedSystem, /Hinglish/);
  assert.match(capturedSystem, /web_search=available/);
  assert.doesNotMatch(capturedSystem, /Orivelo Linux Engine|QuickJS|CodeGraph|daytona|E2B/i);
});

test("run route uses buildOriveloSystemPrompt without runtime/sandbox references", () => {
  const runRoute = fs.readFileSync("src/app/api/run/route.ts", "utf8");
  assert.match(runRoute, /orchestrate/);
  assert.doesNotMatch(runRoute, /globalToolBridge|globalRuntimeSessions|sandboxCapable|e2b|daytona|linux-engine/i);
  assert.equal(fs.existsSync("src/app/api/runtime/route.ts"), false);
  assert.equal(fs.existsSync("src/app/api/linux/net/route.ts"), false);
  assert.equal(fs.existsSync("src/app/runtime/webcontainer/page.tsx"), false);
});
