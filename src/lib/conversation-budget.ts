/**
 * Orivelo AI — Conversation Budget & Summarizer
 *
 * Compacts long Assistant and Agent conversation histories while preserving
 * key goals, decisions, constraints, dates, numbers, URLs, and technical notes.
 */

export interface BudgetMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ConversationBudgetResult {
  recentMessages: BudgetMessage[];
  summary: string | null;
  tokens: number;
  tokenSource: "provider" | "estimated";
  droppedCount: number;
  preservedDecisions: string[];
}

const DECISION_PATTERN =
  /(?:\/api\/[\w/-]+|https?:\/\/\S+|[\w./-]+\.(?:tsx?|jsx?|mjs|py|sql|css|html|json)|error\b|fix(?:ed)?\b|must\b|never\b|always\b|constraint|prefer|goal|require|decided|deadline|budget|target|schedule|compare|summary|plan|rls|migration|20\d{2}-\d{2}-\d{2})/i;

export function estimateTokens(text: string): number {
  return Math.ceil(new TextEncoder().encode(text).length / 4);
}

export function safeSliceTail(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  // Avoid returning a dangling UTF-16 low surrogate at the boundary.
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1;
  }
  return text.slice(start);
}

export function summarizeDroppedTurns(
  dropped: BudgetMessage[],
  maxDecisions = 10,
): { summary: string | null; preservedDecisions: string[] } {
  if (dropped.length === 0) {
    return { summary: null, preservedDecisions: [] };
  }
  const preservedDecisions: string[] = [];
  // Recent decisions are more likely to supersede older preferences.
  for (const msg of [...dropped].reverse()) {
    const lines = msg.content.split(/\r?\n/);
    for (const line of lines) {
      const clean = line.replace(/\s+/g, " ").trim();
      if (
        clean.length >= 12 &&
        clean.length <= 160 &&
        DECISION_PATTERN.test(clean) &&
        !preservedDecisions.includes(clean)
      ) {
        preservedDecisions.push(clean);
        if (preservedDecisions.length >= maxDecisions) break;
      }
    }
    if (preservedDecisions.length >= maxDecisions) break;
  }
  // Keep the user's own wording for multilingual goals and preferences that
  // an English keyword list cannot recognize.
  const userTurns = dropped.filter((msg) => msg.role === "user");
  for (const userTurn of [userTurns.at(-1), userTurns[0]]) {
    if (!userTurn) continue;
    const excerpt = Array.from(userTurn.content.trim()).slice(0, 180).join("");
    if (excerpt && !preservedDecisions.includes(excerpt)) preservedDecisions.unshift(excerpt);
  }
  const summary =
    `Earlier conversation context (${dropped.length} earlier message(s) compacted)` +
    (preservedDecisions.length
      ? `: ${preservedDecisions.join(" | ")}`
      : ".");
  return { summary, preservedDecisions };
}

export function summarizeConversationHistory(
  messages: BudgetMessage[],
  maxBudgetTokens = 2400,
  providerReportedTokens?: number | null,
): ConversationBudgetResult {
  if (messages.length === 0) {
    return {
      recentMessages: [],
      summary: null,
      tokens: providerReportedTokens ?? 0,
      tokenSource:
        typeof providerReportedTokens === "number" ? "provider" : "estimated",
      droppedCount: 0,
      preservedDecisions: [],
    };
  }

  const budget = Math.max(200, maxBudgetTokens);
  const recent: BudgetMessage[] = [];
  let used = 0;

  const recentCap = Math.floor(budget * 0.75);
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const cost = estimateTokens(msg.content) + 8;
    if (recent.length > 0 && used + cost > recentCap) break;
    recent.unshift(msg);
    used += cost;
  }

  const dropped = messages.slice(0, messages.length - recent.length);
  const { summary, preservedDecisions } = summarizeDroppedTurns(dropped);

  const estimatedTotal = used + (summary ? estimateTokens(summary) : 0);
  const hasProvider =
    typeof providerReportedTokens === "number" &&
    Number.isFinite(providerReportedTokens) &&
    providerReportedTokens >= 0;

  return {
    recentMessages: recent,
    summary,
    tokens: hasProvider ? providerReportedTokens! : estimatedTotal,
    tokenSource: hasProvider ? "provider" : "estimated",
    droppedCount: dropped.length,
    preservedDecisions,
  };
}
