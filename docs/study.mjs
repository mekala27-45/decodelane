import {simulate} from './engine.mjs';
import {atSpeed,stallCount} from './trace.mjs';
export const budgets = [64,128,256,512,1024,2048];

// In any step with prefill, one slot is occupied by a prompt. With a
// single slot no new prompt can share a step with a streaming reply.
export function gapBound({chunk,slots,baseMs,decodeMs,prefillRate}) {
  const mixed=slots===1 ? 0 : chunk/prefillRate+(slots-1)*decodeMs;
  return baseMs+Math.max(slots*decodeMs,mixed);
}

// Avoid retaining per-iteration details for seven simulations. Keep one
// baseline trace and the selected policy, plus six aggregate measurements.
export function compare(rows, config, speed=1) {
  const inputs=atSpeed(rows,speed);
  const whole=simulate(inputs,{...config,policy:'whole'});
  const chunked=simulate(inputs,{...config,policy:'chunked'});
  // A smaller chunk may exceed the iteration cap for an imported file.
  // An unavailable measurement must never win a comparison.
  const candidates=budgets.map(chunk=>{
    try {
      const result=chunk===config.chunk ? chunked : simulate(inputs,{...config,policy:'chunked',chunk});
      return {chunk,ttft:result.metrics.ttft95,gap:result.metrics.maxGap};
    } catch(e) {
      if(!(e instanceof RangeError) || !e.message.includes('steps')) throw e;
      return {chunk,unavailable:true};
    }
  });
  return {whole,chunked,candidates};
}

export function bestBudget(candidates,limit) {
  return candidates.filter(c=>!c.unavailable && c.gap<=limit)
    .sort((a,b)=>a.ttft-b.ttft || a.gap-b.gap || a.chunk-b.chunk)[0]??null;
}

// Describe the exact scheduler work that occurred between two adjacent
// output tokens. During a whole-prompt stall the stream cannot make progress.
export function pause(row, steps) {
  if(row.times.length<2) return null;
  let token=1;
  for(let i=2;i<row.times.length;i++)
    if(row.times[i]-row.times[i-1]>row.times[token]-row.times[token-1]) token=i;
  const start=row.times[token-1], end=row.times[token];
  let lo=0,hi=steps.length;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(steps[mid].start<start) lo=mid+1;
    else hi=mid;
  }
  let prefill=0,decode=0,count=0;
  const ids=new Set();
  for(let i=lo;i<steps.length && steps[i].end<=end;i++) {
    prefill+=steps[i].prefill;
    decode+=steps[i].decode;
    count++;
    for(const part of steps[i].prefills) ids.add(part.id);
  }
  return {token,start:start-row.arrival,end:end-row.arrival,prefill,decode,count,ids:[...ids]};
}

export function summary(rows,policy,chunk,limit=50) {
  const result=simulate(rows,{policy,chunk});
  return {stalls:stallCount(result,limit),ttft:result.metrics.ttft95,
    gap:result.metrics.maxGap,rate:result.metrics.throughput};
}
