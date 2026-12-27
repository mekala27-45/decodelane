import {readFileSync,writeFileSync} from 'node:fs';
import {atSpeed} from '../docs/trace.mjs';
import {windows} from './windows.mjs';
import {summary} from '../docs/study.mjs';
import {defaults} from '../docs/engine.mjs';
import assert from 'node:assert/strict';

const results=[];
for(const [key,rows] of windows){
  for(const speed of [1,4]){
    const input=atSpeed(rows,speed);
    const run=(policy,chunk)=>summary(input,policy,chunk);
    results.push({key,speed,whole:run('whole',128),small:run('chunked',128),large:run('chunked',1024)});
  }
}
for(const speed of [1,4]) for(const name of ['whole','small','large']){
  const selected=results.filter(r=>r.speed===speed);
  const stalls=selected.reduce((sum,r)=>sum+r[name].stalls,0);
  const meanTTFT=selected.reduce((sum,r)=>sum+r[name].ttft,0)/selected.length;
  const worse=selected.filter(r=>r[name].ttft>r.whole.ttft).length;
  const worst=Math.max(...selected.map(r=>r[name].gap));
  console.log({speed,name,stalls,meanTTFT,worse,worst});
}
const report=JSON.stringify({simulated:true,defaults,thresholdMs:50,chunks:{small:128,large:1024},results},
  (_,v)=>typeof v==='number'?Number(v.toFixed(6)):v,2)+'\n';
const out=new URL('../benchmark.json',import.meta.url);
if(process.argv.includes('--check')) {
  assert.equal(report,readFileSync(out,'utf8'));
  console.log('All 144 simulations match the report.');
} else writeFileSync(out,report);
