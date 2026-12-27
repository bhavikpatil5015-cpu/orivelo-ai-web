import { summarizeConversationHistory } from "../lib/engine/conversation-budget.ts";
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
import { runWorkersAiCompletion, type AdaptiveBudgetTask } from "./workers-ai.ts";
export function context(turns: Turn[], budget = 12000, query = "") {
  const cleanTurns = turns.filter(
    (t): t is { role: "user" | "assistant"; content: string } =>
      (t.role === "user" || t.role === "assistant") && Boolean(t.content.trim()),
  );
  const terms = [
    ...new Set(query.toLowerCase().match(/[\p{L}\p{M}\d]{3,}/gu)),
  ].slice(0, 24);
  const seen = new Set<string>();
  const candidates = cleanTurns
    .slice(-48)
    .map(({ role, content }, i, all) => {
      const lower = content.toLowerCase();
      const score =
        (i >= all.length - 2 ? 100 : 0) +
        terms.filter((t) => lower.includes(t)).length;
      return { role, content, i, score };
    })
    .sort((a, b) => b.score - a.score || b.i - a.i);
  const selected = [];
  for (const t of candidates) {
    if (budget <= 0 || selected.length >= 16) break;
    const key = t.role + t.content.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    const content = t.content.slice(-Math.min(3000, budget));
    selected.push({ ...t, content });
    budget -= content.length;
  }
  const ordered = selected
    .sort((a, b) => a.i - b.i)
    .map(({ role, content }) => ({ role, content }));
  const droppedTurns = cleanTurns.slice(
    0,
    Math.max(0, cleanTurns.length - ordered.length),
  );
  if (droppedTurns.length > 0 && budget > 256) {
    const compacted = summarizeConversationHistory(
      [...droppedTurns, ...ordered],
      Math.max(400, Math.floor((budget + 2000) / 4)),
    );
    if (compacted.summary) {
      return [
        { role: "user" as const, content: compacted.summary.slice(0, 600) },
        ...ordered,
      ];
    }
  }
  return ordered;
}
export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
    .replace(/sk-[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9._-]+/gi, "[REDACTED_KEY]")
    .slice(0, 160);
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
    allowContinuation?: boolean;
    actionTurn?: boolean;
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
  const model = resolveModel(requestedModel ?? DEFAULT_WORKERS_AI_MODEL);
  const out = await runWorkersAiCompletion(model, messages, signal, delta, {
    ...options, structured, freeOnly: true,
  });
  return {
    text: out.text,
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
