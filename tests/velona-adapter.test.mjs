import test from "node:test";
import assert from "node:assert/strict";
import { VelonaAdapter, parseVelonaCatalog, velonaConfig, reserveEstimate, ProviderUnavailable } from "../src/server/velona-adapter.ts";
const env = { ORIVELO_VELONA_ENABLED:"1",VELONA_API_KEY:"fake-test-key",ORIVELO_VELONA_DAILY_BUDGET_PAISE:"1000",ORIVELO_VELONA_KEY_CAP_PAISE:"1000",ORIVELO_VELONA_INR_PER_USD_CEILING:"110" };
const config = velonaConfig(env);
const item = {id:"test/model",name:"Test",type:"text",context_window:32000,pricing:{price_unit:"1m_tokens",input_per_1m_usd:1,output_per_1m_usd:2},capabilities:["text","streaming","tools"]};
const catalog = {data:{models:[item]}};
const model = parseVelonaCatalog(catalog,110)[0];
const signal = new AbortController().signal;
const messages = [{role:"user",content:"hello"}];
test("paid inference closed by default and without explicit capped configuration",()=>{
  assert.equal(velonaConfig({VELONA_API_KEY:"fake"}),null);
  assert.equal(velonaConfig({...env,ORIVELO_VELONA_KEY_CAP_PAISE:"0"}),null);
  assert.ok(config);
});
test("catalog validates pricing, type, capabilities, and excludes batch",()=>{
  const models=parseVelonaCatalog({data:{models:[item,{...item,id:"test/bad",pricing:{}},{...item,id:"test/model:batch"},{...item,id:"test/image",type:"image"}]}},110);
  assert.equal(models.length,1);assert.equal(models[0].free,false);assert.equal(models[0].id,"velona:test/model");
  assert.equal(models[0].inputPaisePerMillion,11000);assert.equal(models[0].capabilities.tools,true);
});
test("budget rejected before dispatch",async()=>{
  let calls=0;
  const a=new VelonaAdapter(config,async()=>false,async()=>{calls++;throw Error("unexpected");});
  await assert.rejects(a.complete(model,messages,signal,()=>{}),ProviderUnavailable);assert.equal(calls,0);
});
test("streaming fragments and tool aliases use safe fixed origin",async()=>{
  let sent;let reserved=0;const seen=[];
  const a=new VelonaAdapter(config,async(p)=>{reserved=p;return true;},async(url,opts)=>{
    assert.equal(url,"https://velona.in/v1/chat/completions");assert.equal(opts.redirect,"error");
    sent=JSON.parse(opts.body);
    const frames=[{choices:[{delta:{content:"Hi "}}]},{choices:[{delta:{content:"there",tool_calls:[{index:0,id:"call_a",function:{name:"orivelo_tool_0",arguments:"{\"x\":"}}]}}]},{choices:[{delta:{tool_calls:[{index:0,function:{arguments:"1}"}}]}}]},{choices:[{delta:{},finish_reason:"tool_calls"}]},{choices:[],usage:{prompt_tokens:7,completion_tokens:9}}];
    return new Response(frames.map(x=>"data: "+JSON.stringify(x)+"\n\n").join("")+"data: [DONE]\n\n");
  });
  const result=await a.complete(model,messages,signal,s=>seen.push(s),{tools:[{type:"function",function:{name:"code.analyze",description:"test",parameters:{type:"object"}}}]});
  assert.equal(result.text,"Hi there");assert.equal(seen.join(""),result.text);assert.equal(result.input,7);
  assert.equal(result.toolCalls[0].function.name,"code.analyze");assert.equal(result.toolCalls[0].function.arguments,'{"x":1}');
  assert.equal(sent.stream,true);assert.ok(reserved>=1);assert.equal(sent.tools[0].function.name,"orivelo_tool_0");
});
test("truncated stream is never reported successful",async()=>{
  const a=new VelonaAdapter(config,async()=>true,async()=>new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
  await assert.rejects(a.complete(model,messages,signal,()=>{}),/interrupted/);
});
test("reserve estimates enforce context and minimum paise",()=>{
  assert.ok(reserveEstimate(model,messages,[]).paise>=1);
  assert.throws(()=>reserveEstimate({...model,contextLimit:1},messages,[]),ProviderUnavailable);
});

test("tool fragments without tool_calls finish reason are rejected",async()=>{const a=new VelonaAdapter(config,async()=>true,async()=>new Response('data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"orivelo_tool_0","arguments":"{}"}}]},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n'));await assert.rejects(a.complete(model,messages,signal,()=>{},{tools:[{type:"function",function:{name:"code.analyze",description:"test",parameters:{}}}]}),/did not finish safely/);});
