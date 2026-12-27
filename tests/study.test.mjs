import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {defaults, simulate} from '../docs/engine.mjs';
import {parseTrace} from '../docs/trace.mjs';
import {bestBudget, budgets, compare, gapBound, pause, summary} from '../docs/study.mjs';

const job = (id, arrival, prompt, output) => ({id, arrival, prompt, output});
const code = parseTrace(readFileSync(new URL('../docs/data/code.csv', import.meta.url), 'utf8'));

test('sweep ranks only feasible measurements, then breaks ties by gap and budget', () => {
  const candidates = Object.freeze([
    {chunk: 2048, ttft: 1, gap: 50.001},
    {chunk: 512, ttft: 2, gap: 50},
    {chunk: 256, ttft: 2, gap: 45},
    {chunk: 128, ttft: 2, gap: 45},
    {chunk: 64, ttft: 3, gap: 30},
    {chunk: 1024, ttft: 0, gap: 0, unavailable: true},
  ]);
  assert.equal(bestBudget(candidates, 50).chunk, 128);
  assert.equal(bestBudget(candidates, 30).chunk, 64);
  assert.equal(bestBudget(candidates, 29), null);
  assert.equal(bestBudget([], 10), null);
});

test('budget changes reuse the same scaled arrivals and timing assumptions', () => {
  const jobs = [job('a', 0, 150, 5), job('b', 10, 310, 2)];
  const config = {...defaults, slots: 2, chunk: 256, baseMs: 0.5, prefillRate: 16, decodeMs: 1};
  const {whole, chunked, candidates} = compare(jobs, config, 2);
  assert.equal(whole.rows[1].arrival, 5);
  assert.equal(chunked.rows[1].arrival, 5);
  assert.equal(jobs[1].arrival, 10);
  assert.deepEqual(candidates.map(c => c.chunk), budgets);
  for (const {chunk, ttft, gap} of candidates) {
    const scaled = [job('a', 0, 150, 5), job('b', 5, 310, 2)];
    const {metrics} = simulate(scaled, {...config, chunk});
    assert.equal(ttft, metrics.ttft95);
    assert.equal(gap, metrics.maxGap);
  }
});

test('an overlong sweep candidate cannot win or invalidate the others', () => {
  const jobs = Array.from({length: 7}, (_, i) => job(String(i), 0, 920000, 1));
  const result = compare(jobs, {...defaults, chunk: 2048, capacity: 1048576});
  assert.deepEqual(result.candidates[0], {chunk: 64, unavailable: true});
  assert.equal(bestBudget(result.candidates, 0).chunk, 2048);
  assert.throws(() => compare(jobs, {...defaults, capacity: 16}), /capacity/);
});

test('the illustration traces the actual interval between consecutive tokens of C00101', () => {
  const {whole, chunked, candidates} = compare(code, defaults);
  const inspect = run => pause(run.rows.find(r => r.id === 'C00101'), run.steps);
  assert.deepEqual(inspect(whole), {
    token: 1, start: 3.90625, end: 464.84375, prefill: 14110, decode: 8, count: 8,
    ids: ['C00102', 'C00103', 'C00104', 'C00105', 'C00106', 'C00107', 'C00108'],
  });
  assert.deepEqual(inspect(chunked), {
    token: 1, start: 3.90625, end: 10.40625, prefill: 128, decode: 1, count: 1, ids: ['C00102'],
  });
  assert.equal(bestBudget(candidates, 50).chunk, 1024);
  assert.equal(bestBudget(candidates, 5), null);
  assert.ok(chunked.metrics.maxGap < gapBound(defaults));
});

test('a later stall excludes the work before the preceding output token', () => {
  const jobs = [job('a', 1, 2, 3), job('b', 4, 10, 1)];
  const {rows, steps} = simulate(jobs, {policy: 'whole', baseMs: 1, prefillRate: 2, decodeMs: 1});
  // a emits at 3 and 5. b arrives mid-step and occupies the server from 5 to 11.
  assert.deepEqual(pause(rows[0], steps), {
    token: 2, start: 4, end: 12, prefill: 10, decode: 1, count: 2, ids: ['b'],
  });
});

test('only time after the first emission contributes, including shared partial prefills', () => {
  const jobs = [job('a', 40, 4, 3), job('b', 42, 5, 1), job('c', 43, 1, 1)];
  const {rows, steps} = simulate(jobs, {chunk: 4, prefillRate: 2, baseMs: 1, decodeMs: 2});
  // a emits at 43, 48, 52. b completes its remaining token after the first gap.
  assert.deepEqual(pause(rows[0], steps), {
    token: 1, start: 3, end: 8, prefill: 4, decode: 1, count: 1, ids: ['b'],
  });
  assert.equal(pause(rows[1], steps), null);
  assert.equal(pause(rows[2], steps), null);
});

test('an equal pause selects its first occurrence and the stall cutoff is strict', () => {
  const jobs = [job('a', 0, 1, 4)];
  const {rows, steps} = simulate(jobs);
  assert.equal(pause(rows[0], steps).token, 1);
  assert.equal(summary(jobs, 'chunked', 128, 2.5).stalls, 0);
  assert.equal(summary(jobs, 'chunked', 128, 2.49).stalls, 1);
  const one = compare([job('a', 0, 180, 1)], defaults);
  assert.equal(one.chunked.metrics.gapCount, 0);
  assert.equal(one.candidates.every(c => c.gap === 0), true);
});

test('each live chunked stream emits once per step within the analytic pause bound', () => {
  const jobs = [job('a', 0, 2, 4), job('b', 0, 2, 4), job('c', 0, 4, 2)];
  for (const slots of [1, 3]) {
    for (const decodeMs of [1, 4]) {
      const config = {policy: 'chunked', chunk: 4, slots, prefillRate: 2, baseMs: 1, decodeMs};
      // The fixture attains the ceiling for both mixed and decode-only steps.
      const bound = gapBound(config);
      const {rows, steps, metrics} = simulate(jobs, config);
      assert.equal(metrics.maxGap, bound);
      for (const row of rows) {
        assert.equal(pause(row, steps).count, 1);
        assert.ok(row.maxGap <= bound);
      }
    }
  }
});
