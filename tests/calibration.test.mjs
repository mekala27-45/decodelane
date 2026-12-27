import test from 'node:test';
import assert from 'node:assert/strict';
import {calibrate, parseSteps} from '../docs/calibration.mjs';
import {simulate} from '../docs/engine.mjs';

const header = 'prefill,decode,duration_ms';
const csv = (n, line = '0,1,0.3') => [header, ...Array(n).fill(line)].join('\n');
const step = (prefill, decode, durationMs) => ({prefill, decode, durationMs});
const design = [[0, 1], [100, 0], [200, 1], [100, 2]];
const samples = (n, base = 1.5, rate = 100, cost = 0.25, pairs = design) =>
  Array.from({length: n}, (_, i) => {
    const [p, d] = pairs[i % pairs.length];
    return step(p, d, base + p / rate + d * cost);
  });
const near = (actual, expected, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, actual + ' differs from ' + expected);

test('strict CSV preserves step order, numeric units and inclusive endpoints', () => {
  const text = '\uFEFF' + csv(14).replaceAll('\n', '\r\n') + '\r\n1048576,256,6e4\r\n';
  const rows = parseSteps(text);
  assert.equal(rows.length, 15);
  assert.deepEqual(rows[0], step(0, 1, 0.3));
  assert.deepEqual(rows.at(-1), step(1048576, 256, 60000));
  assert.equal(parseSteps(csv(5000, '1,0,.125')).length, 5000);
});

test('reject ambiguous CSV, invalid counts, idle steps and non-finite measurements', () => {
  assert.throws(() => parseSteps(null), /CSV/);
  for (const n of [14, 5001]) assert.throws(() => parseSteps(csv(n)), /15 to 5,000/);
  for (const bad of ['decode,prefill,duration_ms', header + ' ', ' ' + header])
    assert.throws(() => parseSteps(csv(15).replace(header, bad)), /header/);
  for (const bad of ['', '1,0', '1,0,3,', '1,0,"3"', '-1,1,1', '1.5,1,1', '1048577,0,1',
    '1,257,1', '1,-1,2', '1,0.5,2', '0,0,2', '1,0,', '1,0,Infinity', '1,0,NaN', '1,0,0',
    '1,0,60000.01', '1,0,-1', '1,0,1e309', '1,0,1e-999', '1,0,0xF', '1,0,2ms']) {
    assert.throws(() => parseSteps(csv(13) + '\n' + bad + '\n1,2,3'), /Line 15:/, bad);
  }
});

test('calibrate validates even the suffix when called directly without CSV', () => {
  assert.throws(() => calibrate(''), /array/);
  assert.throws(() => calibrate(samples(14)), /15 to 5,000/);
  assert.throws(() => calibrate(samples(5001)), /15 to 5,000/);
  for (const bad of [null, {}, step(0, 0, 1), step(-1, 2, 3), step(1, '1', 5), step(2, 3, NaN)])
    assert.throws(() => calibrate([...samples(14), bad]), /Line 16:/);
});

test('hold out the last ceil(20%) with no refit and measure signed prediction bias', () => {
  const train = samples(12);
  // All four predictions are 2 ms, while the engine defaults predict 3 ms.
  const test = [1, 2, 2, 7].map(t => step(0, 2, t));
  const rows = Object.freeze([...train, ...test].map(Object.freeze));
  const report = calibrate(rows);
  assert.equal(report.trainCount, 12);
  assert.equal(report.testCount, 4);
  near(report.settings.baseMs, 1.5);
  near(report.settings.prefillRate, 100);
  near(report.settings.decodeMs, 0.25);
  near(report.maeMs, 1.5);
  near(report.biasMs, -1);
  near(report.p95ErrorMs, 5);
  near(report.baselineMaeMs, 2);
  const shifted = calibrate([...train, ...samples(4, 450, 1, 3)]);
  assert.deepEqual(shifted.settings, report.settings);
  assert.ok(shifted.maeMs > 400);
});

test('p95 uses the nearest rank of absolute errors, not the maximum or signed error', () => {
  const rows = samples(100);
  for (let i = 0; i < 20; i++) rows[80 + i].durationMs += (7 * i) % 20;
  const result = calibrate(rows);
  near(result.p95ErrorMs, 18);
  near(result.maeMs, 9.5);
  near(result.biasMs, -9.5);
});

test('NNLS refits base and prefill when the unconstrained decode cost is negative', () => {
  // At p = 10 and 30, group means are 5 and 8.5 ms. With decode pinned to
  // zero, the fitted line through those means is 3.25 + 0.175p.
  const pairs = [[10, 1], [10, 3], [30, 2], [30, 4]];
  const report = calibrate(samples(20, 4, 5, -0.5, pairs));
  assert.equal(report.settings.decodeMs, 0);
  near(report.settings.prefillRate, 1 / 0.175);
  near(report.settings.baseMs, 3.25);
  near(report.maeMs, 0.5);
  near(report.biasMs, 0);
});

test('training alone must identify all three coefficients even if test steps add variation', () => {
  for (const pairs of [[[0, 1], [0, 2]], [[7, 2], [7, 3]], [[1, 0], [2, 0]],
    [[1, 1], [3, 2], [5, 3]], [[1000001, 1], [1000002, 2], [1000003, 3]]]) {
    const train = samples(12, 1, 100, 1, pairs);
    assert.throws(() => calibrate([...train, ...samples(3)]), /Rank-deficient/);
  }
});

test('scaled QR resolves a one-token perturbation on near-million-token prompts', () => {
  const pairs = [[1048001, 1], [1048002, 2], [1048003, 3], [1048005, 4]];
  const fit = calibrate(samples(5000, 1, 256, 2, pairs));
  near(fit.settings.baseMs, 1, 1e-4);
  near(fit.settings.prefillRate, 256, 1e-5);
  near(fit.settings.decodeMs, 2, 1e-9);
  near(fit.maeMs, 0, 1e-9);
});

test('enforce UI timing bounds including zero slope and inclusive endpoints', () => {
  for (const [base, rate, cost, name] of [[0.009, 100, 1, 'baseMs'], [1001, 100, 0, 'baseMs'],
    [1, 0.09, 1, 'prefillRate'], [1, 10001, 1, 'prefillRate'], [1, Infinity, 1, 'prefillRate'],
    [1, 100, 1001, 'decodeMs']]) {
    assert.throws(() => calibrate(samples(20, base, rate, cost)), new RegExp(name));
  }
  for (const [base, rate, cost] of [[0.01, 0.1, 0], [1000, 10000, 1000]]) {
    const {settings} = calibrate(samples(20, base, rate, cost));
    near(settings.baseMs, base);
    near(settings.prefillRate, rate, 1e-6);
    near(settings.decodeMs, cost);
  }
});

test('iteration measurements round-trip through calibration and scheduler replay', () => {
  const requests = [
    {id: 'a', arrival: 0, prompt: 19, output: 17},
    {id: 'b', arrival: 3, prompt: 540, output: 9},
    {id: 'c', arrival: 5, prompt: 753, output: 24},
  ];
  const {steps} = simulate(requests, {baseMs: 3.5, prefillRate: 16, decodeMs: 0.75});
  const lines = steps.map(s => [s.prefill, s.decode, s.end - s.start].join(','));
  const report = calibrate(parseSteps([header, ...lines].join('\n')));
  const replay = simulate(requests, report.settings);
  near(report.maeMs, 0);
  assert.ok(report.baselineMaeMs > 1);
  assert.equal(replay.steps.length, steps.length);
  replay.steps.forEach((s, i) => near(s.end, steps[i].end));
});
