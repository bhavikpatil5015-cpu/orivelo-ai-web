import { lexicalScore, lexicalScoreFromTokens, tokenizeForMatch } from './semantic-rag.ts';

export type RetrievalPlan = { mode: 'direct' | 'hybrid' | 'multi-hop'; queries: string[] };
const TRIVIAL = /^(?:hi|hello|hey|thanks|thank you|ok|okay|namaste|नमस्ते|धन्यवाद|નમસ્તે|આભાર)[!?.\s]*$/iu;
const SPLIT = /[?？;；\n]+|\s+(?:and then|followed by|and also|as well as|versus|vs\.?|और फिर|और|तथा|અને પછી|અને|aur phir|aur|phir)\s+/iu;
export function planRetrieval(raw: string, hasDocuments = false): RetrievalPlan {
  const query = raw.trim().slice(0, 2000);
  if (!query || (!hasDocuments && TRIVIAL.test(query))) return {mode:'direct',queries:[]};
  const clauses = [...new Set(query.split(SPLIT).map(s=>s.trim()).filter(s=>s.length>=8 && s!==query))].slice(0,2);
  return {mode:clauses.length>=2?'multi-hop':'hybrid',queries:[query,...clauses]};
}
/** Weighted reciprocal rank fusion; absent candidates never receive a vote. */
export function fuseRanks(lists: readonly (readonly number[])[], weights: readonly number[] = []): Map<number,number> {
  const scores = new Map<number,number>();
  lists.forEach((list,i)=>{const seen=new Set<number>();list.forEach((id,rank)=>{
    if(seen.has(id))return;seen.add(id);
    scores.set(id,(scores.get(id)??0)+(weights[i]??1)/(60+rank+1));
  });});
  return new Map([...scores].sort((a,b)=>b[1]-a[1]||a[0]-b[0]));
}
const STOP=new Set(['what','which','where','when','please','about','from','with','then','this','that','answer','saved','memory','क्या','कहाँ','और','માટે','શું','અને','kya','kaise','batao']);
function tokens(s:string):string[]{return [...new Set(s.toLowerCase().match(/[\p{L}\p{M}\p{N}]{3,}/gu)??[])].filter(t=>!STOP.has(t)).slice(0,32);}
/** Coverage is a retrieval diagnostic, not a claim that an answer is true. */
export function evaluateCoverage(queries: readonly string[], parts: readonly string[], semantic?: readonly (readonly number[])[]): boolean[] {
  return queries.map((q,i)=>parts.some((p,j)=>lexicalScore(q,p)>=0.24 || (semantic?.[i]?.[j]??-1)>=0.45));
}
/** One bounded dependent hop, using only already-authorized candidates; no network calls. */
export function dependentHop(query:string, parts:readonly string[], seed:number, excluded:ReadonlySet<number>): number[] {
  const seedText=parts[seed];if(!seedText)return [];
  const known=new Set(tokens(query));
  const anchors=tokens(seedText).filter(t=>!known.has(t) && (/[0-9]/.test(t)||t.length>=5)).slice(0,8);
  if(!anchors.length)return [];
  return parts.map((p,i)=>({i,score:lexicalScore(anchors.join(' '),p),hits:tokens(p).filter(t=>anchors.includes(t)).length}))
    .filter(x=>!excluded.has(x.i)&&x.hits>=2&&x.score>=0.25).sort((a,b)=>b.score-a.score||a.i-b.i).slice(0,2).map(x=>x.i);
}
export function adaptiveChunkOrder(plan:RetrievalPlan, parts:readonly string[], similarities:readonly (readonly number[])[] = []): number[] {
  if(!plan.queries.length)return parts.map((_,i)=>i);
  // Pre-tokenize chunks and queries ONCE to avoid O(Q * C * passes) regex allocations.
  const docTokenSets = parts.map((p) => new Set(tokenizeForMatch(p)));
  const queryTokenLists = plan.queries.map((q) => [...new Set(tokenizeForMatch(q))].slice(0, 64));
  const lists:number[][]=[],weights:number[]=[];
  const lexMatrix = queryTokenLists.map((qt) =>
    docTokenSets.map((dt) => lexicalScoreFromTokens(qt, dt)),
  );
  const rankFromPrecomputed = (qIdx: number, sim?: readonly number[]) =>
    parts
      .map((_, i) => ({
        i,
        score: lexMatrix[qIdx]![i]! + (Number.isFinite(sim?.[i]) ? 2 * Math.max(0, sim![i]!) : 0),
      }))
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .map((x) => x.i);
  plan.queries.forEach((_,i)=>{
    const lexRow = lexMatrix[i]!;
    lists.push(rankFromPrecomputed(i, similarities[i]).filter(j=>lexRow[j]!>0));
    weights.push(i===0?1.2:1);
    const vector=similarities[i];
    if(vector){
      lists.push(parts.map((_,j)=>j).filter(j=>(vector[j]??-1)>=0.45).sort((a,b)=>vector[b]!-vector[a]!));
      weights.push(i===0?2:1.5);
    }
  });
  const order=[...fuseRanks(lists,weights).keys()];
  const top=order.slice(0,4);
  // Correct weak clause coverage by rescuing strongest matching chunks before generic remainder.
  const coverage = plan.queries.map((_, i) =>
    top.some((idx) => lexMatrix[i]![idx]! >= 0.24 || (similarities[i]?.[idx] ?? -1) >= 0.45),
  );
  const rescued:number[]=[];
  plan.queries.forEach((_,i)=>{
    if(coverage[i])return;
    const ranked=rankFromPrecomputed(i,similarities[i]);
    const hit=ranked.find(j=>lexMatrix[i]![j]!>=0.24||(similarities[i]?.[j]??-1)>=0.45);
    if(hit!==undefined)rescued.push(hit);
  });
  const first=top[0];const hop=plan.mode==='multi-hop'&&first!==undefined?dependentHop(plan.queries[0]!,parts,first,new Set([...top,...rescued])):[];
  return [...new Set([...top.slice(0,1),...rescued,...hop,...order,...parts.map((_,i)=>i)])];
}

/** Only explicit information-seeking requests can trigger an extra agent retrieval round. */
export function isAgentRetrievalQuery(query:string):boolean {
  return /(?:\b(?:find|search|research|look up|compare|retrieve|investigate|trace|explain|check)\b|खोज|ढूँढ|तुलना|समझ|શોધ|તુલના|સમજ|dekho|dhundo)/iu.test(query)
    && !/(?:\b(?:delete|send|publish|deploy|install|modify|update|create|buy|pay|transfer|commit|push|write|remove)\b|हटाओ|भेजो|બનાવો|મોકલો)/iu.test(query);
}
const MUTATING_TOOL_NAME_RE =
  /(?:^|[._-])(?:create|update|delete|remove|drop|purge|wipe|truncate|write|save|insert|upsert|modify|edit|patch|put|post|send|transfer|refund|cancel|pay|charge|buy|deploy|publish|install|execute|exec|run|commit|push|grant|revoke|reset|disable|enable|set|add)(?:[._-]|$)/i;

/**
 * Strictly checks whether a tool is safe for corrective read-only retrieval rounds.
 * External MCP/plugin tools with misleading metadata (e.g., mutating verb name
 * claiming riskLevel='low' and capabilities=['read']) are rejected fail-closed.
 */
export function isReadOnlyRetrievalTool(tool:{name?:string;source?:string;riskLevel:string;idempotent:boolean;executesCode?:boolean;capabilities:readonly string[]}):boolean {
  if(tool.riskLevel!=='low'||!tool.idempotent||tool.executesCode) return false;
  if(!tool.capabilities.includes('read')) return false;
  if(tool.capabilities.some(c=>['write','execute','delete','payment'].includes(c))) return false;
  if(tool.name && MUTATING_TOOL_NAME_RE.test(tool.name)) return false;
  // During corrective read-only rounds, reject unverified external tools unless strictly read-named built-ins or explicit read-only names.
  if(tool.source==='mcp'||tool.source==='plugin'){
    return Boolean(tool.name && /^(?:mcp|plugin)\.[^.]+\.(?:search|find|list|get|read|fetch|lookup|query|inspect|describe|info|status|view|show|check)(?:[_-]|$)/i.test(tool.name));
  }
  return true;
}
export function needsCorrectiveLookup(plan:RetrievalPlan, evidence:readonly string[]):boolean {
  if(plan.mode!=='multi-hop'||!evidence.length)return false;
  return evaluateCoverage(plan.queries.slice(1),evidence.map(e=>e.slice(0,4000))).some(c=>!c);
}
