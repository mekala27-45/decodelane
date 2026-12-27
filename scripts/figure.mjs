// Render the README's case study from the same trace and scheduler as the app.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {defaults, simulate} from '../docs/engine.mjs';
import {parseTrace} from '../docs/trace.mjs';
import {pause} from '../docs/study.mjs';

const id = 'C00101';
const inputs = parseTrace(readFileSync(new URL('../docs/data/code.csv', import.meta.url), 'utf8'));
const ms = value => `${value.toFixed(2)} ms`;
const px = value => Number(value.toFixed(3));
const peach = '#ffac80';
const mint = '#82f3c7';

function inspect(policy) {
  const {rows, steps} = simulate(inputs, {policy});
  const row = rows.find(r => r.id === id);
  const gap = pause(row, steps);
  const work = steps.filter(s => s.start >= row.times[gap.token - 1] && s.end <= row.times[gap.token]);
  return {row, gap, work};
}
const whole = inspect('whole');
const chunked = inspect('chunked');
// The figure explains the *same* pair of tokens in the two schedules.
assert.equal(whole.gap.token, chunked.gap.token);
assert.ok(whole.work.slice(0, -1).every(s => s.prefill && !s.decode));
const decode = whole.work.at(-1);
assert.ok(decode.decode && !decode.prefill);
const prefillMs = decode.start - whole.work[0].start;
const decodeMs = decode.end - decode.start;

const left = 310, right = 1140;
const ticks = Math.ceil(Math.max(whole.row.latency, chunked.row.latency) / 100);
const x = t => px(left + (right - left) * t / (100 * ticks));
const grid = Array.from({length: ticks + 1}, (_, i) => `
    <path d="M${x(100 * i)} 165v223" stroke="#494561" stroke-dasharray="3 6"/>
    <text x="${x(100 * i)}" y="414" text-anchor="middle">${100 * i}${i === ticks ? ' ms' : ''}</text>`).join('');

function lane({row, gap}, label, color, y) {
  const marks = row.times.map((time, i) => `
      <path d="M${x(time - row.arrival)} -23v46"><title>Token ${i + 1} at ${ms(time - row.arrival)}</title></path>`).join('');
  return `
  <g transform="translate(0 ${y})">
    <text x="46" y="-26" font-size="23" font-weight="600">${label}</text>
    <text x="44" y="17" font-size="41" font-weight="700" fill="${color}">${ms(row.maxGap)}</text>
    <text x="46" y="44" fill="#c7c4d9">longest gap</text>
    <path d="M${left} 0H${right}" stroke="#605c79" stroke-width="2"/>
    <rect x="${x(gap.start)}" y="-23" width="${px(x(gap.end) - x(gap.start))}" height="46" fill="${color}" opacity=".13"/>
    <g stroke="${color}" stroke-width="4" stroke-linecap="round">${marks}
    </g>
  </g>`;
}

// Expand the longest whole-prompt pause to show the time spent in each step.
const barX = t => px(46 + 1108 * (t - whole.work[0].start) / whole.row.maxGap);
const bars = whole.work.map((step, i) => {
  const fill = step.decode ? mint : i % 2 ? '#dc7e5a' : peach;
  const label = step.decode ? `${step.decode} decoders` : `Prefill ${step.prefills[0].id}`;
  return `
    <rect x="${barX(step.start)}" y="518" width="${px(barX(step.end) - barX(step.start))}" height="24" fill="${fill}"><title>${label} · ${ms(step.end - step.start)}</title></rect>`;
}).join('');

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 610" width="1200" height="610" role="img" aria-labelledby="title desc">
  <title id="title">DecodeLane · Simulated output for request ${id}</title>
  <desc id="desc">Between tokens ${whole.gap.token} and ${whole.gap.token + 1}, whole prompts delayed the next token by ${ms(whole.row.maxGap)}. With a ${defaults.chunk}-token prefill budget the gap was ${ms(chunked.row.maxGap)}. Timing uses model assumptions.</desc>
  <rect width="1200" height="610" rx="24" fill="#211e36"/>
  <g font-family="Inter, Segoe UI, Arial, sans-serif" font-size="19" fill="#f8f7ff">
  <g transform="translate(46 28)">
    <rect width="40" height="40" rx="10" fill="#6446ec"/>
    <path d="M9 9h11a11 11 0 0 1 0 22H9v-5h11a6 6 0 0 0 0-12H9z" fill="#fff"/>
    <path d="M9 18h12v4H9z" fill="#bcffcf"/>
    <text x="54" y="29" font-size="27" font-weight="700">DecodeLane</text>
  </g>
  <text x="1154" y="55" text-anchor="end" fill="#d3caff" font-size="17" font-weight="600" letter-spacing="2">SIMULATION  ·  AZURE CODE  ·  ${id}</text>
  <text x="44" y="126" font-size="44" font-weight="700" letter-spacing="-1">One reply, two schedules</text>
  <text x="1154" y="124" text-anchor="end" fill="#c7c4d9">Each mark shows one output token after arrival.</text>
  <g fill="#c7c4d9">${grid}
  </g>${lane(whole, 'Whole prompts', peach, 216)}
  <text x="${x((whole.gap.start + whole.gap.end) / 2)}" y="187" text-anchor="middle" fill="${peach}" font-weight="600">${whole.gap.ids.length} prompts before token ${whole.gap.token + 1}</text>
  ${lane(chunked, `${defaults.chunk}-token chunks`, mint, 342)}
  <text x="${x(chunked.row.latency) + 26}" y="326" fill="${mint}" font-weight="600">All ${chunked.row.output} tokens by ${ms(chunked.row.latency)}</text>
  <path d="M46 447H1154" stroke="#504a69"/>
  <text x="46" y="493" font-size="26" font-weight="600">Inside the ${ms(whole.row.maxGap)} pause</text>
  <g stroke="#211e36" stroke-width="2">${bars}
  </g>
  <text x="46" y="577" fill="${peach}">${whole.gap.ids.length} prefills · ${whole.gap.prefill.toLocaleString('en-US')} prompt tokens · ${ms(prefillMs)}</text>
  <text x="1154" y="577" text-anchor="end" fill="${mint}">Decode for ${decode.decode} streams · ${ms(decodeMs)}</text>
  </g>
</svg>
`;

const path = new URL('../docs/figure.svg', import.meta.url);
if (process.argv.includes('--check')) {
  assert.equal(readFileSync(path, 'utf8'), svg, 'Stale figure. Run node scripts/figure.mjs');
} else {
  writeFileSync(path, svg);
}
