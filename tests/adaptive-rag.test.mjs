import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { planRetrieval, fuseRanks, adaptiveChunkOrder, evaluateCoverage, dependentHop } from '../src/lib/adaptive-rag.ts';
import { boundedSelection } from '../src/lib/semantic-rag.ts';

test('routes direct greetings and limits query expansion across languages',()=>{
 for(const q of ['hello','नमस्ते','નમસ્તે'])assert.equal(planRetrieval(q).mode,'direct');
 for(const q of ['Find database error and then trace network failure','डेटाबेस त्रुटि खोजिए और नेटवर्क समस्या समझाइए','ડેટાબેસ ભૂલ શોધો અને નેટવર્ક સમસ્યા સમજાવો','database error batao aur phir network problem batao']){
   const p=planRetrieval(q);assert.equal(p.mode,'multi-hop');assert.equal(p.queries.length,3);
 }
 assert.equal(planRetrieval('hello',true).mode,'hybrid');
 assert.ok(planRetrieval('x'.repeat(8000)).queries[0].length<=2000);
});
test('rank fusion rewards agreement, ignores duplicates',()=>{
 const ranks=fuseRanks([[1,2,2],[2,3]]);
 assert.equal([...ranks.keys()][0],2);assert.equal(ranks.get(2),1/62+1/61);
});
test('semantic synonym and multilingual lexical fixtures retrieve expected evidence',()=>{
 const fixtures=[
 ['purple locker',['unrelated invoice','violet cabinet LUMEN'],[0.1,0.92]],
 ['नेटवर्क समस्या',['रसोई विधि','नेटवर्क समस्या समाधान'],[]],
 ['ડેટાબેસ ભૂલ',['બજાર ભાવ','ડેટાબેસ ભૂલ સુધારો'],[]],
 ['server error batao',['movie list','server error workaround'],[]]
 ];
 for(const [q,parts,sim] of fixtures)assert.equal(adaptiveChunkOrder(planRetrieval(q),parts,sim.length?[sim]:[])[0],1);
});
test('coverage detects missing evidence instead of treating unrelated data as support',()=>{
 assert.deepEqual(evaluateCoverage(['database failure','network latency'],['database failure fixed']),[true,false]);
 assert.deepEqual(evaluateCoverage(['purple locker'],['violet cabinet'],[[0.91]]),[true]);
});
test('bounded dependent lookup uses two anchors and excludes already selected chunks',()=>{
 const parts=['database failure invokes Aurora Cascade','Aurora Cascade located in region east','unrelated cooking recipe','Aurora only'];
 assert.deepEqual(dependentHop('database failure',parts,0,new Set([0])),[1]);
});
test('local ranking benchmark and hard context limits',()=>{
 const parts=Array.from({length:24},(_,i)=>('irrelevant evidence '.repeat(70))+ (i===19?' network latency database failure':''));
 const p=planRetrieval('database failure and then network latency');
 const t=performance.now();for(let i=0;i<100;i++)assert.equal(adaptiveChunkOrder(p,parts)[0],19);
 const elapsed=performance.now()-t;console.log('Adaptive local ranking 100 iterations ms:',elapsed.toFixed(2));
 assert.ok(elapsed<5000);assert.ok(boundedSelection(parts,adaptiveChunkOrder(p,parts),1000).length<=1000);
});
import { isAgentRetrievalQuery, isReadOnlyRetrievalTool, needsCorrectiveLookup } from '../src/lib/adaptive-rag.ts';
test('corrective agent retrieval must be explicit, read only and bounded by evidence gap',()=>{
 assert.equal(isAgentRetrievalQuery('Find database failure and then trace network latency'),true);
 assert.equal(isAgentRetrievalQuery('Find record and then delete it'),false);
 const read={riskLevel:'low',idempotent:true,capabilities:['read','external']};
 assert.equal(isReadOnlyRetrievalTool(read),true);
 assert.equal(isReadOnlyRetrievalTool({...read,capabilities:['read','write']}),false);
 assert.equal(isReadOnlyRetrievalTool({...read,riskLevel:'high'}),false);
 assert.equal(isReadOnlyRetrievalTool({...read,executesCode:true}),false);
 const p=planRetrieval('Find database failure and then trace network latency');
 assert.equal(needsCorrectiveLookup(p,['database failure found']),true);
 assert.equal(needsCorrectiveLookup(p,['database failure found','network latency measured']),false);
});
