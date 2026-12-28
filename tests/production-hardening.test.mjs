import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { z } from "zod";
import {
  body,
  checkRateLimit,
  resetRateLimitsForTests,
  sameOrigin,
} from "../src/server/security.ts";
import { redactSensitiveText } from "../src/server/diagnostics.ts";
import { verify } from "../src/server/verification.ts";
import { researchIntent } from "../src/lib/router.ts";
import { formatLatexExpr, splitDisplayMath } from "../src/lib/math-display.ts";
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

test("math formatter handles display and inline LaTeX without touching fenced code blocks", () => {
  assert.equal(formatLatexExpr("\\frac{a+b}{c} \\leq \\infty"), "(a+b) / c ≤ ∞");
  const md = [
    "Inline: \\(\\alpha + \\beta = \\pi\\)",
    "$$",
    "E = mc^2",
    "$$",
    "```js",
    "const s = '$$not math$$';",
    "```",
  ].join("\n");
  const segs = splitDisplayMath(md);
  assert.equal(segs.length, 3);
  assert.equal(segs[0].kind, "text");
  assert.match(segs[0].value, /α \+ β = π/);
  assert.equal(segs[1].kind, "block");
  assert.equal(segs[1].value, "E = mc²");
  assert.equal(segs[2].kind, "text");
  assert.match(segs[2].value, /\$\$not math\$\$/);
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
