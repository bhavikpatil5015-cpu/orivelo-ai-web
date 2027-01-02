/**
 * Orivelo AI — Cloudflare Workers AI Binding Adapter (`@cf/qwen/qwen3.8-27b`)
 *
 * Uses the existing production `AI` binding via `@opennextjs/cloudflare`
 * (`getCloudflareContext().env.AI`) with zero external API keys and zero
 * duplicate bindings.
 *
 * Strict free-only safeguards:
 * - Allowlists only verified free models in `WORKERS_AI_MODELS`
 * - Enforces an account-wide UTC-daily neuron ceiling via Supabase
 *   `public.usage_records` (default 8,000 neurons/day, clamped <= 10,000)
 *   plus a daily request cap (default 200, clamped <= 500)
 * - FAILS CLOSED (HTTP 503) when the account-wide quota check cannot run
 *   in production, so unverified usage can never hit billed Workers AI tiers
 * - Keeps an isolate-local guard as a fast secondary safeguard (never treated
 *   as an account-wide guarantee on its own)
 * - Computes adaptive output token budgets by task category and remaining free
 *   neuron budget (1,536 for multilingual chat up to 4,096 for code/agent work)
 * - Performs bounded automatic continuation (max 2 hops) on `length` truncation
 *   when safe (non-structured, no pending tool calls, sufficient budget)
 * - Detects Cloudflare free-tier exhaustion codes (4006 / 3036 / HTTP 429)
 *   and trips a UTC-midnight stop so callers fail closed
 */

import {
  DEFAULT_WORKERS_AI_MODEL,
  WORKERS_AI_MODELS,
  isVerifiedFreeModel,
} from "../lib/models.ts";
import { safeSliceTail } from "../lib/conversation-budget.ts";
import { events } from "../lib/sse.ts";
import { Problem } from "./security.ts";
import type { ToolCallRecord, ToolDefinition, Turn } from "./intelligence.ts";

export const WORKERS_AI_BINDING_NAME = "AI";
export const WORKERS_AI_MODEL_ID = DEFAULT_WORKERS_AI_MODEL;
export const WORKERS_AI_PROVIDER_ID = "cloudflare-workers-ai";
export const WORKERS_AI_FREE_DAILY_NEURONS = 10_000;
export const WORKERS_AI_DEFAULT_SAFE_NEURONS = 8_000;
export const WORKERS_AI_DEFAULT_MAX_DAILY_REQUESTS = 200;
export const WORKERS_AI_HARD_MAX_DAILY_REQUESTS = 500;
export const WORKERS_AI_EST_INPUT_NEURONS_PER_M = 40_909;
export const WORKERS_AI_EST_OUTPUT_NEURONS_PER_M = 290_909;
export const WORKERS_AI_FREE_MAX_INPUT_TOKENS = 24_000;
export const WORKERS_AI_FREE_MAX_OUTPUT_TOKENS = 4_096;
export const WORKERS_AI_MIN_OUTPUT_TOKENS = 256;
export const WORKERS_AI_MAX_CONTINUATIONS = 2;

export type AdaptiveBudgetTask =
  | "conversation"
  | "translation"
  | "writing"
  | "research"
  | "math"
  | "reasoning"
  | "image_analysis"
  | "code_generation"
  | "debugging"
  | "codebase_analysis"
  | "software_development"
  | "project_modification"
  | "multi_step_dev";

export interface WorkersAiBinding {
  run(
    model: string,
    input: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
}

export interface AccountQuotaCheckResult {
  verified: boolean;
  usedNeurons: number;
  maxDailyNeurons: number;
  remainingNeurons: number;
  requestCount: number;
  maxDailyRequests: number;
  legacyUnlabelledCount?: number;
  resetsAt?: string;
  source:
    | "supabase-provider"
    | "supabase-provider-plus-legacy"
    | "supabase-all-usage"
    | "injected-test";
  error?: string;
}

export interface WorkersAiRunOptions {
  actionTurn?: boolean;
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  structured?: boolean;
  taskCategory?: AdaptiveBudgetTask;
  enableThinking?: boolean;
  reasoningEffort?: "low" | "medium" | "xhigh";
  /** Optional bounded JPEG data URL for verified multimodal Qwen 3.8 27B requests. */
  imageDataUrl?: string;
  maxTokens?: number;
  allowContinuation?: boolean;
  maxContinuations?: number;
  binding?: WorkersAiBinding | null;
  freeOnly?: boolean;
  accountQuotaCheck?: (now: number, freeOnly: boolean) => Promise<AccountQuotaCheckResult>;
  onUsage?: (usage: {
    input: number | null;
    output: number | null;
    estimatedInput: number;
    estimatedOutput: number;
    estimatedNeurons: number;
    partial: boolean;
  }) => void;
}

export interface WorkersAiCompletionResult {
  partial?: boolean;
  text: string;
  input: number | null;
  output: number | null;
  estimatedInput?: number;
  estimatedOutput?: number;
  toolCalls?: ToolCallRecord[];
  reasoning?: string;
  estimatedNeurons: number;
  outputBudgetUsed: number;
  continuationsUsed: number;
  quotaSource: AccountQuotaCheckResult["source"];
}

export interface WorkersAiQuotaSnapshot {
  binding: string;
  model: string;
  dayKey: string;
  usedNeurons: number;
  maxDailyNeurons: number;
  remainingNeurons: number;
  maxDailyRequests: number;
  requestCount: number;
  exhausted: boolean;
  lastErrorCode: string | null;
  enforcementScope: "account-wide-supabase+isolate-guard+cf-free-tier";
  note: string;
}

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

function utcDayStartIso(now = Date.now()): string {
  const d = new Date(now);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
  ).toISOString();
}

export function nextUtcMidnightIso(now = Date.now()): string {
  const d = new Date(now);
  return new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1),
  ).toISOString();
}

export function secondsUntilUtcMidnight(now = Date.now()): number {
  const d = new Date(now);
  const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(60, Math.ceil((next - now) / 1000));
}

export function estimateWorkersAiNeurons(
  inputTokens: number,
  outputTokens: number,
): number {
  const safeIn = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const safeOut = Math.max(0, Number.isFinite(outputTokens) ? outputTokens : 0);
  const neurons =
    (safeIn * WORKERS_AI_EST_INPUT_NEURONS_PER_M) / 1_000_000 +
    (safeOut * WORKERS_AI_EST_OUTPUT_NEURONS_PER_M) / 1_000_000;
  return Math.max(1, Math.ceil(neurons));
}

export function getWorkersAiDailyNeuronCap(freeOnly = true): number {
  const raw = Number(process.env.ORIVELO_CF_AI_MAX_DAILY_NEURONS);
  const configured =
    Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : WORKERS_AI_DEFAULT_SAFE_NEURONS;
  return freeOnly
    ? Math.max(1, Math.min(WORKERS_AI_FREE_DAILY_NEURONS, configured))
    : Math.max(1, configured);
}

export function getWorkersAiDailyRequestCap(freeOnly = true): number {
  const raw = Number(process.env.ORIVELO_CF_AI_MAX_DAILY_REQUESTS);
  const configured =
    Number.isFinite(raw) && raw > 0
      ? Math.floor(raw)
      : WORKERS_AI_DEFAULT_MAX_DAILY_REQUESTS;
  return freeOnly
    ? Math.max(1, Math.min(WORKERS_AI_HARD_MAX_DAILY_REQUESTS, configured))
    : Math.max(1, configured);
}

/**
 * Adaptive output token budget tailored to task complexity and dynamically
 * bounded by remaining free daily neurons so simple chat stays cheap and
 * multi-file coding/app builds can use up to 4,096 tokens safely.
 */
export function computeAdaptiveOutputBudget(params: {
  taskCategory?: AdaptiveBudgetTask;
  structured?: boolean;
  hasTools?: boolean;
  inputBytes: number;
  estInputTokens: number;
  remainingNeurons: number;
  requestedMaxTokens?: number;
  freeOnly?: boolean;
}): { ok: true; maxTokens: number; baseCap: number } | { ok: false; error: string } {
  const freeOnly = params.freeOnly ?? true;
  let baseCap = 1024;
  if (params.requestedMaxTokens && params.requestedMaxTokens > 0) {
    baseCap = Math.floor(params.requestedMaxTokens);
  } else if (params.structured) {
    baseCap = 2048;
  } else if (params.hasTools) {
    baseCap = 4096;
  } else {
    switch (params.taskCategory) {
      case "conversation":
      case "translation":
        // Higher cap avoids mid-answer truncation on Indic/CJK/Arabic scripts
        // (1.5-3x more tokens than English); short replies still stop at EOS.
        baseCap = 1536;
        break;
      case "writing":
      case "research":
        baseCap = 2560;
        break;
      case "math":
      case "reasoning":
      case "image_analysis":
        baseCap = 3072;
        break;
      case "code_generation":
      case "debugging":
      case "codebase_analysis":
      case "software_development":
      case "project_modification":
      case "multi_step_dev":
        baseCap = 4096;
        break;
      default:
        baseCap = params.inputBytes < 1400 ? 2048 : 3072;
        break;
    }
  }

  const hardCap = freeOnly ? WORKERS_AI_FREE_MAX_OUTPUT_TOKENS : 8192;
  const targetCap = Math.max(WORKERS_AI_MIN_OUTPUT_TOKENS, Math.min(hardCap, baseCap));

  if (!freeOnly) {
    return { ok: true, maxTokens: targetCap, baseCap: targetCap };
  }

  const inputNeurons =
    (Math.max(0, params.estInputTokens) * WORKERS_AI_EST_INPUT_NEURONS_PER_M) /
    1_000_000;
  const neuronBudgetForOutput = params.remainingNeurons - Math.ceil(inputNeurons);
  const maxByBudget = Math.floor(
    (neuronBudgetForOutput * 1_000_000) / WORKERS_AI_EST_OUTPUT_NEURONS_PER_M,
  );

  if (maxByBudget < WORKERS_AI_MIN_OUTPUT_TOKENS) {
    return {
      ok: false,
      error: `Insufficient free Workers AI neuron budget remaining (${Math.max(0, params.remainingNeurons)} neurons).`,
    };
  }

  return {
    ok: true,
    maxTokens: Math.max(WORKERS_AI_MIN_OUTPUT_TOKENS, Math.min(targetCap, maxByBudget)),
    baseCap: targetCap,
  };
}

/**
 * Secondary isolate-local UTC-daily neuron guard.
 * NOT treated as an account-wide guarantee — always paired with
 * `checkAccountWideWorkersAiQuota()` for fail-closed protection.
 */
export class WorkersAiQuotaGuard {
  private dayKey = utcDayKey();
  private usedNeurons = 0;
  private requestCount = 0;
  private exhausted = false;
  private lastErrorCode: string | null = null;

  private rollover(now = Date.now()) {
    const today = utcDayKey(now);
    if (today !== this.dayKey) {
      this.dayKey = today;
      this.usedNeurons = 0;
      this.requestCount = 0;
      this.exhausted = false;
      this.lastErrorCode = null;
    }
  }

  canAfford(
    estimatedNeurons: number,
    options?: { now?: number; maxDailyNeurons?: number; freeOnly?: boolean },
  ): { ok: boolean; remaining: number; maxDailyNeurons: number; exhausted: boolean } {
    this.rollover(options?.now);
    const cap =
      options?.maxDailyNeurons ?? getWorkersAiDailyNeuronCap(options?.freeOnly ?? true);
    const remaining = Math.max(0, cap - this.usedNeurons);
    if (this.exhausted) {
      return { ok: false, remaining: 0, maxDailyNeurons: cap, exhausted: true };
    }
    return {
      ok: this.usedNeurons + estimatedNeurons <= cap,
      remaining,
      maxDailyNeurons: cap,
      exhausted: false,
    };
  }

  reserve(
    estimatedNeurons: number,
    options?: { now?: number; maxDailyNeurons?: number; freeOnly?: boolean },
  ): { ok: boolean; reserved: number; remaining: number; maxDailyNeurons: number } {
    const check = this.canAfford(estimatedNeurons, options);
    if (!check.ok) {
      return {
        ok: false,
        reserved: 0,
        remaining: check.remaining,
        maxDailyNeurons: check.maxDailyNeurons,
      };
    }
    const safeReserve = Math.max(1, Math.ceil(estimatedNeurons));
    this.usedNeurons += safeReserve;
    this.requestCount += 1;
    return {
      ok: true,
      reserved: safeReserve,
      remaining: Math.max(0, check.maxDailyNeurons - this.usedNeurons),
      maxDailyNeurons: check.maxDailyNeurons,
    };
  }

  reconcile(reserved: number, actualNeurons: number, now = Date.now()) {
    this.rollover(now);
    const safeActual = Math.max(0, Math.ceil(actualNeurons));
    this.usedNeurons = Math.max(0, this.usedNeurons - Math.max(0, reserved) + safeActual);
  }

  release(reserved: number, now = Date.now()) {
    this.rollover(now);
    this.usedNeurons = Math.max(0, this.usedNeurons - Math.max(0, reserved));
  }

  markExhausted(code: string | null = "4006", now = Date.now()) {
    this.rollover(now);
    this.exhausted = true;
    this.lastErrorCode = code;
  }

  snapshot(options?: {
    now?: number;
    maxDailyNeurons?: number;
    freeOnly?: boolean;
  }): WorkersAiQuotaSnapshot {
    this.rollover(options?.now);
    const cap =
      options?.maxDailyNeurons ?? getWorkersAiDailyNeuronCap(options?.freeOnly ?? true);
    const reqCap = getWorkersAiDailyRequestCap(options?.freeOnly ?? true);
    return {
      binding: WORKERS_AI_BINDING_NAME,
      model: WORKERS_AI_MODEL_ID,
      dayKey: this.dayKey,
      usedNeurons: this.usedNeurons,
      maxDailyNeurons: cap,
      remainingNeurons: this.exhausted ? 0 : Math.max(0, cap - this.usedNeurons),
      maxDailyRequests: reqCap,
      requestCount: this.requestCount,
      exhausted: this.exhausted || this.usedNeurons >= cap || this.requestCount >= reqCap,
      lastErrorCode: this.lastErrorCode,
      enforcementScope: "account-wide-supabase+isolate-guard+cf-free-tier",
      note: "Account-wide UTC-daily usage is verified against Supabase usage_records before inference (fails closed if unavailable). Isolate-local counts act only as a secondary fast guard.",
    };
  }

  reset(now = Date.now()) {
    this.dayKey = utcDayKey(now);
    this.usedNeurons = 0;
    this.requestCount = 0;
    this.exhausted = false;
    this.lastErrorCode = null;
  }
}

export const workersAiQuota = new WorkersAiQuotaGuard();

// Short-window micro-cache + in-flight coalescing so concurrent requests inside
// the same Worker isolate don't stampede Supabase `usage_records`.
let quotaCache: {
  until: number;
  dayKey: string;
  freeOnly: boolean;
  result: AccountQuotaCheckResult;
} | null = null;
const quotaInFlightByMode = new Map<boolean, Promise<AccountQuotaCheckResult>>();
const QUOTA_MICRO_CACHE_MS = 2_000;

export function invalidateWorkersAiQuotaCache() {
  quotaCache = null;
}

let bindingOverride: WorkersAiBinding | null | undefined = undefined;
let lastKnownBindingState = false;

export function setWorkersAiBindingForTests(binding: WorkersAiBinding | null | undefined) {
  bindingOverride = binding;
  lastKnownBindingState = Boolean(binding && typeof binding.run === "function");
  quotaCache = null;
  quotaInFlightByMode.clear();
}

function isValidBinding(candidate: unknown): candidate is WorkersAiBinding {
  return Boolean(
    candidate &&
      typeof candidate === "object" &&
      typeof (candidate as WorkersAiBinding).run === "function",
  );
}

/**
 * Checks account-wide Workers AI usage since 00:00 UTC across ALL users and
 * Worker isolates using Supabase `public.usage_records`.
 * Fails closed (`verified: false`) if the check cannot run reliably.
 */
export async function checkAccountWideWorkersAiQuota(
  now = Date.now(),
  freeOnly = true,
): Promise<AccountQuotaCheckResult> {
  const dayKey = utcDayKey(now);
  if (
    quotaCache &&
    quotaCache.freeOnly === freeOnly &&
    quotaCache.dayKey === dayKey &&
    quotaCache.until > now
  ) {
    return quotaCache.result;
  }
  const inFlight = quotaInFlightByMode.get(freeOnly);
  if (inFlight) {
    return inFlight;
  }
  const pending = fetchAccountWideWorkersAiQuota(now, freeOnly).then((res) => {
    if (res.verified && res.remainingNeurons > 0) {
      quotaCache = {
        until: now + QUOTA_MICRO_CACHE_MS,
        dayKey,
        freeOnly,
        result: res,
      };
    }
    return res;
  });
  const tracked = pending.finally(() => {
    if (quotaInFlightByMode.get(freeOnly) === tracked) {
      quotaInFlightByMode.delete(freeOnly);
    }
  });
  quotaInFlightByMode.set(freeOnly, tracked);
  return tracked;
}

async function fetchAccountWideWorkersAiQuota(
  now = Date.now(),
  freeOnly = true,
): Promise<AccountQuotaCheckResult> {
  const maxDailyNeurons = getWorkersAiDailyNeuronCap(freeOnly);
  const maxDailyRequests = getWorkersAiDailyRequestCap(freeOnly);
  const sinceIso = utcDayStartIso(now);

  try {
    const { database } = await import("./database.ts");
    const db = database();
    let source: AccountQuotaCheckResult["source"] = "supabase-provider-plus-legacy";
    let query: {
      data: Array<{
        task_id?: string | null;
        step?: number | null;
        provider?: string | null;
        input_tokens?: number | null;
        output_tokens?: number | null;
      }> | null;
      count: number | null;
      error: { code?: string; message?: string } | null;
    } = await db
      .from("usage_records")
      .select("user_id,task_id,step,input_tokens,output_tokens,provider", { count: "exact" })
      .or(`provider.eq.${WORKERS_AI_PROVIDER_ID},provider.is.null`)
      .gte("created_at", sinceIso)
      .limit(5000);

    // If the optional `provider` column migration hasn't been applied, fall back
    // conservatively to ALL usage_records created today UTC (over-counting is safer).
    if (query.error && isUsageMetadataColumnMissing(query.error)) {
      source = "supabase-all-usage";
      query = await db
        .from("usage_records")
        .select("user_id,task_id,step,input_tokens,output_tokens", { count: "exact" })
        .gte("created_at", sinceIso)
        .limit(5000);
    }

    if (query.error) {
      return {
        verified: false,
        usedNeurons: maxDailyNeurons,
        maxDailyNeurons,
        remainingNeurons: 0,
        requestCount: 0,
        maxDailyRequests,
        source,
        error: query.error.message || "Database quota query failed.",
      };
    }

    const rows = Array.isArray(query.data) ? query.data : [];
    const exactCount = typeof query.count === "number" ? query.count : rows.length;
    if (exactCount > rows.length) {
      // Fail closed conservatively if today's row volume exceeds the page ceiling.
      return {
        verified: false,
        usedNeurons: maxDailyNeurons,
        maxDailyNeurons,
        remainingNeurons: 0,
        requestCount: exactCount,
        maxDailyRequests,
        source,
        error: "Daily usage record count exceeded verification window.",
      };
    }
    const seenKeys = new Set<string>();
    let usedNeurons = 0;
    let uniqueCount = 0;
    let legacyUnlabelledCount = 0;
    for (const row of rows) {
      const r = row as {
        user_id?: string | null;
        task_id?: string | null;
        step?: number | null;
        provider?: string | null;
        input_tokens?: number | null;
        output_tokens?: number | null;
      };
      // Guard against duplicate rows from joins/retries without collapsing
      // distinct users who happen to supply the same task_id UUID.
      if (typeof r.task_id === "string" && typeof r.step === "number") {
        const key = `${r.user_id ?? ""}:${r.task_id}:${r.step}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      uniqueCount += 1;
      if (r.provider === null || r.provider === undefined) {
        legacyUnlabelledCount += 1;
      }
      // Conservative defaults if provider omitted token counts.
      const inTok =
        typeof r.input_tokens === "number" && r.input_tokens >= 0 ? r.input_tokens : 1000;
      const outTok =
        typeof r.output_tokens === "number" && r.output_tokens >= 0 ? r.output_tokens : 1000;
      usedNeurons += estimateWorkersAiNeurons(inTok, outTok);
    }

    if (source === "supabase-provider-plus-legacy" && legacyUnlabelledCount === 0) {
      source = "supabase-provider";
    }

    return {
      verified: true,
      usedNeurons,
      maxDailyNeurons,
      remainingNeurons: Math.max(0, maxDailyNeurons - usedNeurons),
      requestCount: seenKeys.size > 0 ? uniqueCount : exactCount,
      maxDailyRequests,
      legacyUnlabelledCount,
      resetsAt: nextUtcMidnightIso(now),
      source,
    };
  } catch (err) {
    return {
      verified: false,
      usedNeurons: maxDailyNeurons,
      maxDailyNeurons,
      remainingNeurons: 0,
      requestCount: 0,
      maxDailyRequests,
      source: "supabase-all-usage",
      error: err instanceof Error ? err.message : "Quota database unavailable.",
    };
  }
}

/**
 * Persists a usage record with optional `provider` and `model_id` columns,
 * gracefully falling back if the additive migration is not applied yet.
 */
export function isUsageMetadataColumnMissing(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  const message = error.message ?? "";
  return /\b(?:provider|model_id)\b/i.test(message) &&
    (error.code === "PGRST204" || error.code === "42703" ||
      /(?:column.*does not exist|column.*schema cache|schema cache.*column)/i.test(message));
}

export async function recordUsageRecord(record: {
  user_id: string;
  task_id: string;
  step: number;
  input_tokens: number | null;
  output_tokens: number | null;
  provider?: string;
  model_id?: string;
}) {
  const { database } = await import("./database.ts");
  const db = database();
  const baseRow = {
    user_id: record.user_id,
    task_id: record.task_id,
    step: record.step,
    input_tokens: record.input_tokens,
    output_tokens: record.output_tokens,
  };
  const withMeta =
    record.provider || record.model_id
      ? {
          ...baseRow,
          ...(record.provider ? { provider: record.provider } : {}),
          ...(record.model_id ? { model_id: record.model_id } : {}),
        }
      : baseRow;

  // Use idempotent upsert so retried requests or failure reconciliation never
  // crash with duplicate-key errors or double-count token consumption.
  const first = await db
    .from("usage_records")
    .upsert(withMeta, { onConflict: "user_id,task_id,step", ignoreDuplicates: false });
  if (!first.error) return first;
  if (
    (record.provider || record.model_id) &&
    isUsageMetadataColumnMissing(first.error)
  ) {
    const fallback = await db
      .from("usage_records")
      .upsert(baseRow, { onConflict: "user_id,task_id,step", ignoreDuplicates: false });
    if (fallback.error) throw new Problem(503, "Usage recording failed.");
    return fallback;
  }
  throw new Problem(503, "Usage recording failed.");
}

/**
 * Meters background/automation Qwen Workers AI calls into `agent_tasks`
 * (kind="workflow") and `usage_records` so they always count toward the
 * account-wide UTC-daily free neuron ceiling without blocking interactive
 * chat concurrency slots.
 */
export async function meterBackgroundWorkersAiCall(params: {
  userId: string;
  inputTokens: number;
  outputTokens: number;
  modelId?: string;
  status?: "done" | "failed";
}): Promise<void> {
  if (!params.userId) return;
  try {
    const { database } = await import("./database.ts");
    const db = database();
    const taskId = crypto.randomUUID();
    const nowIso = new Date().toISOString();
    const taskInsert = await db.from("agent_tasks").insert({
      user_id: params.userId,
      id: taskId,
      kind: "workflow",
      status: params.status ?? "done",
      finished_at: nowIso,
    });
    if (taskInsert.error) {
      console.warn("[orivelo:usage] bg_task_record_failed", {
        code: taskInsert.error.code ?? null,
      });
      return;
    }
    await recordUsageRecord({
      user_id: params.userId,
      task_id: taskId,
      step: 0,
      input_tokens: Math.max(0, Math.round(params.inputTokens)),
      output_tokens: Math.max(0, Math.round(params.outputTokens)),
      provider: WORKERS_AI_PROVIDER_ID,
      model_id: params.modelId ?? WORKERS_AI_MODEL_ID,
    });
    invalidateWorkersAiQuotaCache();
  } catch (err) {
    console.warn("[orivelo:usage] bg_usage_record_failed", {
      detail: err instanceof Error ? err.name : "unknown",
    });
  }
}

/**
 * Resolves the existing Cloudflare Workers AI binding named `"AI"`.
 * Returns `null` cleanly when running outside Cloudflare Workers (e.g. Node tests).
 */
export async function resolveWorkersAiBinding(
  override?: WorkersAiBinding | null,
): Promise<WorkersAiBinding | null> {
  if (override !== undefined) {
    lastKnownBindingState = isValidBinding(override);
    return isValidBinding(override) ? override : null;
  }
  if (bindingOverride !== undefined) {
    lastKnownBindingState = isValidBinding(bindingOverride);
    return isValidBinding(bindingOverride) ? bindingOverride : null;
  }
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const env = getCloudflareContext().env as { AI?: unknown } | undefined;
    const candidate = env?.[WORKERS_AI_BINDING_NAME];
    const ok = isValidBinding(candidate);
    lastKnownBindingState = ok;
    return ok ? candidate : null;
  } catch {
    lastKnownBindingState = false;
    return null;
  }
}

export async function isWorkersAiAvailable(
  override?: WorkersAiBinding | null,
): Promise<boolean> {
  return (await resolveWorkersAiBinding(override)) !== null;
}

export function getLastKnownWorkersAiAvailability(): boolean {
  return lastKnownBindingState;
}

export function isWorkersAiQuotaError(err: unknown): {
  isQuota: boolean;
  dailyExhausted: boolean;
  code: string | null;
  retryAfterSeconds: number;
} {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const codeMatch = msg.match(/\b(4006|3036)\b/);
  const status =
    err && typeof err === "object" && "status" in err
      ? Number((err as { status?: unknown }).status)
      : 0;
  const dailyExhausted =
    Boolean(codeMatch) ||
    /daily\s+free\s+allocation|10,?000\s+neurons|neurons.*limit|workers\s+ai.*quota/i.test(msg);
  const isRateLimit =
    dailyExhausted || status === 429 || /\b429\b|rate\s*limit|too\s+many\s+requests/i.test(msg);

  const retryMatch = msg.match(/retry\s+in\s+(\d+)/i);
  const retryAfterSeconds = dailyExhausted
    ? secondsUntilUtcMidnight()
    : retryMatch
      ? Math.max(1, Math.min(180, Number(retryMatch[1])))
      : 30;

  return {
    isQuota: isRateLimit,
    dailyExhausted,
    code: codeMatch?.[1] ?? (status === 429 ? "429" : null),
    retryAfterSeconds,
  };
}

/**
 * Strips Qwen `<think>...</think>` reasoning traces from user-visible text.
 */
export function stripThinkBlocks(raw: string): { text: string; reasoning: string } {
  let reasoning = "";
  const text = raw.replace(/<think>([\s\S]*?)<\/think>/gi, (_m, inner: string) => {
    reasoning += inner;
    return "";
  });
  const openIdx = text.search(/<think>/i);
  if (openIdx >= 0) {
    reasoning += text.slice(openIdx).replace(/^<think>/i, "");
    return { text: text.slice(0, openIdx).trim(), reasoning: reasoning.trim() };
  }
  return { text: text.trim(), reasoning: reasoning.trim() };
}

class StreamingThinkFilter {
  private buffer = "";
  private inThink = false;
  public reasoning = "";

  push(chunk: string): string {
    this.buffer += chunk;
    let out = "";
    while (this.buffer.length > 0) {
      if (this.inThink) {
        const endIdx = this.buffer.search(/<\/think>/i);
        if (endIdx < 0) {
          const keep = Math.min(this.buffer.length, 8);
          this.reasoning += this.buffer.slice(0, this.buffer.length - keep);
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          break;
        }
        this.reasoning += this.buffer.slice(0, endIdx);
        this.buffer = this.buffer.slice(endIdx + "</think>".length);
        this.inThink = false;
      } else {
        const startIdx = this.buffer.search(/<think>/i);
        if (startIdx < 0) {
          const ltIdx = this.buffer.lastIndexOf("<");
          if (ltIdx >= 0 && this.buffer.length - ltIdx < "<think>".length) {
            out += this.buffer.slice(0, ltIdx);
            this.buffer = this.buffer.slice(ltIdx);
          } else {
            out += this.buffer;
            this.buffer = "";
          }
          break;
        }
        out += this.buffer.slice(0, startIdx);
        this.buffer = this.buffer.slice(startIdx + "<think>".length);
        this.inThink = true;
      }
    }
    return out;
  }

  flush(): string {
    const remaining = this.inThink ? "" : this.buffer;
    if (this.inThink) this.reasoning += this.buffer;
    this.buffer = "";
    return remaining;
  }
}

function normalizeToolCallRecord(raw: unknown, idx: number): ToolCallRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as {
    id?: unknown;
    name?: unknown;
    arguments?: unknown;
    function?: { name?: unknown; arguments?: unknown };
  };
  const fnName =
    typeof obj.function?.name === "string"
      ? obj.function.name
      : typeof obj.name === "string"
        ? obj.name
        : "";
  if (!fnName.trim()) return null;

  const rawArgs =
    obj.function?.arguments !== undefined ? obj.function.arguments : obj.arguments;
  const argsString =
    typeof rawArgs === "string"
      ? rawArgs
      : rawArgs === undefined || rawArgs === null
        ? "{}"
        : JSON.stringify(rawArgs);
  if (argsString.length > 32_768) {
    throw new Problem(502, "Tool call arguments exceeded safe limit.");
  }

  return {
    id:
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : `cf_call_${idx}`,
    type: "function",
    function: {
      name: fnName.trim(),
      arguments: argsString,
    },
  };
}

function isReadableStream(value: unknown): value is ReadableStream<Uint8Array> {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as ReadableStream<Uint8Array>).getReader === "function",
  );
}

function extractUsage(usage: unknown): { input: number | null; output: number | null } {
  if (!usage || typeof usage !== "object") return { input: null, output: null };
  const u = usage as { prompt_tokens?: unknown; completion_tokens?: unknown };
  return {
    input:
      Number.isSafeInteger(u.prompt_tokens) && Number(u.prompt_tokens) >= 0
        ? (u.prompt_tokens as number)
        : null,
    output:
      Number.isSafeInteger(u.completion_tokens) && Number(u.completion_tokens) >= 0
        ? (u.completion_tokens as number)
        : null,
  };
}

function sanitizeWorkersAiError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(/\bsk-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\btvly-[A-Za-z0-9._-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
    .slice(0, 180);
}

function removePrefixOverlap(existing: string, continuation: string): string {
  const tail = existing.slice(-Math.min(400, existing.length));
  if (!tail || !continuation) return continuation;
  const maxOverlap = Math.min(tail.length, continuation.length);
  for (let len = maxOverlap; len >= 16; len--) {
    if (tail.endsWith(continuation.slice(0, len))) {
      return continuation.slice(len);
    }
  }
  return continuation;
}

interface SingleHopResult {
  text: string;
  reasoning: string;
  input: number | null;
  output: number | null;
  toolCalls: ToolCallRecord[];
  done: boolean;
  truncated: boolean;
  estimatedNeurons: number;
  finishReason: string | null;
  sawDone: boolean;
  eventCount: number;
  streamMode: "sse" | "object";
}

function classifyFinishReason(
  reason: unknown,
): { done: boolean; truncated: boolean; normalized: string | null } {
  if (typeof reason !== "string" || !reason.trim()) {
    return { done: false, truncated: false, normalized: null };
  }
  const normalized = reason.trim().toLowerCase();
  if (
    normalized === "stop" ||
    normalized === "tool_calls" ||
    normalized === "function_call" ||
    normalized === "end_turn"
  ) {
    return { done: true, truncated: false, normalized };
  }
  if (
    normalized === "length" ||
    normalized === "max_tokens" ||
    normalized === "content_filter"
  ) {
    return { done: false, truncated: true, normalized };
  }
  return { done: false, truncated: false, normalized };
}

async function runSingleWorkersAiHop(params: {
  binding: WorkersAiBinding;
  modelId: string;
  messages: Turn[];
  signal: AbortSignal;
  delta: (text: string) => void;
  estInputTokens: number;
  maxTokens: number;
  freeOnly: boolean;
  structured: boolean;
  enableTools: boolean;
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  enableThinking: boolean;
  actionTurn?: boolean;
  reasoningEffort?: "low" | "medium" | "xhigh";
  imageDataUrl?: string;
}): Promise<SingleHopResult> {
  params.signal.throwIfAborted();
  const safeImageUrl =
    params.imageDataUrl &&
    params.imageDataUrl.length <= 190_000 &&
    /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(params.imageDataUrl)
      ? params.imageDataUrl
      : undefined;
  const formattedMessages = safeImageUrl
    ? params.messages.map((m, idx) =>
        idx === params.messages.length - 1 && m.role === "user"
          ? {
              ...m,
              content: [
                { type: "text", text: m.content },
                { type: "image_url", image_url: { url: safeImageUrl } },
              ],
            }
          : m,
      )
    : params.messages;
  const estimatedNeurons = estimateWorkersAiNeurons(
    params.estInputTokens,
    params.maxTokens,
  );
  const reservation = workersAiQuota.reserve(estimatedNeurons, {
    freeOnly: params.freeOnly,
  });
  if (!reservation.ok) {
    throw new Problem(
      429,
      `Workers AI daily free neuron limit reached (${reservation.maxDailyNeurons} neurons/day). Retry after 00:00 UTC.`,
      {
        code: "provider_exhausted",
        scope: "provider_exhaustion",
        resetsAt: nextUtcMidnightIso(),
        retryAfterSeconds: secondsUntilUtcMidnight(),
      },
    );
  }

  const payload: Record<string, unknown> = {
    messages: formattedMessages,
    stream: !params.actionTurn,
    max_completion_tokens: params.maxTokens,
    chat_template_kwargs: {
      enable_thinking: params.enableThinking,
    },
    ...(params.enableThinking && params.reasoningEffort
      ? { reasoning_effort: params.reasoningEffort }
      : {}),
    ...(params.structured ? { response_format: { type: "json_object" } } : {}),
    ...(params.enableTools && params.tools?.length
      ? {
          tools: params.tools,
          tool_choice: params.toolChoice ?? "auto",
        }
      : {}),
  };

  let rawResult: unknown;
  try {
    const pending = params.binding.run(params.modelId, payload, {
      returnRawResponse: false,
    });
    // The binding need not support AbortSignal. Bound our wait, and cancel any
    // stream that arrives after a disconnect instead of consuming it.
    let onAbort: (() => void) | undefined;
    const abort = new Promise<never>((_, reject) => {
      onAbort = () => reject(params.signal.reason);
      if (params.signal.aborted) onAbort();
      else params.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      rawResult = await Promise.race([pending, abort]);
      params.signal.throwIfAborted();
    } catch (err) {
      if (params.signal.aborted) {
        void pending.then((late) => {
          if (isReadableStream(late)) return late.cancel();
        }).catch(() => undefined);
      }
      throw err;
    } finally {
      if (onAbort) params.signal.removeEventListener("abort", onAbort);
    }
  } catch (err) {
    // An aborted binding call may still have consumed neurons. Keep its
    // reservation rather than treating unconfirmed usage as zero.
    if (params.signal.aborted) throw params.signal.reason;
    workersAiQuota.release(reservation.reserved);

    const quota = isWorkersAiQuotaError(err);
    if (quota.dailyExhausted) {
    workersAiQuota.markExhausted(quota.code);
    invalidateWorkersAiQuotaCache();
    throw new Problem(
        429,
        `Workers AI daily free allocation exhausted${quota.code ? ` (code ${quota.code})` : ""}. Retry in ${quota.retryAfterSeconds} seconds.`,
        {
          code: "provider_exhausted",
          scope: "provider_exhaustion",
          resetsAt: nextUtcMidnightIso(),
          retryAfterSeconds: quota.retryAfterSeconds,
        },
      );
    }
    if (quota.isQuota) {
      throw new Problem(
        429,
        `Workers AI rate limited. Retry in ${quota.retryAfterSeconds} seconds.`,
        {
          code: "rate_limit",
          scope: "provider_exhaustion",
          retryAfterSeconds: quota.retryAfterSeconds,
        },
      );
    }

    const detail = sanitizeWorkersAiError(err);
    console.error("[orivelo:run] workers_ai_error", {
      provider: WORKERS_AI_PROVIDER_ID,
      model: params.modelId,
      detail,
    });
    throw new Problem(
      502,
      detail
        ? `Workers AI could not complete this request (${detail}).`
        : "Workers AI could not complete this request.",
    );
  }

  let text = "";
  let reasoning = "";
  let done = false;
  let truncated = false;
  let finishReason: string | null = null;
  let sawDone = false;
  let eventCount = 0;
  let streamMode: "sse" | "object" = "object";
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  const toolCallMap = new Map<number, ToolCallRecord>();
  const thinkFilter = new StreamingThinkFilter();

  try {
    if (isReadableStream(rawResult)) {
      streamMode = "sse";
      for await (const data of events(rawResult, params.signal)) {
        if (!data) continue;
        if (data === "[DONE]") {
          sawDone = true;
          done = true;
          break;
        }
        let event: {
          error?: unknown;
          done?: unknown;
          finish_reason?: unknown;
          stop_reason?: unknown;
          response?: unknown;
          reasoning?: unknown;
          reasoning_content?: unknown;
          tool_calls?: unknown[];
          usage?: unknown;
          choices?: Array<{
            finish_reason?: unknown;
            stop_reason?: unknown;
            delta?: {
              content?: unknown;
              reasoning?: unknown;
              reasoning_content?: unknown;
              tool_calls?: Array<{
                index?: unknown;
                id?: unknown;
                type?: unknown;
                function?: { name?: unknown; arguments?: unknown };
              }>;
            };
          }>;
        };
        try {
          event = JSON.parse(data);
        } catch {
          console.error("[orivelo:run] workers_ai_sse_parse_error", { eventCount });
          throw new Problem(502, "Workers AI returned an unreadable stream event.");
        }
        eventCount += 1;
        if (event.error) {
          const errStr =
            typeof event.error === "string" ? event.error : JSON.stringify(event.error);
          const quota = isWorkersAiQuotaError(errStr);
          if (quota.dailyExhausted) {
            workersAiQuota.markExhausted(quota.code);
            throw new Problem(
              429,
              `Workers AI daily free allocation exhausted. Retry in ${quota.retryAfterSeconds} seconds.`,
              {
                code: "provider_exhausted",
                scope: "provider_exhaustion",
                resetsAt: nextUtcMidnightIso(),
                retryAfterSeconds: quota.retryAfterSeconds,
              },
            );
          }
          throw new Problem(
            502,
            `Workers AI returned an error: ${sanitizeWorkersAiError(errStr)}`,
          );
        }

        if (event.usage) {
          const parsedUsage = extractUsage(event.usage);
          if (parsedUsage.input !== null) inputTokens = parsedUsage.input;
          if (parsedUsage.output !== null) outputTokens = parsedUsage.output;
        }

        // Format 1: Native Workers AI SSE (`{"response":"..."}`)
        // Wait for explicit `data: [DONE]`, `done: true`, or finish_reason before marking complete.
        if (typeof event.response === "string") {
          const visible = thinkFilter.push(event.response);
          if (visible) {
            text += visible;
            if (text.length > 36_000) throw new Problem(502, "Response too long.");
            params.delta(visible);
          }
        }
        if (typeof event.reasoning_content === "string") {
          reasoning += event.reasoning_content;
        } else if (typeof event.reasoning === "string") {
          reasoning += event.reasoning;
        }
        if (Array.isArray(event.tool_calls)) {
          event.tool_calls.forEach((tc, i) => {
            const norm = normalizeToolCallRecord(tc, i);
            if (norm) toolCallMap.set(i, norm);
          });
        }
        if (event.done === true) {
          sawDone = true;
          done = true;
        }
        const topFinish = classifyFinishReason(event.finish_reason ?? event.stop_reason);
        if (topFinish.normalized) finishReason = topFinish.normalized;
        if (topFinish.done) done = true;
        if (topFinish.truncated) truncated = true;

        // Format 2: OpenAI-compatible SSE (`{"choices":[{"delta":{...}}]}`)
        const choice = event.choices?.[0];
        if (choice) {
          if (typeof choice.delta?.reasoning_content === "string") {
            reasoning += choice.delta.reasoning_content;
          } else if (typeof choice.delta?.reasoning === "string") {
            reasoning += choice.delta.reasoning;
          }
          if (typeof choice.delta?.content === "string") {
            const visible = thinkFilter.push(choice.delta.content);
            if (visible) {
              text += visible;
              if (text.length > 36_000) throw new Problem(502, "Response too long.");
              params.delta(visible);
            }
          }
          if (Array.isArray(choice.delta?.tool_calls)) {
            for (const tc of choice.delta.tool_calls) {
              const idx =
                typeof tc.index === "number" && Number.isInteger(tc.index) && tc.index >= 0
                  ? tc.index
                  : 0;
              const existing = toolCallMap.get(idx) ?? {
                id: typeof tc.id === "string" && tc.id ? tc.id : `cf_call_${idx}`,
                type: "function" as const,
                function: { name: "", arguments: "" },
              };
              if (typeof tc.id === "string" && tc.id) existing.id = tc.id;
              if (typeof tc.function?.name === "string") {
                existing.function.name += tc.function.name;
              }
              if (typeof tc.function?.arguments === "string") {
                existing.function.arguments += tc.function.arguments;
              }
              if (existing.function.arguments.length > 32_768) {
                throw new Problem(502, "Tool call arguments exceeded safe limit.");
              }
              toolCallMap.set(idx, existing);
            }
          }
          const choiceFinish = classifyFinishReason(choice.finish_reason ?? choice.stop_reason);
          if (choiceFinish.normalized) finishReason = choiceFinish.normalized;
          if (choiceFinish.done) done = true;
          if (choiceFinish.truncated) truncated = true;
        }
      }

      const flushed = thinkFilter.flush();
      if (flushed) {
        text += flushed;
        if (text.length > 36_000) throw new Problem(502, "Response too long.");
        params.delta(flushed);
      }
      if (thinkFilter.reasoning) {
        reasoning = [reasoning, thinkFilter.reasoning].filter(Boolean).join("\n");
      }
    } else if (rawResult && typeof rawResult === "object") {
      streamMode = "object";
      const obj = rawResult as {
        finish_reason?: unknown;
        stop_reason?: unknown;
        response?: unknown;
        reasoning?: unknown;
        reasoning_content?: unknown;
        tool_calls?: unknown[];
        usage?: unknown;
        choices?: Array<{
          finish_reason?: unknown;
          stop_reason?: unknown;
          message?: {
            content?: unknown;
            reasoning?: unknown;
            reasoning_content?: unknown;
            tool_calls?: unknown[];
          };
        }>;
      };
      const parsedUsage = extractUsage(obj.usage);
      inputTokens = parsedUsage.input;
      outputTokens = parsedUsage.output;

      const choice = obj.choices?.[0];
      const rawText =
        typeof obj.response === "string"
          ? obj.response
          : typeof choice?.message?.content === "string"
            ? choice.message.content
            : "";
      if (rawText) {
        const cleaned = stripThinkBlocks(rawText);
        text = cleaned.text;
        if (cleaned.reasoning) reasoning = cleaned.reasoning;
        if (text.length > 36_000) throw new Problem(502, "Response too long.");
        if (text) params.delta(text);
      }
      if (typeof obj.reasoning_content === "string") {
        reasoning = [reasoning, obj.reasoning_content].filter(Boolean).join("\n");
      } else if (typeof obj.reasoning === "string") {
        reasoning = [reasoning, obj.reasoning].filter(Boolean).join("\n");
      } else if (typeof choice?.message?.reasoning_content === "string") {
        reasoning = [reasoning, choice.message.reasoning_content].filter(Boolean).join("\n");
      } else if (typeof choice?.message?.reasoning === "string") {
        reasoning = [reasoning, choice.message.reasoning].filter(Boolean).join("\n");
      }

      const rawCalls = Array.isArray(choice?.message?.tool_calls)
        ? choice!.message!.tool_calls!
        : Array.isArray(obj.tool_calls)
          ? obj.tool_calls
          : [];
      rawCalls.forEach((tc, i) => {
        const norm = normalizeToolCallRecord(tc, i);
        if (norm) toolCallMap.set(i, norm);
      });

      const objFinish = classifyFinishReason(
        choice?.finish_reason ?? choice?.stop_reason ?? obj.finish_reason ?? obj.stop_reason,
      );
      finishReason = objFinish.normalized;
      if (objFinish.truncated) {
        truncated = true;
      } else {
        done = true;
      }
    } else {
      throw new Problem(502, "Workers AI returned an empty or unsupported response.");
    }
  } finally {
    const actualOut = outputTokens ?? Math.ceil((text.length + reasoning.length) / 3.5);
    const actualIn = inputTokens ?? params.estInputTokens;
    const actualNeurons = estimateWorkersAiNeurons(actualIn, actualOut);
    workersAiQuota.reconcile(reservation.reserved, params.signal.aborted ? Math.max(reservation.reserved, actualNeurons) : actualNeurons);
  }

  const toolCalls = [...toolCallMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => call)
    .filter((call) => call.function.name.trim().length > 0);

  const actualNeurons = estimateWorkersAiNeurons(
    inputTokens ?? params.estInputTokens,
    outputTokens ?? Math.ceil((text.length + reasoning.length) / 3.5),
  );

  if ((!done && !truncated) || (!text.trim() && toolCalls.length === 0) || truncated) {
    console.warn("[orivelo:run] workers_ai_hop_diag", {
      provider: WORKERS_AI_PROVIDER_ID,
      model: params.modelId,
      streamMode,
      actionTurn: Boolean(params.actionTurn),
      eventCount,
      sawDone,
      done,
      truncated,
      finishReason,
      textLength: text.length,
      reasoningLength: reasoning.length,
      toolCallCount: toolCalls.length,
      inputTokens,
      outputTokens,
      maxTokens: params.maxTokens,
    });
  }

  return {
    text,
    reasoning: reasoning.trim(),
    input: inputTokens,
    output: outputTokens,
    toolCalls,
    done,
    truncated,
    estimatedNeurons: actualNeurons,
    finishReason,
    sawDone,
    eventCount,
    streamMode,
  };
}

/**
 * Executes a strictly free-only inference call on Cloudflare Workers AI
 * using the existing `AI` binding (`@cf/qwen/qwen3.8-27b`).
 *
 * Enforces account-wide quota verification (fail-closed), adaptive output
 * budgets, and safe automatic continuation on truncation.
 */
export async function runWorkersAiCompletion(
  modelId: string,
  messages: Turn[],
  signal: AbortSignal,
  delta: (text: string) => void,
  options?: WorkersAiRunOptions,
): Promise<WorkersAiCompletionResult> {
  const freeOnly = options?.freeOnly ?? true;
  const cleanModel = modelId.trim();
  const modelEntry = WORKERS_AI_MODELS.find((m) => m.id === cleanModel);
  if (!modelEntry || (freeOnly && !isVerifiedFreeModel(modelEntry))) {
    throw new Problem(
      403,
      `Free-only mode blocked unapproved Workers AI model "${cleanModel}".`,
    );
  }

  const binding = await resolveWorkersAiBinding(options?.binding);
  if (!binding) {
    throw new Problem(
      503,
      "Cloudflare Workers AI binding (AI) is unavailable in this environment.",
    );
  }

  const combinedSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  combinedSignal.throwIfAborted();

  // Enforce account-wide UTC-daily free quota (fails closed if unverifiable).
  let quotaState: AccountQuotaCheckResult;
  if (options?.accountQuotaCheck) {
    quotaState = await options.accountQuotaCheck(Date.now(), freeOnly);
  } else if (options?.binding !== undefined || bindingOverride !== undefined) {
    // Explicit test binding injection uses isolate guard unless caller injects accountQuotaCheck.
    const snap = workersAiQuota.snapshot({ freeOnly });
    quotaState = {
      verified: true,
      usedNeurons: snap.usedNeurons,
      maxDailyNeurons: snap.maxDailyNeurons,
      remainingNeurons: snap.remainingNeurons,
      requestCount: snap.requestCount,
      maxDailyRequests: snap.maxDailyRequests,
      source: "injected-test",
    };
  } else {
    quotaState = await checkAccountWideWorkersAiQuota(Date.now(), freeOnly);
  }

  if (freeOnly && !quotaState.verified) {
    console.error("[orivelo:run] workers_ai_quota_unverified_fail_closed", {
      model: cleanModel,
      error: quotaState.error ?? "Account-wide quota check failed.",
    });
    throw new Problem(
      503,
      "Workers AI free-only quota check is unavailable; failing closed to protect the free tier.",
    );
  }

  if (freeOnly && quotaState.requestCount >= quotaState.maxDailyRequests) {
    throw new Problem(
      429,
      `Workers AI daily free request cap reached (${quotaState.maxDailyRequests}/day). Retry after 00:00 UTC.`,
      {
        code: "provider_exhausted",
        scope: "provider_exhaustion",
        resetsAt: quotaState.resetsAt ?? nextUtcMidnightIso(),
        retryAfterSeconds: secondsUntilUtcMidnight(),
      },
    );
  }

  const isolateRemaining = workersAiQuota.snapshot({ freeOnly }).remainingNeurons;
  let remainingNeurons = freeOnly
    ? Math.min(quotaState.remainingNeurons, isolateRemaining)
    : quotaState.remainingNeurons;

  const enableTools = Boolean(options?.tools?.length) && !options?.structured;
  const maxContinuations =
    options?.allowContinuation === false || options?.structured || options?.actionTurn
      ? 0
      : Math.max(0, Math.min(WORKERS_AI_MAX_CONTINUATIONS, options?.maxContinuations ?? WORKERS_AI_MAX_CONTINUATIONS));

  let activeMessages = [...messages];
  let totalText = "";
  let totalReasoning = "";
  let totalInput: number | null = null;
  let totalOutput: number | null = null;
  let totalEstInput = 0;
  let totalEstOutput = 0;
  let totalNeurons = 0;
  let firstBudget = 0;
  let continuationsUsed = 0;
  let finalToolCalls: ToolCallRecord[] = [];
  let finishedCleanly = false;
  let stillTruncated = false;
  let emptyReasoningRecoveryUsed = false;
  let lastFinishReason: string | null = null;
  let lastStreamMode: "sse" | "object" = "object";
  let lastSawDone = false;

  const totalHopAllowance =
    options?.allowContinuation === false || options?.structured
      ? 0
      : options?.actionTurn
        ? 1 // Allow at most 1 recovery hop ONLY if output is empty / reasoning-only
        : maxContinuations;

  for (let hop = 0; hop <= totalHopAllowance; hop++) {
    combinedSignal.throwIfAborted();
    const bytes = new TextEncoder().encode(JSON.stringify(activeMessages)).length;
    const estImageTokens =
      hop === 0 &&
      options?.imageDataUrl &&
      options.imageDataUrl.length <= 190_000 &&
      /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(options.imageDataUrl)
        ? 768
        : 0;
    const estInputTokens = Math.max(1, Math.ceil(bytes / 3)) + estImageTokens;
    if (freeOnly && estInputTokens > WORKERS_AI_FREE_MAX_INPUT_TOKENS) {
      if (hop > 0) break;
      throw new Problem(
        413,
        "Shorten the request or attachments to fit the free Workers AI context budget.",
      );
    }

    const budget = computeAdaptiveOutputBudget({
      taskCategory: options?.taskCategory,
      structured: options?.structured,
      hasTools: enableTools && hop === 0,
      inputBytes: bytes,
      estInputTokens,
      remainingNeurons,
      requestedMaxTokens: options?.maxTokens,
      freeOnly,
    });
    if (!budget.ok) {
      if (hop === 0) {
        throw new Problem(
          429,
          `Workers AI daily free neuron limit reached (${quotaState.maxDailyNeurons} neurons/day). Retry after 00:00 UTC.`,
          {
            code: "provider_exhausted",
            scope: "provider_exhaustion",
            resetsAt: quotaState.resetsAt ?? nextUtcMidnightIso(),
            retryAfterSeconds: secondsUntilUtcMidnight(),
          },
        );
      }
      break;
    }
    if (hop === 0) firstBudget = budget.maxTokens;

    console.info("[orivelo:run] workers_ai_request", {
      provider: WORKERS_AI_PROVIDER_ID,
      binding: WORKERS_AI_BINDING_NAME,
      model: cleanModel,
      hop,
      taskCategory: options?.taskCategory ?? "unspecified",
      structured: Boolean(options?.structured),
      hasImage: Boolean(hop === 0 && estImageTokens > 0),
      messageCount: activeMessages.length,
      toolCount: hop === 0 && enableTools ? options!.tools!.length : 0,
      maxTokens: budget.maxTokens,
      remainingNeurons,
      quotaSource: quotaState.source,
    });

    const hopResult = await runSingleWorkersAiHop({
      binding,
      modelId: cleanModel,
      messages: activeMessages,
      signal: combinedSignal,
      delta: (chunk) => {
        if (hop === 0 || (emptyReasoningRecoveryUsed && !totalText.trim())) {
          delta(chunk);
        }
      },
      estInputTokens,
      maxTokens: budget.maxTokens,
      freeOnly,
      structured: Boolean(options?.structured),
      enableTools: enableTools && hop === 0,
      tools: options?.tools,
      toolChoice: options?.toolChoice,
      enableThinking: emptyReasoningRecoveryUsed ? false : (options?.enableThinking ?? false),
      actionTurn: options?.actionTurn,
      reasoningEffort: options?.reasoningEffort,
      imageDataUrl: hop === 0 ? options?.imageDataUrl : undefined,
    });

    lastFinishReason = hopResult.finishReason;
    lastStreamMode = hopResult.streamMode;
    lastSawDone = hopResult.sawDone;

    if (hop === 0) {
      totalText = hopResult.text;
    } else if (emptyReasoningRecoveryUsed && !totalText.trim()) {
      totalText = hopResult.text;
      continuationsUsed += 1;
    } else {
      const fresh = removePrefixOverlap(totalText, hopResult.text);
      if (!fresh.trim()) {
        // Loop guard: continuation produced no new text.
        stillTruncated = true;
        break;
      }
      if (totalText.length + fresh.length > 36_000) {
        stillTruncated = true;
        break;
      }
      totalText += fresh;
      delta(fresh);
      continuationsUsed += 1;
    }

    if (hopResult.reasoning) {
      totalReasoning = [totalReasoning, hopResult.reasoning].filter(Boolean).join("\n");
    }
    if (hopResult.input !== null) totalInput = (totalInput ?? 0) + hopResult.input;
    if (hopResult.output !== null) totalOutput = (totalOutput ?? 0) + hopResult.output;
    totalEstInput += hopResult.input ?? estInputTokens;
    totalEstOutput +=
      hopResult.output ??
      Math.max(1, Math.ceil((hopResult.text.length + hopResult.reasoning.length) / 3.5));
    totalNeurons += hopResult.estimatedNeurons;
    options?.onUsage?.({
      input: totalInput,
      output: totalOutput,
      estimatedInput: totalEstInput,
      estimatedOutput: totalEstOutput,
      estimatedNeurons: totalNeurons,
      partial: !(hopResult.done && !hopResult.truncated),
    });
    remainingNeurons = Math.max(0, remainingNeurons - hopResult.estimatedNeurons);
    if (hopResult.toolCalls.length > 0) finalToolCalls = hopResult.toolCalls;

    // Case A: Reasoning-only or empty output when budget still permits 1 non-thinking recovery hop.
    if (
      !totalText.trim() &&
      finalToolCalls.length === 0 &&
      !emptyReasoningRecoveryUsed &&
      hop < totalHopAllowance &&
      remainingNeurons >= estimateWorkersAiNeurons(estInputTokens, WORKERS_AI_MIN_OUTPUT_TOKENS)
    ) {
      emptyReasoningRecoveryUsed = true;
      activeMessages = [
        ...messages,
        {
          role: "user",
          content: options?.actionTurn
            ? "Respond directly WITHOUT any <think> or reasoning text. Emit exactly one concise, complete <orivelo_action> JSON block now."
            : "Respond directly WITHOUT any <think> or reasoning preamble. Provide the concise final answer now.",
        },
      ];
      continue;
    }

    if (hopResult.done && !hopResult.truncated) {
      finishedCleanly = true;
      stillTruncated = false;
      break;
    }
    if (!hopResult.truncated) {
      finishedCleanly = false;
      stillTruncated = false;
      break;
    }

    stillTruncated = true;
    // For action turns that already produced text, return partial so complete
    // validated actions can be executed without duplicate generation.
    if (options?.actionTurn && totalText.trim()) {
      break;
    }
    if (
      hop >= totalHopAllowance ||
      finalToolCalls.length > 0 ||
      totalText.length >= 32_000 ||
      remainingNeurons < estimateWorkersAiNeurons(estInputTokens, WORKERS_AI_MIN_OUTPUT_TOKENS)
    ) {
      break;
    }

    activeMessages = [
      ...activeMessages,
      { role: "assistant", content: safeSliceTail(totalText, 8000) },
      {
        role: "user",
        content:
          "Continue immediately from the exact character where you stopped. Do not repeat prior text, do not add preamble, and finish cleanly.",
      },
    ];
  }

  const partial = Boolean(options?.actionTurn && stillTruncated && totalText.trim());
  // Preserve substantial non-structured answers that hit free-tier output/hop
  // limits instead of discarding streamed work with a 502 error.
  if (stillTruncated && !partial) {
    if (!options?.structured && totalText.trim().length >= 200) {
      const note =
        "\n\n*Response paused at the current free-tier output limit. Reply **continue** to keep going.*";
      totalText += note;
      delta(note);
      finishedCleanly = true;
    } else {
      throw new Problem(
        502,
        "The model stopped before completing the response within the free output budget. Request a smaller or sequential change.",
      );
    }
  }
  if ((!finishedCleanly && !partial) || (!totalText.trim() && finalToolCalls.length === 0)) {
    const diagReason =
      !totalText.trim() && totalReasoning.trim()
        ? "model emitted reasoning only without a final answer"
        : lastStreamMode === "sse" && !lastSawDone && !lastFinishReason
          ? "stream closed without terminal marker"
          : lastFinishReason
            ? `finish_reason=${lastFinishReason}`
            : "empty response";
    throw new Problem(
      502,
      `Incomplete response from Workers AI (${diagReason}). Retry shortly.`,
    );
  }

  console.info("[orivelo:run] workers_ai_complete", {
    provider: WORKERS_AI_PROVIDER_ID,
    model: cleanModel,
    textLength: totalText.length,
    toolCallCount: finalToolCalls.length,
    inputTokens: totalInput,
    outputTokens: totalOutput,
    outputBudgetUsed: firstBudget,
    continuationsUsed,
    estimatedNeurons: totalNeurons,
    quotaSource: quotaState.source,
  });

  return {
    text: totalText,
    ...(partial ? { partial: true } : {}),
    input: totalInput,
    output: totalOutput,
    estimatedInput: totalEstInput,
    estimatedOutput: totalEstOutput,
    ...(finalToolCalls.length ? { toolCalls: finalToolCalls } : {}),
    ...(totalReasoning.trim() ? { reasoning: totalReasoning.trim() } : {}),
    estimatedNeurons: totalNeurons,
    outputBudgetUsed: firstBudget,
    continuationsUsed,
    quotaSource: quotaState.source,
  };
}

/**
 * Allowlisted free-tier embedding model served via the existing Cloudflare
 * Workers AI `AI` binding (768-dim, matches `rag_chunks.embedding vector(768)`).
 * Strictly isolated from chat model resolution (`resolveModel()` stays Qwen-only).
 */
export const WORKERS_AI_EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

/**
 * Generates free-tier semantic embeddings via the existing `AI` binding.
 * Fails gracefully by returning `null` when the binding is absent, quota is low,
 * or the embedding call errors — callers seamlessly fall back to BM25/FTS retrieval.
 */
export async function runWorkersAiEmbedding(
  texts: readonly string[],
  options: {
    binding?: WorkersAiBinding | null;
    signal?: AbortSignal;
    minRemainingNeurons?: number;
  } = {},
): Promise<number[][] | null> {
  const clean = texts
    .map((t) => t.trim().slice(0, 2000))
    .filter((t) => t.length > 0)
    .slice(0, 24);
  if (clean.length === 0) return [];
  const binding = await resolveWorkersAiBinding(options.binding);
  if (!binding) return null;
  if (options.signal?.aborted) return null;
  try {
    // Preserve free-tier daily neuron headroom for interactive chat generation.
    const quota = await checkAccountWideWorkersAiQuota(Date.now(), true);
    const minHeadroom = options.minRemainingNeurons ?? 400;
    if (!quota.verified || quota.remainingNeurons < minHeadroom) return null;
    const raw = (await binding.run(
      WORKERS_AI_EMBEDDING_MODEL,
      { text: clean },
      options.signal ? { signal: options.signal } : undefined,
    )) as { data?: unknown } | null;
    if (!raw || !Array.isArray(raw.data) || raw.data.length !== clean.length) {
      return null;
    }
    const vectors: number[][] = [];
    for (const item of raw.data) {
      if (!Array.isArray(item) || item.length === 0) return null;
      const vec = item.map((v) => Number(v));
      if (vec.some((v) => !Number.isFinite(v))) return null;
      vectors.push(vec);
    }
    return vectors;
  } catch {
    return null;
  }
}
