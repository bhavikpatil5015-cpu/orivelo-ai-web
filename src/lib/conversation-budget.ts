/**
 * Orivelo AI — Conversation Budget & Summarizer
 *
 * Compacts long Assistant and Agent conversation histories while preserving
 * key goals, decisions, constraints, dates, numbers, URLs, and technical notes.
 */

import {
  bloodBudgetPack,
  bloodEstimateTokens,
} from "./blood/runtime.ts";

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
  /(?:\/api\/[\w/-]+|https?:\/\/\S+|[\w./-]+\.(?:tsx?|jsx?|mjs|py|sql|css|html|json)|error\b|fix(?:ed)?\b|must\b|never\b|always\b|constraint|prefer|goal|require|decided|deadline|budget|target|schedule|compare|summary|plan|rls|migration|my name is|i am |i live|remember|mera naam|mujhe|hamesha|kabhi nahi|yaad rakh|zaroori|target hai|मेरा नाम|मुझे|हमेशा|कभी नहीं|याद रख|माझं नाव|माझे|મારું નામ|યાદ રાખ|recuerda|siempre|nunca|souviens|toujours|jamais|merk dir|immer|nie|记住|总是|不要|覚えて|常に|تذكر|دائما|20\d{2}-\d{2}-\d{2})/i;

export function estimateTokens(text: string): number {
  return bloodEstimateTokens(text);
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
  maxChars = 1400,
): { summary: string | null; preservedDecisions: string[] } {
  if (dropped.length === 0) {
    return { summary: null, preservedDecisions: [] };
  }
  const seen = new Set<string>();
  const addUnique = (target: string[], raw: string, front = false) => {
    const clean = raw.replace(/\s+/g, " ").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    if (front) target.unshift(clean);
    else target.push(clean);
  };

  const anchors: string[] = [];
  // Keep the user's own wording for multilingual goals and preferences that
  // an English keyword list cannot recognize (first goal + latest omitted turn).
  const userTurns = dropped.filter((msg) => msg.role === "user");
  for (const userTurn of [userTurns[0], userTurns.at(-1)]) {
    if (!userTurn) continue;
    const excerpt = Array.from(userTurn.content.trim()).slice(0, 180).join("");
    addUnique(anchors, excerpt);
  }

  const decisions: string[] = [];
  // Recent decisions are more likely to supersede older preferences.
  for (const msg of [...dropped].reverse()) {
    const lines = msg.content.split(/\r?\n/);
    for (const line of lines) {
      const clean = line.replace(/\s+/g, " ").trim();
      if (
        clean.length >= 10 &&
        clean.length <= 160 &&
        DECISION_PATTERN.test(clean)
      ) {
        addUnique(decisions, clean);
        if (decisions.length >= maxDecisions) break;
      }
    }
    if (decisions.length >= maxDecisions) break;
  }

  // Fit anchors first, then pack as many recent decisions as fit without
  // slicing mid-item at the caller's character ceiling.
  const prefix = `Earlier conversation context (${dropped.length} earlier message(s) compacted)`;
  const budget = Math.max(240, maxChars);
  const preservedDecisions: string[] = [];
  let used = prefix.length + 2;
  for (const item of [...anchors, ...decisions]) {
    const cost = item.length + (preservedDecisions.length ? 3 : 0);
    if (preservedDecisions.length > 0 && used + cost > budget) continue;
    if (used + cost > budget) {
      const room = Math.max(40, budget - used);
      preservedDecisions.push(Array.from(item).slice(0, room).join(""));
      break;
    }
    preservedDecisions.push(item);
    used += cost;
  }
  const summary =
    prefix +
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
  const recentCap = Math.floor(budget * 0.75);
  const costs = messages.map((msg) => estimateTokens(msg.content) + 8);
  const keptCount = bloodBudgetPack(costs, recentCap, 0);
  const splitIdx = Math.max(0, messages.length - keptCount);
  const recent: BudgetMessage[] = messages.slice(splitIdx);
  let used = 0;
  for (let i = splitIdx; i < messages.length; i++) used += costs[i]!;

  const dropped = messages.slice(0, splitIdx);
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
