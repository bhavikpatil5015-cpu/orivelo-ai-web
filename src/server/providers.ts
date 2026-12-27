import { Problem } from "./security.ts";
import { DEFAULT_WORKERS_AI_MODEL, validateModelSelection, type ModelOption } from "../lib/models.ts";
import { getLastKnownWorkersAiAvailability } from "./workers-ai.ts";

export function isFreeOnlyMode(): boolean { return true; }
export type ProviderId = "cloudflare-workers-ai";
export function resolveModel(requestedModel?: string | null, catalog?: readonly ModelOption[], _options?: { workersAiConfigured?: boolean }): string {
  void _options;
  const check = validateModelSelection(requestedModel ?? DEFAULT_WORKERS_AI_MODEL, true, catalog);
  if (!check.ok) throw new Problem(400, check.error);
  if (check.model !== DEFAULT_WORKERS_AI_MODEL) throw new Problem(403, "Only Qwen is authorized.");
  return check.model;
}
export interface ProviderDescriptor {
  contextLimit?: number;
  retryAfter?: number;
  id: ProviderId;
  label: string;
  configured: boolean;
  supportsStreaming: boolean;
  supportsAutonomousCoding: boolean;
  supportsToolExecution: boolean;
  requiresSafetyIdentifier: boolean;
  note: string;
}

export function providerCapabilities(options?: { workersAiConfigured?: boolean }): ProviderDescriptor[] {
  return [{
    id: "cloudflare-workers-ai", label: "Cloudflare Workers AI (Qwen 3.8 27B)",
    contextLimit: 262144, configured: options?.workersAiConfigured ?? getLastKnownWorkersAiAvailability(),
    supportsStreaming: true, supportsAutonomousCoding: true, supportsToolExecution: true,
    requiresSafetyIdentifier: false,
    note: "Existing AI binding; free-only quota enforced. No external key or alternate inference provider.",
  }];
}
export function codingRoute(contextTokens: number, providers = providerCapabilities()): ProviderDescriptor | null {
  void contextTokens; void providers;
  return null;
}
