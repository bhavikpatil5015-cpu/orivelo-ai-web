/**
 * Orivelo AI — Persistent & Working Memory Contracts + Hybrid Retrieval
 *
 * Deterministic lexical/bigram/recency/importance memory scoring with strict
 * deduplication and context budgeting (zero extra paid embedding API calls).
 */

import { z } from "zod";
import { bloodPromptScore, bloodRedactScan } from "./blood/runtime.ts";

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

const MEMORY_STOPWORDS = new Set([
  "the", "and", "for", "that", "this", "with", "from", "have", "what", "when",
  "where", "which", "who", "how", "why", "can", "could", "would", "should",
  "you", "your", "are", "was", "were", "will", "not", "but", "about", "into",
  "more", "some", "just", "like", "also", "then", "than", "them", "they",
  "there", "here", "please", "want", "need", "help", "make", "give",
  "do", "did", "does", "is", "in", "on", "at", "to", "of", "it", "my", "me",
  "we", "no", "so", "if", "or", "an", "as", "be", "by", "am", "go", "up",
  "he", "us", "hi", "ok", "yes", "get", "use", "set",
]);

export function tokenizeMemoryText(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .match(/[\p{L}\p{M}\d]{2,}/gu)
        ?.filter((t) => !MEMORY_STOPWORDS.has(t)) ?? [],
    ),
  ].slice(0, 32);
}

/**
 * Screens candidate memory text to avoid persisting credentials/secrets.
 */
export function containsPotentialSecret(text: string): boolean {
  if (bloodRedactScan(text) > 0) return true;
  return /\b(?:sk-[a-z0-9_-]{12,}|ghp_[a-z0-9]{20,}|tvly-[a-z0-9_-]{10,}|sb_secret_|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----)\b/i.test(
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
  options: { maxItems?: number; maxChars?: number; now?: number } = {},
): Array<MemoryRecord & { score: number }> {
  const maxItems = Math.max(1, Math.min(20, options.maxItems ?? 8));
  const maxChars = Math.max(200, Math.min(8000, options.maxChars ?? 1800));
  const now = options.now ?? Date.now();
  const qTokens = tokenizeMemoryText(query);
  const qBigrams = extractBigrams(qTokens);

  const scored = memories.map((m) => {
    const combined = `${m.content} ${m.tags.join(" ")}`;
    const mTokens = tokenizeMemoryText(combined);
    const mBigrams = extractBigrams(mTokens);
    const wasmScore = qTokens.length > 0 ? bloodPromptScore(combined, qTokens) : 0;

    let overlap = 0;
    for (const tok of qTokens) {
      if (mTokens.includes(tok)) overlap += 1;
    }
    const idfLike = qTokens.length > 0 ? (overlap / qTokens.length) * 12 : 0;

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

    const relevance = wasmScore * 0.4 + idfLike + bigramHits * 3.5;
    const score = relevance + recency + kindBoost + importanceBoost;
    return { ...m, score, hasRelevance: overlap > 0 || bigramHits > 0 };
  });

  // Always prefer directly relevant memories; keep constraints & preferences eligible.
  // Never inject unrelated facts/projects/decisions just because importance >= 4.
  const hasQuery = qTokens.length > 0;
  const filtered = hasQuery
    ? scored.filter(
        (m) => m.hasRelevance || m.kind === "constraint" || m.kind === "preference",
      )
    : scored;
  filtered.sort((a, b) => b.score - a.score || b.updatedAt.localeCompare(a.updatedAt));

  const seen = new Set<string>();
  const out: Array<MemoryRecord & { score: number }> = [];
  let usedChars = 0;

  for (const item of filtered) {
    if (out.length >= maxItems) break;
    const key = normalizeForDedupe(item.content);
    if (!key || seen.has(key)) continue;
    const cost = item.content.length + 28;
    if (out.length > 0 && usedChars + cost > maxChars) continue;
    seen.add(key);
    out.push(item);
    usedChars += cost;
  }

  return out;
}

export function formatMemoriesForPrompt(memories: readonly MemoryRecord[]): string {
  if (!memories.length) return "";
  const lines = memories.map(
    (m) =>
      `- [${m.kind}] ${m.content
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
