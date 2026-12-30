import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const read = (path) => fs.readFileSync(path, "utf8");

test("actual Fernhollow scene is isolated, local, silent and separate from workspace", () => {
  const page = read("src/app/page.tsx");
  const ui = read("src/components/landing/fernhollow-experience.tsx");
  const boot = read("public/fernhollow/boot.js");
  const petals = read("public/fernhollow/petals.js");

  assert.match(page, /FernhollowExperience/);
  assert.match(ui, /sandbox="allow-scripts"/);
  assert.doesNotMatch(ui, /allow-same-origin|allow-top-navigation|allow-forms/);
  assert.match(ui, /event\.source !== frame\.current\?\.contentWindow/);
  assert.ok(ui.includes("media-src 'none'"));

  const scene = read("public/fernhollow/chunk-16.js");
  assert.match(scene, /window\.__GE/);
  assert.doesNotMatch(scene, /data:audio\/mpeg;base64/);
  assert.match(boot, /new Valley\(frame,show,show\)/);
  assert.doesNotMatch(boot, /initAudio\(/);
  assert.match(boot, /webglcontextlost/);
  assert.match(boot, /orivelo-scene-pause/);
  assert.match(boot, /orivelo-scene-resume/);
  assert.match(boot, /orivelo-scene-gust/);
  assert.match(boot, /orivelo-scene-pointer/);
  assert.match(petals, /window\.__orvPaused/);
  assert.match(petals, /window\.__orvGust/);

  for (const name of fs.readdirSync("public/fernhollow").filter((n) => n.endsWith(".js"))) {
    new vm.Script(read("public/fernhollow/" + name), { filename: name });
  }
});

test("landing links, motion sync, botanical frames, mobile, keyboard and reduced motion", () => {
  const ui = read("src/components/landing/fernhollow-experience.tsx");
  const css = read("src/app/fernhollow.css");

  for (const href of [
    "/workspace",
    "/auth",
    "/auth?mode=register",
    "/features",
    "/how-it-works",
    "/docs",
    "/roadmap",
    "/about",
    "/faq",
    "/contact",
    "/privacy",
    "/terms",
    "/security",
    "/cookies",
    "/data-retention",
    "/acceptable-use",
  ]) {
    assert.ok(ui.includes('"' + href + '"'), `missing route link ${href}`);
  }

  assert.match(ui, /prefers-reduced-motion: reduce/);
  assert.match(ui, /Pause motion/);
  assert.match(ui, /visibilitychange/);
  assert.match(ui, /orivelo-scene-pause/);
  assert.match(ui, /orivelo-scene-resume/);
  assert.match(ui, /orivelo-scene-pointer/);
  assert.match(ui, /orivelo-scene-gust/);
  assert.match(ui, /Assistant/);
  assert.match(ui, /Agent Mode/);
  assert.match(ui, /Coding Intelligence/);
  assert.doesNotMatch(ui, /AI Code Editor|Manage Automations/);
  assert.match(ui, /MagneticButton/);
  assert.doesNotMatch(ui, /aria-pressed/);
  assert.doesNotMatch(ui, /fake metrics|demo preview|winery|Lilac Arbor|fh-orbit/i);

  assert.match(css, /max-width:520px/);
  assert.match(css, /focus-visible/);
  assert.match(css, /min-height: 44px|min-height:44px/);
  assert.match(css, /fh-arch-botanical/);
  assert.doesNotMatch(css, /@keyframes fh-orbit/);
});
