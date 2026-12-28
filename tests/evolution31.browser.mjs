import assert from "node:assert/strict";
import { buildLivePreview } from "../src/lib/preview.ts";

export async function verifyCompiledWorkspace(browser, baseURL) {
  const context = await browser.newContext({viewport:{width:390,height:844}});
  try {
    const page = await context.newPage();
    const files = [
      {path:"index.html",content:'<button id="increment">0</button><script type="module" src="main.ts"></script>'},
      {path:"main.ts",content:'import {increment} from "./counter"; const button=document.getElementById("increment")!; button.onclick=()=>{button.textContent=String(increment())}'},
      {path:"counter.ts",content:"let n:number=0; export function increment():number{return ++n}"},
    ].map(f=>({...f,updatedAt:0}));
    const plan = buildLivePreview(files);
    const escaped = plan.html.replaceAll("&","&amp;").replaceAll('"',"&quot;").replaceAll("<","&lt;").replaceAll(">","&gt;");
    await page.route(baseURL+"/evolution31-module",route=>route.fulfill({contentType:"text/html",body:'<!doctype html><iframe sandbox="allow-scripts" srcdoc="'+escaped+'"></iframe>'}));
    await page.goto(baseURL+"/evolution31-module");
    const button = page.frameLocator("iframe").locator("#increment");
    await button.click();
    assert.equal(await button.textContent(),"1");
    await button.click();
    assert.equal(await button.textContent(),"2");
    console.log("PASS real Chromium compiled TypeScript module graph");
  } finally { await context.close(); }
}
