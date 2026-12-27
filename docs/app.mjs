import {atSpeed,comparisonCSV,parseTrace,maxBytes,stallCount} from './trace.mjs';
import {budgets,bestBudget,gapBound} from './study.mjs';
import {setupCalibration} from './fit.mjs';

const $ = id=>document.getElementById(id);
const val = id=>Number($(id).value);
const num = n=>n.toLocaleString('en-US',{maximumFractionDigits:2});
const short = n=>n>=1000 ? num(n/1000)+' s' : num(n)+' ms';
const trace = ()=>$('controls').elements.trace.value;
const pageSize=8;
let job, data, workload, worker, page=0, version=0;
const presets=new Map();

function controlLabels(){
  $('chunkValue').textContent=num(budgets[val('chunk')]);
  $('chunk').setAttribute('aria-valuetext',$('chunkValue').textContent+' tokens');
  $('limitValue').textContent=val('limit')+' ms';
  $('limit').setAttribute('aria-valuetext',$('limitValue').textContent);
}

function pending(message,failed=false,loading=false){
  $('state').textContent=message;
  $('state').classList.toggle('error',failed);
  $('ready').hidden=!loading || !data;
  $('ready').inert=loading;
  $('ready').setAttribute('aria-busy',String(loading));
  $('export').disabled=true;
}

async function input(kind){
  if(kind==='custom'){
    const file=$('file').files[0];
    if(!file) return null;
    if(file.size>maxBytes) throw new Error('Select a CSV no larger than 256 KiB.');
    return file.text();
  }
  if(!presets.has(kind)){
    const response=await fetch('data/'+kind+'.csv');
    if(!response.ok) throw new Error('Could not load the example workload.');
    presets.set(kind,await response.text());
  }
  return presets.get(kind);
}

async function run(){
  const serial=++version;
  worker?.terminate();
  const kind=trace(),speed=val('speed');
  controlLabels();
  $('upload').hidden=kind!=='custom';
  $('info').textContent='';
  pending('Replaying both policies and testing six prompt budgets…',false,true);
  try{
    if(!$('controls').checkValidity()) throw new Error('Check the timing assumptions. Enter a value within each range.');
    const csv=await input(kind);
    if(serial!==version) return;
    if(!csv) return pending('Choose a CSV containing id,arrival,prompt,output. Arrival times are in milliseconds.');
    const rows=atSpeed(parseTrace(csv),speed);
    $('info').textContent=(kind==='custom'?'Local':'Azure')+' · '+rows.length+' requests · '+short(rows.at(-1).arrival)+' arrival span';
    if(workload!==kind || kind==='custom' && csv!==data?.csv) {
      $('query').value=''; job=null;
    }
    const config={chunk:budgets[val('chunk')]};
    for(const key of ['slots','capacity','baseMs','prefillRate','decodeMs']) config[key]=val(key);
    worker=new Worker(new URL('./worker.mjs',import.meta.url),{type:'module'});
    worker.onmessage=e=>{
      if(serial!==version) return;
      worker.terminate();
      if(e.data.error) return pending(e.data.error,true);
      data={...e.data.result,csv,config};
      workload=kind;
      $('ready').inert=false;
      $('ready').setAttribute('aria-busy','false');
      $('ready').hidden=false;
      $('state').textContent='';
      $('export').disabled=false;
      page=0;
      const list=[...data.whole.rows].sort((a,b)=>b.maxGap-a.maxGap);
      $('job').replaceChildren(...list.map(row=>new Option(row.id,row.id)));
      if(!list.some(row=>row.id===job)) job=list[0].id;
      $('job').value=job;
      updateSummary(); timeline();
    };
    worker.onerror=()=>{
      if(serial!==version) return;
      worker.terminate();
      pending('Replay stopped. Check that the page is served over HTTP and reload.',true);
    };
    worker.postMessage({csv,config,speed});
  }catch(e){ if(serial===version) pending(e.message,true); }
}

function updateSummary(){
  const a=data.whole,b=data.chunked,limit=val('limit');
  const metrics=[
    ['Replies with pauses > '+limit+' ms',stallCount(a,limit),stallCount(b,limit)],
    ['First token · p95',short(a.metrics.ttft95),short(b.metrics.ttft95)],
    ['Longest pause',short(a.metrics.maxGap),short(b.metrics.maxGap)],
    ['Output tokens / sec',num(a.metrics.throughput),num(b.metrics.throughput)]
  ];
  $('score').innerHTML=metrics.map(([label,whole,chunked])=>`<div class="stat"><small>${label}</small>
    <b>${chunked} <span>chunked</span></b><p>Whole prompt &nbsp; ${whole}</p></div>`).join('');
  const best=bestBudget(data.candidates,limit);
  const current=budgets[val('chunk')];
  const cfg=data.config;
  const slower={...cfg,prefillRate:cfg.prefillRate/2};
  const safe=budgets.filter(chunk=>gapBound({...slower,chunk})<=limit).at(-1);
  const ceiling=value=>num(Math.ceil(value*100)/100)+' ms';
  $('bound').textContent=`At ${num(current)} tokens the model caps pauses at ${ceiling(gapBound(cfg))}. `+
    `Halving the prompt rate changes that bound to ${ceiling(gapBound(slower))}. `+
    (safe ? `The largest tested size guaranteed to stay within ${limit} ms at that slower rate is ${num(safe)} tokens.` :
    'No tested size guarantees this limit at the slower rate.');
  $('apply').disabled=!best || current===best.chunk;
  $('apply').textContent=!best?'No fit':current===best.chunk?'Best fit selected':'Use '+num(best.chunk)+' tokens';
  $('apply').onclick=()=>choose(best.chunk);
  $('guide').textContent='Each bar shows p95 time to first token. '+
    (best?'Of the sizes tested, '+num(best.chunk)+' tokens gave the fastest p95 while keeping every pause at or below '+limit+' ms.':
      'No tested size kept every pause within the limit. Try raising the limit or changing the server settings.');
  const peak=Math.max(...data.candidates.map(x=>x.ttft??0));
  $('options').innerHTML=data.candidates.map(c=>{
    const pass=c.gap<=limit;
    return `<button class="option" aria-pressed="${c.chunk===current}" ${c.unavailable?'disabled':''}>
      <b>${num(c.chunk)}</b><small>tokens</small>${c.unavailable?'<span>Step limit</span>':
      `<i style="--w:${100*c.ttft/peak}%"></i><span>${short(c.ttft)}</span>
       <span class="${pass?'good':'bad'}">${pass?'✓':'×'} ${short(c.gap)} gap</span>`}</button>`;
  }).join('');
  $('options').querySelectorAll('button').forEach((b,i)=>b.onclick=()=>choose(budgets[i]));
  renderRows();
}

function choose(size){
  $('chunk').value=budgets.indexOf(size);
  run();
}

function lane(row,end,label,color){
  const x=t=>t/end*1000;
  const pause=row.pause, count=row.times.length;
  // Collapse coincident pixels on long streams. All underlying times remain exact.
  const marks=[...new Set(row.times.map(t=>Math.round(x(t-row.arrival))))];
  const bars=marks.map(px=>`M${px} 14v31`).join('');
  const box=pause?`<rect x="${x(pause.start)}" width="${x(row.maxGap)}" y="3" height="53" fill="${color}" opacity=".16" rx="3"/>
    <path d="M${x(pause.start)} 6H${x(pause.end)}" stroke="${color}" stroke-width="2" />`:'';
  return `<div class="lane" style="--trace:${color}">
    <div class="label"><span><i class="dot"></i>${label}</span><b>${pause?short(row.maxGap)+' gap':'Single token'}</b></div>
    <div class="signal"><svg viewBox="0 0 1000 59" preserveAspectRatio="none" role="img" aria-label="${label}, ${count} tokens. First at ${short(row.ttft)}, last at ${short(row.latency)}.">
    <path d="M0 30H1000" stroke="#494461" stroke-dasharray="3 4"/>
    <path d="M0 30H${x(row.ttft)}" stroke="#948fac" stroke-width="3"/>
    ${box}<path d="${bars}" fill="none" stroke="${color}" stroke-width="2.5" vector-effect="non-scaling-stroke"/>
    </svg></div></div>`;
}

function timeline(){
  const a=data.whole.rows.find(r=>r.id===job), b=data.chunked.rows.find(r=>r.id===job);
  const end=Math.max(a.latency,b.latency);
  $('context').innerHTML=`<span>${num(a.prompt)} prompt tokens</span><span>${num(a.output)} output tokens</span><span>Times from arrival</span>`;
  $('lanes').innerHTML=lane(a,end,'Whole prompt','#ffac80')+lane(b,end,'Chunked prefill','#82f3c7')+
    '<div class="axis">'+Array.from({length:7},(_,i)=>`<span>${short(end*i/6)}</span>`).join('')+'</div>';
  let description='Each tick marks an output token. ';
  if(a.pause) {
    const p=a.pause;
    description+=`After token ${p.token}, the whole-prompt scheduler ${p.prefill?'processed '+num(p.prefill)+' prompt tokens for '+p.ids.length+' other '+(p.ids.length===1?'request':'requests'):'ran a decode step'} before the next token arrived. `;
    if(p.prefill) description+='The highlighted span includes that wait. ';
  } else description+='A one-token reply has no gap between tokens. ';
  $('story').innerHTML=description+`First token in ${short(a.ttft)} with whole prompts and <strong>${short(b.ttft)} with chunking</strong>.`;
}

function renderRows(){
  const q=$('query').value.trim().toLowerCase(), sort=$('sort').value;
  const list=data.whole.rows.map((a,i)=>({a,b:data.chunked.rows[i]})).filter(({a})=>a.id.toLowerCase().includes(q));
  if(sort==='gap') list.sort((x,y)=>y.a.maxGap-x.a.maxGap);
  if(sort==='diff') list.sort((x,y)=>(y.b.ttft-y.a.ttft)-(x.b.ttft-x.a.ttft));
  const n=Math.ceil(list.length/pageSize),limit=val('limit');
  $('prev').disabled=!page;
  $('next').disabled=page+1>=n;
  $('pagenum').textContent=n?'Page '+(page+1)+' of '+n:'No matches';
  $('requestcount').textContent=list.length+' of '+data.whole.rows.length;
  const shown=list.slice(page*pageSize,(page+1)*pageSize);
  $('body').innerHTML=shown.map(({a,b})=>`<tr class="${job===a.id?'current':''}">
    <td><button></button></td><td>${num(a.prompt)}</td><td>${num(a.output)}</td>
    <td>${num(a.ttft)}</td><td>${num(b.ttft)}</td>
    <td class="${a.maxGap>limit?'warn':''}">${num(a.maxGap)}</td><td class="${b.maxGap>limit?'warn':''}">${num(b.maxGap)}</td></tr>`).join('');
  $('body').querySelectorAll('button').forEach((btn,i)=>{
    btn.textContent=shown[i].a.id;
    btn.onclick=()=>{
      job=btn.textContent; $('job').value=job;timeline();renderRows();
      $('job').focus({preventScroll:true}); document.querySelector('.scope').scrollIntoView({block:'center'});
    };
  });
}

$('about').onclick=()=>$('method').showModal();
$('controls').onsubmit=e=>e.preventDefault();
// Native reset restores form values after the event listeners have returned.
$('controls').onreset=()=>{ job=null; $('query').value=''; $('sort').value='gap'; $('fitStatus').textContent=''; setTimeout(run,0); };
$('controls').oninput=e=>{
  if(e.target.closest('#costs')) $('fitStatus').textContent='';
  if(e.target.id==='limit'){
    controlLabels(); if(!$('ready').hidden && !$('ready').inert) updateSummary();
  } else if(e.target.id!=='file') run();
};
$('file').onchange=run;
$('query').oninput=$('sort').onchange=()=>{page=0;renderRows();};
$('job').onchange=()=>{job=$('job').value;timeline();renderRows();};
$('next').onclick=()=>{page++;renderRows();};
$('prev').onclick=()=>{page--;renderRows();};
$('export').onclick=()=>{
  const blob=new Blob([comparisonCSV(data.whole,data.chunked)],{type:'text/csv'});
  const link=document.createElement('a');
  link.href=URL.createObjectURL(blob);
  link.download='decodelane-'+workload+'-'+budgets[val('chunk')]+'.csv';
  link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),1000);
};
setupCalibration(run);
run();
