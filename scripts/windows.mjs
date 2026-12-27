import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {parseTrace} from '../docs/trace.mjs';

const read = file=>readFileSync(new URL('../docs/data/'+file+'.csv',import.meta.url),'utf8');
const sources=new Map(['code','chat'].map(service=>[service+'-1',read(service).trimEnd()]));
for(const line of read('windows').trim().split('\n').slice(1)){
  const [service,index,...values]=line.split(',');
  const key=service+'-'+index;
  sources.set(key,(sources.get(key)??'id,arrival,prompt,output')+'\n'+values.join(','));
}

export const windows=new Map();
const ids=new Set();
for(const [key,csv] of sources){
  const rows=parseTrace(csv);
  assert.equal(rows.length,128);
  for(const row of rows) ids.add(row.id);
  windows.set(key,rows);
}
assert.equal(windows.size,24);
assert.equal(ids.size,3072);
