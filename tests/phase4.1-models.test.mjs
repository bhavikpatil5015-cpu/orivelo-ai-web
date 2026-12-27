import test from "node:test";
import assert from "node:assert/strict";
import {
  WORKERS_AI_MODELS,
  isVerifiedFreeModel,
  selectBestModel,
  validateModelSelection,
} from "../src/lib/models.ts";
import { clearModelCache, discoverModels } from "../src/server/model-registry.ts";

test("Qwen catalog exposes the sole free model without :free suffix requirement", () => {
  assert.ok(WORKERS_AI_MODELS.length >= 1);
  const qwen = WORKERS_AI_MODELS[0];
  assert.equal(qwen.id, "@cf/qwen/qwen3.8-27b");
  assert.equal(qwen.provider, "cloudflare-workers-ai");
  assert.equal(isVerifiedFreeModel(qwen), true);

  const check = validateModelSelection("@cf/qwen/qwen3.8-27b", true, WORKERS_AI_MODELS);
  assert.equal(check.ok, true);

  const paid = validateModelSelection("openai/gpt-4o", true, WORKERS_AI_MODELS);
  assert.equal(paid.ok, false);
});

test("selectBestModel never falls back to paid models", () => {
  const paid = {
    ...WORKERS_AI_MODELS[0],
    id: "paid-model",
    free: false,
    pricing: { promptPerMillion: 5, completionPerMillion: 15, isFree: false },
  };
  const picked = selectBestModel([paid, ...WORKERS_AI_MODELS], {
    task: "coding",
    mode: "free",
    freeOnly: true,
  });
  assert.equal(picked?.id, "@cf/qwen/qwen3.8-27b");
});

test("discoverModels reports missing binding and Qwen availability honestly", async () => {
  const {setWorkersAiBindingForTests,workersAiQuota}=await import("../src/server/workers-ai.ts");
  try {
    setWorkersAiBindingForTests(null); clearModelCache();
    assert.equal((await discoverModels(true)).source,"unconfigured");
    setWorkersAiBindingForTests({run:async()=>({response:"ok"})}); workersAiQuota.reset(); clearModelCache();
    const found=await discoverModels(true);
    assert.equal(found.source,"workers-ai-binding");
    assert.equal(found.models.length,1);
    assert.equal(found.models[0].status,"available");
  } finally { setWorkersAiBindingForTests(undefined); clearModelCache(); }
});
