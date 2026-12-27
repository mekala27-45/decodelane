// Synthetic timing example, not device measurements. Replay every Code request
// at its recorded arrival time with a 64-token completion limit, as for short
// inline suggestions. Without a limit, a single 697-token response near the
// end of this trace makes the last fifth almost entirely decode-only.
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {simulate} from '../docs/engine.mjs';
import {parseTrace} from '../docs/trace.mjs';

const source = new URL('../docs/data/code.csv', import.meta.url);
const target = new URL('../docs/data/steps.csv', import.meta.url);
const requests = parseTrace(readFileSync(source, 'utf8'));
const {steps} = simulate(requests.map(r => ({...r, output: Math.min(r.output, 64)})), {
  policy: 'chunked', chunk: 128, slots: 8, capacity: 16384,
  baseMs: 3.5, decodeMs: 0.8, prefillRate: 20,
});

function generator(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

// Divide the entire step sequence into 125 equal intervals. Sample a position
// uniformly in each, without inspecting step type or duration. Keep time order
// so the last 25 rows reflect the later traffic mix, with the same cost model.
// Use a separate stream for zero-mean triangular jitter of up to 0.25 ms.
const count = 125;
assert.ok(steps.length >= count);
const sample = generator(42);
const noise = generator(2026);
const lines = ['prefill,decode,duration_ms'];
for (let i = 0; i < count; i++) {
  const index = Math.floor((i + sample()) * steps.length / count);
  const {prefill, decode, start, end} = steps[index];
  const duration = end - start + (noise() - noise()) * 0.25;
  lines.push(`${prefill},${decode},${duration.toFixed(3)}`);
}

const csv = lines.join('\n') + '\n';
if (process.argv.includes('--check')) {
  assert.equal(readFileSync(target, 'utf8'), csv, 'Regenerate the synthetic calibration example');
} else {
  writeFileSync(target, csv);
}
