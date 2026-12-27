import {test} from 'node:test';
import assert from 'node:assert/strict';
import {defaults, simulate} from '../docs/engine.mjs';

const job = (id, arrival, prompt, output) => ({id, arrival, prompt, output});
const sample = [job('A', 5, 4, 3), job('B', 7, 7, 2), job('C', 7, 1, 1)];
const config = {slots: 3, chunk: 4, capacity: 48, baseMs: 1, prefillRate: 2, decodeMs: 2};

test('whole prompts stall previous decoders until all admissible prompts finish', () => {
  const {rows, steps, metrics} = simulate(sample, {...config, policy: 'whole'});
  // A completes prefill at 8. B takes 4.5 ms and C takes 1.5 ms before
  // the first two-request decode step costs another 5 ms.
  assert.deepEqual(rows.map(r => r.times), [[8, 19, 22], [12.5, 19], [14]]);
  assert.deepEqual(rows.map(r => r.start), [5, 8, 12.5]);
  assert.deepEqual(rows.map(r => r.wait), [0, 1, 5.5]);
  assert.deepEqual(steps.map(s => s.decoders), [[], [], [], ['A', 'B'], ['A']]);
  assert.deepEqual(steps.map(s => s.waiting), [0, 1, 0, 0, 0]);
  assert.deepEqual(steps.map(s => s.reserved), [16, 32, 48, 32, 16]);
  assert.deepEqual(rows.map(r => r.maxGap), [11, 6.5, 0]);
  assert.equal(metrics.ttft50, 5.5);
  assert.equal(metrics.ttft95, 7);
  assert.equal(metrics.gap95, 11);
  assert.equal(metrics.gap50, 6.5);
  assert.equal(metrics.makespan, 17);
  assert.equal(metrics.throughput, 6000 / 17);
});

test('chunked prefill shares one budget across prompts while decoding active jobs', () => {
  const {rows, steps, metrics} = simulate(sample, {...config, policy: 'chunked'});
  assert.deepEqual(rows.map(r => r.times), [[8, 13, 18], [18, 21], [18]]);
  assert.deepEqual(rows.map(r => r.ttft), [3, 11, 11]);
  assert.deepEqual(steps.map(s => s.prefill), [4, 4, 4, 0]);
  assert.deepEqual(steps.map(s => s.decode), [0, 1, 1, 1]);
  assert.deepEqual(steps[2].prefills, [{id: 'B', tokens: 3}, {id: 'C', tokens: 1}]);
  assert.deepEqual(steps[2].decoders, ['A']);
  assert.deepEqual(steps[2].completed, ['A', 'C']);
  assert.deepEqual(steps.map(s => s.emitted), [1, 1, 3, 1]);
  assert.equal(metrics.gap95, 5);
  assert.equal(metrics.peak, 48);
  assert.equal(metrics.ttft95, 11);
  assert.equal(metrics.throughput, 375);
});

test('FIFO never skips a large request to use spare blocks, including on arrival ties', () => {
  const input = [job('Z', 1, 15, 2), job('B', 1, 1, 1), job('A', 0, 2, 3)];
  for (const policy of ['whole', 'chunked']) {
    const {rows, steps} = simulate(input, {...config, policy, chunk: 64, capacity: 32});
    assert.deepEqual(rows.map(r => r.id), ['A', 'Z', 'B']);
    assert.deepEqual(rows.map(r => r.reserved), [16, 32, 16]);
    assert.equal(rows[1].start, rows[0].end);
    assert.equal(rows[2].start, rows[1].end);
    assert.deepEqual(steps.map(s => s.waiting), [0, 2, 2, 1, 1, 0]);
  }
});

test('partial prompts retain blocks and slots until their last output, including output one', () => {
  const jobs = [job('x', 0, 7, 1), job('y', 0, 1, 1)];
  for (const limits of [{capacity: 31}, {slots: 1}]) {
    const {rows, steps, metrics} = simulate(jobs, {...config, ...limits});
    assert.deepEqual(steps.map(s => s.prefill), [4, 3, 1]);
    assert.deepEqual(steps.map(s => s.emitted), [0, 1, 1]);
    assert.equal(rows[1].start, rows[0].end);
    assert.equal(metrics.peak, 16);
    assert.equal(metrics.gap95, 0);
    assert.equal(metrics.gapCount, 0);
  }
  const {rows, steps} = simulate(jobs, {...config, capacity: 32});
  assert.deepEqual(steps.map(s => s.prefill), [4, 4]);
  assert.equal(rows[1].first, rows[0].first);
});

test('throughput excludes time before the first arrival and includes quiet periods', () => {
  const jobs = [job('later', 100, 2, 1), job('early', 50, 2, 1)];
  const {metrics, steps} = simulate(jobs, config);
  assert.deepEqual(steps.map(s => [s.start, s.end]), [[50, 52], [100, 102]]);
  assert.equal(metrics.makespan, 52);
  assert.equal(metrics.throughput, 2000 / 52);
  assert.equal(metrics.wait95, 0);
  assert.equal(metrics.latency95, 2);
});

test('p95 pools every inter-token gap, even when the maximum gap is much larger', () => {
  // 21 gaps on one answer. One stall costs 18 ms and 20 gaps cost 2 ms.
  // The 20th order statistic is 2 ms. The other request has no gap.
  const jobs = [job('long', 0, 1, 22), job('at-boundary', 2, 15, 1)];
  const {metrics, rows} = simulate(jobs, {policy: 'whole', baseMs: 1, prefillRate: 1, decodeMs: 1});
  assert.equal(rows[1].start, 2);
  assert.equal(metrics.gapCount, 21);
  assert.equal(metrics.gap95, 2);
  assert.equal(metrics.maxGap, 18);
  assert.equal(rows[0].gap95, 2);
  assert.equal(rows[1].gap95, 0);
});

test('empty traces and immutable inputs are well defined', () => {
  const {rows, steps, metrics} = simulate([]);
  assert.deepEqual(rows, []);
  assert.deepEqual(steps, []);
  assert.ok(Object.values(metrics).every(n => n === 0));
  const inputs = Object.freeze(sample.map(r => Object.freeze({...r})));
  const options = Object.freeze({...config});
  assert.deepEqual(simulate(inputs, options), simulate(sample, {...config, policy: 'chunked'}));
  assert.ok(Object.isFrozen(defaults));
});

test('reject malformed requests, impossible reservations and excessive work', () => {
  const ok = job('X', 0, 1, 1);
  for (const input of [null, {}, [null], Array(1), [ok, ok], Array(1001)]) {
    assert.throws(() => simulate(input));
  }
  for (const overrides of [
    {id: ' '}, {id: 2}, {id: 'x'.repeat(129)}, {arrival: -1}, {arrival: NaN},
    {prompt: 0}, {prompt: '1'}, {prompt: 1.5}, {output: 0}, {output: Infinity},
  ]) assert.throws(() => simulate([{...ok, ...overrides}]));
  for (const option of [
    null, [], {policy: 'unknown'}, {slots: 0}, {slots: 257}, {chunk: 0}, {chunk: NaN},
    {capacity: 15}, {baseMs: -1}, {decodeMs: -1}, {decodeMs: 0, baseMs: 0},
    {prefillRate: 0}, {prefillRate: '1'}, {baseMS: 1},
  ]) assert.throws(() => simulate([ok], option));
  assert.throws(() => simulate([job('X', 1, 16, 1)], {capacity: 31}), /needs 32/);
  assert.throws(() => simulate([job('X', 0, 100001, 1)], {chunk: 1, capacity: 120000}), /steps/);
  const large = [1, 2, 3].map(i => job(String(i), 0, 1, 90000));
  assert.throws(() => simulate(large, {capacity: 100000}), /output tokens/);
});

test('seeded traces conserve every token, reservation and request at every boundary', () => {
  let state = 47;
  const draw = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n);
  for (let run = 0; run < 60; run++) {
    const input = Array.from({length: 1 + draw(14)}, (_, i) =>
      job(String(i), draw(60) / 2, 1 + draw(29), 1 + draw(12)));
    const options = {slots: 1 + draw(6), chunk: 1 + draw(16), capacity: 48 + draw(100),
      baseMs: 0.5, prefillRate: 4, decodeMs: 0.25};
    for (const policy of ['whole', 'chunked']) {
      const {rows, steps, metrics} = simulate(input, {...options, policy});
      const outstanding = new Map(rows.map(r => [r.id, r.prompt]));
      const emitted = new Map(rows.map(r => [r.id, []]));
      let previous = 0;
      for (const step of steps) {
        assert.ok(step.start >= previous && step.end > step.start);
        previous = step.end;
        const active = rows.filter(r => r.start <= step.start && r.end > step.start);
        const waiting = rows.filter(r => r.arrival <= step.start && r.start > step.start);
        assert.equal(step.waiting, waiting.length);
        assert.equal(step.active, active.length);
        assert.equal(step.reserved, active.reduce((n, r) => n + r.reserved, 0));
        assert.ok(step.active <= options.slots && step.reserved <= options.capacity);
        const decoding = active.filter(r => r.first <= step.start).map(r => r.id);
        assert.deepEqual(step.decoders, policy === 'whole' && step.prefill ? [] : decoding);
        assert.equal(step.decode, step.decoders.length);
        assert.equal(step.prefill, step.prefills.reduce((n, part) => n + part.tokens, 0));
        assert.equal(step.end - step.start, 0.5 + step.prefill / 4 + step.decode / 4);
        if (policy === 'chunked') assert.ok(step.prefill <= options.chunk);
        else assert.ok(step.prefills.length <= 1 && !(step.prefill && step.decode));
        const tokens = [...step.decoders];
        for (const {id, tokens: n} of step.prefills) {
          assert.equal(id, outstanding.keys().next().value);
          const left = outstanding.get(id) - n;
          assert.ok(n > 0 && left >= 0);
          if (left) outstanding.set(id, left);
          else {
            outstanding.delete(id);
            tokens.push(id);
          }
        }
        for (const id of tokens) emitted.get(id).push(step.end);
        assert.equal(tokens.length, step.emitted);
        assert.deepEqual(step.completed, active.filter(r => r.end === step.end).map(r => r.id));
      }
      assert.equal(outstanding.size, 0);
      assert.equal(metrics.peak, Math.max(...steps.map(step => step.reserved)));
      assert.equal(metrics.gapCount, metrics.outputTokens - rows.length);
      for (const row of rows) {
        assert.ok(row.start >= row.arrival && row.first > row.start);
        assert.equal(row.times.length, row.output);
        assert.deepEqual(row.times, emitted.get(row.id));
      }
    }
  }
});
