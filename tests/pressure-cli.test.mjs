import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';

const run = (...args) => spawnSync(process.execPath, ['pressure-cli.mjs', ...args], {
  cwd: new URL('../', import.meta.url),
  encoding: 'utf8',
});

test('pressure CLI default hand case JSON matches expected metrics', () => {
  const result = run('--json');
  assert.equal(result.status, 0, result.stderr);
  const obj = JSON.parse(result.stdout);
  assert.equal(obj.simulated, true);
  assert.equal(obj.synthetic, true);
  assert.equal(obj.workload, 'hand');
  assert.equal(obj.settings.capacity, 9);
  assert.equal(obj.metrics.fifo.evictions, 0);
  assert.equal(obj.metrics.recompute.evictions, 1);
  assert.equal(obj.metrics.recompute.peakLiveKv, 9);
  assert.equal(obj.metrics.recompute.recomputedTokens, 3);
  assert.equal(obj.metrics.recompute.steps, 7);
  assert.equal(obj.metrics.swap.evictions, 1);
  assert.equal(obj.metrics.swap.peakLiveKv, 9);
  assert.equal(obj.metrics.swap.swapOutTokens, 3);
  assert.equal(obj.metrics.swap.swapInTokens, 3);
  assert.equal(obj.metrics.swap.steps, 7);
  assert.equal(obj.ledger.recompute.length, 2);
  assert.equal(obj.ledger.swap.length, 2);
});

test('pressure CLI control preset shows zero evictions across all policies', () => {
  const result = run('--preset', 'control', '--json');
  assert.equal(result.status, 0, result.stderr);
  const obj = JSON.parse(result.stdout);
  assert.equal(obj.settings.capacity, 13);
  assert.equal(obj.metrics.fifo.evictions, 0);
  assert.equal(obj.metrics.recompute.evictions, 0);
  assert.equal(obj.metrics.swap.evictions, 0);
  assert.equal(obj.metrics.recompute.peakLiveKv, 13);
});

test('pressure CLI supports custom timing overrides and table output', () => {
  const result = run('--preset', 'hand', '--prefill-rate', '8', '--swap-out-rate', '64', '--swap-in-rate', '64', '--json');
  assert.equal(result.status, 0, result.stderr);
  const obj = JSON.parse(result.stdout);
  assert.equal(obj.breakeven.winner, 'swap');
  assert.ok(obj.metrics.swap.makespanMs < obj.metrics.recompute.makespanMs);

  const table = run('--preset', 'burst');
  assert.equal(table.status, 0, table.stderr);
  assert.match(table.stdout, /DecodeLane KV Pressure Lab/);
  assert.match(table.stdout, /recompute/);
  assert.match(table.stdout, /swap/);
});

test('pressure CLI rejects impossible capacity and invalid flags cleanly', () => {
  for (const args of [
    ['--capacity', '7'],
    ['--preset', 'unknown'],
    ['--capacity', 'abc'],
    ['--capacity', '9', '--capacity', '10'],
    ['--preset', 'hand', 'docs/data/code.csv'],
    ['--nope'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /DecodeLane pressure CLI:/);
    assert.equal(result.stdout, '');
  }
});
