import test from "node:test";
import assert from "node:assert/strict";
import { validVector, cosine, chunks, rankChunks, boundedSelection } from "../src/lib/semantic-rag.ts";
test("vector adapter validates dimensions and rejects invalid vectors",()=>{assert.equal(validVector([1,0],2),true);assert.equal(validVector([0,0],2),false);assert.equal(validVector([NaN,1],2),false);assert.equal(validVector([1],2),false)});
test("semantic signal retrieves paraphrase without matching words",()=>{const q=[1,0];const scores=[cosine(q,[0,1]),cosine(q,[0.99,0.01])];assert.equal(rankChunks("automobile",["banana","vehicle"],scores)[0],1)});
test("lexical fallback selects facts beyond leading page",()=>{const parts=["intro".repeat(400),"relevant authentication verification"];assert.equal(rankChunks("authentication",parts)[0],1)});
test("context selection is bounded and preserves source order",()=>{const parts=["a".repeat(50),"b".repeat(50),"c".repeat(50)];const result=boundedSelection(parts,[2,0,1],100);assert.ok(result.length<=100);assert.ok(result.startsWith("a"));assert.equal(chunks("x".repeat(32000)).length,20)});
