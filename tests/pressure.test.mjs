import {test} from 'node:test';
import assert from 'node:assert/strict';
import {
  comparePressure,
  parsePressureTrace,
  presets,
  pressureComparisonCSV,
  pressureDefaults,
  simulatePressure,
  swapBreakeven,
} from '../docs/pressure-engine.mjs';

const req = (id, arrival, prompt, output) => ({id, arrival, prompt, output});

test('corrected hand case: capacity 9, A(1,5,3), B(2,3,2) under recompute and swap', () => {
  const {requests, capacity} = presets.hand;
  assert.equal(capacity, 9);
  assert.deepEqual(requests, [req('A', 1, 5, 3), req('B', 2, 3, 2)]);

  const cmp = comparePressure(requests, {
    capacity: 9, slots: 8, baseMs: 2, prefillRate: 32, decodeMs: 0.5,
    swapOutRate: 16, swapInRate: 16,
  });

  // Dynamic recompute exact step-by-step verification (7 steps)
  const rec = cmp.recompute;
  assert.equal(rec.steps.length, 7);
  assert.deepEqual(rec.steps.map(s => s.step), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(rec.steps.map(s => s.usedKv), [5, 9, 7, 8, 3, 4, 5]);
  assert.deepEqual(rec.steps.map(s => s.pressure), [false, false, true, false, false, false, false]);
  assert.deepEqual(rec.steps.map(s => s.emitted), [0, 1, 1, 1, 0, 1, 1]);
  assert.equal(rec.steps[1].entries.find(e => e.id === 'A').kv, 6);
  assert.equal(rec.steps[1].entries.find(e => e.id === 'B').kv, 3);
  assert.equal(rec.steps[2].entries.find(e => e.id === 'B').role, 'evicted');
  assert.equal(rec.steps[2].entries.find(e => e.id === 'B').evictedKv, 3);
  assert.deepEqual(rec.steps[3].completed, ['A']);
  assert.equal(rec.steps[4].entries.find(e => e.id === 'B').role, 'restore');
  assert.equal(rec.steps[4].entries.find(e => e.id === 'B').kv, 3);
  assert.deepEqual(rec.steps[6].completed, ['B']);
  assert.equal(rec.metrics.evictions, 1);
  assert.equal(rec.metrics.restores, 1);
  assert.equal(rec.metrics.evictedTokens, 3);
  assert.equal(rec.metrics.recomputedTokens, 3);
  assert.equal(rec.metrics.swapOutTokens, 0);
  assert.equal(rec.metrics.swapInTokens, 0);
  assert.equal(rec.metrics.peakLiveKv, 9);
  assert.equal(rec.ledger.length, 2);
  assert.equal(rec.ledger[0].type, 'evict');
  assert.equal(rec.ledger[0].id, 'B');
  assert.equal(rec.ledger[0].tokens, 3);
  assert.equal(rec.ledger[0].emittedSoFar, 0);
  assert.equal(rec.ledger[0].step, 3);
  assert.equal(rec.ledger[1].type, 'restore');
  assert.equal(rec.ledger[1].id, 'B');
  assert.equal(rec.ledger[1].tokens, 3);
  assert.equal(rec.ledger[1].step, 5);

  // Exact timings for recompute
  // s1: 2 + 5/32 = 2.15625 (end 2.15625)
  // s2: 2 + 3/32 + 0.5 = 2.59375 (end 4.75)
  // s3: 2 + 0.5 = 2.5 (end 7.25)
  // s4: 2 + 0.5 = 2.5 (end 9.75)
  // s5: 2 + 3/32 = 2.09375 (end 11.84375)
  // s6: 2 + 0.5 = 2.5 (end 14.34375)
  // s7: 2 + 0.5 = 2.5 (end 16.84375)
  assert.equal(rec.metrics.makespanMs, 16.84375);
  const recB = rec.rows.find(r => r.id === 'B');
  assert.equal(recB.firstStep, 6);
  assert.equal(recB.doneStep, 7);
  assert.equal(recB.ttftSteps, 5);
  assert.equal(recB.ttftMs, 12.1875);
  assert.equal(recB.maxGapSteps, 1);
  assert.equal(recB.maxGapMs, 2.5);

  // Dynamic host swap exact verification
  const sw = cmp.swap;
  assert.equal(sw.steps.length, 7);
  assert.deepEqual(sw.steps.map(s => s.usedKv), [5, 9, 7, 8, 3, 4, 5]);
  assert.equal(sw.metrics.evictions, 1);
  assert.equal(sw.metrics.restores, 1);
  assert.equal(sw.metrics.evictedTokens, 3);
  assert.equal(sw.metrics.recomputedTokens, 0);
  assert.equal(sw.metrics.swapOutTokens, 3);
  assert.equal(sw.metrics.swapInTokens, 3);
  assert.equal(sw.metrics.peakLiveKv, 9);
  assert.equal(sw.steps[2].entries.find(e => e.id === 'B').heldOnHost, 3);
  // s3: 2 + 0.5 + 3/16 = 2.6875; s5: 2 + 3/16 = 2.1875; total = 17.125
  assert.equal(sw.metrics.makespanMs, 17.125);
  const swB = sw.rows.find(r => r.id === 'B');
  assert.equal(swB.ttftMs, 12.46875);
  assert.equal(swB.maxGapMs, 2.5);

  // FIFO whole-reservation comparison: reserves 8 (A) and 5 (B), so B waits until step 5.
  // Unlike recompute, FIFO does NOT prefill B on step 2 (saves 3/32 = 0.09375 ms).
  // s1: 2 + 5/32 = 2.15625 (end 2.15625, B arrivalMs = 2.15625)
  // s2: 2 + 0.5 = 2.5 (end 4.65625)
  // s3: 2 + 0.5 = 2.5 (end 7.15625)
  // s4: 2 + 0.5 = 2.5 (end 9.65625)
  // s5: 2 + 3/32 = 2.09375 (end 11.75)
  // s6: 2 + 0.5 = 2.5 (end 14.25, B firstMs = 14.25)
  // s7: 2 + 0.5 = 2.5 (end 16.75)
  // B ttftMs = 14.25 - 2.15625 = 12.09375
  const fi = cmp.fifo;
  assert.equal(fi.steps.length, 7);
  assert.equal(fi.metrics.evictions, 0);
  assert.equal(fi.metrics.peakLiveKv, 8);
  assert.equal(fi.metrics.peakReservedKv, 8);
  assert.equal(fi.metrics.maxStrandedKv, 3); // step 1: reserved 8 - live 5 = 3
  const fiB = fi.rows.find(r => r.id === 'B');
  assert.equal(fiB.firstStep, 6);
  assert.equal(fiB.doneStep, 7);
  assert.equal(fiB.ttftSteps, 5);
  assert.equal(fiB.ttftMs, 12.09375);
  assert.equal(fiB.maxGapSteps, 1);
  assert.equal(fiB.maxGapMs, 2.5);

  const pairedB = cmp.paired.find(p => p.id === 'B');
  // recompute - fifo = 12.1875 - 12.09375 = 0.09375 (exact 3/32 ms wasted s2 prefill)
  assert.equal(pairedB.recomputeTtftDeltaMs, 0.09375);
  // swap - fifo = 12.46875 - 12.09375 = 0.375 (exact 3/8 ms: 3/16 out + 3/16 in)
  assert.equal(pairedB.swapTtftDeltaMs, 0.375);
});

test('no-pressure control (capacity 13) produces zero evictions and identical metrics across policies', () => {
  const {requests, capacity} = presets.control;
  assert.equal(capacity, 13);
  const cmp = comparePressure(requests, {capacity: 13});
  for (const name of ['fifo', 'recompute', 'swap']) {
    const r = cmp[name];
    assert.equal(r.steps.length, 4);
    assert.deepEqual(r.steps.map(s => s.usedKv), [5, 9, 11, 13]);
    assert.equal(r.metrics.evictions, 0);
    assert.equal(r.metrics.restores, 0);
    assert.equal(r.metrics.evictedTokens, 0);
    assert.equal(r.metrics.recomputedTokens, 0);
    assert.equal(r.metrics.swapOutTokens, 0);
    assert.equal(r.metrics.swapInTokens, 0);
    assert.equal(r.metrics.peakLiveKv, 13);
    assert.equal(r.ledger.length, 0);
  }
  for (const p of cmp.paired) {
    assert.equal(p.recomputeTtftDeltaMs, 0);
    assert.equal(p.swapTtftDeltaMs, 0);
    assert.equal(p.recomputeGapDeltaMs, 0);
    assert.equal(p.swapGapDeltaMs, 0);
    assert.equal(p.swapVsRecomputeGapDeltaMs, 0);
  }
});

test('adversarial case 1: mid-stream eviction counts already emitted tokens', () => {
  // A(1,3,4), B(2,2,3), capacity 8
  // S1: A prefills 3 (emitted 0)
  // S2: A decodes -> 4 (emitted 1), B prefills 2 (emitted 0), used 6
  // S3: A decodes -> 5 (emitted 2), B decodes -> 3 (emitted 1), used 8
  // S4: need 6+4=10 > 8 -> evict B holding 3 (2 prompt + 1 emitted); A decodes -> 6
  // S5: A decodes -> 7 (emitted 4, done)
  // S6: B restores 3
  // S7-S8: B decodes remaining 2 tokens -> 4, 5 (done)
  const workload = [req('A', 1, 3, 4), req('B', 2, 2, 3)];
  for (const policy of ['recompute', 'swap']) {
    const r = simulatePressure(workload, {policy, capacity: 8, slots: 8});
    assert.equal(r.steps.length, 8);
    assert.deepEqual(r.steps.map(s => s.usedKv), [3, 6, 8, 6, 7, 3, 4, 5]);
    assert.equal(r.metrics.evictions, 1);
    assert.equal(r.metrics.restores, 1);
    assert.equal(r.metrics.evictedTokens, 3);
    assert.equal(r.metrics.peakLiveKv, 8);
    assert.equal(r.ledger[0].type, 'evict');
    assert.equal(r.ledger[0].id, 'B');
    assert.equal(r.ledger[0].tokens, 3);
    assert.equal(r.ledger[0].emittedSoFar, 1);
    assert.equal(r.ledger[0].step, 4);
    assert.equal(r.ledger[1].type, 'restore');
    assert.equal(r.ledger[1].step, 6);
    if (policy === 'recompute') {
      assert.equal(r.metrics.recomputedTokens, 3);
      assert.equal(r.metrics.swapOutTokens, 0);
      assert.equal(r.metrics.swapInTokens, 0);
    } else {
      assert.equal(r.metrics.swapOutTokens, 3);
      assert.equal(r.metrics.swapInTokens, 3);
      assert.equal(r.metrics.recomputedTokens, 0);
    }
  }
});

test('adversarial case 2: simultaneous completion and admission boundary with zero idle gap', () => {
  // A(1,4,2) completes end of S3 holding 6; B(3,4,1) arrives S3, waits for S4 release, no idle gap.
  const workload = [req('A', 1, 4, 2), req('B', 3, 4, 1)];
  const cmp = comparePressure(workload, {capacity: 6, slots: 8, baseMs: 2, prefillRate: 32, decodeMs: 0.5});
  for (const policy of ['fifo', 'recompute', 'swap']) {
    const r = cmp[policy];
    assert.deepEqual(r.steps.map(s => s.step), [1, 2, 3, 4, 5]);
    assert.deepEqual(r.steps.map(s => s.usedKv), [4, 5, 6, 4, 5]);
    assert.equal(r.metrics.evictions, 0);
    assert.equal(r.metrics.peakLiveKv, 6);
    // Step 4 starts immediately when step 3 ends (no idle time added).
    assert.equal(r.steps[3].startMs, r.steps[2].endMs);
  }
});

test('step 2 completion followed by step 3 arrival adds no idle time', () => {
  const workload = [req('A', 1, 2, 1), req('B', 3, 2, 1)];
  const r = simulatePressure(workload, {capacity: 4, baseMs: 2, prefillRate: 2, decodeMs: 0.5});
  assert.deepEqual(r.steps.map(s => s.step), [1, 2, 3, 4]);
  // s1: [0, 3], s2: [3, 5.5], s3: [5.5, 8.5], s4: [8.5, 11]
  assert.equal(r.steps[1].endMs, 5.5);
  assert.equal(r.steps[2].startMs, 5.5);
  assert.equal(r.steps[3].endMs, 11);
});

test('one-slot limit and simultaneous prefills respect slots strictly', () => {
  const workload = [req('A', 1, 2, 2), req('B', 1, 2, 2)];
  const cmp = comparePressure(workload, {capacity: 20, slots: 1});
  for (const policy of ['fifo', 'recompute', 'swap']) {
    const r = cmp[policy];
    assert.ok(r.steps.every(s => s.activeCount <= 1));
    assert.equal(r.metrics.evictions, 0);
    assert.equal(r.rows.find(x => x.id === 'A').doneStep, 3);
    assert.equal(r.rows.find(x => x.id === 'B').admitStep, 4);
    assert.equal(r.rows.find(x => x.id === 'B').doneStep, 6);
  }
});

test('bounded-memory guard rejects excessive cumulative timeline cells', () => {
  // 250 waiting requests held behind a long-running request exceeds MAX_TIMELINE_CELLS (200_000).
  const workload = [req('blocker', 1, 1, 900)];
  for (let i = 0; i < 250; i++) {
    workload.push(req(`W${i}`, 1, 1, 1));
  }
  assert.throws(
    () => simulatePressure(workload, {policy: 'fifo', capacity: 1000, slots: 1}),
    /timeline cells/,
  );
});

test('swap beats recompute below breakeven and loses above it', () => {
  const {requests} = presets.hand;
  const slowSwap = comparePressure(requests, {
    capacity: 9, prefillRate: 32, swapOutRate: 16, swapInRate: 16,
  });
  assert.equal(slowSwap.breakeven.winner, 'recompute');
  assert.equal(slowSwap.breakeven.symmetricBreakevenRate, 64);
  assert.ok(slowSwap.swap.metrics.makespanMs > slowSwap.recompute.metrics.makespanMs);

  const tieSwap = swapBreakeven({prefillRate: 32, swapOutRate: 64, swapInRate: 64});
  assert.equal(tieSwap.winner, 'tie');

  const fastSwap = comparePressure(requests, {
    capacity: 9, prefillRate: 8, swapOutRate: 64, swapInRate: 64,
  });
  assert.equal(fastSwap.breakeven.winner, 'swap');
  assert.ok(fastSwap.swap.metrics.makespanMs < fastSwap.recompute.metrics.makespanMs);
});

test('anti-starvation and 2-step anti-thrash guard prevent immediate restore loops', () => {
  // A(1,5,5 => maxKv 10) with capacity 10; B(2,3,2); C(4,1,1)
  const workload = [req('A', 1, 5, 5), req('B', 2, 3, 2), req('C', 4, 1, 1)];
  for (const policy of ['recompute', 'swap']) {
    const r = simulatePressure(workload, {policy, capacity: 10, slots: 8});
    const b = r.rows.find(x => x.id === 'B');
    const c = r.rows.find(x => x.id === 'C');
    assert.equal(b.evictions, 1);
    assert.equal(b.restores, 1);
    const restoreEvent = r.ledger.find(e => e.id === 'B' && e.type === 'restore');
    assert.ok(restoreEvent.step > r.ledger.find(e => e.id === 'B' && e.type === 'evict').step);
    assert.ok(c.admitStep >= restoreEvent.step);
  }
});

test('prevents evict and restore on the same step in both dynamic policies', () => {
  // A(1,5,1), B(1,3,2), capacity 9, slots 2
  // S1: A prefills 5, B prefills 3 (used 8)
  // S2: need 6+4=10 > 9 -> evict B (held 3); A decodes -> 6 (done). B must NOT restore on S2.
  // S3: B restores 3.
  // S4-S5: B decodes 2 tokens -> done on S5.
  const workload = [req('A', 1, 5, 1), req('B', 1, 3, 2)];
  for (const policy of ['recompute', 'swap']) {
    const r = simulatePressure(workload, {policy, capacity: 9, slots: 2});
    const evict = r.ledger.find(e => e.id === 'B' && e.type === 'evict');
    const restore = r.ledger.find(e => e.id === 'B' && e.type === 'restore');
    assert.ok(evict, `${policy}: expected eviction of B`);
    assert.ok(restore, `${policy}: expected restore of B`);
    assert.equal(evict.step, 2);
    assert.equal(restore.step, 3);
    assert.ok(restore.step > evict.step);
    assert.equal(r.steps[1].entries.find(e => e.id === 'B').role, 'evicted');
    assert.equal(r.steps[2].entries.find(e => e.id === 'B').role, 'restore');
  }
});

test('rejects impossible requests, invalid configs, and preserves immutability', () => {
  assert.throws(() => simulatePressure([req('tooBig', 1, 6, 4)], {capacity: 9}), /needs 10 KV/);
  assert.throws(() => simulatePressure([req('exactPromptTooBig', 1, 9, 1)], {capacity: 9}), /needs 10 KV/);
  assert.throws(() => simulatePressure([req('ok', 1, 5, 1)], {capacity: 5}), /needs 6 KV/);
  assert.throws(() => simulatePressure([req('badArr', 0, 1, 1)], {capacity: 9}), /arrival/);
  assert.throws(() => simulatePressure([req('dup', 1, 1, 1), req('dup', 2, 1, 1)], {capacity: 9}));
  assert.throws(() => simulatePressure([req('ok', 1, 1, 1)], {policy: 'bogus'}));
  assert.throws(() => simulatePressure([req('ok', 1, 1, 1)], {swapOutRate: 0}));
  assert.throws(() => simulatePressure([req('ok', 1, 1, 1)], {baseMs: 0, decodeMs: 0}));
  assert.throws(() => simulatePressure([req('ok', 1, 1, 1)], {unknown: 1}));

  // Empty trace returns valid zeroed structure
  const empty = simulatePressure([]);
  assert.deepEqual(empty.rows, []);
  assert.deepEqual(empty.steps, []);
  assert.deepEqual(empty.ledger, []);
  assert.equal(empty.metrics.evictions, 0);
  assert.ok(Object.isFrozen(pressureDefaults));

  // Immutability check
  const input = Object.freeze([Object.freeze(req('A', 1, 5, 3)), Object.freeze(req('B', 2, 3, 2))]);
  const opts = Object.freeze({capacity: 9, policy: 'recompute'});
  const result = simulatePressure(input, opts);
  assert.equal(result.metrics.peakLiveKv, 9);
});

test('idle gaps advance discrete clock accurately across separated arrivals', () => {
  const workload = [req('first', 1, 2, 1), req('later', 5, 2, 1)];
  const r = simulatePressure(workload, {capacity: 5, baseMs: 2, prefillRate: 2, decodeMs: 0.5});
  assert.deepEqual(r.steps.map(s => s.step), [1, 2, 5, 6]);
  // s1 prefill: [0, 3], s2 decode: [3, 5.5], idle s3,s4 = 2 * 2 = 4 ms, s5 prefill: [9.5, 12.5], s6 decode: [12.5, 15]
  assert.equal(r.steps[0].startMs, 0);
  assert.equal(r.steps[1].endMs, 5.5);
  assert.equal(r.steps[2].startMs, 9.5);
  assert.equal(r.steps[3].endMs, 15);
});

test('CSV parser and comparison export round-trip cleanly', () => {
  const parsed = parsePressureTrace('id,arrival_step,prompt,output\r\nA,1,5,3\r\nB,2,3,2\r\n');
  assert.deepEqual(parsed, [req('A', 1, 5, 3), req('B', 2, 3, 2)]);
  assert.throws(() => parsePressureTrace('id,arrival,prompt,output\nA,1,5,3'), /header/);
  assert.throws(() => parsePressureTrace('id,arrival_step,prompt,output\nA,0,5,3'), /arrival_step/);

  const cmp = comparePressure(parsed, {capacity: 9});
  const csv = pressureComparisonCSV(cmp);
  assert.match(csv, /^id,arrival_step,prompt,output,max_kv,/);
  assert.equal(csv.trim().split('\r\n').length, 3);
});

test('seeded conservation test: 80 traces preserve every KV token, output token, and ordering invariant', () => {
  let state = 1337;
  const next = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n);

  for (let trial = 0; trial < 80; trial++) {
    const count = 1 + next(10);
    const maxPrompt = 1 + next(8);
    const maxOutput = 1 + next(7);
    const minNeededCap = maxPrompt + maxOutput;
    const capacity = minNeededCap + next(minNeededCap + 4);
    const slots = 1 + next(6);
    const baseMs = 0.5 + next(4) * 0.5;
    const prefillRate = 4 + next(29);
    const decodeMs = 0.25 * (1 + next(4));
    const swapOutRate = 4 + next(32);
    const swapInRate = 4 + next(32);

    const workload = Array.from({length: count}, (_, i) => {
      const prompt = 1 + next(maxPrompt);
      const output = 1 + next(maxOutput);
      return req(`R${i + 1}`, 1 + next(8), prompt, output);
    });

    const opts = {capacity, slots, baseMs, prefillRate, decodeMs, swapOutRate, swapInRate};
    const cmp = comparePressure(workload, opts);

    for (const policy of ['fifo', 'recompute', 'swap']) {
      const r = cmp[policy];
      const byId = new Map(workload.map(x => [x.id, x]));
      const emittedCount = new Map(workload.map(x => [x.id, 0]));
      const lastRestoreStep = new Map();
      let cumEvicted = 0;
      let cumRecomputed = 0;
      let cumSwapOut = 0;
      let cumSwapIn = 0;
      let prevStep = 0;
      let prevEndMs = 0;

      for (const step of r.steps) {
        assert.ok(step.step > prevStep);
        assert.ok(step.startMs >= prevEndMs);
        assert.ok(step.endMs > step.startMs);
        prevStep = step.step;
        prevEndMs = step.endMs;

        // Exact step duration formula check
        const expectedDuration =
          baseMs +
          (step.prefillTokens + step.recomputedTokens) / prefillRate +
          step.decodeCount * decodeMs +
          step.swapOutTokens / swapOutRate +
          step.swapInTokens / swapInRate;
        assert.ok(
          Math.abs(step.durationMs - expectedDuration) < 1e-9,
          `trial ${trial} ${policy} step ${step.step}: duration mismatch`,
        );

        // Exact KV occupancy and capacity bounds
        const entryLive = step.entries.reduce((sum, e) => sum + e.kv, 0);
        const entryHost = step.entries.reduce((sum, e) => sum + e.heldOnHost, 0);
        assert.equal(entryLive, step.usedKv);
        assert.ok(step.usedKv <= capacity);
        assert.ok(step.reservedKv <= capacity);
        assert.ok(step.activeCount <= slots);
        assert.equal(step.freeKv, capacity - (policy === 'fifo' ? step.reservedKv : step.usedKv));

        // Exact per-step eviction/restore/token tracking
        cumEvicted += step.evictedTokens;
        cumRecomputed += step.recomputedTokens;
        cumSwapOut += step.swapOutTokens;
        cumSwapIn += step.swapInTokens;

        if (policy === 'swap') {
          assert.equal(entryHost, cumSwapOut - cumSwapIn);
        } else {
          assert.equal(entryHost, 0);
        }

        let stepEmits = 0;
        for (const e of step.entries) {
          if (e.emittedToken !== null) {
            const expectedNext = emittedCount.get(e.id) + 1;
            assert.equal(e.emittedToken, expectedNext);
            emittedCount.set(e.id, expectedNext);
            stepEmits += 1;
          }
          if (e.role === 'restore') {
            lastRestoreStep.set(e.id, step.step);
          }
          if (e.role === 'evicted' && lastRestoreStep.has(e.id)) {
            assert.ok(
              step.step > lastRestoreStep.get(e.id) + 1,
              `trial ${trial} ${policy}: immediate restore-evict loop on ${e.id} at step ${step.step}`,
            );
          }
        }
        assert.equal(stepEmits, step.emitted);
        assert.equal(step.completed.length, step.entries.filter(e => e.completed).length);
      }

      // Every request completes with exact emitted count and conserved KV tokens
      for (const row of r.rows) {
        const spec = byId.get(row.id);
        assert.equal(emittedCount.get(row.id), spec.output);
        assert.equal(row.times.length, spec.output);
        assert.equal(row.tokenSteps.length, spec.output);
        assert.ok(row.admitStep >= spec.arrival);
        assert.ok(row.firstStep > row.admitStep);
        assert.ok(row.doneStep >= row.firstStep);
        assert.equal(row.evictions, row.restores);
        if (policy === 'fifo') {
          assert.equal(row.evictions, 0);
          assert.equal(row.evictedTokens, 0);
        } else if (policy === 'recompute') {
          assert.equal(row.recomputedTokens, row.evictedTokens);
          assert.equal(row.swapOutTokens, 0);
          assert.equal(row.swapInTokens, 0);
        } else {
          assert.equal(row.swapOutTokens, row.evictedTokens);
          assert.equal(row.swapInTokens, row.evictedTokens);
          assert.equal(row.recomputedTokens, 0);
        }
      }

      // Global conservation
      if (policy === 'recompute') {
        assert.equal(cumRecomputed, cumEvicted);
        assert.equal(cumSwapOut, 0);
        assert.equal(cumSwapIn, 0);
      } else if (policy === 'swap') {
        assert.equal(cumSwapOut, cumEvicted);
        assert.equal(cumSwapIn, cumEvicted);
        assert.equal(cumRecomputed, 0);
      } else {
        assert.equal(cumEvicted, 0);
      }
      assert.equal(r.metrics.evictions, r.metrics.restores);
      assert.equal(r.metrics.outputTokens, workload.reduce((n, x) => n + x.output, 0));
      assert.equal(r.metrics.gapCount, r.metrics.outputTokens - workload.length);
      assert.equal(r.metrics.peakLiveKv, Math.max(...r.steps.map(s => s.usedKv)));
    }
  }
});
