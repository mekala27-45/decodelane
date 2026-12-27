#!/usr/bin/env node
import {readFileSync,statSync} from 'node:fs';
import {defaults,simulate} from './docs/engine.mjs';
import {atSpeed,parseTrace,maxBytes,stallCount} from './docs/trace.mjs';
import {calibrate,parseSteps} from './docs/calibration.mjs';

function readCSV(path){
  const stats=statSync(path);
  if(!stats.isFile() || stats.size>maxBytes) throw new Error('Supply a CSV file up to 256 KiB.');
  return readFileSync(path,'utf8');
}

function run(args) {
  let path, steps, fit, json=false, sweep=false;
  const options={...defaults, speed:1};
  const seen=new Set();
  const keys={speed:'speed',slots:'slots',capacity:'capacity',chunk:'chunk',
    'base-ms':'baseMs','decode-ms':'decodeMs','prefill-rate':'prefillRate'};
  while (args.length){
    const arg=args.shift();
    if (arg==='--help'){
      console.log('node cli.mjs [file.csv] [--speed 1] [--slots 8] [--capacity 16384] [--chunk 128]\n'+
        '             [--base-ms 2] [--decode-ms 0.5] [--prefill-rate 32] [--sweep] [--json]\n'+
        '             [--steps timings.csv]\n'+
        'Use --steps instead of manual timing flags to fit costs and score later steps.\n'+
        'The default input is docs/data/code.csv. All replay numbers are simulated.');
      return;
    }
    if(!arg.startsWith('-')){
      if(path) throw new Error('Pass just one trace.');
      path=arg;
      continue;
    }
    if(seen.has(arg)) throw new Error('Duplicate option '+arg);
    seen.add(arg);
    if(arg==='--json') json=true;
    else if(arg==='--sweep') sweep=true;
    else if(arg==='--steps'){
      steps=args.shift();
      if(!steps || steps.startsWith('-')) throw new Error('Expected a CSV path after --steps.');
    }
    else if(arg.startsWith('--') && Object.hasOwn(keys,arg.slice(2))){
      const value=args.shift();
      if(!/^\d+(?:\.\d+)?$/.test(value??'')) throw new Error('Expected a number after '+arg);
      options[keys[arg.slice(2)]]=Number(value);
    } else throw new Error('Unknown option '+arg);
  }
  if(sweep && seen.has('--chunk')) throw new Error('Choose either --chunk or --sweep.');
  path??=new URL('./docs/data/code.csv',import.meta.url);
  if(steps){
    if(['--base-ms','--decode-ms','--prefill-rate'].some(arg=>seen.has(arg)))
      throw new Error('Choose either --steps or manual timing flags.');
    fit=calibrate(parseSteps(readCSV(steps)));
    Object.assign(options,fit.settings);
  }
  const {speed,...config}=options;
  const jobs=atSpeed(parseTrace(readCSV(path)),speed);
  const results=[0,...(sweep?[64,128,256,512,1024,2048]:[config.chunk])].map((chunk,i)=>{
    const policy=i?'chunked':'whole';
    const r=simulate(jobs,{...config,policy,chunk:i?chunk:defaults.chunk});
    return {policy,chunk:i?chunk:null,stalled:stallCount(r),...r.metrics};
  });
  const {slots,capacity,baseMs,prefillRate,decodeMs}=config;
  if(json) {
    console.log(JSON.stringify({simulated:true,requests:jobs.length,calibration:fit,settings:{speed,slots,capacity,baseMs,prefillRate,decodeMs,stallLimitMs:50},results},null,2));
  } else {
    if(fit){
      console.log('Steps used for fitting and testing:',fit.trainCount,fit.testCount);
      console.log('Mean absolute error on later steps (ms), fitted vs default:',fit.maeMs,fit.baselineMaeMs);
      console.log('Fitted timing costs:',fit.settings);
    }
    console.log('Simulated · '+jobs.length+' requests · '+speed+'x arrivals · '+slots+' slots · '+capacity+' KV tokens');
    console.table(results.map(r=>({policy:r.policy,chunk:r.chunk??'—','stalls >50 ms':r.stalled,
      'TTFT p95 ms':+r.ttft95.toFixed(2),'gap p95 ms':+r.gap95.toFixed(2),
      'worst gap ms':+r.maxGap.toFixed(2),'output tok/s':+r.throughput.toFixed(2)})));
  }
}
try {run(process.argv.slice(2));}
catch(error){ console.error('DecodeLane: '+error.message); process.exitCode=1; }
