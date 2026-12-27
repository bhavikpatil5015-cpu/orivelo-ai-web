import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_WORKERS_AI_MODEL,
  ORIVELO_MODELS,
  WORKERS_AI_MODELS,
  isVerifiedFreeModel,
  isWorkersAiModelId,
  validateModelSelection,
} from "../src/lib/models.ts";
import {
  classifyPrompt,
  decideExecutionRoute,
} from "../src/lib/route-engine.ts";
import {
  clearModelCache,
  discoverModels,
} from "../src/server/model-registry.ts";
import {
  classifyRouteError,
  executeWithRouteFallback,
  getRouteDiagnostics,
} from "../src/server/route-engine.ts";
import {
  WORKERS_AI_BINDING_NAME,
  WORKERS_AI_FREE_DAILY_NEURONS,
  WORKERS_AI_FREE_MAX_OUTPUT_TOKENS,
  WorkersAiQuotaGuard,
  computeAdaptiveOutputBudget,
  estimateWorkersAiNeurons,
  getWorkersAiDailyNeuronCap,
  isWorkersAiQuotaError,
  isUsageMetadataColumnMissing,
  runWorkersAiCompletion,
  setWorkersAiBindingForTests,
  stripThinkBlocks,
  workersAiQuota,
} from "../src/server/workers-ai.ts";
import { complete } from "../src/server/intelligence.ts";
import { providerCapabilities, resolveModel } from "../src/server/providers.ts";
import {
  LINUX_ACTION_INSTRUCTIONS,
  parseLinuxStructuredActions,
} from "../src/lib/linux-actions.ts";

function sseStream(events, splitBytes = false) {
  const raw = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(raw);
  return new ReadableStream({
    start(controller) {
      if (splitBytes) {
        for (const b of bytes) controller.enqueue(Uint8Array.of(b));
      } else {
        controller.enqueue(bytes);
      }
      controller.close();
    },
  });
}

function restoreEnv(saved) {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

test("wrangler.jsonc preserves both existing AI and ORIVELO_BROWSER bindings without duplicates", () => {
  const raw = fs.readFileSync(path.join(process.cwd(), "wrangler.jsonc"), "utf8");
  const stripped = raw.replace(/^\s*\/\/.*$/gm, "");
  const config = JSON.parse(stripped);
  assert.deepEqual(config.ai, { binding: "AI" });
  assert.deepEqual(config.browser, { binding: "ORIVELO_BROWSER" });
  assert.deepEqual(config.previews?.ai, { binding: "AI" });
  assert.deepEqual(config.previews?.browser, { binding: "ORIVELO_BROWSER" });
  assert.equal((raw.match(/"binding"\s*:\s*"AI"/g) ?? []).length, 2); // top-level + previews
  assert.equal((raw.match(/"binding"\s*:\s*"ORIVELO_BROWSER"/g) ?? []).length, 2);
});

test("model catalog includes @cf/qwen/qwen3.8-27b as the sole verified free model", () => {
  assert.equal(WORKERS_AI_BINDING_NAME, "AI");
  assert.equal(DEFAULT_WORKERS_AI_MODEL, "@cf/qwen/qwen3.8-27b");
  assert.equal(isWorkersAiModelId("@cf/qwen/qwen3.8-27b"), true);
  assert.equal(isWorkersAiModelId("kado"), false);

  const qwen = WORKERS_AI_MODELS[0];
  assert.equal(qwen.provider, "cloudflare-workers-ai");
  assert.equal(qwen.contextLimit, 262144);
  assert.equal(qwen.capabilities.coding, true);
  assert.equal(qwen.capabilities.reasoning, true);
  assert.equal(qwen.capabilities.vision, true);
  assert.equal(qwen.capabilities.tools, true);
  assert.equal(qwen.capabilities.structuredOutputs, true);
  assert.equal(isVerifiedFreeModel(qwen), true);
  assert.equal(qwen.freeTierAllocation?.dailyNeurons, WORKERS_AI_FREE_DAILY_NEURONS);

  assert.equal(ORIVELO_MODELS.length, 1);
  assert.ok(ORIVELO_MODELS.some((m) => m.id === "@cf/qwen/qwen3.8-27b"));
  assert.equal(validateModelSelection("@cf/qwen/qwen3.8-27b", true, ORIVELO_MODELS).ok, true);
  assert.equal(validateModelSelection("paid/model", true, ORIVELO_MODELS).ok, false);
});

test("all Cline dependencies, aliases, and execution modules are removed while preserving Orivelo Agent Engine", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.ok(!Object.keys(allDeps).some((d) => d.includes("cline")));
  assert.equal(fs.existsSync("src/lib/engine/cline-adapter.ts"), false);
  assert.equal(fs.existsSync("src/lib/engine/cline-llms-shim.ts"), false);
  assert.equal(fs.existsSync("src/lib/engine/cline-runtime.ts"), false);
  assert.equal(fs.existsSync("src/server/cline-bridge.ts"), false);
  const nextCfg = fs.readFileSync("next.config.ts", "utf8");
  const tsCfg = fs.readFileSync("tsconfig.json", "utf8");
  assert.ok(!nextCfg.includes("@cline/llms"));
  assert.ok(!tsCfg.includes("@cline/llms"));
  assert.match(LINUX_ACTION_INSTRUCTIONS, /sequentially/i);
});

test("Route Engine routes coding/dev/vision/reasoning to Qwen and general chat", () => {
  const devDecision = decideExecutionRoute(
    { prompt: "Build a responsive todo website with localStorage" },
    ORIVELO_MODELS,
  );
  assert.equal(devDecision.selectedModel?.id, "@cf/qwen/qwen3.8-27b");
  assert.equal(devDecision.executionEngine, "native-agent");

  const debugDecision = decideExecutionRoute(
    { prompt: "Fix TypeError in src/app.ts", clineAvailable: false },
    ORIVELO_MODELS,
  );
  assert.equal(debugDecision.selectedModel?.id, "@cf/qwen/qwen3.8-27b");
  assert.equal(debugDecision.executionEngine, "native-agent");

  const visionDecision = decideExecutionRoute(
    { prompt: "Analyze this screenshot", hasImages: true },
    ORIVELO_MODELS,
  );
  assert.equal(visionDecision.selectedModel?.id, "@cf/qwen/qwen3.8-27b");

  const chatDecision = decideExecutionRoute({ prompt: "Hello" }, ORIVELO_MODELS);
  assert.equal(chatDecision.selectedModel?.id, DEFAULT_WORKERS_AI_MODEL);

  // When Kado is unavailable (zero external API keys), Qwen handles general chat too.
  const qwenOnlyChat = decideExecutionRoute(
    { prompt: "Hello" },
    WORKERS_AI_MODELS,
  );
  assert.equal(qwenOnlyChat.selectedModel?.id, "@cf/qwen/qwen3.8-27b");
});

test("discoverModels and providerCapabilities work with AI binding only (no KADO_API_KEY) and ignores retired credentials", async () => {
  const saved = {
    KADO_API_KEY: process.env.KADO_API_KEY,
    ORIVELO_AI_URL: process.env.ORIVELO_AI_URL,
    FORGE_AI_URL: process.env.FORGE_AI_URL,
  };
  try {
    delete process.env.KADO_API_KEY;
    delete process.env.ORIVELO_AI_URL;
    delete process.env.FORGE_AI_URL;
    workersAiQuota.reset();

    setWorkersAiBindingForTests({ run: async () => ({ response: "ok" }) });
    clearModelCache();

    const cfOnly = await discoverModels(true);
    assert.equal(cfOnly.source, "workers-ai-binding");
    assert.equal(
      cfOnly.models.find((m) => m.id === "@cf/qwen/qwen3.8-27b")?.status,
      "available",
    );
    assert.equal(cfOnly.models.find((m) => m.id === "kado")?.status, undefined);
    assert.equal(
      resolveModel("@cf/qwen/qwen3.8-27b", cfOnly.models, { workersAiConfigured: true }),
      "@cf/qwen/qwen3.8-27b",
    );

    const caps = providerCapabilities({ workersAiConfigured: true });
    assert.equal(
      caps.find((p) => p.id === "cloudflare-workers-ai")?.configured,
      true,
    );
    assert.equal(caps.length, 1);

    // Hybrid mode: both AI binding and Kado configured.
    process.env.KADO_API_KEY = "kado_live_test_placeholder";
    clearModelCache();
    const hybrid = await discoverModels(true);
    assert.equal(hybrid.source, "workers-ai-binding");
    assert.equal(hybrid.models.length, 1);
    assert.equal(hybrid.models.every((m) => m.status === "available"), true);
  } finally {
    setWorkersAiBindingForTests(undefined);
    restoreEnv(saved);
    clearModelCache();
  }
});

test("strict free-only neuron cap clamps <= 10,000, rolls over at UTC midnight, and blocks overage", () => {
  const savedCap = process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS;
  try {
    process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS = "999999";
    assert.equal(getWorkersAiDailyNeuronCap(true), WORKERS_AI_FREE_DAILY_NEURONS);
    process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS = "500";
    assert.equal(getWorkersAiDailyNeuronCap(true), 500);
  } finally {
    if (savedCap === undefined) delete process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS;
    else process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS = savedCap;
  }

  const guard = new WorkersAiQuotaGuard();
  const day1 = Date.parse("2026-12-27T10:00:00Z");
  const day2 = Date.parse("2026-12-28T00:01:00Z");

  assert.ok(estimateWorkersAiNeurons(1000, 1000) > 300);
  assert.equal(guard.reserve(100, { now: day1, maxDailyNeurons: 150 }).ok, true);
  assert.equal(guard.reserve(60, { now: day1, maxDailyNeurons: 150 }).ok, false);
  guard.reconcile(100, 40, day1);
  assert.equal(guard.reserve(60, { now: day1, maxDailyNeurons: 150 }).ok, true);

  guard.markExhausted("4006", day1);
  assert.equal(guard.canAfford(1, { now: day1, maxDailyNeurons: 150 }).ok, false);
  // Automatically resets at next UTC midnight.
  assert.equal(guard.canAfford(10, { now: day2, maxDailyNeurons: 150 }).ok, true);
});

test("runWorkersAiCompletion parses native SSE, OpenAI SSE tool_calls, strips <think>, and handles 4006/429", async () => {
  workersAiQuota.reset();
  const signal = new AbortController().signal;

  // Reject unapproved Workers AI model under free-only policy.
  await assert.rejects(
    runWorkersAiCompletion("@cf/other/paid-model", [], signal, () => {}, {
      binding: { run: async () => ({ response: "nope" }) },
      freeOnly: true,
    }),
    /Free-only mode blocked/,
  );

  // Native Workers AI SSE with split UTF-8 and split <think> tag.
  const chunks = [];
  const nativeOut = await runWorkersAiCompletion(
    "@cf/qwen/qwen3.8-27b",
    [{ role: "user", content: "Say hi" }],
    signal,
    (t) => chunks.push(t),
    {
      binding: {
        run: async (model, payload) => {
          assert.equal(model, "@cf/qwen/qwen3.8-27b");
          assert.equal(payload.stream, true);
          assert.ok(payload.max_completion_tokens > 0);
          assert.equal(payload.max_tokens, undefined);
          assert.equal(payload.chat_template_kwargs.enable_thinking, false);
          return sseStream(
            [
              { response: "<thi" },
              { response: "nk>hidden</thi" },
              { response: "nk>Hello λ" },
              "[DONE]",
            ],
            true,
          );
        },
      },
    },
  );
  assert.equal(nativeOut.text, "Hello λ");
  assert.equal(nativeOut.reasoning, "hidden");
  assert.equal(chunks.join(""), "Hello λ");
  assert.ok(!nativeOut.text.includes("hidden"));

  // Truncated native stream without [DONE] fails honestly.
  await assert.rejects(
    runWorkersAiCompletion(
      "@cf/qwen/qwen3.8-27b",
      [{ role: "user", content: "Cut off" }],
      signal,
      () => {},
      {
        binding: {
          run: async () => sseStream([{ response: "partial" }]),
        },
      },
    ),
    /Incomplete response/,
  );

  // OpenAI-compatible SSE with streaming tool_calls + usage.
  const toolOut = await runWorkersAiCompletion(
    "@cf/qwen/qwen3.8-27b",
    [{ role: "user", content: "Create index.html" }],
    signal,
    () => {},
    {
      tools: [
        {
          type: "function",
          function: {
            name: "write_file",
            description: "Write a file",
            parameters: { type: "object" },
          },
        },
      ],
      binding: {
        run: async () =>
          sseStream([
            {
              choices: [
                {
                  delta: {
                    reasoning_content: "Planning HTML",
                    tool_calls: [
                      {
                        index: 0,
                        id: "call_1",
                        type: "function",
                        function: { name: "write_file", arguments: '{"path":"index.html",' },
                      },
                    ],
                  },
                },
              ],
            },
            {
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        function: { arguments: '"content":"<h1>Hi</h1>"}' },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
              usage: { prompt_tokens: 120, completion_tokens: 45 },
            },
            "[DONE]",
          ]),
      },
    },
  );
  assert.equal(toolOut.input, 120);
  assert.equal(toolOut.output, 45);
  assert.equal(toolOut.reasoning, "Planning HTML");
  assert.equal(toolOut.toolCalls?.length, 1);
  assert.equal(toolOut.toolCalls?.[0].function.name, "write_file");
  assert.deepEqual(JSON.parse(toolOut.toolCalls[0].function.arguments), {
    path: "index.html",
    content: "<h1>Hi</h1>",
  });

  // Daily free allocation error 4006 trips quota guard and classifies as rate_limit.
  const qErr = isWorkersAiQuotaError(
    new Error("4006: You have used up your daily free allocation of 10,000 neurons"),
  );
  assert.equal(qErr.dailyExhausted, true);
  assert.equal(qErr.code, "4006");
  assert.equal(classifyRouteError(new Error("4006 daily free allocation")).category, "rate_limit");

  await assert.rejects(
    runWorkersAiCompletion(
      "@cf/qwen/qwen3.8-27b",
      [{ role: "user", content: "Hit cap" }],
      signal,
      () => {},
      {
        binding: {
          run: async () => {
            throw new Error("4006: daily free allocation of 10,000 neurons used up");
          },
        },
      },
    ),
    /daily free allocation exhausted/,
  );
  assert.equal(workersAiQuota.snapshot().exhausted, true);
  workersAiQuota.reset();

  const cleaned = stripThinkBlocks("<think>secret</think>Answer");
  assert.deepEqual(cleaned, { text: "Answer", reasoning: "secret" });
});

test("complete() executes Qwen via AI binding with zero external API keys and supports Chat-to-Build structured actions", async () => {
  const saved = {
    KADO_API_KEY: process.env.KADO_API_KEY,
    ORIVELO_AI_URL: process.env.ORIVELO_AI_URL,
    FORGE_AI_URL: process.env.FORGE_AI_URL,
  };
  try {
    delete process.env.KADO_API_KEY;
    delete process.env.ORIVELO_AI_URL;
    delete process.env.FORGE_AI_URL;
    workersAiQuota.reset();

    const html = "<!doctype html><html><body><h1>Orivelo Qwen Build</h1></body></html>";
    const actionBlock = `<orivelo_action>${JSON.stringify({
      tool: "write_file",
      input: { path: "index.html", content: html },
    })}</orivelo_action>\n<orivelo_action>${JSON.stringify({
      tool: "preview_url",
      input: { port: 3000 },
    })}</orivelo_action>`;

    setWorkersAiBindingForTests({
      run: async (model) => {
        assert.equal(model, "@cf/qwen/qwen3.8-27b");
        return {
          response: `<think>emit files</think>${actionBlock}`,
          usage: { prompt_tokens: 200, completion_tokens: 80 },
        };
      },
    });

    const out = await complete(
      [{ role: "user", content: "Build a landing page" }],
      new AbortController().signal,
      () => {},
    );
    const parsed = parseLinuxStructuredActions(out.text, 1);
    assert.equal(parsed.errors.length, 0);
    assert.equal(parsed.actions.length, 2);
    assert.equal(parsed.actions[0].tool, "write_file");
    assert.equal(parsed.actions[0].input.path, "index.html");
    assert.equal(parsed.actions[1].tool, "preview_url");

    const diag = getRouteDiagnostics();
    assert.equal(diag.workersAi.binding, "AI");
    assert.equal(diag.workersAi.model, "@cf/qwen/qwen3.8-27b");
    assert.ok(diag.workersAi.usedNeurons > 0);
  } finally {
    setWorkersAiBindingForTests(undefined);
    restoreEnv(saved);
    workersAiQuota.reset();
  }
});

test("adaptive output budgets scale by task complexity and remaining free neuron budget", () => {
  const chat = computeAdaptiveOutputBudget({
    taskCategory: "conversation",
    inputBytes: 120,
    estInputTokens: 40,
    remainingNeurons: 8000,
    freeOnly: true,
  });
  assert.equal(chat.ok, true);
  assert.equal(chat.maxTokens, 768);

  const code = computeAdaptiveOutputBudget({
    taskCategory: "code_generation",
    inputBytes: 600,
    estInputTokens: 200,
    remainingNeurons: 8000,
    freeOnly: true,
  });
  assert.equal(code.ok, true);
  assert.equal(code.maxTokens, 3072);

  const dev = computeAdaptiveOutputBudget({
    taskCategory: "software_development",
    hasTools: true,
    inputBytes: 800,
    estInputTokens: 270,
    remainingNeurons: 8000,
    freeOnly: true,
  });
  assert.equal(dev.ok, true);
  assert.equal(dev.maxTokens, WORKERS_AI_FREE_MAX_OUTPUT_TOKENS);

  // Tight remaining neuron budget shrinks output cap automatically.
  const tight = computeAdaptiveOutputBudget({
    taskCategory: "software_development",
    inputBytes: 400,
    estInputTokens: 150,
    remainingNeurons: 200,
    freeOnly: true,
  });
  assert.equal(tight.ok, true);
  assert.ok(tight.maxTokens >= 256 && tight.maxTokens < 1024);

  // Insufficient budget fails closed cleanly.
  const empty = computeAdaptiveOutputBudget({
    taskCategory: "conversation",
    inputBytes: 400,
    estInputTokens: 150,
    remainingNeurons: 40,
    freeOnly: true,
  });
  assert.equal(empty.ok, false);
});

test("account-wide free quota guard fails closed when unverifiable or exhausted", async () => {
  workersAiQuota.reset();
  let calls = 0;
  const mockBinding = {
    run: async () => {
      calls += 1;
      return { response: "should not run" };
    },
  };

  await assert.rejects(
    runWorkersAiCompletion(
      "@cf/qwen/qwen3.8-27b",
      [{ role: "user", content: "Hello" }],
      new AbortController().signal,
      () => {},
      {
        binding: mockBinding,
        accountQuotaCheck: async () => ({
          verified: false,
          usedNeurons: 0,
          maxDailyNeurons: 8000,
          remainingNeurons: 0,
          requestCount: 0,
          maxDailyRequests: 200,
          source: "supabase-all-usage",
          error: "DB down",
        }),
      },
    ),
    /failing closed/i,
  );
  assert.equal(calls, 0);

  await assert.rejects(
    runWorkersAiCompletion(
      "@cf/qwen/qwen3.8-27b",
      [{ role: "user", content: "Hello" }],
      new AbortController().signal,
      () => {},
      {
        binding: mockBinding,
        accountQuotaCheck: async () => ({
          verified: true,
          usedNeurons: 7950,
          maxDailyNeurons: 8000,
          remainingNeurons: 50,
          requestCount: 10,
          maxDailyRequests: 200,
          source: "supabase-provider",
        }),
      },
    ),
    /daily free neuron limit/i,
  );
  assert.equal(calls, 0);
});

test("safe automatic continuation completes length-truncated code responses within free budget", async () => {
  workersAiQuota.reset();
  let hop = 0;
  const streamed = [];
  const out = await runWorkersAiCompletion(
    "@cf/qwen/qwen3.8-27b",
    [{ role: "user", content: "Write a calculator function" }],
    new AbortController().signal,
    (t) => streamed.push(t),
    {
      taskCategory: "code_generation",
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
        run: async () => {
          hop += 1;
          if (hop === 1) {
            return sseStream([
              {
                choices: [
                  {
                    delta: { content: "function calc(a,b){return " },
                    finish_reason: "length",
                  },
                ],
                usage: { prompt_tokens: 50, completion_tokens: 20 },
              },
              "[DONE]",
            ]);
          }
          return sseStream([
            {
              choices: [
                {
                  delta: { content: "a + b;}" },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 10 },
            },
            "[DONE]",
          ]);
        },
      },
    },
  );
  assert.equal(hop, 2);
  assert.equal(out.continuationsUsed, 1);
  assert.equal(out.text, "function calc(a,b){return a + b;}");
  assert.equal(streamed.join(""), out.text);
  assert.equal(out.input, 130);
  assert.equal(out.output, 30);
});

test("Qwen exhaustion fails closed without another provider", async () => {
  const tried = [];
  await assert.rejects(executeWithRouteFallback({
    initialModel: WORKERS_AI_MODELS[0],
    classification: classifyPrompt({prompt:"Build a website"}),
    catalog: ORIVELO_MODELS,
    signal: new AbortController().signal,
    freeOnly: true,
    run: async model => { tried.push(model.id); throw new Error("Workers AI daily free allocation exhausted (code 4006)"); },
  }), /No compatible free model/);
  assert.deepEqual(tried, [DEFAULT_WORKERS_AI_MODEL]);
});

test("usage recording recognizes missing optional metadata columns in PostgREST", () => {
  assert.equal(isUsageMetadataColumnMissing({ code: "PGRST204", message: "Could not find the 'model_id' column of 'usage_records' in the schema cache" }), true);
  assert.equal(isUsageMetadataColumnMissing({ code: "42703", message: "column usage_records.provider does not exist" }), true);
  assert.equal(isUsageMetadataColumnMissing({ code: "PGRST204", message: "Could not find the 'task_id' column of 'usage_records' in the schema cache" }), false);
  assert.equal(isUsageMetadataColumnMissing({ code: "42501", message: "permission denied for provider" }), false);
});


test("Workers AI binding wait aborts even when the provider never responds", async () => {
  workersAiQuota.reset();
  const abort = new AbortController();
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const pending = runWorkersAiCompletion(DEFAULT_WORKERS_AI_MODEL, [{role:"user", content:"Write HTML"}], abort.signal, () => {}, {
    binding: {run: () => { entered(); return new Promise(() => {}); }},
  });
  await started;
  abort.abort(new Error("test disconnect"));
  await assert.rejects(pending, /test disconnect/);
  assert.ok(workersAiQuota.snapshot().usedNeurons > 0);
  workersAiQuota.reset();
});


test("Qwen action turns use non-streaming generation and retain complete validated file actions on length truncation", async () => {
  workersAiQuota.reset();
  const block = '<orivelo_action>{"tool":"write_file","input":{"path":"index.html","content":"<h1>Shop</h1>"}}</orivelo_action>';
  const out = await runWorkersAiCompletion(DEFAULT_WORKERS_AI_MODEL, [{role:"user",content:"Build"}], new AbortController().signal, () => {}, {
    actionTurn:true, binding:{run:async (_model,payload) => {
      assert.equal(payload.stream,false);
      return {choices:[{message:{content:block+'<orivelo_action>{"tool":'},finish_reason:"length"}]};
    }}
  });
  assert.equal(out.partial,true);
  assert.equal(parseLinuxStructuredActions(out.text,1).actions.length,1);
  workersAiQuota.reset();
});
