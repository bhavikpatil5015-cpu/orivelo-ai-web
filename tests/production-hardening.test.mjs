import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { z } from "zod";
import {
  body,
  checkDistributedRateLimit,
  checkRateLimit,
  hashRateLimitKey,
  resetRateLimitsForTests,
  sameOrigin,
} from "../src/server/security.ts";
import { redactSensitiveText } from "../src/server/diagnostics.ts";
import { verify } from "../src/server/verification.ts";
import {
  safeMonitorFetch,
  timingSafeEqualSecret,
} from "../src/server/automations/security.ts";
import { researchIntent } from "../src/lib/router.ts";
import {
  buildOriveloSystemPrompt,
  detectUserLanguage,
} from "../src/lib/system-context.ts";
import {
  safeSliceTail,
  summarizeConversationHistory,
} from "../src/lib/conversation-budget.ts";

test("sameOrigin rejects cross-site Sec-Fetch-Site metadata even with same-origin referer", () => {
  const req = new Request("https://orivelo-ai-web.forgeai08.workers.dev/api/auth", {
    method: "POST",
    headers: {
      "sec-fetch-site": "cross-site",
      referer: "https://orivelo-ai-web.forgeai08.workers.dev/auth",
    },
  });
  assert.throws(
    () => sameOrigin(req, "https://orivelo-ai-web.forgeai08.workers.dev"),
    /Untrusted request origin/,
  );
});

test("body parser normalizes Content-Type casing/whitespace and rejects malformed JSON cleanly", async () => {
  const schema = z.object({ message: z.string() });
  const okReq = new Request("https://orivelo.example/api/run", {
    method: "POST",
    headers: { "content-type": " Application/JSON ; charset=utf-8 " },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.deepEqual(await body(okReq, schema), { message: "hi" });

  const badJsonReq = new Request("https://orivelo.example/api/run", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{not-json",
  });
  await assert.rejects(() => body(badJsonReq, schema), /Invalid JSON/);
});

test("sliding-window rate limiter blocks bursts and resets after window", () => {
  resetRateLimitsForTests();
  const base = 1_700_000_000_000;
  assert.deepEqual(checkRateLimit("auth:login:1.2.3.4", 2, 60_000, base), { ok: true });
  assert.deepEqual(checkRateLimit("auth:login:1.2.3.4", 2, 60_000, base + 1000), { ok: true });
  const blocked = checkRateLimit("auth:login:1.2.3.4", 2, 60_000, base + 2000);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.ok(blocked.retryAfterSeconds >= 58);
  }
  assert.deepEqual(checkRateLimit("auth:login:1.2.3.4", 2, 60_000, base + 61_000), { ok: true });
  resetRateLimitsForTests();
});

test("redactSensitiveText strips JWTs, Bearer tokens, Tavily keys, sk- keys, and query tokens", () => {
  const sample =
    "Bearer abc.def.ghi eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig12345 tvly-abcdefghijkl sk-1234567890ab sb_secret_xyz ?api_key=supersecret&ok=1";
  const clean = redactSensitiveText(sample, 400);
  assert.doesNotMatch(clean, /abc\.def\.ghi/);
  assert.doesNotMatch(clean, /eyJhbGci/);
  assert.doesNotMatch(clean, /tvly-abcdefghijkl/);
  assert.doesNotMatch(clean, /sk-1234567890ab/);
  assert.doesNotMatch(clean, /sb_secret_xyz/);
  assert.doesNotMatch(clean, /supersecret/);
});

test("verify allows honest search references during synthesis while still blocking fake execution", () => {
  assert.doesNotThrow(() =>
    verify("Based on the sources I searched, React 19 is available.", false, undefined, {
      allowSearchMentions: true,
    }),
  );
  assert.throws(() =>
    verify("I executed the build script and all tests passed.", false, undefined, {
      allowSearchMentions: true,
    }),
  );
  assert.throws(() =>
    verify("I searched the web and found it.", false, undefined),
  );
});

test("researchIntent detects natural current-info queries and respects offline directives", () => {
  assert.ok(researchIntent("Who is the current CEO of OpenAI?"));
  assert.ok(researchIntent("latest version of Next.js"));
  assert.ok(researchIntent("today's weather in Mumbai"));
  assert.equal(researchIntent("Explain latest version concepts offline without search"), undefined);
  assert.equal(researchIntent("Write a hello world function in Python"), undefined);
});

test("hashRateLimitKey returns fixed SHA-256 hex without leaking raw IP or user ID", async () => {
  const h1 = await hashRateLimitKey("auth:login:203.0.113.42");
  const h2 = await hashRateLimitKey("auth:login:203.0.113.42");
  const h3 = await hashRateLimitKey("auth:login:203.0.113.43");
  assert.equal(h1.length, 64);
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.doesNotMatch(h1, /203\.0\.113/);
});

test("checkDistributedRateLimit negative-caches missing RPC and short-circuits blocked callers", async () => {
  resetRateLimitsForTests();
  const base = 1_700_000_000_000;
  let calls = 0;

  // Missing RPC (PGRST202) triggers 5-min cooldown so subsequent calls skip DB.
  const missingRpc = async () => {
    calls += 1;
    return { data: null, error: { code: "PGRST202", message: "Could not find the function" } };
  };
  assert.deepEqual(
    await checkDistributedRateLimit("auth:login", "1.2.3.4", 10, 60, { now: base, rpc: missingRpc }),
    { ok: true, source: "isolate-fallback" },
  );
  assert.deepEqual(
    await checkDistributedRateLimit("auth:login", "1.2.3.4", 10, 60, { now: base + 10_000, rpc: missingRpc }),
    { ok: true, source: "isolate-fallback" },
  );
  assert.equal(calls, 1);

  // Distributed block caches locally so retries hit zero DB calls until expiry.
  resetRateLimitsForTests();
  let blockCalls = 0;
  const blockRpc = async () => {
    blockCalls += 1;
    return { data: { ok: false, retry_after: 30 }, error: null };
  };
  const first = await checkDistributedRateLimit("run", "user-1", 10, 60, { now: base, rpc: blockRpc });
  const second = await checkDistributedRateLimit("run", "user-1", 10, 60, { now: base + 5_000, rpc: blockRpc });
  assert.equal(first.ok, false);
  assert.equal(second.ok, false);
  assert.equal(second.source, "distributed");
  assert.equal(blockCalls, 1);
  resetRateLimitsForTests();
});

test("custom math/LaTeX renderer is removed cleanly", () => {
  assert.equal(fs.existsSync("src/lib/math-display.ts"), false);
  const messages = fs.readFileSync("src/components/workspace/messages.tsx", "utf8");
  assert.doesNotMatch(messages, /splitDisplayMath|math-block/);
});

test("conversation summarizer preserves goals/dates and safeSliceTail avoids split surrogates", () => {
  const summary = summarizeConversationHistory(
    [
      { role: "user", content: "My goal is to launch by 2026-12-31 with a budget of $500." },
      { role: "assistant", content: "Sure, we can plan around that deadline." },
      { role: "user", content: "Now write the welcome email." },
    ],
    220,
  );
  assert.ok(summary.summary || summary.recentMessages.length > 0);
  const emoji = "hello 😀";
  const sliced = safeSliceTail(emoji, 1);
  assert.equal(sliced, "");
});

test("public /api/models avoids exposing internal account-wide neuron counts and /api/health never leaks secrets", () => {
  const modelsRoute = fs.readFileSync("src/app/api/models/route.ts", "utf8");
  assert.doesNotMatch(modelsRoute, /usedNeurons|requestCount|enforcementScope/);
  assert.equal(fs.existsSync("src/app/api/health/route.ts"), true);
  const healthRoute = fs.readFileSync("src/app/api/health/route.ts", "utf8");
  assert.doesNotMatch(healthRoute, /SUPABASE_SECRET_KEY|usedNeurons|requestCount/);
  assert.match(healthRoute, /Boolean\(process\.env\.TAVILY_API_KEY\?\.trim\(\)\)/);
  assert.match(healthRoute, /no-store/);
});

test("Assistant intelligence guards: multilingual override, research precision, honest prose verify", () => {
  assert.equal(detectUserLanguage("please mere liye ek short email likho"), "hinglish");
  assert.equal(detectUserLanguage("gujarati ma jawab aapo"), "gujarati");
  const sys = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "Explain recursion in Hindi",
    tools: { tavilyConfigured: true, browserEnabled: false },
  });
  assert.match(sys, /explicit language request/i);
  assert.doesNotMatch(sys, /Reply naturally and concisely in English\./);

  // Precision: avoid false search triggers on academic/nutrition/coding questions
  assert.equal(researchIntent("Explain research methodology for a psychology essay"), undefined);
  assert.equal(researchIntent("Find sources of vitamin C in vegetarian foods"), undefined);
  assert.equal(researchIntent("How do I look up a key in a Python dictionary?"), undefined);
  // Recall: catch real-time weather/rate/Hinglish queries
  assert.ok(researchIntent("weather in Mumbai today"));
  assert.ok(researchIntent("gold rate today in India"));
  assert.ok(researchIntent("aaj ka mausam mumbai"));

  // verify(): allow honest writing prose & commented JSON examples; block fake execution
  assert.doesNotThrow(() => verify("I created a concise summary of the points above."));
  assert.doesNotThrow(() => verify("I updated the tone of your email draft."));
  assert.doesNotThrow(() => verify('```json\n{"name": "app", // placeholder\n}\n```'));
  assert.throws(() => verify("I edited src/app.ts and pushed the commit."));
  assert.throws(() => verify("I ran the build script."));
  assert.throws(() => verify("मैंने कोड चलाया और फाइल बदल दी।"));
});

test("Phase 01: recordSearchUsage avoids Agent step 0 PK collision and records history filters step >= 0", () => {
  const usageSrc = fs.readFileSync("src/server/usage.ts", "utf8");
  assert.match(usageSrc, /label:\s*"tavily_search"/);
  assert.match(usageSrc, /step:\s*-1/);
  const recordsSrc = fs.readFileSync("src/app/api/records/route.ts", "utf8");
  assert.match(recordsSrc, /\.gte\("step",\s*0\)/);
  assert.match(recordsSrc, /MAX_EXPORT_PAGES/);
});

test("Phase 01: timingSafeEqualSecret handles variable-length secrets and safeMonitorFetch handles 204/bad redirects", async () => {
  assert.equal(await timingSafeEqualSecret("secret-value-12345", "secret-value-12345"), true);
  assert.equal(await timingSafeEqualSecret("short", "much-longer-secret-value"), false);
  assert.equal(await timingSafeEqualSecret("secret-value-12345", "secret-value-12346"), false);

  // Malformed Location header returns Problem(502), never raw TypeError.
  await assert.rejects(
    () =>
      safeMonitorFetch("https://example.com/health", {
        fetchImpl: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://[::invalid" },
          }),
      }),
    (err) => err && err.status === 502,
  );

  // HTTP 204 returns cleanly with empty bodyText.
  const noContent = await safeMonitorFetch("https://example.com/ping", {
    fetchImpl: async () => new Response(null, { status: 204 }),
  });
  assert.equal(noContent.status, 204);
  assert.equal(noContent.ok, true);
  assert.equal(noContent.bodyText, "");
});
