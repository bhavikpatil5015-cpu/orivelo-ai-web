import {PGlite} from "@electric-sql/pglite";
import test from "node:test";
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {createPiEditorTools} from "../../src/server/pi-editor-tools.ts";

const a="10000000-0000-4000-8000-000000000001", b="10000000-0000-4000-8000-000000000002";
const p="20000000-0000-4000-8000-000000000001", q="20000000-0000-4000-8000-000000000002";
const migration=name=>readFile(new URL("../../supabase/migrations/"+name,import.meta.url),"utf8");
test("real editor schema and adapter: RLS, atomic save replay, revision conflicts and secrets", {timeout:60000},async()=>{
 const db=new PGlite();
 try {
 await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role; CREATE SCHEMA auth;
 CREATE TABLE auth.users(id uuid PRIMARY KEY);
 CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
 GRANT USAGE ON SCHEMA auth TO authenticated; INSERT INTO auth.users VALUES ('${a}'),('${b}');`);
 await db.exec(await migration("20261229140000_editor_foundation.sql"));
 await db.exec(await migration("20261231001000_pi_editor_receipts.sql"));
 await db.exec(`INSERT INTO public.editor_projects(id,user_id,name) VALUES ('${p}','${a}','A'),('${q}','${b}','B'); SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub','${a}',false);`);
 const client={
  from(table){assert.equal(table,"editor_files");const filters=[];const obj={select(){return obj},eq(k,v){assert.ok(["user_id","project_id","path","kind"].includes(k));filters.push([k,v]);return obj},async maybeSingle(){const r=await db.query("SELECT path,content,revision FROM editor_files WHERE "+filters.map(([k],i)=>k+"=$"+(i+1)).join(" AND "),filters.map(([,v])=>v));return {data:r.rows[0],error:null}}};return obj;},
  async rpc(name,args){assert.equal(name,"editor_save_file_once");try{const r=await db.query("SELECT public.editor_save_file_once($1,$2,$3,$4,$5,$6,$7) AS result",Object.values(args));return {data:r.rows[0].result,error:null}}catch(error){return {data:null,error}}}
 };
 const tools=createPiEditorTools(client,{userId:a,projectId:p,runId:"integration-1"});
 const create={path:"math.js",content:"export const sum=(a,b)=>a-b",revision:0,operationId:"create"};
 const first=await tools.edit(create);assert.equal(first.file_revision,1);
 const replay=await tools.edit(create);assert.equal(replay.replayed,true);assert.equal(replay.file_revision,1);
 await assert.rejects(tools.edit({...create,content:"different"}),/save rejected/);
 await assert.rejects(tools.edit({...create,operationId:"another"}),/save rejected/);
 const fix=await tools.edit({...create,content:"export const sum=(a,b)=>a+b",revision:1,operationId:"fix"});
 assert.equal(fix.file_revision,2);
 const read=await tools.read("math.js");assert.equal(read.revision,2);
 const mod=await import("data:text/javascript,"+encodeURIComponent(read.content));
 assert.equal(mod.sum(2,3),5);assert.equal(mod.sum(-1,1),0);assert.equal(mod.sum(0,7),7);
 await assert.rejects(tools.edit({...create,revision:1,operationId:"stale"}),/save rejected/);
 await assert.rejects(tools.read(".env"),/sensitive/);await assert.rejects(tools.edit({...create,path:"../escape"}),/unsafe/);
 const other=createPiEditorTools(client,{userId:a,projectId:q,runId:"other"});
 await assert.rejects(other.edit(create),/save rejected/);await assert.rejects(other.read("math.js"),/unavailable/);
 await assert.rejects(db.exec("INSERT INTO public.editor_operation_receipts(user_id,project_id,run_id,operation_id,input_sha256,result) VALUES ('"+a+"','"+p+"','fake','fake',repeat('a',64),'{}')"),/permission denied/);
 await assert.rejects(db.exec("INSERT INTO public.editor_trusted_execution(user_id,project_id,kind,status,step_index,completed_step_ids,has_mutations,checkpoint_sha256,checkpoint_json) VALUES ('"+a+"','"+p+"','regression_run','completed',1,'{}',false,'fake', '{}')"),/permission denied/);
 assert.deepEqual((await db.query("SELECT id FROM public.editor_trusted_execution")).rows,[]);
 await db.exec("RESET ROLE");
 assert.equal((await db.query("SELECT count(*)::int AS count FROM public.editor_operation_receipts")).rows[0].count,2);
 assert.equal((await db.query("SELECT count(*)::int AS count FROM public.editor_file_revisions")).rows[0].count,1);
 assert.equal((await db.query("SELECT count(*)::int AS count FROM public.editor_files WHERE project_id=$1",[q])).rows[0].count,0);
 }finally{await db.close()}
});
