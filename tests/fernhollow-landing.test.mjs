import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
const read = (path) => fs.readFileSync(path, "utf8");
test("actual Fernhollow scene is isolated, local, silent and separate from workspace", () => {
  const page = read("src/app/page.tsx");
  const ui = read("src/components/landing/fernhollow-experience.tsx");
  assert.match(page, /FernhollowExperience/);
  assert.match(ui, /sandbox="allow-scripts"/);
  assert.doesNotMatch(ui, /allow-same-origin|allow-top-navigation|allow-forms/);
  assert.match(ui, /event\.source !== frame\.current\?\.contentWindow/);
  assert.ok(ui.includes("media-src \\'none\\'"));
  const scene = read("public/fernhollow/chunk-16.js");
  assert.match(scene, /window\.__GE/);
  assert.doesNotMatch(scene, /data:audio\/mpeg;base64/);
  assert.match(read("public/fernhollow/boot.js"), /new Valley\(/);
  assert.doesNotMatch(read("public/fernhollow/boot.js"), /initAudio\(/);
  for (const name of fs.readdirSync("public/fernhollow").filter(n => n.endsWith(".js"))) {
    new vm.Script(read("public/fernhollow/" + name), { filename: name });
  }
});
test("landing links, mobile, keyboard and motion controls", () => {
  const ui = read("src/components/landing/fernhollow-experience.tsx");
  const css = read("src/app/fernhollow.css");
  for (const href of ["/workspace","/auth","/features","/how-it-works","/docs","/privacy","/terms","/security"]) assert.ok(ui.includes('"' + href + '"'));
  assert.match(ui, /prefers-reduced-motion: reduce/);
  assert.match(ui, /Pause motion/);
  assert.match(ui, /visibilitychange/);
  assert.match(css, /max-width:520px/);
  assert.match(css, /focus-visible/);
  assert.match(css, /min-height:44px/);
  assert.doesNotMatch(ui, /fake metrics|demo preview|winery|Lilac Arbor/i);
});
