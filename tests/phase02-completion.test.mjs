import test from "node:test";
import assert from "node:assert/strict";
import {
  buildOriveloSystemPrompt,
  detectUserLanguage,
} from "../src/lib/system-context.ts";
import { summarizeDroppedTurns } from "../src/lib/conversation-budget.ts";
import { context } from "../src/server/intelligence.ts";
import {
  cleanSearchQuery,
  clearSearchCache,
  research,
  researchPlan,
  scoreSourceAuthority,
} from "../src/server/research.ts";
import { verify } from "../src/server/verification.ts";
import { orchestrate } from "../src/server/agent.ts";
import { routeIntent } from "../src/lib/router.ts";
import { classifyPrompt } from "../src/lib/route-engine.ts";
import { DEFAULT_WORKERS_AI_MODEL } from "../src/lib/models.ts";
import {
  runWorkersAiCompletion,
  workersAiQuota,
} from "../src/server/workers-ai.ts";

function sseStream(events) {
  const raw = events
    .map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`)
    .join("");
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(raw));
      controller.close();
    },
  });
}

test("Phase 02: detectUserLanguage covers Indian and international scripts plus preferredLanguage fallback", () => {
  const cases = [
    ["नमस्ते, आप कैसे हैं?", "hindi"],
    ["આજે શું સમાચાર છે?", "gujarati"],
    ["আজকের আবহাওয়া কেমন?", "bengali"],
    ["ਸਤ ਸ੍ਰੀ ਅਕਾਲ, ਤੁਸੀਂ ਕਿਵੇਂ ਹੋ?", "punjabi"],
    ["ନମସ୍କାର, ଆପଣ କେମିତି ଅଛନ୍ତି?", "odia"],
    ["வணக்கம், நீங்கள் எப்படி இருக்கிறீர்கள்?", "tamil"],
    ["నమస్కారం, మీరు ఎలా ఉన్నారు?", "telugu"],
    ["ನಮಸ್ಕಾರ, ನೀವು ಹೇಗಿದ್ದೀರಿ?", "kannada"],
    ["നമസ്കാരം, സുഖമാണോ?", "malayalam"],
    ["السلام عليكم كيف حالك", "arabic"],
    ["Привет, как дела?", "cyrillic"],
    ["Γειά σου, τι κάνεις;", "greek"],
    ["שלום, מה שלומך?", "hebrew"],
    ["สวัสดีครับ สบายดีไหม", "thai"],
    ["안녕하세요, 잘 지내세요?", "korean"],
    ["こんにちは、元気ですか？", "japanese"],
    ["你好，今天怎么样？", "chinese"],
    ["Aaj ka plan kya hai?", "hinglish"],
    ["kem cho tame majama cho", "gujarati"],
    ["Explain HTTP caching cleanly.", "english"],
  ];
  for (const [sample, expected] of cases) {
    assert.equal(detectUserLanguage(sample), expected, `Failed for: ${sample}`);
  }

  const sys = buildOriveloSystemPrompt({
    mode: "assistant",
    prompt: "ok",
    preferredLanguage: "Marathi",
    tools: { tavilyConfigured: true, browserEnabled: false },
  });
  assert.match(sys, /User setting language: Marathi/i);
  assert.match(sys, /readable Unicode math/i);
});

test("Phase 02: byte-aware context respects UTF-8 ceiling for Indic scripts and preserves multilingual anchors", () => {
  const turns = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 ? "assistant" : "user",
    content:
      i === 0
        ? "मेरा नाम आरव है और मुझे मराठी में जवाब चाहिए।"
        : `वार्ता ${i}: ${"महत्वपूर्ण विवरण और संदर्भ। ".repeat(12)}`,
  }));
  const maxBytes = 6000;
  const selected = context(turns, 12000, "वार्ता 38", maxBytes);
  const enc = new TextEncoder();
  const totalBytes = selected.reduce((n, t) => n + enc.encode(t.content).length, 0);
  assert.ok(totalBytes <= maxBytes, `Expected ${totalBytes} <= ${maxBytes}`);
  assert.ok(selected.some((t) => t.content.includes("वार्ता 38")));
  assert.ok(selected.some((t) => t.content.includes("आरव")));

  const summary = summarizeDroppedTurns(
    [
      { role: "user", content: "Goal: launch by 2026-12-31 with budget $100." },
      { role: "assistant", content: "We decided deadline is 2026-12-31." },
      { role: "user", content: "મારું નામ દેવ છે અને મને ગુજરાતીમાં જવાબ આપો." },
    ],
    5,
    400,
  );
  assert.ok(summary.summary && summary.summary.length <= 420);
  assert.ok(summary.summary.includes("2026-12-31"));
  assert.ok(summary.summary.includes("દેવ"));
});

test("Phase 02: multilingual research scores Devanagari sentences, cleans queries, ranks authoritative hosts, and gives clean evidence to Qwen", async () => {
  clearSearchCache();
  assert.equal(cleanSearchQuery("वेब पर खोजो भारत की राजधानी क्या है"), "भारत की राजधानी क्या है");
  assert.equal(cleanSearchQuery("React 19 docs શોધો"), "React 19 docs");

  // Dates (8 digits) allowed; card-like numbers (13-19 digits) and secrets blocked.
  const datePlan = researchPlan({
    kind: "assistant",
    prompt: "search the web for release 20261228",
    files: [],
  });
  assert.ok(datePlan);
  assert.throws(() =>
    researchPlan({
      kind: "assistant",
      prompt: "search the web for 4111111111111111",
      files: [],
    }),
  );

  const govScore = scoreSourceAuthority("https://www.nist.gov/cyberframework", "Updated 2026.");
  const blogScore = scoreSourceAuthority("https://random-blog.example/post", "Updated 2026.");
  assert.ok(govScore.score > blogScore.score);
  assert.equal(govScore.official, true);

  let capturedEvidence = [];
  const escapedMarkdown = await research(
    researchPlan({
      kind: "assistant",
      prompt: "search the web for भारत मौसम विज्ञान",
      files: [],
    }),
    "scope-hi",
    false,
    new AbortController().signal,
    () => {},
    {
      search: async () => [
        {
          url: "https://en.wikipedia.org/wiki/India",
          title: "India.Info",
          text: "पहला वाक्य साधारण है। भारत मौसम विज्ञान विभाग नई दिल्ली में स्थित है। तीसरा वाक्य अलग है।",
        },
      ],
    },
    undefined,
    (items) => {
      capturedEvidence = items;
    },
  );
  // Raw fallback Markdown remains HTML-entity-escaped for safety.
  assert.match(escapedMarkdown, /India&#46;Info/);
  // Synthesis evidence preserves clean Unicode & real punctuation without &#46;.
  assert.equal(capturedEvidence.length, 1);
  assert.equal(capturedEvidence[0].title, "India.Info");
  assert.match(capturedEvidence[0].passage, /मौसम विज्ञान/);
});

test("Phase 02: verify avoids false positives on legitimate prose while still blocking fake execution claims", () => {
  assert.doesNotThrow(() => verify("Once your tests passed, you can merge the branch."));
  assert.doesNotThrow(() => verify("The website was updated in March 2026 with new docs."));
  assert.doesNotThrow(() => verify("मैंने आपके सवाल का विश्लेषण कर दिया है।"));
  assert.doesNotThrow(() => verify("I ran into a similar bug last year in a story I wrote."));
  assert.throws(() => verify("I ran the tests and all checks passed."));
  assert.throws(() => verify("I deployed the app to production."));
  assert.throws(() => verify("मैंने फाइल बदल दी और कोड चलाया।"));
  assert.throws(() => verify("<think>internal</think>answer"));
  assert.throws(() => verify("Result: <tool_call>{}</tool_call>"));
});

test("Phase 02: orchestrate feeds clean JSON evidence to Qwen synthesis and falls back safely", async () => {
  const savedKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "fixture-key";
  clearSearchCache();
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({
      results: [
        {
          url: "https://react.dev/blog",
          title: "React 19.0",
          content: "React 19.0 introduced Actions and improved hydration.",
        },
      ],
    });
  try {
    let seenDocs = [];
    const pipeline = orchestrate(
      {
        request: "00000000-0000-4000-8000-000000000099",
        kind: "assistant",
        prompt: "search the web for React 19.0",
        conversation: "c1",
        promptId: "p1",
        files: [],
        structured: false,
      },
      [],
    );
    await pipeline.run(
      "scope-orch",
      [],
      "",
      new AbortController().signal,
      () => {},
      true,
      async (_label, messages) => {
        const parsed = JSON.parse(messages.at(-1).content);
        seenDocs = parsed.documents;
        return "React 19.0 introduced Actions ([React 19.0](https://react.dev/blog)).";
      },
    );
    assert.equal(seenDocs.length, 1);
    assert.ok(seenDocs[0].includes("React 19.0"));
    assert.ok(!seenDocs[0].includes("&#46;"));
  } finally {
    globalThis.fetch = origFetch;
    clearSearchCache();
    if (savedKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = savedKey;
  }
});

test("Phase 02: workers-ai preserves substantial truncated text with a continuation note instead of 502 wipe", async () => {
  workersAiQuota.reset();
  const chunk = "A".repeat(260);
  const streamed = [];
  const out = await runWorkersAiCompletion(
    DEFAULT_WORKERS_AI_MODEL,
    [{ role: "user", content: "Explain in depth" }],
    new AbortController().signal,
    (t) => streamed.push(t),
    {
      taskCategory: "writing",
      maxContinuations: 0,
      accountQuotaCheck: async () => ({
        verified: true,
        usedNeurons: 0,
        maxDailyNeurons: 8000,
        remainingNeurons: 8000,
        requestCount: 0,
        maxDailyRequests: 200,
        source: "injected-test",
      }),
      binding: {
        run: async () =>
          sseStream([
            {
              choices: [
                {
                  delta: { content: chunk },
                  finish_reason: "length",
                },
              ],
              usage: { prompt_tokens: 40, completion_tokens: 150 },
            },
            "[DONE]",
          ]),
      },
    },
  );
  assert.ok(out.text.startsWith(chunk));
  assert.match(out.text, /Reply \*\*continue\*\*/);
  assert.equal(streamed.join(""), out.text);
  workersAiQuota.reset();
});

test("Phase 02: multilingual router and route-engine classify Indian/international planning and translation", () => {
  assert.equal(routeIntent("આ પ્રોજેક્ટ માટે યોજના બનાવો").intent, "agent");
  assert.equal(routeIntent("এই প্রকল্পের জন্য পরিকল্পনা করুন").intent, "agent");
  assert.equal(routeIntent("இந்த திட்டத்திற்கு திட்டம் உருவாக்கவும்").intent, "agent");
  assert.equal(classifyPrompt({ prompt: "Translate this into Marathi" }).category, "translation");
  assert.equal(classifyPrompt({ prompt: "ગુજરાતીમાં ભાષાંતર કરો" }).category, "translation");
  assert.equal(classifyPrompt({ prompt: "한국어로 번역해 주세요" }).category, "translation");
});
