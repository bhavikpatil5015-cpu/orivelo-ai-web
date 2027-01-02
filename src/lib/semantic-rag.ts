/** Provider-independent retrieval primitives. No network or provider dependencies. */
export type Vector = readonly number[];
export interface EmbeddingAdapter {
  key: string;
  dimensions: number;
  embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]>;
}
export function validVector(value: unknown, dimensions: number): value is number[] {
  return Array.isArray(value) && value.length === dimensions && value.every(v => typeof v === "number" && Number.isFinite(v)) && value.some(v => v !== 0);
}
export function cosine(a: Vector, b: Vector): number {
  if (a.length !== b.length || !a.length) return -1;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!;
    dot += x*y; aa += x*x; bb += y*y;
  }
  return aa && bb ? dot / Math.sqrt(aa*bb) : -1;
}
export function chunks(text: string, size = 1800, overlap = 160): string[] {
  const out: string[] = [];
  const safeSize = Math.max(256, Math.min(4000, size));
  const step = safeSize - Math.max(0, Math.min(overlap, safeSize - 1));
  // Preserve source order and cap work to the parser's existing bounds.
  for (let i=0; i<text.length && out.length<24; i+=step) {
    out.push(text.slice(i,i+safeSize));
    if (i+safeSize>=text.length) break;
  }
  return out;
}
const MATCH_TOKEN_RE = /[\p{L}\p{M}\p{N}]{2,}/gu;

export function tokenizeForMatch(text: string): string[] {
  return text.toLowerCase().match(MATCH_TOKEN_RE) ?? [];
}

export function lexicalScoreFromTokens(queryTokens: readonly string[], docTokenSet: ReadonlySet<string>): number {
  if (!queryTokens.length) return 0;
  let hits = 0;
  for (let i = 0; i < queryTokens.length; i++) {
    if (docTokenSet.has(queryTokens[i]!)) hits += 1;
  }
  return hits / queryTokens.length;
}

export function lexicalScore(query: string, text: string): number {
  const tokens = [...new Set(tokenizeForMatch(query))].slice(0, 64);
  if (!tokens.length) return 0;
  const value = new Set(tokenizeForMatch(text));
  return lexicalScoreFromTokens(tokens, value);
}
export function rankChunks(query: string, parts: readonly string[], similarities?: readonly number[]): number[] {
  return parts.map((part,i)=>({i,score: lexicalScore(query,part) + (Number.isFinite(similarities?.[i]) ? 2*Math.max(0,similarities![i]!) : 0)}))
    .sort((a,b)=>b.score-a.score||a.i-b.i).map(x=>x.i);
}
export function boundedSelection(parts: readonly string[], order: readonly number[], maxChars: number): string {
  const chosen: {i:number;text:string}[] = [];
  let remaining = Math.max(0,maxChars);
  for (const i of order) {
    const text=parts[i];
    if (!text || remaining<=0) continue;
    const cost = chosen.length ? 2 : 0;
    if (remaining<=cost) break;
    chosen.push({i,text:text.slice(0,remaining-cost)});
    remaining-=Math.min(text.length,remaining-cost)+cost;
  }
  return chosen.sort((a,b)=>a.i-b.i).map(x=>x.text).join("\n\n");
}
