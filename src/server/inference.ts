/**
 * Orivelo AI — Phase 2.7.1 Provider-Independent Inference Interface
 *
 * Prepares a clean abstraction for future paid API providers supporting
 * streaming, structured outputs, tool calling, token accounting, configurable
 * model capabilities, provider-specific errors, and spending limits.
 *
 * IMPORTANT: Only Cloudflare Workers AI (`@cf/qwen/qwen3.8-27b`) free-tier
 * inference is registered and active in this phase. No Velona, DeepSeek, or
 * paid inference provider is configured or activated here.
 */

import { DEFAULT_WORKERS_AI_MODEL } from "../lib/models.ts";
import type { ToolCallRecord, ToolDefinition, Turn } from "./intelligence.ts";
import { Problem } from "./security.ts";
import {
  WORKERS_AI_DEFAULT_SAFE_NEURONS,
  WORKERS_AI_FREE_MAX_INPUT_TOKENS,
  WORKERS_AI_FREE_MAX_OUTPUT_TOKENS,
  WORKERS_AI_PROVIDER_ID,
  runWorkersAiCompletion,
  type AdaptiveBudgetTask,
} from "./workers-ai.ts";

export type InferenceErrorCode =
  | "rate_limit"
  | "provider_exhausted"
  | "internal_limit"
  | "timeout"
  | "upstream_error"
  | "invalid_output"
  | "context_limit"
  | "unsupported_capability"
  | "aborted"
  | "spend_limit"
  | "unconfigured";

export interface InferenceUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  estimatedNeurons?: number;
  estimatedCostUsd?: number;
}

export class InferenceProviderError extends Error {
  readonly provider: string;
  readonly code: InferenceErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly resetsAt?: string;
  readonly consumedUsage?: InferenceUsage;

  constructor(params: {
    provider: string;
    code: InferenceErrorCode;
    message: string;
    status: number;
    retryable?: boolean;
    retryAfterSeconds?: number;
    resetsAt?: string;
    consumedUsage?: InferenceUsage;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "InferenceProviderError";
    this.provider = params.provider;
    this.code = params.code;
    this.status = params.status;
    this.retryable = params.retryable ?? (params.status === 502 || params.status === 503 || params.status === 504);
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.resetsAt = params.resetsAt;
    this.consumedUsage = params.consumedUsage;
  }
}

export interface InferenceCapabilityFlags {
  streaming: boolean;
  structuredOutputs: boolean;
  toolCalling: boolean;
  vision: boolean;
  reasoning: boolean;
  maxInputTokens: number;
  maxOutputTokens: number;
}

export interface InferencePricingPolicy {
  tier: "free" | "paid";
  inputCostPerMillionUsd: number;
  outputCostPerMillionUsd: number;
  dailySpendLimitUsd?: number;
  dailyNeuronLimit?: number;
}

export interface InferenceModelDescriptor {
  id: string;
  provider: string;
  capabilities: InferenceCapabilityFlags;
  pricing: InferencePricingPolicy;
}

export interface InferenceStreamChunk {
  type: "text" | "reasoning" | "tool_call" | "usage";
  text?: string;
  toolCall?: ToolCallRecord;
  usage?: Partial<InferenceUsage>;
}

export interface InferenceRequest {
  model: string;
  messages: Turn[];
  signal: AbortSignal;
  structured?: boolean;
  tools?: ToolDefinition[];
  toolChoice?: "auto" | "none";
  taskCategory?: AdaptiveBudgetTask;
  enableThinking?: boolean;
  reasoningEffort?: "low" | "medium" | "xhigh";
  maxTokens?: number;
  actionTurn?: boolean;
  allowContinuation?: boolean;
  freeOnly?: boolean;
  onDelta?: (text: string) => void;
  onChunk?: (chunk: InferenceStreamChunk) => void;
  onUsage?: (usage: InferenceUsage) => void;
}

export interface InferenceResponse {
  provider: string;
  model: string;
  text: string;
  partial?: boolean;
  reasoning?: string;
  toolCalls?: ToolCallRecord[];
  usage: InferenceUsage;
  quotaSource?: string;
}

export interface InferenceProvider {
  readonly id: string;
  readonly tier: "free" | "paid";
  supportsModel(modelId: string): boolean;
  getModelDescriptor(modelId: string): InferenceModelDescriptor | null;
  complete(request: InferenceRequest): Promise<InferenceResponse>;
}

export function estimateCostUsd(
  usage: Pick<InferenceUsage, "inputTokens" | "outputTokens" | "estimatedInputTokens" | "estimatedOutputTokens">,
  pricing: InferencePricingPolicy,
): number {
  if (pricing.tier === "free") return 0;
  const inTok = usage.inputTokens ?? usage.estimatedInputTokens;
  const outTok = usage.outputTokens ?? usage.estimatedOutputTokens;
  return (
    (Math.max(0, inTok) * pricing.inputCostPerMillionUsd) / 1_000_000 +
    (Math.max(0, outTok) * pricing.outputCostPerMillionUsd) / 1_000_000
  );
}

const QWEN_DESCRIPTOR: InferenceModelDescriptor = {
  id: DEFAULT_WORKERS_AI_MODEL,
  provider: WORKERS_AI_PROVIDER_ID,
  capabilities: {
    streaming: true,
    structuredOutputs: true,
    toolCalling: true,
    vision: true,
    reasoning: true,
    maxInputTokens: WORKERS_AI_FREE_MAX_INPUT_TOKENS,
    maxOutputTokens: WORKERS_AI_FREE_MAX_OUTPUT_TOKENS,
  },
  pricing: {
    tier: "free",
    inputCostPerMillionUsd: 0,
    outputCostPerMillionUsd: 0,
    dailySpendLimitUsd: 0,
    dailyNeuronLimit: WORKERS_AI_DEFAULT_SAFE_NEURONS,
  },
};

function mapProblemToInferenceError(provider: string, err: unknown): InferenceProviderError {
  if (err instanceof InferenceProviderError) return err;
  if (err instanceof Problem) {
    const code: InferenceErrorCode =
      err.code === "provider_exhausted"
        ? "provider_exhausted"
        : err.code === "internal_limit"
          ? "internal_limit"
          : err.status === 429
            ? "rate_limit"
            : err.status === 413
              ? "context_limit"
              : err.status === 403
                ? "spend_limit"
                : err.status === 503
                  ? "unconfigured"
                  : err.status === 504
                    ? "timeout"
                    : "upstream_error";
    return new InferenceProviderError({
      provider,
      code,
      message: err.message,
      status: err.status,
      retryable: err.status === 502 || err.status === 503 || err.status === 504,
      retryAfterSeconds: err.retryAfterSeconds,
      resetsAt: err.resetsAt,
      cause: err,
    });
  }
  const msg = err instanceof Error ? err.message : String(err ?? "Inference failed");
  return new InferenceProviderError({
    provider,
    code: "upstream_error",
    message: msg,
    status: 502,
    retryable: true,
    cause: err,
  });
}

export const cloudflareWorkersAiAdapter: InferenceProvider = {
  id: WORKERS_AI_PROVIDER_ID,
  tier: "free",
  supportsModel: (modelId) => modelId.trim() === DEFAULT_WORKERS_AI_MODEL,
  getModelDescriptor: (modelId) =>
    modelId.trim() === DEFAULT_WORKERS_AI_MODEL ? QWEN_DESCRIPTOR : null,
  async complete(request) {
    try {
      const out = await runWorkersAiCompletion(
        request.model,
        request.messages,
        request.signal,
        (text) => {
          request.onDelta?.(text);
          request.onChunk?.({ type: "text", text });
        },
        {
          actionTurn: request.actionTurn,
          tools: request.tools,
          toolChoice: request.toolChoice,
          structured: request.structured,
          taskCategory: request.taskCategory,
          enableThinking: request.enableThinking,
          reasoningEffort: request.reasoningEffort,
          maxTokens: request.maxTokens,
          allowContinuation: request.allowContinuation,
          freeOnly: request.freeOnly ?? true,
          onUsage: (u) => {
            request.onUsage?.({
              inputTokens: u.input,
              outputTokens: u.output,
              estimatedInputTokens: u.estimatedInput,
              estimatedOutputTokens: u.estimatedOutput,
              estimatedNeurons: u.estimatedNeurons,
              estimatedCostUsd: 0,
            });
          },
        },
      );
      const usage: InferenceUsage = {
        inputTokens: out.input,
        outputTokens: out.output,
        estimatedInputTokens: out.estimatedInput ?? out.input ?? 0,
        estimatedOutputTokens: out.estimatedOutput ?? out.output ?? 0,
        estimatedNeurons: out.estimatedNeurons,
        estimatedCostUsd: 0,
      };
      request.onChunk?.({ type: "usage", usage });
      return {
        provider: WORKERS_AI_PROVIDER_ID,
        model: request.model,
        text: out.text,
        partial: out.partial,
        reasoning: out.reasoning,
        toolCalls: out.toolCalls,
        usage,
        quotaSource: out.quotaSource,
      };
    } catch (err) {
      throw mapProblemToInferenceError(WORKERS_AI_PROVIDER_ID, err);
    }
  },
};

export class InferenceRouter {
  private providers: InferenceProvider[];

  constructor(providers: InferenceProvider[] = [cloudflareWorkersAiAdapter]) {
    this.providers = providers;
  }

  resolve(request: Pick<InferenceRequest, "model" | "structured" | "tools" | "freeOnly">): {
    provider: InferenceProvider;
    descriptor: InferenceModelDescriptor;
  } {
    const freeOnly = request.freeOnly ?? true;
    const provider = this.providers.find((p) => p.supportsModel(request.model));
    if (!provider) {
      throw new InferenceProviderError({
        provider: "none",
        code: "unconfigured",
        message: `No active inference provider is configured for model "${request.model}".`,
        status: 403,
        retryable: false,
      });
    }
    if (freeOnly && provider.tier !== "free") {
      throw new InferenceProviderError({
        provider: provider.id,
        code: "spend_limit",
        message: "Paid inference is disabled while free-only mode is active.",
        status: 403,
        retryable: false,
      });
    }
    const descriptor = provider.getModelDescriptor(request.model);
    if (!descriptor) {
      throw new InferenceProviderError({
        provider: provider.id,
        code: "unconfigured",
        message: `Model descriptor unavailable for "${request.model}".`,
        status: 404,
        retryable: false,
      });
    }
    if (request.structured && !descriptor.capabilities.structuredOutputs) {
      throw new InferenceProviderError({
        provider: provider.id,
        code: "unsupported_capability",
        message: `Model "${request.model}" does not support structured outputs.`,
        status: 400,
        retryable: false,
      });
    }
    if (request.tools?.length && !descriptor.capabilities.toolCalling) {
      throw new InferenceProviderError({
        provider: provider.id,
        code: "unsupported_capability",
        message: `Model "${request.model}" does not support tool calling.`,
        status: 400,
        retryable: false,
      });
    }
    return { provider, descriptor };
  }

  async complete(request: InferenceRequest): Promise<InferenceResponse> {
    const { provider } = this.resolve(request);
    return provider.complete(request);
  }
}

export const defaultInferenceRouter = new InferenceRouter();
