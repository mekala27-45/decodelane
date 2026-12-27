// Select once on the first window. The other eleven never enter the decision.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {windows} from './windows.mjs';
import {atSpeed} from '../docs/trace.mjs';
import {budgets,bestBudget} from '../docs/study.mjs';
import {simulate} from '../docs/engine.mjs';

const results=[];
for(const service of ['code','chat']) for(const speed of [1,4]) {
  function sweep(index,prefillRate) {
    const input=atSpeed(windows.get(service+'-'+index),speed);
    return budgets.map(chunk=>{
      const {ttft95,maxGap}=simulate(input,{policy:'chunked',chunk,prefillRate}).metrics;
      return {chunk,ttft:ttft95,gap:maxGap};
    });
  }
  const initial=sweep(1,32);
  for(const rate of [32,24,16]) {
    const tests=Array.from({length:11},(_,i)=>sweep(i+2,rate));
    const limit=50;
    const {chunk}=bestBudget(initial,limit);
    const rows=tests.map((test,i)=>{
      const current=test.find(x=>x.chunk===chunk);
      const best=bestBudget(test,limit);
      assert.ok(best);
      return {window:i+2,chosenP95:current.ttft,worstGap:current.gap,
        pass:current.gap<=limit,oracleChunk:best.chunk,oracleP95:best.ttft};
    });
    const feasible=rows.filter(x=>x.pass);
    const wins=feasible.filter(x=>x.chosenP95===x.oracleP95).length;
    const penalty=feasible.length
      ? feasible.reduce((s,x)=>s+x.chosenP95-x.oracleP95,0)/feasible.length : null;
    assert.ok(penalty===null || penalty>=-1e-8);
    results.push({service,speed,rate,limit,chunk,pass:feasible.length,wins,penalty,rows});
  }
}
console.table(results.map(({rows,penalty,...record})=>({...record,penalty:penalty?.toFixed(2)??'n/a'})));
const report=JSON.stringify({simulated:true,selectionWindow:1,selectionPrefillRate:32,
  comparison:'Fastest observed p95 meeting the limit in each held-out window',results},
  (_,v)=>typeof v==='number'?Number(v.toFixed(6)):v,2)+'\n';
const path=new URL('../holdout.json',import.meta.url);
if(process.argv.includes('--check')) assert.equal(report,readFileSync(path,'utf8'));
else writeFileSync(path,report);
