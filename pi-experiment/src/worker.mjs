// Offline fixture only. No production credentials, routes, AI binding, or database.
import { DEFAULT_WORKERS_AI_MODEL } from "../../src/lib/models.ts";
import { validateEditorPath } from "../../src/lib/editor/paths.ts";
import { DurableObject } from "cloudflare:workers";
import { PiHarness } from "agents/harness/pi";
import { Lifecycle } from "agents/lifecycle";
import { createAI } from "agents/models/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import {registerEditorTools} from "./editor-registry.mjs";

const path = "math.js";
const initial = "export const sum = (a,b) => a-b;";
const repaired = "export const sum = (a,b) => a+b;";
const output = x => ({output:[{type:"text",text:JSON.stringify(x)}]});
const textOf = x => typeof x === "string" ? x : (x ?? []).map(p=>p.text ?? "").join("");
function testFixture(content) {
  // Exact allowlisted synthetic implementations. Never eval arbitrary files.
  const operation = content === initial ? (a,b)=>a-b : content === repaired ? (a,b)=>a+b : null;
  if (!operation) return {ok:false,source:"unsupported",passed:0,failed:0};
  const cases = [[2,3,5],[-1,1,0],[0,7,7]];
  const passed = cases.filter(([a,b,expected])=>operation(a,b)===expected).length;
  return {ok:passed===cases.length,source:"synthetic-fixture",passed,failed:cases.length-passed};
}
export class BenchmarkAgent extends DurableObject {
  registry = createRegistry();
  faux = fauxProvider({tokensPerSecond:1000,tokenSize:{min:8,max:12}});
  harness = new PiHarness({
    harness:({storage,context,instrument})=>{
      const models=createModels();
      models.setProvider(this.faux.provider);
      return Harness.open(storage,instrument({models,registry:this.registry,settings:{retry:{enabled:true,maxRetries:2,baseDelayMs:100}}}),context);
    },
    defaults:{model:this.faux.getModel(),maxTurns:6}
  });
  lifecycle = Lifecycle.install(this).use(this.harness);
  constructor(ctx,env) {
    super(ctx,env);
    this.sql=ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS fixture_files (path TEXT PRIMARY KEY, content TEXT NOT NULL, revision INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS fixture_receipts (id TEXT PRIMARY KEY, input TEXT NOT NULL, result TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO fixture_files VALUES (?, ?, 1)",path,initial);
    // Exercise the same scoped editor adapter as the real-schema PGlite test.
    // This local workerd fixture emulates only the two required Supabase calls.
    const fixture=this;
    const client={
      from(table){
        if(table!=="editor_files")throw Error("unsupported table");
        const filters={};
        const query={select(){return query},eq(key,value){filters[key]=value;return query},
          async maybeSingle(){
            if(filters.user_id!=="fixture-user" || filters.project_id!=="fixture-project" || filters.kind!=="file")return {data:null,error:"scope"};
            return {data:fixture.read(filters.path),error:null};
          }};
        return query;
      },
      async rpc(name,args){
        if(name!=="editor_save_file_once" || args.p_project_id!=="fixture-project" || args.p_run_id!=="fixture-run")return {data:null,error:"scope"};
        return {data:fixture.edit({path:args.p_path,content:args.p_content,revision:args.p_expected_revision,operationId:args.p_operation_id}),error:null};
      }
    };
    registerEditorTools(this.registry,client,{userId:"fixture-user",projectId:"fixture-project",runId:"fixture-run"});
    this.registry.install({name:"orivelo-offline-fixture",tools:[
      {name:"run_tests",description:"Run fixed fixture cases against supported synthetic implementation",parameters:obj({path:str()}),replay:"safe",
        execute:async args=>output({...testFixture(this.read(args.path).content),revision:this.read(args.path).revision})}
    ]});
    this.faux.setResponses(Array.from({length:64},()=>context=>{
      const messages=context.messages.filter(m=>m.role!=="system");
      const last=messages.at(-1);
      const toolCount=messages.slice(messages.findLastIndex(m=>m.role==="user")+1).filter(m=>m.role==="toolResult").length;
      const user=textOf(messages.findLast(m=>m.role==="user")?.content);
      const call=(name,args)=>fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:"toolUse"});
      if(user==="budget")return call("read_file",{path});
      if(user==="read")return toolCount===0?call("read_file",{path}):fauxAssistantMessage([fauxText(textOf(last?.content))]);
      if(user!=="repair")return fauxAssistantMessage([fauxText("unsupported fixture request")]);
      if(toolCount===0)return call("read_file",{path});
      if(toolCount===1)return call("run_tests",{path});
      if(toolCount===2)return call("edit_file",{path,content:repaired,revision:1,operationId:"repair-math-v1"});
      if(toolCount===3)return call("edit_file",{path,content:repaired,revision:1,operationId:"repair-math-v1"});
      if(toolCount===4)return call("run_tests",{path});
      return fauxAssistantMessage([fauxText("Fixture verification: "+textOf(last?.content))]);
    }));
  }
  read(p) {
    if(!validateEditorPath(p).ok || p!==path)throw Error("fixture path forbidden");
    return this.sql.exec("SELECT * FROM fixture_files WHERE path=?",p).one();
  }
  edit(args) {
    if(!validateEditorPath(args.path).ok || args.path!==path || args.content!==repaired || !args.operationId)throw Error("fixture mutation forbidden");
    const fingerprint=JSON.stringify([args.path,args.content,args.revision]);
    return this.ctx.storage.transactionSync(()=>{
      const prev=this.sql.exec("SELECT * FROM fixture_receipts WHERE id=?",args.operationId).toArray()[0];
      if(prev){
        if(prev.input!==fingerprint)throw Error("operation key conflict");
        return {...JSON.parse(prev.result),replayed:true};
      }
      const before=this.read(args.path);
      if(before.revision!==args.revision)throw Error("revision conflict");
      this.sql.exec("UPDATE fixture_files SET content=?, revision=revision+? WHERE path=?",args.content,Number(before.content!==args.content),args.path);
      const after=this.read(args.path);
      const result={path:args.path,revision:after.revision,changed:before.content!==after.content};
      this.sql.exec("INSERT INTO fixture_receipts VALUES (?,?,?)",args.operationId,fingerprint,JSON.stringify(result));
      return result;
    });
  }
  async submit(prompt,id){return this.harness.submit(prompt,{operationId:id});}
  async wait(id){return this.harness.wait(id);}
  snapshot(){const file=this.read(path);return {file,receipts:this.sql.exec("SELECT count(*) AS count FROM fixture_receipts").one().count,tests:testFixture(file.content)};}
  modelProbe(){
    const ai=createAI({binding:{run(){throw Error("remote inference disabled")}}});
    const model=ai(DEFAULT_WORKERS_AI_MODEL);
    return {id:model.id,provider:model.provider};
  }
}
// No general-purpose route; only synthetic names and operations.
export default {async fetch(req,env){
  const {pathname}=new URL(req.url);
  const match=/^\/(a|b|c|d)\/(submit|wait|snapshot|model)$/.exec(pathname);
  if(!match)return new Response("not found",{status:404});
  const agent=env.BENCHMARK.getByName(match[1]);
  const action=match[2];
  if(action==="snapshot")return Response.json(await agent.snapshot());
  if(action==="model")return Response.json(await agent.modelProbe());
  if(req.method!=="POST")return new Response("method",{status:405});
  const body=await req.json();
  if(!/^[a-z0-9-]{1,64}$/.test(body.id??""))return new Response("id",{status:400});
  if(action==="submit"){
    if(!["repair","read","budget"].includes(body.prompt))return new Response("prompt",{status:400});
    return Response.json(await agent.submit(body.prompt,body.id));
  }
  return Response.json(await agent.wait(body.id));
}};
