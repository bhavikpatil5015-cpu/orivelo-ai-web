/**
 * Orivelo AI — Metered, Free-Only Pi AI Provider Adapter
 *
 * Bridges `@earendil-works/pi-ai` / `PiHarness` directly onto Orivelo's existing
 * `runWorkersAiCompletion()` pipeline so Pi NEVER bypasses:
 * - Free-only model allowlist (`WORKERS_AI_MODELS` / `isVerifiedFreeModel`)
 * - Account-wide UTC-daily neuron ceiling (`checkAccountWideWorkersAiQuota`)
 * - Daily request cap and fail-closed quota verification
 * - Idempotent Supabase `usage_records` metering (`recordUsageRecord`)
 * - Adaptive output token budgets & byte-aware 24K input context trimming
 *
 * Universal / model-agnostic: builds Pi `Model` descriptors dynamically from
 * Orivelo's `ModelOption` catalog with zero hardcoded vendor assumptions.
 */

import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Message,
  type Model,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import {
  DEFAULT_WORKERS_AI_MODEL,
  WORKERS_AI_MODELS,
  isVerifiedFreeModel,
  type ModelOption,
} from "../lib/models.ts";
import { bloodEstimateTokens } from "../lib/blood/runtime.ts";
import type { ToolDefinition, Turn } from "./intelligence.ts";
import {
  invalidateWorkersAiQuotaCache,
  recordUsageRecord,
  runWorkersAiCompletion,
  type WorkersAiBinding,
  type AccountQuotaCheckResult,
} from "./workers-ai.ts";

export const ORIVELO_PI_PROVIDER_ID = "orivelo-metered";
export const ORIVELO_PI_API = "orivelo-workers-ai-metered" as const;

export type MeteredCompletionRunner = typeof runWorkersAiCompletion;

export interface MeteredPiProviderOptions {
  userId: string;
  taskId: string;
  catalog?: readonly ModelOption[];
  freeOnly?: boolean;
  /** Optional explicit AI binding override (e.g. from Durable Object `this.env.AI`). */
  binding?: WorkersAiBinding | null;
  /** Optional test/custom account quota verifier. */
  accountQuotaCheck?: (now: number, freeOnly: boolean) => Promise<AccountQuotaCheckResult>;
  /** Optional custom completion runner for deterministic Node/workerd testing. */
  runCompletion?: MeteredCompletionRunner;
  /** Optional custom usage recorder (defaults to Supabase `recordUsageRecord`). */
  recordUsage?: typeof recordUsageRecord;
  /** Optional token delta stream hook for live SSE forwarding. */
  onDelta?: (chunk: string) => void;
  /** Optional per-hop usage observer (for diagnostics / telemetry). */
  onMeteredCall?: (info: {
    modelId: string;
    step: number;
    inputTokens: number;
    outputTokens: number;
    estimatedNeurons: number;
    toolCallCount: number;
  }) => void;
}

function toPiModel(option: ModelOption): Model<typeof ORIVELO_PI_API> {
  return {
    id: option.id,
    name: option.label,
    api: ORIVELO_PI_API,
    provider: ORIVELO_PI_PROVIDER_ID,
    baseUrl: "https://orivelo-internal.local",
    reasoning: Boolean(option.capabilities.reasoning),
    input: option.capabilities.vision ? ["text", "image"] : ["text"],
    cost: {
      input: option.pricing.promptPerMillion,
      output: option.pricing.completionPerMillion,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: option.contextLimit,
    maxTokens: 4096,
  };
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const p = part as { type?: string; text?: string };
      return p.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function convertPiMessagesToTurns(
  context: TranscriptContext,
  maxBytes = 68_000,
): { turns: Turn[]; tools: ToolDefinition[] } {
  const sysText =
    typeof (context as { systemPrompt?: string }).systemPrompt === "string"
      ? (context as { systemPrompt?: string }).systemPrompt!
      : "";
  const rawMessages: Message[] = Array.isArray(context.messages) ? context.messages : [];
  const rawTools = Array.isArray((context as { tools?: unknown[] }).tools)
    ? ((context as { tools?: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }> }).tools ?? [])
    : [];

  const tools: ToolDefinition[] = rawTools
    .filter((t) => Boolean(t?.name))
    .map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: (t.parameters ?? { type: "object", properties: {} }) as Record<string, unknown>,
      },
    }));

  const turns: Turn[] = [];
  if (sysText.trim()) {
    turns.push({ role: "system", content: sysText });
  }

  for (const msg of rawMessages) {
    if (msg.role === "system") {
      const text = extractMessageText(msg.content);
      if (text.trim()) turns.push({ role: "system", content: text });
    } else if (msg.role === "user") {
      turns.push({ role: "user", content: extractMessageText(msg.content) || "" });
    } else if (msg.role === "assistant") {
      const parts = Array.isArray(msg.content) ? msg.content : [];
      const text = extractMessageText(parts);
      const toolCalls = parts
        .filter((p): p is ToolCall => Boolean(p && typeof p === "object" && p.type === "toolCall"))
        .map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: {
            name: tc.name,
            arguments: JSON.stringify(tc.arguments ?? {}),
          },
        }));
      turns.push({
        role: "assistant",
        content: text,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
    } else if (msg.role === "toolResult") {
      const text = extractMessageText(msg.content);
      turns.push({
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: text.slice(0, 12_000),
      });
    }
  }

  // Adaptive context budgeting: keep system message(s) + latest messages inside maxBytes.
  const enc = new TextEncoder();
  let totalBytes = enc.encode(JSON.stringify(turns)).length;
  if (totalBytes > maxBytes) {
    const systemTurns = turns.filter((t) => t.role === "system");
    const bodyTurns = turns.filter((t) => t.role !== "system");
    let dropIdx = 0;
    while (dropIdx < bodyTurns.length - 1) {
      const candidate = [...systemTurns, ...bodyTurns.slice(dropIdx)];
      totalBytes = enc.encode(JSON.stringify(candidate)).length;
      if (totalBytes <= maxBytes) break;
      dropIdx += 1;
    }
    // Avoid starting with orphaned tool results.
    while (dropIdx < bodyTurns.length - 1 && bodyTurns[dropIdx]?.role === "tool") {
      dropIdx += 1;
    }
    return { turns: [...systemTurns, ...bodyTurns.slice(dropIdx)], tools };
  }
  return { turns, tools };
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function makePartialMessage(model: Model<typeof ORIVELO_PI_API>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function safeParseJsonObject(raw: string): { args: JsonObject; error?: string } {
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { args: parsed as JsonObject };
    }
    return { args: {}, error: "Tool arguments must be a JSON object." };
  } catch {
    return { args: {}, error: `Invalid JSON tool arguments: ${raw.slice(0, 120)}` };
  }
}

export function createMeteredPiProvider(options: MeteredPiProviderOptions): {
  provider: Provider<typeof ORIVELO_PI_API>;
  defaultModel: Model<typeof ORIVELO_PI_API>;
  getHopCount: () => number;
} {
  const freeOnly = options.freeOnly ?? true;
  const catalog = (options.catalog ?? WORKERS_AI_MODELS).filter(
    (m) => m.status === "available" && (!freeOnly || isVerifiedFreeModel(m)),
  );
  if (catalog.length === 0) {
    throw new Error("No verified free models available in catalog.");
  }
  const models = catalog.map(toPiModel);
  const defaultModel =
    models.find((m) => m.id === DEFAULT_WORKERS_AI_MODEL) ?? models[0]!;
  const runCompletion = options.runCompletion ?? runWorkersAiCompletion;
  const persistUsage = options.recordUsage ?? recordUsageRecord;
  let hopCounter = 0;

  const streamImpl = (
    model: Model<typeof ORIVELO_PI_API>,
    context: TranscriptContext,
    streamOpts?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    const stream = createAssistantMessageEventStream();
    const step = hopCounter++;

    void (async () => {
      const partial = makePartialMessage(model);
      stream.push({ type: "start", partial });

      let partialUsage: {
        input: number | null;
        output: number | null;
        estimatedInput: number;
        estimatedOutput: number;
      } | null = null;
      let usageRecorded = false;
      try {
        const catalogEntry = catalog.find((m) => m.id === model.id);
        if (freeOnly && (!catalogEntry || !isVerifiedFreeModel(catalogEntry))) {
          throw new Error(`Model "${model.id}" is blocked by free-only policy.`);
        }

        const { turns, tools } = convertPiMessagesToTurns(context);
        const signal = streamOpts?.signal ?? new AbortController().signal;
        let textStarted = false;
        let textContent = "";

        const completion = await runCompletion(
          model.id,
          turns,
          signal,
          (chunk) => {
            if (!chunk) return;
            if (!textStarted) {
              textStarted = true;
              partial.content.push({ type: "text", text: "" });
              stream.push({ type: "text_start", contentIndex: 0, partial });
            }
            textContent += chunk;
            const slot = partial.content[0];
            if (slot && slot.type === "text") slot.text = textContent;
            stream.push({
              type: "text_delta",
              contentIndex: 0,
              delta: chunk,
              partial,
            });
            options.onDelta?.(chunk);
          },
          {
            taskCategory: "multi_step_dev",
            tools: tools.length > 0 ? tools : undefined,
            toolChoice: tools.length > 0 ? "auto" : undefined,
            freeOnly,
            binding: options.binding,
            accountQuotaCheck: options.accountQuotaCheck,
            allowContinuation: true,
            onUsage: (u) => {
              partialUsage = u;
            },
          },
        );

        if (!textStarted && completion.text) {
          textStarted = true;
          textContent = completion.text;
          partial.content.push({ type: "text", text: textContent });
          stream.push({ type: "text_start", contentIndex: 0, partial });
          stream.push({
            type: "text_delta",
            contentIndex: 0,
            delta: textContent,
            partial,
          });
          options.onDelta?.(textContent);
        }
        if (textStarted) {
          stream.push({
            type: "text_end",
            contentIndex: 0,
            content: textContent,
            partial,
          });
        }

        const toolCalls = completion.toolCalls ?? [];
        for (const tc of toolCalls) {
          const parsed = safeParseJsonObject(tc.function.arguments);
          const idx = partial.content.length;
          const piCall: ToolCall = {
            type: "toolCall",
            id: tc.id,
            name: tc.function.name,
            arguments: parsed.args,
            ...(parsed.error ? { argumentsError: parsed.error } : {}),
          };
          partial.content.push(piCall);
          stream.push({ type: "toolcall_start", contentIndex: idx, partial });
          stream.push({
            type: "toolcall_end",
            contentIndex: idx,
            toolCall: piCall,
            partial,
          });
        }

        const resolvedIn =
          typeof completion.input === "number"
            ? completion.input
            : typeof completion.estimatedInput === "number"
              ? completion.estimatedInput
              : bloodEstimateTokens(JSON.stringify(turns));
        const resolvedOut =
          typeof completion.output === "number"
            ? completion.output
            : typeof completion.estimatedOutput === "number"
              ? completion.estimatedOutput
              : bloodEstimateTokens(textContent);

        partial.usage = {
          input: resolvedIn,
          output: resolvedOut,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: resolvedIn + resolvedOut,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
        partial.stopReason = toolCalls.length > 0 ? "toolUse" : "stop";
        partial.timestamp = Date.now();

        // Mandatory usage accounting — never skip or swallow silently in production.
        usageRecorded = true;
        await persistUsage({
          user_id: options.userId,
          task_id: options.taskId,
          step,
          input_tokens: resolvedIn,
          output_tokens: resolvedOut,
          provider: "cloudflare-workers-ai",
          model_id: model.id,
        });
        invalidateWorkersAiQuotaCache();
        options.onMeteredCall?.({
          modelId: model.id,
          step,
          inputTokens: resolvedIn,
          outputTokens: resolvedOut,
          estimatedNeurons: completion.estimatedNeurons,
          toolCallCount: toolCalls.length,
        });

        stream.push({
          type: "done",
          reason: toolCalls.length > 0 ? "toolUse" : "stop",
          message: partial,
        });
        stream.end(partial);
      } catch (err) {
        if (partialUsage && !usageRecorded) {
          const u = partialUsage as {
            input: number | null;
            output: number | null;
            estimatedInput: number;
            estimatedOutput: number;
          };
          usageRecorded = true;
          await persistUsage({
            user_id: options.userId,
            task_id: options.taskId,
            step,
            input_tokens: typeof u.input === "number" ? u.input : u.estimatedInput,
            output_tokens: typeof u.output === "number" ? u.output : u.estimatedOutput,
            provider: "cloudflare-workers-ai",
            model_id: model.id,
          }).catch(() => {});
          invalidateWorkersAiQuotaCache();
        }
        const msg = err instanceof Error ? err.message : String(err ?? "Model request failed.");
        const aborted = Boolean(streamOpts?.signal?.aborted);
        partial.stopReason = aborted ? "aborted" : "error";
        partial.errorMessage = msg.slice(0, 300);
        partial.timestamp = Date.now();
        stream.push({
          type: "error",
          reason: aborted ? "aborted" : "error",
          error: partial,
        });
        stream.end(partial);
      }
    })();

    return stream;
  };

  const provider: Provider<typeof ORIVELO_PI_API> = {
    id: ORIVELO_PI_PROVIDER_ID,
    name: "Orivelo Metered Free AI",
    auth: {
      apiKey: {
        name: "Orivelo Free Workers AI Binding",
        resolve: async () => ({
          auth: { apiKey: "orivelo-free-binding" },
          source: "workers-ai-binding",
        }),
      },
    },
    getModels: () => models,
    stream: streamImpl as Provider<typeof ORIVELO_PI_API>["stream"],
    streamSimple: streamImpl as Provider<typeof ORIVELO_PI_API>["streamSimple"],
  };

  return {
    provider,
    defaultModel,
    getHopCount: () => hopCounter,
  };
}
