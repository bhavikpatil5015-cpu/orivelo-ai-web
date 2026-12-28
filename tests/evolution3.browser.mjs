// These are real browser executions of deterministic application fixtures,
// not benchmarks of live model generation.
import assert from "node:assert/strict";
import { buildLivePreview } from "../src/lib/preview.ts";

export async function runEvolutionBenchmarks(browser, baseURL) {
  const cases = [
    ["counter", '<button id="action">Add</button><output id="result">0</output>', 'let n=0; action.onclick=()=>result.textContent=++n;', "1"],
    ["calculator", '<input id="a" value="7"><input id="b" value="6"><button id="action">Multiply</button><output id="result"></output>', 'action.onclick=()=>result.textContent=Number(a.value)*Number(b.value);', "42"],
    ["cart", '<button id="action">Add apples</button><output id="result"></output>', 'let cart=[]; action.onclick=()=>{cart.push(25);result.textContent=cart.reduce((a,b)=>a+b,0);};', "25"],
    ["todo", '<input id="a" value="Study"><button id="action">Add</button><ul id="result"></ul>', 'action.onclick=()=>{let li=document.createElement("li");li.textContent=a.value;result.append(li);};', "Study"],
    ["search", '<input id="a" value="ki"><button id="action">Filter</button><output id="result"></output>', 'action.onclick=()=>result.textContent=["Apple","Kiwi","Mango"].filter(x=>x.toLowerCase().includes(a.value)).join(",");', "Kiwi"],
    ["quiz", '<button id="action">Answer</button><output id="result"></output>', 'action.onclick=()=>result.textContent=3+4===7?"Correct":"Incorrect";', "Correct"],
    ["theme", '<button id="action">Dark theme</button><output id="result"></output>', 'action.onclick=()=>{document.body.dataset.theme="dark";result.textContent=document.body.dataset.theme;};', "dark"],
    ["form", '<input id="a" type="email" value="wrong"><button id="action">Validate</button><output id="result"></output>', 'action.onclick=()=>result.textContent=a.checkValidity()?"Valid":"Invalid";', "Invalid"],
    ["budget", '<input id="a" value="1000"><button id="action">Spend</button><output id="result"></output>', 'action.onclick=()=>result.textContent=Number(a.value)-250;', "750"],
    ["unit converter", '<input id="a" value="2"><button id="action">Convert</button><output id="result"></output>', 'action.onclick=()=>result.textContent=Number(a.value)*1000;', "2000"],
  ];
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    let documentHtml = "";
    await page.route(baseURL + "/evolution-benchmark", route => route.fulfill({ contentType:"text/html", body:documentHtml }));
    for (const [name, markup, script, expected] of cases) {
      const files = [
        { path:"index.html", content: markup+'<link rel="stylesheet" href="styles.css"><script src="app.js"></script>', updatedAt:0 },
        { path:"styles.css", content: "button{padding:12px}", updatedAt:0 },
        { path:"app.js", content: script, updatedAt:0 },
      ];
      const plan = buildLivePreview(files);
      assert.deepEqual(plan.missing, []);
      const escaped = plan.html.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      documentHtml = '<!doctype html><iframe sandbox="allow-scripts" title="Project preview" srcdoc="' + escaped + '"></iframe>';
      await page.goto(baseURL + "/evolution-benchmark");
      const frame = page.frameLocator("iframe");
      await frame.locator("#action").click();
      assert.equal(await frame.locator("#result").textContent(), expected, name);
      console.log("Evolution interactive fixture passed:", name);
    }
  } finally {
    await context.close();
  }
}
