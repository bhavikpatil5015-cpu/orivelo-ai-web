/**
 * Orivelo AI — Model Catalog & Policy (Kado + Cloudflare Workers AI Free Tier)
 *
 * Shared, browser-safe model descriptors and capability-aware selection
 * backed by Cloudflare Workers AI (`@cf/qwen/qwen3.8-27b` via existing `AI`
 * binding) and the preserved Kado Managed Free provider.
 * No OpenRouter or external paid model catalogs are used.
 */

export type ModelCategory = "general" | "reasoning" | "coding" | "multimodal" | "tools";
export type ModelSelectionMode = "auto" | "free" | "manual";
export type ModelStatus = "available" | "deprecated" | "incompatible" | "unavailable";

export interface ModelCapabilities {
  coding: boolean;
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
  structuredOutputs?: boolean;
  isReasoningDocumented?: boolean;
  inputModalities?: string[];
  outputModalities?: string[];
}

export interface ModelPricing {
  promptPerMillion: number;
  completionPerMillion: number;
  isFree: boolean;
}

export interface ModelFreeTierAllocation {
  dailyNeurons: number;
  estimatedInputNeuronsPerMillion: number;
  estimatedOutputNeuronsPerMillion: number;
  note?: string;
}

export interface ModelOption {
  id: string;
  label: string;
  shortLabel: string;
  provider: string;
  free: boolean;
  contextLimit: number;
  category: ModelCategory;
  description: string;
  capabilities: ModelCapabilities;
  pricing: ModelPricing;
  status: ModelStatus;
  freeTierAllocation?: ModelFreeTierAllocation;
}

export interface ModelPreference {
  mode: ModelSelectionMode;
  modelId: string;
}

export const KADO_MODELS: readonly ModelOption[] = [
  {
    id: "kado",
    label: "Kado Managed Free",
    shortLabel: "Kado",
    provider: "kado",
    free: true,
    contextLimit: 16384,
    category: "general",
    description:
      "Default Kado Managed Free model for Assistant, Agent planning, and structured-action Sandbox execution.",
    capabilities: {
      coding: true,
      reasoning: true,
      vision: false,
      tools: false,
      structuredOutputs: false,
    },
    pricing: { promptPerMillion: 0, completionPerMillion: 0, isFree: true },
    status: "available",
  },
] as const;

export const DEFAULT_KADO_MODEL = KADO_MODELS[0].id;

export const WORKERS_AI_MODELS: readonly ModelOption[] = [
  {
    id: "@cf/qwen/qwen3.8-27b",
    label: "Qwen 3.8 27B (Workers AI Free)",
    shortLabel: "Qwen 3.8 27B",
    provider: "cloudflare-workers-ai",
    free: true,
    contextLimit: 262144,
    category: "coding",
    description:
      "Cloudflare Workers AI Qwen 3.8 27B (via existing AI binding) with reasoning, vision, coding, structured outputs, and native tool calling under the free 10,000 Neurons/day allocation.",
    capabilities: {
      coding: true,
      reasoning: true,
      vision: true,
      tools: true,
      structuredOutputs: true,
      isReasoningDocumented: true,
      inputModalities: ["text", "image"],
      outputModalities: ["text"],
    },
    pricing: { promptPerMillion: 0, completionPerMillion: 0, isFree: true },
    freeTierAllocation: {
      dailyNeurons: 10000,
      estimatedInputNeuronsPerMillion: 40909,
      estimatedOutputNeuronsPerMillion: 290909,
      note: "Uses Cloudflare Workers AI shared 10,000 Neurons/day free allocation. Paid overage is blocked by free-only guards.",
    },
    status: "available",
  },
] as const;

export const DEFAULT_WORKERS_AI_MODEL = WORKERS_AI_MODELS[0].id;

export const ORIVELO_MODELS: readonly ModelOption[] = [
  ...KADO_MODELS,
  ...WORKERS_AI_MODELS,
] as const;

export function isWorkersAiModelId(modelId: string | undefined | null): boolean {
  if (typeof modelId !== "string") return false;
  const clean = modelId.trim();
  return WORKERS_AI_MODELS.some((m) => m.id === clean);
}

export function formatContextWindow(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "—";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(tokens);
}

/**
 * Checks whether a model ID is a valid Kado model identifier.
 * Does NOT require any OpenRouter `:free` suffix.
 */
export function isFreeModelId(modelId: string): boolean {
  return typeof modelId === "string" && modelId.trim().length > 0;
}

export function isVerifiedFreeModel(model: ModelOption): boolean {
  return (
    model.free === true &&
    model.pricing.isFree === true &&
    Number.isFinite(model.pricing.promptPerMillion) &&
    model.pricing.promptPerMillion === 0 &&
    Number.isFinite(model.pricing.completionPerMillion) &&
    model.pricing.completionPerMillion === 0
  );
}

export function findAllowedModel(
  modelId: string,
  freeOnly = true,
  catalog: readonly ModelOption[] = KADO_MODELS,
): ModelOption | null {
  const clean = modelId.trim();
  const match = catalog.find((m) => m.id === clean);
  if (!match) return null;
  if (freeOnly && !isVerifiedFreeModel(match)) return null;
  return match;
}

export function validateModelSelection(
  modelId: string | undefined | null,
  freeOnly = true,
  catalog: readonly ModelOption[] = KADO_MODELS,
): { ok: true; model: string } | { ok: false; error: string } {
  if (!modelId || !modelId.trim()) {
    const first = catalog.find(
      (m) => m.status === "available" && (!freeOnly || isVerifiedFreeModel(m)),
    );
    return { ok: true, model: first?.id ?? DEFAULT_KADO_MODEL };
  }
  const clean = modelId.trim();
  const allowed = findAllowedModel(clean, freeOnly, catalog);
  if (!allowed) {
    return {
      ok: false,
      error: `Model "${clean}" is not an available verified free model.`,
    };
  }
  if (allowed.status !== "available") {
    return {
      ok: false,
      error: `Model "${clean}" is currently ${allowed.status}.`,
    };
  }
  return { ok: true, model: allowed.id };
}

/**
 * Capability-aware model router. Never silently falls back to paid models.
 */
export function selectBestModel(
  catalog: readonly ModelOption[],
  options: {
    task: "coding" | "reasoning" | "general" | "multimodal" | "tools";
    mode: ModelSelectionMode;
    requestedModel?: string | null;
    freeOnly?: boolean;
  },
): ModelOption | null {
  const freeOnly = options.freeOnly ?? true;
  const enforceFree = freeOnly || options.mode === "free";

  const eligible = catalog.filter(
    (m) => m.status === "available" && (!enforceFree || isVerifiedFreeModel(m)),
  );
  if (eligible.length === 0) return null;

  if (options.mode === "manual" && options.requestedModel) {
    const picked = eligible.find((m) => m.id === options.requestedModel!.trim());
    if (picked) return picked;
    if (freeOnly) {
      return eligible[0];
    }
    return null;
  }

  const score = (m: ModelOption): number => {
    let s = 0;
    if (options.task === "coding" && m.capabilities.coding) s += 10;
    if (options.task === "coding" && m.category === "coding") s += 5;
    if (options.task === "reasoning" && m.capabilities.reasoning) s += 10;
    if (options.task === "reasoning" && m.category === "reasoning") s += 5;
    if (options.task === "multimodal" && m.capabilities.vision) s += 12;
    if (options.task === "tools" && m.capabilities.tools) s += 10;
    if (options.task === "general" && m.category === "general") s += 6;
    if (m.pricing.isFree) s += 2;
    s += Math.min(4, m.contextLimit / 32768);
    return s;
  };

  return [...eligible].sort((a, b) => score(b) - score(a))[0] ?? null;
}
