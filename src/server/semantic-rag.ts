import { containsPotentialSecret, retrieveRelevantMemories, type MemoryRecord } from "../lib/memory.ts";
import { boundedSelection, chunks, cosine, validVector, type EmbeddingAdapter } from "../lib/semantic-rag.ts";
import { adaptiveChunkOrder, fuseRanks, planRetrieval, dependentHop } from "../lib/adaptive-rag.ts";
import { listUserMemories } from "./memory-store.ts";
import { isMissingRelationError, isSupabaseConfigured } from "./persistence.ts";
import { checkDistributedRateLimit } from "./security.ts";
import { sha256Hex } from "./ssrf.ts";
import { checkAccountWideWorkersAiQuota, estimateWorkersAiNeurons, meterBackgroundWorkersAiCall, resolveWorkersAiBinding, workersAiQuota } from "./workers-ai.ts";

/**
 * Indexes long authorized artifact/attachment text into `public.rag_chunks`
 * for PostgreSQL FTS hybrid retrieval. Best-effort when migration is pending.
 * Skips any chunk containing potential secrets.
 */
export async function indexArtifactRagChunks(
  userId: string,
  sourceKind: "attachment" | "artifact",
  sourceId: string,
  text: string,
  options: { heading?: string } = {},
): Promise<{ indexed: number; skippedSecret: number }> {
  if (!isSupabaseConfigured() || text.length < 240) {
    return { indexed: 0, skippedSecret: 0 };
  }
  const parts = chunks(text, 1800, 160).slice(0, 24);
  if (!parts.length) return { indexed: 0, skippedSecret: 0 };
  const rows: Array<Record<string, unknown>> = [];
  let skippedSecret = 0;
  for (let i = 0; i < parts.length; i++) {
    const content = parts[i]!.trim();
    if (!content) continue;
    if (containsPotentialSecret(content)) {
      skippedSecret += 1;
      continue;
    }
    const sha = await sha256Hex(content);
    rows.push({
      user_id: userId,
      source_kind: sourceKind,
      source_id: sourceId.slice(0, 128),
      chunk_index: i,
      heading: options.heading ? options.heading.slice(0, 200) : null,
      content: content.slice(0, 8000),
      content_sha256: sha,
      metadata_json: { indexedBy: "adaptive-rag" },
    });
  }
  if (!rows.length) return { indexed: 0, skippedSecret };
  try {
    const { database } = await import("./database.ts");
    const db = database();
    const { error } = await db
      .from("rag_chunks")
      .upsert(rows, { onConflict: "user_id,source_kind,source_id,chunk_index" });
    if (error) {
      if (isMissingRelationError(error)) return { indexed: 0, skippedSecret };
      return { indexed: 0, skippedSecret };
    }
    return { indexed: rows.length, skippedSecret };
  } catch {
    return { indexed: 0, skippedSecret };
  }
}

// Deployment configuration chooses the embedding model. Generation routing is unchanged.
async function configuredAdapter(userId: string): Promise<EmbeddingAdapter | null> {
  const model = process.env.ORIVELO_RAG_EMBEDDING_MODEL?.trim();
  const dimensions = Number(process.env.ORIVELO_RAG_EMBEDDING_DIMENSIONS);
  if (!model || !Number.isInteger(dimensions) || dimensions < 64 || dimensions > 2048) return null;
  const binding = await resolveWorkersAiBinding();
  if (!binding) return null;
  return {
    key: model + ":" + dimensions, dimensions,
    async embed(texts, signal) {
      if (signal?.aborted || texts.length < 1 || texts.length > 25 || texts.some(t=>containsPotentialSecret(t))) throw new Error("Embedding unavailable");
      const inputTokens = texts.reduce((n,t)=>n+new TextEncoder().encode(t).length,0);
      if (inputTokens > 60000) throw new Error("Embedding budget exceeded");
      const neurons = estimateWorkersAiNeurons(inputTokens,0);
      const quota = await checkAccountWideWorkersAiQuota(Date.now(),true);
      if (!quota.verified || quota.remainingNeurons < neurons+100 || quota.requestCount>=quota.maxDailyRequests) throw new Error("Free embedding quota unavailable");
      // Account-wide bounded extra calls, plus existing verified free quota and isolate guard.
      const rl = await checkDistributedRateLimit("semantic-rag-account","global",30,86400,{failClosed:true});
      if (!rl.ok) throw new Error("Embedding limit reached");
      const reservation = workersAiQuota.reserve(neurons,{freeOnly:true,maxDailyNeurons:quota.maxDailyNeurons});
      if (!reservation.ok) throw new Error("Embedding quota unavailable");
      let status: "done" | "failed" = "failed";
      try {
        if (signal?.aborted) throw new Error("Cancelled");
        const result = await binding.run(model,{text:[...texts]}) as {data?:unknown};
        if (!Array.isArray(result.data) || result.data.length!==texts.length || !result.data.every(v=>validVector(v,dimensions))) throw new Error("Invalid embedding response");
        status="done";
        return result.data as number[][];
      } finally {
        // Conservative byte-derived estimate is charged even on a failed/uncertain provider call.
        await meterBackgroundWorkersAiCall({userId,inputTokens,outputTokens:0,modelId:model,status});
      }
    },
  };
}

export async function retrieveSemanticMemory(userId:string, query:string, options:{maxItems?:number;maxChars?:number;signal?:AbortSignal} = {}) {
  const plan=planRetrieval(query);
  if(plan.mode==="direct") return [];
  const all = await listUserMemories(userId);
  const originalFallback = retrieveRelevantMemories(all,query,options);
  const lexicalLists=plan.queries.map(q=>retrieveRelevantMemories(all,q,{...options,maxItems:20,maxChars:8000}));
  const byId=new Map(all.map((m,i)=>[m.id,i]));
  const lexicalRanks=lexicalLists.map(list=>list.map(m=>byId.get(m.id)!).filter(i=>i!==undefined));
  const select=(order:readonly number[], scores:ReadonlyMap<number,number>)=>{
    const seen=new Set<string>();const selected: Array<MemoryRecord & {score:number}>=[];let used=0;
    for(const i of order){const m=all[i];if(!m||containsPotentialSecret(m.content))continue;const key=m.content.trim().toLowerCase();const cost=m.content.length+28;if(seen.has(key)||used+cost>(options.maxChars??1400))continue;seen.add(key);used+=cost;selected.push({...m,score:scores.get(i)??0});if(selected.length>=(options.maxItems??6))break;}
    return selected;
  };
  const lexicalFusion=fuseRanks(lexicalRanks);
  const fallback=plan.queries.length>1?select([...lexicalFusion.keys()],lexicalFusion):originalFallback.filter(m=>!containsPotentialSecret(m.content));
  if (!all.length || !query.trim() || containsPotentialSecret(query) || options.signal?.aborted) return fallback;

  // Query PostgreSQL FTS RPC (`hybrid_search_memories_fts`) when available (graceful fallback if migration pending).
  const ftsRanks: number[][] = [];
  if (isSupabaseConfigured()) {
    try {
      const { database } = await import("./database.ts");
      const db = database();
      const ftsRes = await Promise.all(
        plan.queries.slice(0, 2).map((q) =>
          db.rpc("hybrid_search_memories_fts", {
            p_user_id: userId,
            p_query: q.slice(0, 400),
            p_limit: 20,
          }),
        ),
      );
      for (const r of ftsRes) {
        if (!r.error && Array.isArray(r.data)) {
          const idxs = r.data
            .map((row) => byId.get(String((row as Record<string, unknown>).id)))
            .filter((i): i is number => i !== undefined);
          if (idxs.length) ftsRanks.push(idxs);
        }
      }
    } catch {
      /* fallback cleanly to local lexical / pgvector retrieval */
    }
  }
  const combinedLexicalRanks = ftsRanks.length ? [...lexicalRanks, ...ftsRanks] : lexicalRanks;
  const combinedLexicalWeights = [
    ...lexicalRanks.map((_, i) => (i === 0 ? 1.2 : 1)),
    ...ftsRanks.map((_, i) => (i === 0 ? 1.4 : 1.1)),
  ];
  const ftsFused = ftsRanks.length
    ? fuseRanks(combinedLexicalRanks, combinedLexicalWeights)
    : null;
  const ftsEnhancedFallback = ftsFused
    ? select([...ftsFused.keys()], ftsFused)
    : fallback;

  try {
    const adapter=await configuredAdapter(userId);
    if (!adapter) return ftsEnhancedFallback;
    const { database } = await import("./database.ts");
    const db=database();
    const cached=await db.from("memory_embeddings").select("memory_id,source_updated_at").eq("user_id",userId).eq("model_key",adapter.key);
    if (cached.error) return ftsEnhancedFallback;
    const known = new Map((cached.data??[]).map(r=>[String(r.memory_id),Date.parse(String(r.source_updated_at))]));
    const missing = all.filter(m=>known.get(m.id)!==Date.parse(m.updatedAt) && !containsPotentialSecret(m.content)).slice(0,8);
    const vectors=await adapter.embed([...plan.queries,...missing.map(m=>m.content)],options.signal);
    if (missing.length) {
      const saved=await db.from("memory_embeddings").upsert(missing.map((m,i)=>({memory_id:m.id,user_id:userId,model_key:adapter.key,source_updated_at:m.updatedAt,embedding:JSON.stringify(vectors[i+plan.queries.length])})),{onConflict:"memory_id,model_key"});
      if(saved.error) return ftsEnhancedFallback;
    }
    const matches=await Promise.all(plan.queries.map((_,i)=>db.rpc("match_user_memory_embeddings",{p_user_id:userId,p_model_key:adapter.key,p_query:JSON.stringify(vectors[i]),p_limit:20})));
    const vectorRanks=matches.map(m=>m.error||!Array.isArray(m.data)?[]:m.data.filter(r=>Number(r.similarity)>=0.45).map(r=>byId.get(String(r.memory_id))).filter((i):i is number=>i!==undefined));
    if(matches.every(m=>m.error))return ftsEnhancedFallback;
    const fused=fuseRanks([...combinedLexicalRanks,...vectorRanks],[...combinedLexicalWeights,...vectorRanks.map((_,i)=>i===0?2:1.5)]);
    const order=[...fused.keys()];
    const seed=order[0];
    // Bounded second hop stays within the already loaded owner memories.
    const hops=plan.mode==="multi-hop"&&seed!==undefined&&vectorRanks.some(r=>r.includes(seed))?dependentHop(query,all.map(m=>m.content),seed,new Set(order.slice(0,4))):[];
    return select([...new Set([...order.slice(0,2),...hops,...order])],fused);
  } catch { return ftsEnhancedFallback; }
}

/** Semantic + hybrid FTS document selection, strictly scoped to authorized sourceIds. */
export async function retrieveDocumentContext(
  userId: string,
  query: string,
  docs: string[],
  maxChars = 10000,
  signal?: AbortSignal,
  options?: { sourceIds?: readonly string[] },
): Promise<string[]> {
  if (!docs.length) return [];
  const plan=planRetrieval(query,true);
  const perDoc=Math.max(1,Math.floor(maxChars/docs.length));
  const groups=docs.map(d=>{const nl=d.indexOf("\n");return {header:nl>=0?d.slice(0,nl):"",parts:chunks(nl>=0?d.slice(nl+1):d)};});
  const eligible=groups.flatMap((g,i)=>g.parts.map((part,j)=>({i,j,part}))).filter(x=>!containsPotentialSecret(x.part));
  const candidates:typeof eligible=[];
  let bytes=plan.queries.reduce((n,q)=>n+new TextEncoder().encode(q).length,0);
  for(const c of eligible.sort((a,b)=>a.j-b.j||a.i-b.i)){
    const size=new TextEncoder().encode(c.part).length;
    if(candidates.length>=25-plan.queries.length)break;
    if(bytes+size>60000)continue;
    bytes+=size;candidates.push(c);
  }
  const similarities=groups.map(g=>plan.queries.map(()=>g.parts.map(()=>-1)));
  if(plan.queries.length && candidates.length && docs.some(d=>d.length>perDoc) && !containsPotentialSecret(query)){
    try{
      const adapter=await configuredAdapter(userId);
      if(adapter){
        const vectors=await adapter.embed([...plan.queries,...candidates.map(c=>c.part)],signal);
        candidates.forEach((c,k)=>{plan.queries.forEach((_,q)=>{similarities[c.i]![q]![c.j]=cosine(vectors[q]!,vectors[k+plan.queries.length]!);});});
      }
    }catch{/* optional retrieval must not interrupt chat */}
  }
  // Optional PostgreSQL FTS chunk boost for long authorized artifacts (safe if migration pending).
  const ftsBoostByDoc = new Map<number, number[]>();
  if (
    isSupabaseConfigured() &&
    options?.sourceIds?.length &&
    plan.queries.length &&
    docs.some((d) => d.length > perDoc) &&
    !containsPotentialSecret(query)
  ) {
    try {
      const { database } = await import("./database.ts");
      const db = database();
      await Promise.all(
        docs.map(async (doc, i) => {
          const sourceId = options.sourceIds?.[i];
          if (!sourceId || doc.length <= perDoc) return;
          const { data, error } = await db.rpc("hybrid_search_rag_chunks_fts", {
            p_user_id: userId,
            p_query: plan.queries[0]!.slice(0, 400),
            p_source_kind: "artifact",
            p_source_id: sourceId,
            p_limit: 12,
          });
          if (!error && Array.isArray(data) && data.length > 0) {
            const maxIdx = groups[i]!.parts.length - 1;
            const idxs = data
              .map((row) => Number((row as Record<string, unknown>).chunk_index))
              .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx <= maxIdx);
            if (idxs.length) ftsBoostByDoc.set(i, idxs);
          }
        }),
      );
    } catch {
      /* graceful fallback when migration is pending */
    }
  }
  return docs.map((doc,i)=>{
    if(doc.length<=perDoc)return doc;
    const g=groups[i]!;
    const header=g.header.slice(0,Math.min(400,perDoc));
    const baseOrder = adaptiveChunkOrder(plan,g.parts,similarities[i]);
    const ftsOrder = ftsBoostByDoc.get(i);
    const mergedOrder = ftsOrder?.length
      ? [...fuseRanks([baseOrder, ftsOrder], [1, 1.3]).keys()]
      : baseOrder;
    const body=boundedSelection(g.parts,mergedOrder,Math.max(0,perDoc-header.length-1));
    return (header+"\n"+body).slice(0,perDoc);
  });
}

