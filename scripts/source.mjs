// Optional independent reproduction. Supply a checkout of AzurePublicDataset/data.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const root = process.argv[2];
if(!root) throw new Error('Usage: node scripts/source.mjs /path/to/AzurePublicDataset/data');
const check = (file, text) => assert.equal(readFileSync(new URL('../docs/data/'+file, import.meta.url),'utf8'),text+'\n',file);
const extra=['service,window,id,arrival,prompt,output'];
for(const [service,file,prefix,blob] of [
  ['code','code','C','62bd8109d0f2b1bc48206d397ecca48d8de03aab'],
  ['chat','conv','T','5b9219f2caf93bbbf95ec29894e206115658e235']
]){
  const bytes=readFileSync(join(root,'AzureLLMInferenceTrace_'+file+'.csv'));
  const digest=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
  assert.equal(digest,blob,'Expected unchanged source bytes, including CRLF line endings.');
  const lines=bytes.toString('utf8').trimEnd().split(/\r?\n/);
  assert.equal(lines.shift(),'TIMESTAMP,ContextTokens,GeneratedTokens');
  for(let k=0;k<12;k++){
    const start=Math.floor(k*(lines.length-128)/11);
    let first;
    const rows=lines.slice(start,start+128).map((line,i)=>{
      const [stamp,p,o]=line.split(',');
      // Both traces cover one date. Work in 100 ns ticks to avoid millisecond truncation.
      const [,h,m,s,frac]=stamp.match(/^2023-11-16 (\d\d):(\d\d):(\d\d)\.(\d{7})$/);
      const tick=((+h*60+ +m)*60+ +s)*1e7+ +frac;
      if(i===0) first=tick;
      return [prefix+String(start+i+1).padStart(5,'0'),(tick-first)/1e4,p,o].join(',');
    });
    if(k===0) check(service+'.csv',['id,arrival,prompt,output',...rows].join('\n'));
    else for(const row of rows) extra.push([service,k+1,row].join(','));
  }
}
check('windows.csv',extra.join('\n'));
console.log('All 3,072 request sizes and arrival offsets match the pinned sources.');
