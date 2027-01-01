import { containsPotentialSecret, retrieveRelevantMemories, type MemoryRecord } from "../lib/memory.ts";
import { boundedSelection, chunks, cosine, rankChunks, validVector, type EmbeddingAdapter } from "../lib/semantic-rag.ts";
import { listUserMemories } from "./memory-store.ts";
import { checkDistributedRateLimit } from "./security.ts";
import { checkAccountWideWorkersAiQuota, estimateWorkersAiNeurons, meterBackgroundWorkersAiCall, resolveWorkersAiBinding, workersAiQuota } from "./workers-ai.ts";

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
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Embedding deadline exceeded")),4500);});
        let result: {data?:unknown};
        try {
          result = await Promise.race([binding.run(model,{text:[...texts]}),timeout]) as {data?:unknown};
        } finally {
          if(timer)clearTimeout(timer);
        }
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
  const all = await listUserMemories(userId);
  const fallback = retrieveRelevantMemories(all,query,options);
  if (!all.length || !query.trim() || containsPotentialSecret(query) || options.signal?.aborted) return fallback;
  try {
    const adapter=await configuredAdapter(userId);
    if (!adapter) return fallback;
    const { database } = await import("./database.ts");
    const db=database();
    const cached=await db.from("memory_embeddings").select("memory_id,source_updated_at").eq("user_id",userId).eq("model_key",adapter.key);
    if (cached.error) return fallback;
    const known = new Map((cached.data??[]).map(r=>[String(r.memory_id),Date.parse(String(r.source_updated_at))]));
    const missing = all.filter(m=>known.get(m.id)!==Date.parse(m.updatedAt) && !containsPotentialSecret(m.content)).slice(0,8);
    const vectors=await adapter.embed([query.slice(0,2000),...missing.map(m=>m.content)],options.signal);
    if (missing.length) {
      const saved=await db.from("memory_embeddings").upsert(missing.map((m,i)=>({memory_id:m.id,user_id:userId,model_key:adapter.key,source_updated_at:m.updatedAt,embedding:JSON.stringify(vectors[i+1])})),{onConflict:"memory_id,model_key"});
      if(saved.error) return fallback;
    }
    const matches=await db.rpc("match_user_memory_embeddings",{p_user_id:userId,p_model_key:adapter.key,p_query:JSON.stringify(vectors[0]),p_limit:20});
    if(matches.error || !Array.isArray(matches.data)) return fallback;
    const scores = new Map<string,number>(matches.data.filter(r=>Number(r.similarity)>=0.45).map(r=>[String(r.memory_id),Number(r.similarity)]));
    const lexical = new Map(fallback.map(m=>[m.id,m.score]));
    const ranked = all.filter(m=>scores.has(m.id)||lexical.has(m.id)).map(m=>({...m,score:(lexical.get(m.id)??0)+20*(scores.get(m.id)??0)})).sort((a,b)=>b.score-a.score);
    const seen=new Set<string>();const selected: Array<MemoryRecord & {score:number}>=[];let used=0;
    for(const m of ranked){const key=m.content.trim().toLowerCase();const cost=m.content.length+28;if(seen.has(key)||used+cost>(options.maxChars??1400))continue;seen.add(key);used+=cost;selected.push(m);if(selected.length>=(options.maxItems??6))break;}
    return selected;
  } catch { return fallback; }
}

/** Semantic document selection is transient, only for attachments already authorized by readFile. */
export async function retrieveDocumentContext(userId:string, query:string, docs:string[], maxChars=10000, signal?:AbortSignal):Promise<string[]> {
  if (!docs.length) return [];
  const perDoc=Math.max(1,Math.floor(maxChars/docs.length));
  const groups=docs.map(d=>{const nl=d.indexOf("\n");return {header:nl>=0?d.slice(0,nl):"",parts:chunks(nl>=0?d.slice(nl+1):d)};});
  const eligible=groups.flatMap((g,i)=>g.parts.map((part,j)=>({i,j,part}))).filter(x=>!containsPotentialSecret(x.part));
  const candidates=eligible.sort((a,b)=>a.i-b.i||a.j-b.j).slice(0,24);
  const similarities=groups.map(g=>g.parts.map(()=>0));
  if(candidates.length && docs.some(d=>d.length>perDoc) && !containsPotentialSecret(query)){
    try{
      const adapter=await configuredAdapter(userId);
      if(adapter){
        const vectors=await adapter.embed([query.slice(0,2000),...candidates.map(c=>c.part)],signal);
        candidates.forEach((c,k)=>{similarities[c.i]![c.j]=cosine(vectors[0]!,vectors[k+1]!);});
      }
    }catch{/* optional retrieval must not interrupt chat */}
  }
  return docs.map((doc,i)=>{
    if(doc.length<=perDoc)return doc;
    const g=groups[i]!;
    const header=g.header.slice(0,Math.min(400,perDoc));
    const body=boundedSelection(g.parts,rankChunks(query,g.parts,similarities[i]),Math.max(0,perDoc-header.length-1));
    return (header+"\n"+body).slice(0,perDoc);
  });
}
