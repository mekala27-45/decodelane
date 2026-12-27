import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {parseTrace,atSpeed,comparisonCSV,stallCount} from '../docs/trace.mjs';

const h='id,arrival,prompt,output\n';
test('preserve fractional arrivals, input order for ties and zero-based timing',()=>{
  const data=parseTrace('\uFEFF'+h+'B,12.125,20,5\r\nZ,9,3,1\r\nA,9,2,2\r\n');
  assert.deepEqual(data.map(x=>x.id),['Z','A','B']);
  assert.equal(atSpeed(data,2)[2].arrival,1.5625);
  assert.equal(data[2].arrival,3.125);
  for(const x of [NaN,0,-1,Infinity,101]) assert.throws(()=>atSpeed(data,x));
});

test('reject malformed and oversized traces without partial rows',()=>{
  assert.throws(()=>parseTrace(h+'a,0,1,100001'),/100,000/);
  assert.throws(()=>parseTrace(h+'a,0,1,100000\nb,0,1,100000\nc,0,1,50001'),/250,000/);
  for(const bad of ['z,1,2,4,5','z,0,1','a,-1,1,1','a,NaN,1,1','a,1,100,0','a,1,2,1.3',
    'a,0,1e4,1','a,0,1,250001','a,0,0,1','a,0,1,1\na,1,2,3','=SUM(5),1,1,1','<tag>,0,1,1'])
    assert.throws(()=>parseTrace(h+bad));
  for(const bad of [h,'',null,h+'q'.repeat(262145),h+'a,0,1,1\n'.repeat(1001)])
    assert.throws(()=>parseTrace(bad));
});

test('export pairs by id and counts a strictly over-limit pause once per request',()=>{
  const first={id:'A',arrival:4,prompt:5,output:9,ttft:2,maxGap:50,latency:80};
  const second={...first,id:'B',maxGap:51,ttft:7};
  const x={rows:[first,second]}, y={rows:[second,{...first,ttft:10}]};
  assert.equal(stallCount(x),1);
  assert.equal(comparisonCSV(x,y).split('\r\n')[1],'A,4,5,9,2,10,50,50,80,80');
});

test('public samples keep exact values and disjoint source IDs',()=>{
  const ids=new Set();
  for(const [name,hash] of [
    ['code','a2df6bc9ce87e67bd37b31a6e740ed897371ff7c7a678acb4edc52a60d7d7700'],
    ['chat','bed8b8dc3b6e1cb9f35606b725355d264c6b797a4e1164cf4fd95a80e8f4b40b'],
    ['windows','d00e984e8eca1fc1af67c067612830826edce1f2ca154abf10ae25527fa9796c']
  ]){
    const csv=readFileSync(new URL('../docs/data/'+name+'.csv',import.meta.url),'utf8');
    assert.equal(createHash('sha256').update(csv).digest('hex'),hash);
    for(const row of csv.trim().split('\n').slice(1)) ids.add(row.split(',').at(-4));
  }
  assert.equal(ids.size,3072);
});
