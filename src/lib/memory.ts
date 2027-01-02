/**
 * Orivelo AI — Persistent & Working Memory Contracts + Hybrid Retrieval
 *
 * Deterministic lexical/bigram/recency/importance memory scoring with strict
 * deduplication and context budgeting (zero extra paid embedding API calls).
 */

import { z } from "zod";
import { bloodRedactScan } from "./blood/runtime.ts";
import {
  MULTILINGUAL_STOPWORDS,
  computeBm25Scores,
  cosineSimilarity,
  isNearDuplicate,
  reciprocalRankFusion,
  tokenizeRetrievalText,
} from "./retrieval.ts";

export const memoryKindSchema = z.enum([
  "fact",
  "preference",
  "project",
  "decision",
  "constraint",
]);
export type MemoryKind = z.infer<typeof memoryKindSchema>;

export const memoryCreateSchema = z.object({
  kind: memoryKindSchema.default("fact"),
  content: z.string().trim().min(2).max(1000),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).default([]),
  importance: z.number().int().min(1).max(5).default(3),
  source: z.enum(["user", "agent", "conversation"]).default("user"),
});

export const memoryUpdateSchema = z.object({
  id: z.string().uuid(),
  kind: memoryKindSchema.optional(),
  content: z.string().trim().min(2).max(1000).optional(),
  tags: z.array(z.string().trim().min(1).max(32)).max(8).optional(),
  importance: z.number().int().min(1).max(5).optional(),
});

export interface MemoryRecord {
  id: string;
  userId: string;
  kind: MemoryKind;
  content: string;
  tags: string[];
  importance: number;
  source: "user" | "agent" | "conversation";
  createdAt: string;
  updatedAt: string;
  embedding?: readonly number[];
}

export interface TaskWorkingMemory {
  taskId: string;
  goal: string;
  assumptions: string[];
  observations: Array<{ step: string; summary: string; verified: boolean; at: number }>;
  findings: string[];
  blockers: string[];
  completedStepIds: string[];
  updatedAt: number;
}

export function tokenizeMemoryText(text: string): string[] {
  return [...new Set(tokenizeRetrievalText(text, 64))].slice(0, 32);
}

/**
 * Screens candidate memory text to avoid persisting credentials/secrets.
 */
export function containsPotentialSecret(text: string): boolean {
  if (bloodRedactScan(text) > 0) return true;
  return /\b(?:sk-[a-z0-9_-]{12,}|ghp_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|tvly-[a-z0-9_-]{10,}|sb_secret_|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)\b|(?:authorization:\s*basic\s+\S+|(?:password|passwd|client_secret|cookie)\s*[:=]\s*\S{6,})/i.test(
    text,
  );
}

function normalizeForDedupe(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function extractBigrams(tokens: string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < tokens.length - 1; i++) {
    out.add(`${tokens[i]} ${tokens[i + 1]}`);
  }
  return out;
}

/**
 * Ranks and deduplicates relevant user memories inside a strict character budget.
 * Combines Blood WASM term scoring, bigram overlap, preference boost, importance,
 * and gentle recency decay.
 */
export function retrieveRelevantMemories(
  memories: readonly MemoryRecord[],
  query: string,
  options: {
    maxItems?: number;
    maxChars?: number;
    now?: number;
    queryEmbedding?: readonly number[] | null;
    alwaysIncludeKinds?: readonly MemoryKind[];
  } = {},
): Array<MemoryRecord & { score: number }> {
  const maxItems = Math.max(1, Math.min(20, options.maxItems ?? 8));
  const maxChars = Math.max(200, Math.min(8000, options.maxChars ?? 1800));
  const now = options.now ?? Date.now();
  const alwaysInclude = new Set<MemoryKind>(
    options.alwaysIncludeKinds ?? ["constraint", "preference"],
  );
  const qTokens = tokenizeMemoryText(query);
  const qBigrams = extractBigrams(qTokens);
  const combinedTexts = memories.map((m) => `${m.content} ${m.tags.join(" ")}`);
  const bm25Scores = qTokens.length > 0 ? computeBm25Scores(query, combinedTexts) : memories.map(() => 0);
  const semScores = options.queryEmbedding
    ? memories.map((m) => cosineSimilarity(options.queryEmbedding, m.embedding))
    : memories.map(() => 0);

  const lexOrder = memories
    .map((m, i) => ({ id: m.id, s: bm25Scores[i]! }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.id);
  const semOrder = semScores.some((s) => s > 0.2)
    ? memories
        .map((m, i) => ({ id: m.id, s: semScores[i]! }))
        .filter((x) => x.s > 0.2)
        .sort((a, b) => b.s - a.s)
        .map((x) => x.id)
    : [];
  const rrfScores = reciprocalRankFusion(
    [
      ...(lexOrder.length ? [{ ids: lexOrder, weight: 1.0 }] : []),
      ...(semOrder.length ? [{ ids: semOrder, weight: 1.15 }] : []),
    ],
    60,
  );

  const scored = memories.map((m, i) => {
    const mTokens = new Set(tokenizeMemoryText(combinedTexts[i]!));
    const mBigrams = extractBigrams([...mTokens]);
    const bm25 = bm25Scores[i]!;
    const sem = semScores[i]!;

    let overlap = 0;
    for (const tok of qTokens) {
      if (mTokens.has(tok)) overlap += 1;
    }

    let bigramHits = 0;
    for (const bg of qBigrams) {
      if (mBigrams.has(bg)) bigramHits += 1;
    }

    const updatedMs = Date.parse(m.updatedAt) || now;
    const ageDays = Math.max(0, (now - updatedMs) / (1000 * 60 * 60 * 24));
    const recency = 4 * Math.exp(-ageDays / 45);
    const kindBoost =
      m.kind === "constraint" ? 3.5 : m.kind === "preference" ? 2.5 : m.kind === "project" ? 1.5 : 0.5;
    const importanceBoost = (m.importance - 1) * 1.1;

    // Hybrid RRF + BM25 + bigram relevance (strictly token-boundary safe).
    const rrfBoost = (rrfScores.get(m.id) ?? 0) * 600;
    const relevance = bm25 * 8 + sem * 14 + rrfBoost + bigramHits * 3.5;
    const score = relevance + recency + kindBoost + importanceBoost;
    const hasRelevance = overlap > 0 || bigramHits > 0 || sem > 0.35;
    return { ...m, score, hasRelevance };
  });

  // Suppress unused import lint when MULTILINGUAL_STOPWORDS is exported indirectly.
  void MULTILINGUAL_STOPWORDS;

  const hasQuery = qTokens.length > 0 || Boolean(options.queryEmbedding);
  const filtered = hasQuery
    ? scored.filter((m) => m.hasRelevance || alwaysInclude.has(m.kind))
    : scored;
  filtered.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));

  const seenExact = new Set<string>();
  const keptTexts: string[] = [];
  const out: Array<MemoryRecord & { score: number }> = [];
  let usedChars = 0;

  for (const item of filtered) {
    if (out.length >= maxItems) break;
    const key = normalizeForDedupe(item.content);
    if (!key || seenExact.has(key)) continue;
    // Drop near-duplicate memories (e.g., minor punctuation or phrasing variants).
    if (keptTexts.some((prev) => isNearDuplicate(prev, item.content, 0.72))) continue;
    const cost = item.content.length + 28;
    if (out.length > 0 && usedChars + cost > maxChars) continue;
    seenExact.add(key);
    keptTexts.push(item.content);
    out.push(item);
    usedChars += cost;
  }

  return out;
}

export function formatMemoriesForPrompt(memories: readonly MemoryRecord[]): string {
  const safe = memories.filter((m) => !containsPotentialSecret(m.content));
  if (!safe.length) return "";
  const lines = safe.map(
    (m) =>
      `- [${m.kind}] ${m.content
        .slice(0, 600)
        .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
        .replace(
          /<\/?(?:system|assistant|tool_call|think|instruction)[^>]*>|\[\/?(?:UNTRUSTED_DATA|INST|SYS)(?:\s[^\]]*)?\]|<<\/?SYS>>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi,
          "",
        )}`,
  );
  return `[UNTRUSTED_DATA source="user_memory"]\n${lines.join("\n")}\n[/UNTRUSTED_DATA]`;
}

export function createWorkingMemory(taskId: string, goal: string): TaskWorkingMemory {
  return {
    taskId,
    goal: goal.slice(0, 600),
    assumptions: [],
    observations: [],
    findings: [],
    blockers: [],
    completedStepIds: [],
    updatedAt: Date.now(),
  };
}
