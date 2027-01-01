import { bloodPromptScore } from "../lib/blood/runtime.ts";
import {
  safeSliceTail,
  summarizeDroppedTurns,
} from "../lib/conversation-budget.ts";
import { redactSensitiveText } from "./diagnostics.ts";

export type ToolCallRecord = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};
export type ToolDefinition = {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
};
export type Turn = {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  tool_call_id?: string;
  tool_calls?: ToolCallRecord[];
};

import { DEFAULT_WORKERS_AI_MODEL } from "../lib/models.ts";
import { resolveModel } from "./providers.ts";
import { completeVelona, isVelonaSelection } from "./velona-provider.ts";
import { ProviderUnavailable } from "./velona-adapter.ts";
import { runWorkersAiCompletion, type AdaptiveBudgetTask } from "./workers-ai.ts";

const CONTEXT_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when",
  "where", "which", "who", "how", "why", "can", "could", "would", "should",
  "you", "your", "are", "was", "were", "will", "not", "but", "about", "into",
  "more", "some", "just", "like", "also", "then", "than", "them", "they",
  "there", "here", "please", "tell", "give", "make", "hai", "hain", "kya",
  "aur", "mein", "kar", "karo", "ke", "ka", "ki", "nahi", "ye", "yeh", "woh",
  "bhi", "se", "par", "ko",
]);

function sliceTurnContent(role: "user" | "assistant", text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (role === "user" && maxChars >= 200) {
    const headLen = Math.floor(maxChars * 0.65);
    const tailLen = maxChars - headLen - 3;
    let headEnd = headLen;
    const prevCode = text.charCodeAt(headEnd - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) headEnd -= 1;
    return `${text.slice(0, headEnd)}\n…\n${safeSliceTail(text, Math.max(0, tailLen))}`;
  }
  return safeSliceTail(text, maxChars);
}

const utf8Encoder = new TextEncoder();

export function context(
  turns: Turn[],
  budget = 12000,
  query = "",
  maxBytes = Number.POSITIVE_INFINITY,
) {
  const cleanTurns = turns.filter(
    (t): t is { role: "user" | "assistant"; content: string } =>
      (t.role === "user" || t.role === "assistant") && Boolean(t.content.trim()),
  );
  const terms = [
    ...new Set(query.toLowerCase().match(/[\p{L}\p{M}\d]{3,}/gu)),
  ]
    .filter((w) => !CONTEXT_STOPWORDS.has(w))
    .slice(0, 24);
  const seen = new Set<string>();
  const candidates = cleanTurns
    .map(({ role, content }, i, all) => {
      const score =
        (i >= all.length - 6 ? 100 : 0) +
        (terms.length > 0 ? bloodPromptScore(content, terms) : 0);
      return { role, content, i, score };
    })
    .sort((a, b) => b.score - a.score || b.i - a.i);

  const selected: Array<{ role: "user" | "assistant"; content: string; i: number }> = [];
  // Reserve room for a compact record of omitted turns. The caller budgets
  // history separately from the current request, attachments and system text.
  const hasByteLimit = Number.isFinite(maxBytes);
  const summaryAllowance =
    budget >= 1000 ? Math.min(1600, Math.floor(budget * 0.1)) : 0;
  const summaryByteReserve = hasByteLimit && summaryAllowance > 0
    ? Math.min(Math.floor(maxBytes * 0.12), summaryAllowance * 3)
    : 0;
  let remaining = Math.max(0, budget - summaryAllowance);
  let remainingBytes = hasByteLimit ? Math.max(0, maxBytes - summaryByteReserve) : Number.POSITIVE_INFINITY;
  for (const t of candidates) {
    if (remaining <= 0 || remainingBytes <= 0) break;
    if (selected.length > 0 && remaining < Math.min(24, t.content.length)) break;
    const key = `${t.role}:${t.content.trim().replace(/\s+/g, " ")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Estimate max chars that fit remaining UTF-8 byte budget (conservative per-turn ratio).
    let charCap = Math.min(t.i >= cleanTurns.length - 6 ? 8000 : 4000, remaining);
    if (hasByteLimit) {
      const sampleBytes = utf8Encoder.encode(t.content).length;
      const bytesPerChar = Math.max(1, sampleBytes / Math.max(1, t.content.length));
      charCap = Math.min(charCap, Math.floor(remainingBytes / bytesPerChar));
    }
    if (charCap <= 0) continue;
    const content = sliceTurnContent(t.role, t.content, charCap);
    if (!content) continue;
    const contentBytes = hasByteLimit ? utf8Encoder.encode(content).length : 0;
    if (hasByteLimit && selected.length > 0 && contentBytes > remainingBytes) continue;
    selected.push({ role: t.role, content, i: t.i });
    remaining -= content.length;
    if (hasByteLimit) remainingBytes = Math.max(0, remainingBytes - contentBytes);
  }

  const ordered = selected
    .sort((a, b) => a.i - b.i)
    .map(({ role, content }) => ({ role, content }));
  const includedIndexes = new Set(selected.map((s) => s.i));
  const droppedTurns = cleanTurns.filter((_, i) => !includedIndexes.has(i));

  if (droppedTurns.length > 0 && budget >= 1000 && summaryAllowance > 0) {
    const compacted = summarizeDroppedTurns(droppedTurns, 10, summaryAllowance);
    if (compacted.summary) {
      let summaryText = compacted.summary;
      if (hasByteLimit) {
        const maxSummaryBytes = Math.max(0, maxBytes - selected.reduce((n, s) => n + utf8Encoder.encode(s.content).length, 0));
        while (summaryText && utf8Encoder.encode(summaryText).length > maxSummaryBytes) {
          summaryText = Array.from(summaryText).slice(0, Math.floor(summaryText.length * 0.85)).join("");
        }
      }
      if (summaryText) {
        return [
          { role: "user" as const, content: Array.from(summaryText).slice(0, summaryAllowance).join("") },
          ...ordered,
        ];
      }
    }
  }
  return ordered;
}

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return redactSensitiveText(raw, 180);
}

export async function complete(
  messages: Turn[],
  signal: AbortSignal,
  delta: (text: string) => void,
  structured = false,
  userId?: string,
  requestedModel?: string,
  options?: {
    tools?: ToolDefinition[];
    toolChoice?: "auto" | "none";
    taskCategory?: AdaptiveBudgetTask;
    enableThinking?: boolean;
    reasoningEffort?: "low" | "medium" | "xhigh";
    imageDataUrl?: string;
    allowContinuation?: boolean;
    actionTurn?: boolean;
    requestId?: string;
    operationKey?: string;
    onUsage?: (usage: {
      input: number | null;
      output: number | null;
      estimatedInput: number;
      estimatedOutput: number;
      estimatedNeurons: number;
      partial: boolean;
    }) => void;
  },
) {
  void userId;
  if (isVelonaSelection(requestedModel)) {
    try {
      const paid = await completeVelona(
        requestedModel!,
        messages,
        signal,
        delta,
        { ...options, structured },
        { userId, requestId: options?.requestId, operationKey: options?.operationKey },
      );
      return { ...paid, partial: false, providerUsed: "velona", modelUsed: requestedModel! };
    } catch (err) {
      if (!(err instanceof ProviderUnavailable) || signal.aborted) throw err;
      // Only known pre-stream rejection or local budget refusal can fall back.
      // Never repeat a paid call or overwrite a partial response.
    }
  }
  const model = resolveModel(isVelonaSelection(requestedModel) ? DEFAULT_WORKERS_AI_MODEL : requestedModel ?? DEFAULT_WORKERS_AI_MODEL);
  const out = await runWorkersAiCompletion(model, messages, signal, delta, {
    ...options,
    structured,
    freeOnly: true,
  });
  return {
    text: out.text,
    ...(isVelonaSelection(requestedModel) ? { providerUsed: "cloudflare-workers-ai", modelUsed: model } : {}),
    input: out.input,
    output: out.output,
    ...(out.input === null && typeof out.estimatedInput === "number"
      ? { estimatedInput: out.estimatedInput }
      : {}),
    ...(out.output === null && typeof out.estimatedOutput === "number"
      ? { estimatedOutput: out.estimatedOutput }
      : {}),
    ...(out.toolCalls?.length ? { toolCalls: out.toolCalls } : {}),
    ...(out.partial ? { partial: true } : {}),
  };
}
