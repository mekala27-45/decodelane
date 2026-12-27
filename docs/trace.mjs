// A deliberately narrow numeric interchange format shared by the UI and CLI.
const header = 'id,arrival,prompt,output';
export const maxBytes = 256 * 1024;

export function parseTrace(csv) {
  if (typeof csv !== 'string' || csv.length > maxBytes)
    throw new Error('Provide a CSV no larger than 256 KiB.');
  const lines = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  if (lines.shift() !== header) throw new Error('Expected the header '+header+'.');
  if (!lines.length || lines.length > 1000) throw new Error('Supply 1 to 1,000 requests.');
  const seen = new Set();
  let total = 0;
  const rows = lines.map((line,i) => {
    const values = line.split(',').map(v=>v.trim());
    const [id,arrival,prompt,output] = values;
    const bad = message => { throw new Error('Line '+(i+2)+': '+message); };
    if (values.length !== 4) bad('expected four unquoted fields.');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(id) || seen.has(id))
      bad('use a unique ID of 1–40 letters, digits, dots, hyphens or underscores, starting with a letter or digit.');
    seen.add(id);
    if (!/^\d+(?:\.\d{1,6})?$/.test(arrival) || Number(arrival)>86400000)
      bad('arrival must be milliseconds within a 24-hour window.');
    if (!/^\d+$/.test(prompt) || Number(prompt)<1 || Number(prompt)>1048576)
      bad('prompt must be a positive integer up to 1,048,576 tokens.');
    if (!/^\d+$/.test(output) || Number(output)<1 || Number(output)>100000)
      bad('output must be a positive integer up to 100,000 tokens.');
    total += Number(output);
    if (total>250000) bad('the trace exceeds 250,000 output tokens.');
    return {id,arrival:Number(arrival),prompt:Number(prompt),output:Number(output)};
  });
  rows.sort((a,b)=>a.arrival-b.arrival);
  const start=rows[0].arrival;
  return rows.map(row=>({...row,arrival:row.arrival-start}));
}

export function atSpeed(rows,speed) {
  if (!Number.isFinite(speed) || speed<0.1 || speed>100)
    throw new Error('Replay speed must be between 0.1 and 100.');
  return rows.map(row=>({...row,arrival:row.arrival/speed}));
}

export function stallCount(result, limit=50) {
  return result.rows.filter(row=>row.maxGap>limit).length;
}

export function comparisonCSV(left,right) {
  const byID=new Map(right.rows.map(row=>[row.id,row]));
  const csv=['id,arrival_ms,prompt,output,whole_ttft_ms,chunked_ttft_ms,whole_max_gap_ms,chunked_max_gap_ms,whole_latency_ms,chunked_latency_ms'];
  for(const a of left.rows) {
    const b=byID.get(a.id);
    csv.push([a.id,a.arrival,a.prompt,a.output,a.ttft,b.ttft,a.maxGap,b.maxGap,a.latency,b.latency].join(','));
  }
  return csv.join('\r\n')+'\r\n';
}
