import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ribbonPose } from "../src/components/landing/ribbon-layout.ts";
test("ribbon unfolds to a finite, in-bounds non-overlapping gallery", () => {
  for (const [width, height] of [[900, 220], [1280, 400], [1920, 650]]) {
    const cards = Array.from({length: 6}, (_, i) => ribbonPose(width, height, i, 1));
    for (const [index, card] of cards.entries()) {
      assert.ok(card.x - card.width / 2 >= -1e-6);
      assert.ok(card.x + card.width / 2 <= width + 1e-6);
      assert.ok(card.y - card.height / 2 >= -1e-6);
      assert.ok(card.y + card.height / 2 <= height + 1e-6);
      assert.equal(card.rotateY, 0);
      assert.equal(card.z, 0);
      for (const other of cards.slice(index + 1)) assert.ok(Math.abs(other.x - card.x) >= card.width || Math.abs(other.y - card.y) >= card.height);
      for (const p of [0,.2,.5,.75,1]) assert.ok(Object.values(ribbonPose(width,height,index,p)).every(Number.isFinite));
    }
  }
});
test("ribbon uses a local optimized asset, reduced-motion and mobile fallback", () => {
  const css = fs.readFileSync("src/app/landing.css", "utf8");
  const hero = fs.readFileSync("src/components/landing/ribbon-hero.tsx", "utf8");
  assert.ok(fs.statSync("public/landing/ribbon-art.webp").size < 120_000);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /max-width: 600px/);
  assert.match(hero, /Pause motion/);
  assert.match(hero, /cancelAnimationFrame/);
  assert.match(hero, /\/auth\?mode=register/);
  assert.doesNotMatch(hero, /https?:\/\//);
});
