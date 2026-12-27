import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
const run=(...args)=>spawnSync(process.execPath,['cli.mjs',...args],{
  cwd:new URL('../',import.meta.url),encoding:'utf8'
});

test('fit an ordered step trace and use exactly those costs in the replay',()=>{
  const path='docs/data/steps.csv';
  const result=run('--steps',path,'--json');
  assert.equal(result.status,0,result.stderr);
  const {calibration,settings,results}=JSON.parse(result.stdout);
  assert.ok(calibration.maeMs<calibration.baselineMaeMs);
  assert.ok(calibration.testCount>=16);
  for(const [key,value] of Object.entries(calibration.settings)) assert.equal(settings[key],value);
  const replay=run('--base-ms',String(settings.baseMs),'--decode-ms',String(settings.decodeMs),
    '--prefill-rate',String(settings.prefillRate),'--json');
  assert.deepEqual(JSON.parse(replay.stdout).results,results);
  for(const args of [['--steps'],['--steps',path,'--base-ms','5'],['--steps','docs/data/code.csv']])
    assert.notEqual(run(...args).status,0);
});

test('CLI reproduces the example, JSON includes its assumptions',()=>{
  const result=run('--json');
  assert.equal(result.status,0,result.stderr);
  const obj=JSON.parse(result.stdout);
  assert.equal(obj.simulated,true);
  assert.equal(obj.settings.stallLimitMs,50);
  assert.deepEqual(obj.results.map(x=>x.stalled),[68,0]);
  assert.deepEqual(obj.results.map(x=>x.outputTokens),[3501,3501]);
  assert.deepEqual(obj.results.map(x=>x.maxGap),[460.9375,8.5]);
});

test('speed and timing parameters carry into a single shared sweep',()=>{
  const result=run('docs/data/chat.csv','--speed','2','--slots','4','--decode-ms','1.25','--json','--sweep');
  assert.equal(result.status,0,result.stderr);
  const obj=JSON.parse(result.stdout);
  assert.deepEqual(obj.results.map(x=>x.chunk),[null,64,128,256,512,1024,2048]);
  assert.equal(obj.settings.decodeMs,1.25);
  assert.equal(obj.settings.speed,2);
  assert.equal(obj.settings.slots,4);
  assert.ok(obj.results.every(r=>r.peak<=obj.settings.capacity && r.outputTokens===24956));
});

test('invalid settings fail without partial output',()=>{
  for(const args of [['--speed','0'],['--chunk','0'],['--helpful'],['--slots','1.2'],
    ['--slots'],['--capacity','32'],['--sweep','--chunk','64'],['--speed','2','--speed','3']]){
    const result=run(...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/DecodeLane/);
    assert.equal(result.stdout,'');
  }
});
