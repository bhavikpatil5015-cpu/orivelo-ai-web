import test from "node:test";
import assert from "node:assert/strict";
import { validVector, cosine, chunks, rankChunks, boundedSelection } from "../src/lib/semantic-rag.ts";
test("vector adapter validates dimensions and rejects invalid vectors",()=>{assert.equal(validVector([1,0],2),true);assert.equal(validVector([0,0],2),false);assert.equal(validVector([NaN,1],2),false);assert.equal(validVector([1],2),false)});
test("semantic signal retrieves paraphrase without matching words",()=>{const q=[1,0];const scores=[cosine(q,[0,1]),cosine(q,[0.99,0.01])];assert.equal(rankChunks("automobile",["banana","vehicle"],scores)[0],1)});
test("lexical fallback selects facts beyond leading page",()=>{const parts=["intro".repeat(400),"relevant authentication verification"];assert.equal(rankChunks("authentication",parts)[0],1)});
test("context selection is bounded and preserves source order",()=>{const parts=["a".repeat(50),"b".repeat(50),"c".repeat(50)];const result=boundedSelection(parts,[2,0,1],100);assert.ok(result.length<=100);assert.ok(result.startsWith("a"));assert.equal(chunks("x".repeat(32000)).length,20)});

test("pgvector migration enforces tenant, revision and deletion boundaries",async()=>{
  const {PGlite}=await import("@electric-sql/pglite");
  const {vector}=await import("@electric-sql/pglite-pgvector");
  const {readFileSync}=await import("node:fs");
  const db=new PGlite({extensions:{vector}});
  const a="00000000-0000-4000-8000-000000000001",b="00000000-0000-4000-8000-000000000002";
  const ma="00000000-0000-4000-8000-000000000003",mb="00000000-0000-4000-8000-000000000004";
  try{
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create schema extensions;grant usage on schema extensions to service_role;create schema auth;create table auth.users(id uuid primary key);create table public.user_memories(id uuid primary key,user_id uuid references auth.users(id),updated_at timestamptz not null);`);
    await db.exec(readFileSync("supabase/migrations/20270101090432_semantic_memory_embeddings.sql","utf8"));
    await db.query("insert into auth.users values ($1),($2)",[a,b]);
    await db.query("insert into public.user_memories values ($1,$2,now()),($3,$4,now())",[ma,a,mb,b]);
    await db.exec("insert into public.memory_embeddings select id,user_id,'fixture',updated_at,'[1,0]'::extensions.vector from public.user_memories");
    const result=await db.query("select memory_id from public.match_user_memory_embeddings($1,'fixture','[1,0]'::extensions.vector,12)",[a]);
    assert.deepEqual(result.rows.map(r=>r.memory_id),[ma]);
    const access=await db.query("select has_table_privilege('authenticated','public.memory_embeddings','select') as read, has_function_privilege('authenticated','public.match_user_memory_embeddings(uuid,text,extensions.vector,integer)','execute') as rpc");
    assert.deepEqual(access.rows,[{read:false,rpc:false}]);
    await db.query("update public.user_memories set updated_at=updated_at+interval '1 second' where id=$1",[ma]);
    assert.equal((await db.query("select * from public.match_user_memory_embeddings($1,'fixture','[1,0]'::extensions.vector,12)",[a])).rows.length,0);
    await db.query("delete from public.user_memories where id=$1",[ma]);
    assert.equal((await db.query("select * from public.memory_embeddings where memory_id=$1",[ma])).rows.length,0);
  }finally{await db.close();}
});
