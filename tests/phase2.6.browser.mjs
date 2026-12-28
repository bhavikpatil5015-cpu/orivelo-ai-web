// Production bundle, real Chromium, local fixture authentication and deterministic model turns.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { startFixture } from "./fixture.mjs";
import { verifyCompiledWorkspace } from "./evolution31.browser.mjs";
import { runEvolutionBenchmarks } from "./evolution3.browser.mjs";

const { baseURL, stop } = await startFixture(3457);
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  await runEvolutionBenchmarks(browser, baseURL);
  await verifyCompiledWorkspace(browser, baseURL);
  for (const width of [390, 1440]) {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 844 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20000);
    let turns = 0;
    let vmDownloads = 0;
    page.on("request", (request) => {
      if (/v86\.wasm|bzImage|rootfs|seabios/i.test(request.url())) vmDownloads++;
    });
    await page.route("**/api/runtime", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const input = route.request().postDataJSON();
      if (input.action !== "sandbox_model_turn") return route.continue();
      turns++;
      const action = (name, data) => ({ id: name, type: "function", function: { name, arguments: JSON.stringify(data) } });
      assert.equal(input.nativeActions, true);
      const toolCalls = turns === 1 ? [
        action("write_file", { path: "index.html", content: '<h1>Orivelo fixture</h1><a href="checkout.html">Checkout</a><button id="click">Click</button><script>document.getElementById("click").onclick=()=>{document.querySelector("h1").textContent="Working";};</script>' }),
      ] : turns === 2 ? [
        action("write_file", { path: "checkout.html", content: "<h1>Review cart</h1>" }),
        action("preview_url", { port: 3000 }),
      ] : [];
      assert.match(route.request().headers().accept ?? "", /text\/event-stream/);
      const result = { ok: true, text: turns < 3 ? "Building" : "Built the website.", toolCalls };
      if (turns === 1) {
        await route.fulfill({
          contentType: "text/event-stream",
          body: `data: ${JSON.stringify({ type: "heartbeat" })}\n\ndata: ${JSON.stringify({ type: "result", result })}\n\n`,
        });
      } else {
        // Older deployed API and deterministic JSON fixtures remain supported.
        await route.fulfill({ json: result });
      }
    });
    await page.goto("/auth");
    await page.locator('[name="email"]').fill(`phase26-${width}@example.com`);
    await page.locator('[name="password"]').fill("fixture-only");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    const composer = page.getByLabel("Message", { exact: true });
    await composer.waitFor();
    await page.getByRole("button", {name:"Route: select model"}).click();
    const modelDialog = page.getByRole("dialog", {name:"Select model"});
    await modelDialog.getByRole("option", {name:"Qwen 3.8 27B"}).waitFor();
    assert.equal(await modelDialog.getByRole("option").count(),1);
    await modelDialog.getByRole("button",{name:"Done"}).click();

    await composer.fill("Build a static HTML CSS website with a button and title");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await page.getByText("Project ready in Chat.", { exact: false }).first().waitFor();
    await page.getByRole("tab", { name: "Preview" }).click();
    const preview = page.frameLocator(".cloud-artifact-card iframe[title='Project preview']");
    await preview.getByRole("heading", { name: "Orivelo fixture" }).waitFor();
    await preview.getByRole("button", { name: "Click" }).click();
    await preview.getByRole("heading", { name: "Working" }).waitFor();
    await preview.getByRole("link", { name: "Checkout" }).click();
    await preview.getByRole("heading", { name: "Review cart" }).waitFor();
    assert.equal(turns, 2);
    assert.equal(vmDownloads, 0);
    await composer.fill("Unsaved chat draft");
    await page.getByRole("button", { name: "Open in IDE" }).click();
    await page.getByRole("button", { name: "Back to Chat" }).waitFor();
    assert.equal(await page.locator(".workspace-nav-shell").count(), 0);
    await page.getByRole("button", { name: "Back to Chat" }).click();
    await composer.waitFor();
    assert.equal(await composer.inputValue(), "Unsaved chat draft");
    await page.getByText("Project ready in Chat.", { exact: false }).first().waitFor();
    await context.close();
    console.log(`PASS cold static build → interactive chat preview → IDE → restored chat at ${width}px`);
  }
} finally {
  await browser?.close();
  await stop();
}

