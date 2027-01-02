/**
 * Orivelo AI — Unified Retrieval, Hybrid Scoring, Chunking & RRF Module
 *
 * Pure, dependency-free primitives shared across memory retrieval, context
 * selection, long-attachment RAG, web research CRAG, and dynamic tool ranking.
 * Works identically on Cloudflare Workers, Node.js, and tests with zero paid
 * external API calls.
 */

export const MULTILINGUAL_STOPWORDS: ReadonlySet<string> = new Set([
  // English
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had",
  "what", "when", "where", "which", "who", "whom", "how", "why", "can", "could",
  "would", "should", "shall", "may", "might", "you", "your", "yours", "are",
  "was", "were", "will", "won", "not", "but", "about", "into", "more", "some",
  "any", "all", "just", "like", "also", "then", "than", "them", "they", "their",
  "there", "here", "please", "want", "need", "help", "make", "give", "tell",
  "show", "know", "does", "did", "been", "being", "very", "such", "only", "over",
  "out", "our", "its", "him", "her", "she", "his", "get", "use", "set", "yes",
  "hey", "hai", "hain", "kya", "aur", "mein", "kar", "karo", "ke", "ka", "ki",
  "ko", "se", "par", "nahi", "nhi", "ye", "yeh", "woh", "wo", "bhi", "mera",
  "meri", "mere", "tum", "aap", "mujhe", "hum", "tha", "thi", "the", "ho", "hota",
  "hoti", "raha", "rahi", "bhai", "yaar", "ek", "ab", "toh", "kuch", "sab", "koi",
  "is", "in", "on", "at", "to", "of", "it", "my", "me", "we", "no", "so", "if",
  "or", "an", "as", "be", "by", "am", "go", "up", "he", "us", "hi", "ok", "do",
  // Common ES / FR / DE / PT function words
  "el", "la", "los", "las", "un", "una", "de", "del", "en", "es", "por", "para",
  "con", "que", "como", "mi", "tu", "su", "le", "les", "des", "une", "et", "du",
  "est", "dans", "pour", "sur", "pas", "der", "die", "das", "und", "ist", "ein",
  "eine", "mit", "von", "für", "nicht", "auf", "den", "dem", "os", "um", "uma",
  "em", "ao", "na", "no", "com",
]);

export interface RetrievalDocument {
  id: string;
  text: string;
  heading?: string;
  embedding?: readonly number[];
}

export interface DocumentChunk {
  index: number;
  heading?: string;
  startOffset: number;
  endOffset: number;
  text: string;
}

export interface RankedChunk extends DocumentChunk {
  score: number;
  lexicalScore: number;
  semanticScore: number;
}

export interface EvidenceSufficiencyResult {
  status: "sufficient" | "ambiguous" | "insufficient";
  termCoverage: number;
  coveredTerms: string[];
  missingTerms: string[];
  independentDomains: number;
  reason: string;
  refinedQueryHint: string | null;
}

/**
 * Extracts Unicode word/number tokens (length >= 2) excluding stopwords.
 * Preserves Indic/CJK/Arabic scripts and technical identifiers (e.g., `hkdf`, `rls`, `200ms`).
 */
export function tokenizeRetrievalText(text: string, maxTokens = 128): string[] {
  const matches = text.toLowerCase().match(/[\p{L}\p{M}\d_-]{2,}/gu);
  if (!matches) return [];
  const out: string[] = [];
  for (const raw of matches) {
    // Strip leading/trailing punctuation hyphens/underscores.
    const tok = raw.replace(/^[_-]+|[_-]+$/g, "");
    if (tok.length < 2 || MULTILINGUAL_STOPWORDS.has(tok)) continue;
    out.push(tok);
    // Split snake_case / kebab-case identifiers into component terms too so
    // "user_memories" matches "user memories" cleanly.
    if (tok.includes("_") || tok.includes("-")) {
      for (const part of tok.split(/[_-]+/)) {
        if (part.length >= 2 && !MULTILINGUAL_STOPWORDS.has(part)) {
          out.push(part);
        }
      }
    }
    if (out.length >= maxTokens) break;
  }
  return out;
}

export function uniqueQueryTerms(query: string, maxTerms = 32): string[] {
  return [...new Set(tokenizeRetrievalText(query, maxTerms * 3))].slice(0, maxTerms);
}

/**
 * Normalizes text into a token Set for Jaccard / near-duplicate checks.
 */
export function tokenSet(text: string, maxTokens = 96): Set<string> {
  return new Set(tokenizeRetrievalText(text, maxTokens));
}

/**
 * Set Jaccard similarity in [0, 1].
 */
export function jaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * Containment ratio |A ∩ B| / min(|A|, |B|) in [0, 1].
 * Catches reposts where one snippet adds a short headline/prefix around identical text.
 */
export function containmentSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const tok of small) {
    if (large.has(tok)) inter += 1;
  }
  return inter / small.size;
}

/**
 * Returns true if two texts are near-duplicates (word-order and punctuation tolerant).
 */
export function isNearDuplicate(
  textA: string,
  textB: string,
  threshold = 0.72,
): boolean {
  const a = tokenSet(textA);
  const b = tokenSet(textB);
  if (a.size < 4 || b.size < 4) return false;
  return jaccardSimilarity(a, b) >= threshold || containmentSimilarity(a, b) >= 0.88;
}

/**
 * Computes corpus-aware Okapi BM25 scores for a query over candidate documents.
 * Uses exact token matches (no raw substring false positives like "art" in "start").
 */
export function computeBm25Scores(
  query: string,
  docTexts: readonly string[],
  options: { k1?: number; b?: number } = {},
): number[] {
  const qTerms = uniqueQueryTerms(query);
  if (qTerms.length === 0 || docTexts.length === 0) {
    return docTexts.map(() => 0);
  }
  const k1 = options.k1 ?? 1.2;
  const b = options.b ?? 0.75;
  const n = docTexts.length;

  const tokenized = docTexts.map((txt) => tokenizeRetrievalText(txt, 256));
  const lengths = tokenized.map((t) => t.length);
  const avgLen = Math.max(1, lengths.reduce((sum, len) => sum + len, 0) / n);

  const termFreqs = tokenized.map((toks) => {
    const map = new Map<string, number>();
    for (const tok of toks) {
      map.set(tok, (map.get(tok) ?? 0) + 1);
    }
    return map;
  });

  const df = new Map<string, number>();
  for (const q of qTerms) {
    let count = 0;
    for (const tf of termFreqs) {
      if (tf.has(q)) count += 1;
    }
    df.set(q, count);
  }

  return termFreqs.map((tf, idx) => {
    let score = 0;
    const dl = lengths[idx]!;
    for (const q of qTerms) {
      const freq = tf.get(q) ?? 0;
      if (freq === 0) continue;
      const docFreq = df.get(q) ?? 0;
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5));
      const denom = freq + k1 * (1 - b + b * (dl / avgLen));
      score += idf * ((freq * (k1 + 1)) / Math.max(0.0001, denom));
    }
    return score;
  });
}

/**
 * Safe cosine similarity for equal-length finite numeric vectors.
 */
export function cosineSimilarity(
  a: readonly number[] | null | undefined,
  b: readonly number[] | null | undefined,
): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Reciprocal Rank Fusion (RRF): combines multiple ranked ID lists into one
 * scale-invariant fused score map (`sum(weight / (k + rank))`, 1-indexed rank).
 */
export function reciprocalRankFusion(
  rankings: ReadonlyArray<{ ids: readonly string[]; weight?: number }>,
  k = 60,
): Map<string, number> {
  const fused = new Map<string, number>();
  for (const ranking of rankings) {
    const weight = ranking.weight ?? 1;
    if (weight <= 0) continue;
    for (let i = 0; i < ranking.ids.length; i++) {
      const id = ranking.ids[i]!;
      fused.set(id, (fused.get(id) ?? 0) + weight / (k + i + 1));
    }
  }
  return fused;
}

/**
 * Splits text into intelligent chunks respecting Markdown headings, fenced code
 * blocks, and paragraph boundaries with optional overlap.
 */
export function chunkDocument(
  text: string,
  options: { maxChunkChars?: number; overlapChars?: number; maxChunks?: number } = {},
): DocumentChunk[] {
  const clean = text.replace(/\r\n/g, "\n").trim();
  if (!clean) return [];
  const maxChunkChars = Math.max(200, Math.min(4000, options.maxChunkChars ?? 1100));
  const overlapChars = Math.max(0, Math.min(Math.floor(maxChunkChars / 3), options.overlapChars ?? 120));
  const maxChunks = Math.max(1, Math.min(200, options.maxChunks ?? 80));

  if (clean.length <= maxChunkChars) {
    const firstHeading = clean.match(/^#{1,6}\s+(.+)$/m)?.[1]?.trim();
    return [{
      index: 0,
      ...(firstHeading ? { heading: firstHeading } : {}),
      startOffset: 0,
      endOffset: clean.length,
      text: clean,
    }];
  }

  // Split into atomic blocks while keeping fenced code blocks intact when possible.
  const lines = clean.split("\n");
  const blocks: Array<{ text: string; heading?: string; startOffset: number; endOffset: number }> = [];
  let currentHeading: string | undefined;
  let blockLines: string[] = [];
  let blockStart = 0;
  let cursor = 0;
  let inFence = false;

  const flushBlock = () => {
    const joined = blockLines.join("\n").trim();
    if (joined) {
      blocks.push({
        text: joined,
        ...(currentHeading ? { heading: currentHeading } : {}),
        startOffset: blockStart,
        endOffset: Math.max(blockStart, cursor - 1),
      });
    }
    blockLines = [];
  };

  for (const line of lines) {
    const isFence = /^\s*(?:```|~~~)/.test(line);
    if (isFence) inFence = !inFence;
    const headingMatch = !inFence ? line.match(/^#{1,6}\s+(.+)$/) : null;
    if (headingMatch) {
      flushBlock();
      currentHeading = headingMatch[1]!.trim().slice(0, 120);
      blockStart = cursor;
      blockLines.push(line);
    } else if (!inFence && !line.trim()) {
      flushBlock();
      blockStart = cursor + line.length + 1;
    } else {
      if (blockLines.length === 0) blockStart = cursor;
      blockLines.push(line);
    }
    cursor += line.length + 1;
  }
  flushBlock();

  const chunks: DocumentChunk[] = [];
  let buf = "";
  let bufHeading: string | undefined;
  let bufStart = 0;
  let bufEnd = 0;

  const pushChunk = (chunkText: string, heading: string | undefined, start: number, end: number) => {
    if (chunks.length >= maxChunks) return;
    const trimmed = chunkText.trim();
    if (!trimmed) return;
    chunks.push({
      index: chunks.length,
      ...(heading ? { heading } : {}),
      startOffset: start,
      endOffset: end,
      text: trimmed,
    });
  };

  for (const blk of blocks) {
    if (chunks.length >= maxChunks) break;
    // Handle oversized single blocks cleanly with sliding window.
    if (blk.text.length > maxChunkChars) {
      if (buf) {
        pushChunk(buf, bufHeading, bufStart, bufEnd);
        buf = "";
      }
      const step = Math.max(100, maxChunkChars - overlapChars);
      for (let pos = 0; pos < blk.text.length && chunks.length < maxChunks; pos += step) {
        const slice = blk.text.slice(pos, pos + maxChunkChars);
        pushChunk(slice, blk.heading, blk.startOffset + pos, blk.startOffset + pos + slice.length);
        if (pos + maxChunkChars >= blk.text.length) break;
      }
      bufStart = blk.endOffset;
      bufHeading = blk.heading;
      continue;
    }

    const headingChanged = buf && blk.heading && bufHeading && blk.heading !== bufHeading;
    const candidateLen = buf ? buf.length + 2 + blk.text.length : blk.text.length;
    if (buf && (candidateLen > maxChunkChars || headingChanged)) {
      pushChunk(buf, bufHeading, bufStart, bufEnd);
      const tail = overlapChars > 0 && !headingChanged ? buf.slice(-overlapChars).trimStart() : "";
      buf = tail ? `${tail}\n\n${blk.text}` : blk.text;
      bufStart = tail ? Math.max(bufStart, bufEnd - tail.length) : blk.startOffset;
      bufHeading = blk.heading ?? bufHeading;
      bufEnd = blk.endOffset;
    } else {
      if (!buf) {
        bufStart = blk.startOffset;
        bufHeading = blk.heading;
      }
      buf = buf ? `${buf}\n\n${blk.text}` : blk.text;
      bufEnd = blk.endOffset;
    }
  }
  if (buf && chunks.length < maxChunks) {
    pushChunk(buf, bufHeading, bufStart, bufEnd);
  }
  return chunks;
}

/**
 * Selects the most relevant document chunks for a query using hybrid BM25 +
 * optional cosine embeddings fused with Reciprocal Rank Fusion (RRF),
 * returning chunks in original document order inside a strict char budget.
 */
export function selectRelevantDocumentChunks(
  text: string,
  query: string,
  options: {
    maxChars?: number;
    maxChunkChars?: number;
    overlapChars?: number;
    includeLeadChunk?: boolean;
    queryEmbedding?: readonly number[] | null;
    chunkEmbeddings?: ReadonlyArray<readonly number[] | null> | null;
  } = {},
): {
  text: string;
  selectedChunks: RankedChunk[];
  totalChunks: number;
  truncated: boolean;
} {
  const maxChars = Math.max(400, options.maxChars ?? 6000);
  const clean = text.trim();
  if (!clean) {
    return { text: "", selectedChunks: [], totalChunks: 0, truncated: false };
  }
  if (clean.length <= maxChars) {
    const only: RankedChunk = {
      index: 0,
      startOffset: 0,
      endOffset: clean.length,
      text: clean,
      score: 1,
      lexicalScore: 1,
      semanticScore: 0,
    };
    return { text: clean, selectedChunks: [only], totalChunks: 1, truncated: false };
  }

  const chunks = chunkDocument(clean, {
    maxChunkChars: options.maxChunkChars ?? Math.min(1100, Math.floor(maxChars * 0.4)),
    overlapChars: options.overlapChars ?? 100,
  });
  if (chunks.length === 0) {
    return { text: clean.slice(0, maxChars), selectedChunks: [], totalChunks: 0, truncated: true };
  }

  const lexicalScores = computeBm25Scores(
    query,
    chunks.map((c) => (c.heading ? `${c.heading}\n${c.text}` : c.text)),
  );
  const semanticScores =
    options.queryEmbedding && options.chunkEmbeddings && options.chunkEmbeddings.length === chunks.length
      ? chunks.map((_, i) => cosineSimilarity(options.queryEmbedding, options.chunkEmbeddings![i]))
      : chunks.map(() => 0);

  const lexOrder = chunks
    .map((c, i) => ({ id: String(c.index), score: lexicalScores[i]! }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.id);

  const semOrder = semanticScores.some((s) => s > 0)
    ? chunks
        .map((c, i) => ({ id: String(c.index), score: semanticScores[i]! }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.id)
    : [];

  const fused = reciprocalRankFusion(
    [
      ...(lexOrder.length ? [{ ids: lexOrder, weight: 1.0 }] : []),
      ...(semOrder.length ? [{ ids: semOrder, weight: 1.15 }] : []),
    ],
    60,
  );

  const ranked: RankedChunk[] = chunks.map((c, i) => ({
    ...c,
    score: fused.get(String(c.index)) ?? 0,
    lexicalScore: lexicalScores[i]!,
    semanticScore: semanticScores[i]!,
  }));

  const byScore = [...ranked].sort(
    (a, b) => b.score - a.score || b.lexicalScore - a.lexicalScore || a.index - b.index,
  );

  const chosen: RankedChunk[] = [];
  const chosenIds = new Set<number>();
  let usedChars = 0;

  const tryAdd = (chunk: RankedChunk) => {
    if (chosenIds.has(chunk.index)) return;
    const sepCost = chosen.length > 0 ? 12 : 0;
    if (chosen.length > 0 && usedChars + sepCost + chunk.text.length > maxChars) return;
    if (chosen.length === 0 && chunk.text.length > maxChars) {
      chosen.push({ ...chunk, text: chunk.text.slice(0, maxChars) });
      chosenIds.add(chunk.index);
      usedChars = maxChars;
      return;
    }
    chosen.push(chunk);
    chosenIds.add(chunk.index);
    usedChars += sepCost + chunk.text.length;
  };

  // Pick top query-matched chunks FIRST so deep relevant sections are never starved.
  for (const c of byScore) {
    if (c.score <= 0 && chosen.length > 0) break;
    tryAdd(c);
  }
  // Include lead chunk for document title/context if room remains.
  if (options.includeLeadChunk !== false && ranked[0]) {
    tryAdd(ranked[0]);
  }
  // If nothing matched lexically/semantically, keep earliest chunks in order.
  if (chosen.length === 0) {
    for (const c of ranked) {
      tryAdd(c);
      if (usedChars >= maxChars * 0.9) break;
    }
  }

  chosen.sort((a, b) => a.index - b.index);
  const joined = chosen
    .map((c, i) => (i > 0 && c.index > chosen[i - 1]!.index + 1 ? `\n\n[…]\n\n${c.text}` : c.text))
    .join("\n\n");

  return {
    text: joined,
    selectedChunks: chosen,
    totalChunks: chunks.length,
    truncated: chosen.length < chunks.length,
  };
}

/**
 * Corrective RAG (CRAG) sufficiency grader for web or document evidence.
 * Measures query-term coverage and source diversity to decide whether to
 * accept evidence, refine & retry once, or disclose insufficient evidence.
 */
export function assessEvidenceSufficiency(
  query: string,
  passages: ReadonlyArray<{ url?: string; title?: string; text: string }>,
): EvidenceSufficiencyResult {
  const qTerms = uniqueQueryTerms(query, 16);
  const domains = new Set<string>();
  for (const p of passages) {
    if (!p.url) continue;
    try {
      domains.add(new URL(p.url).hostname.toLowerCase().replace(/^www\./, ""));
    } catch {
      /* ignore invalid url */
    }
  }
  if (passages.length === 0) {
    return {
      status: "insufficient",
      termCoverage: 0,
      coveredTerms: [],
      missingTerms: qTerms,
      independentDomains: 0,
      reason: "No passages retrieved.",
      refinedQueryHint: qTerms.length > 0 ? qTerms.slice(0, 6).join(" ") : null,
    };
  }
  if (qTerms.length === 0) {
    return {
      status: "sufficient",
      termCoverage: 1,
      coveredTerms: [],
      missingTerms: [],
      independentDomains: domains.size,
      reason: "General query with retrieved passages.",
      refinedQueryHint: null,
    };
  }

  const combinedTokens = tokenSet(
    passages.map((p) => `${p.title ?? ""} ${p.text}`).join(" "),
    512,
  );
  const coveredTerms = qTerms.filter((t) => combinedTokens.has(t));
  const missingTerms = qTerms.filter((t) => !combinedTokens.has(t));
  const termCoverage = coveredTerms.length / qTerms.length;

  let status: EvidenceSufficiencyResult["status"] = "sufficient";
  let reason = `Evidence covers ${coveredTerms.length}/${qTerms.length} query terms across ${domains.size || passages.length} source(s).`;
  if (termCoverage < 0.25) {
    status = "insufficient";
    reason = `Low relevance: evidence covers only ${coveredTerms.length}/${qTerms.length} key query terms.`;
  } else if (termCoverage < 0.55) {
    status = "ambiguous";
    reason = `Partial coverage: missing terms (${missingTerms.slice(0, 4).join(", ")}).`;
  }

  const refinedQueryHint =
    status !== "sufficient" && missingTerms.length > 0
      ? [...missingTerms.slice(0, 4), ...coveredTerms.slice(0, 3)].join(" ").trim()
      : null;

  return {
    status,
    termCoverage: Math.round(termCoverage * 1000) / 1000,
    coveredTerms,
    missingTerms,
    independentDomains: domains.size,
    reason,
    refinedQueryHint,
  };
}

/**
 * Ranks available tools (built-in, MCP, and plugins) by BM25 relevance against
 * the user goal so large tool catalogs never starve relevant integrations or
 * built-in tools under the model's tool-count cap.
 */
export function rankToolsByRelevance<
  T extends {
    name: string;
    title: string;
    description: string;
    source: string;
    capabilities?: readonly string[];
  },
>(
  tools: readonly T[],
  query: string,
  options: { limit?: number; preferredCapabilities?: readonly string[] } = {},
): Array<T & { relevanceScore: number }> {
  const limit = Math.max(1, Math.min(32, options.limit ?? 16));
  if (tools.length === 0) return [];
  const prefCaps = new Set(options.preferredCapabilities ?? []);
  const docs = tools.map((t) =>
    [t.name.replace(/[._-]+/g, " "), t.title, t.description, ...(t.capabilities ?? [])].join(" "),
  );
  const bm25 = computeBm25Scores(query, docs);
  const ranked = tools.map((tool, i) => {
    const capHits = (tool.capabilities ?? []).filter((c) => prefCaps.has(c)).length;
    const isExternal = tool.source === "mcp" || tool.source === "plugin";
    const lex = bm25[i]!;
    // Strongly reward lexical & capability match; give a small tiebreak nudge
    // to user-connected external integrations only when scores are otherwise tied.
    const score = lex * 3 + capHits * 1.5 + (isExternal && lex > 0 ? 0.5 : 0) + (isExternal ? 0.1 : 0);
    return { ...tool, relevanceScore: Math.round(score * 1000) / 1000 };
  });
  ranked.sort((a, b) => b.relevanceScore - a.relevanceScore || a.name.localeCompare(b.name));
  return ranked.slice(0, limit);
}
