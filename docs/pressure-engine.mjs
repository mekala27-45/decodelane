// Discrete KV-cache growth and pressure simulator.
// Separate from docs/engine.mjs (which uses 16-token block whole reservations).
// All timings are simulated user assumptions in milliseconds, never device measurements.

export const pressureDefaults = Object.freeze({
  policy: 'recompute',
  capacity: 9,
  slots: 8,
  baseMs: 2,
  prefillRate: 32,   // prompt / recomputed KV tokens per ms
  decodeMs: 0.5,     // ms per decoding stream
  swapOutRate: 16,   // device -> host KV tokens per ms
  swapInRate: 16,    // host -> device KV tokens per ms
});

export const policies = Object.freeze(['fifo', 'recompute', 'swap']);

const MAX_STEPS = 100_000;
const MAX_OUTPUT = 250_000;
const MAX_PROMPT = 1_048_576;
const MAX_REQUESTS = 1_000;
const MAX_TIMELINE_CELLS = 200_000;
export const maxPressureBytes = 256 * 1024;

// Clearly labeled synthetic presets. No prompts, user text, or hardware claims.
export const presets = Object.freeze({
  hand: Object.freeze({
    id: 'hand',
    name: 'Hand case (pressure)',
    shortName: 'Hand case',
    synthetic: true,
    capacity: 9,
    slots: 8,
    summary: 'Capacity 9. Step 2 uses 9 (A at 6 KV with 1 emitted, B prefills 3 with 0 emitted). Step 3 pauses B holding 3; A finishes step 4; B restores step 5 and completes step 7.',
    requests: Object.freeze([
      Object.freeze({id: 'A', arrival: 1, prompt: 5, output: 3}),
      Object.freeze({id: 'B', arrival: 2, prompt: 3, output: 2}),
    ]),
  }),
  control: Object.freeze({
    id: 'control',
    name: 'No-pressure control',
    shortName: 'Control',
    synthetic: true,
    capacity: 13,
    slots: 8,
    summary: 'Same A and B requests with capacity 13 (exact FIFO reservation 8 + 5). Zero evictions; all three policies match identically.',
    requests: Object.freeze([
      Object.freeze({id: 'A', arrival: 1, prompt: 5, output: 3}),
      Object.freeze({id: 'B', arrival: 2, prompt: 3, output: 2}),
    ]),
  }),
  burst: Object.freeze({
    id: 'burst',
    name: 'Synthetic multi-request burst',
    shortName: 'Burst',
    synthetic: true,
    capacity: 18,
    slots: 4,
    summary: 'Four overlapping synthetic requests force multiple newest-active evictions and staggered restores while preventing starvation.',
    requests: Object.freeze([
      Object.freeze({id: 'R1', arrival: 1, prompt: 6, output: 5}),
      Object.freeze({id: 'R2', arrival: 1, prompt: 5, output: 4}),
      Object.freeze({id: 'R3', arrival: 2, prompt: 4, output: 3}),
      Object.freeze({id: 'R4', arrival: 3, prompt: 4, output: 2}),
    ]),
  }),
  'long-context': Object.freeze({
    id: 'long-context',
    name: 'Synthetic long-context swap test',
    shortName: 'Long context',
    synthetic: true,
    capacity: 24,
    slots: 4,
    summary: 'Larger prompts amplify the difference between recomputing evicted KV and swapping it to host memory.',
    requests: Object.freeze([
      Object.freeze({id: 'L1', arrival: 1, prompt: 12, output: 4}),
      Object.freeze({id: 'L2', arrival: 2, prompt: 10, output: 3}),
      Object.freeze({id: 'L3', arrival: 4, prompt: 8, output: 2}),
    ]),
  }),
});

function checkNumber(name, value, min, max, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new RangeError(`${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`);
  }
}

function normalizeConfig(config) {
  if (config === undefined) return {...pressureDefaults};
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Expected a configuration object');
  }
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(pressureDefaults, key)) throw new TypeError(`Unknown setting: ${key}`);
  }
  const c = {...pressureDefaults, ...config};
  if (!policies.includes(c.policy)) {
    throw new RangeError(`Unknown policy: ${c.policy}. Expected one of ${policies.join(', ')}`);
  }
  checkNumber('capacity', c.capacity, 1, 1_073_741_824, true);
  checkNumber('slots', c.slots, 1, 256, true);
  checkNumber('baseMs', c.baseMs, 0, 60_000);
  checkNumber('decodeMs', c.decodeMs, 0, 60_000);
  checkNumber('prefillRate', c.prefillRate, 0.001, 1_000_000);
  checkNumber('swapOutRate', c.swapOutRate, 0.001, 1_000_000);
  checkNumber('swapInRate', c.swapInRate, 0.001, 1_000_000);
  if (c.baseMs === 0 && c.decodeMs === 0) {
    throw new RangeError('A decode step must take positive time');
  }
  return c;
}

function prepareRequests(input, c) {
  if (!Array.isArray(input) || input.length > MAX_REQUESTS) {
    throw new RangeError(`Expected an array of at most ${MAX_REQUESTS} requests`);
  }
  const ids = new Set();
  let outputTokens = 0;
  let promptTokens = 0;
  const rows = input.map((req, index) => {
    const {id, arrival, prompt, output} = req ?? {};
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id)) {
      throw new TypeError('Each id must be a unique nonblank string of at most 128 characters');
    }
    ids.add(id);
    checkNumber('arrival', arrival, 1, MAX_STEPS, true);
    checkNumber('prompt', prompt, 1, MAX_PROMPT, true);
    checkNumber('output', output, 1, MAX_STEPS, true);
    // Prompt-only prefill emits 0 outputs; each decode adds +1 KV and emits 1 output.
    // Peak KV held including the final decode token is prompt + output.
    const maxKv = prompt + output;
    if (maxKv > c.capacity) {
      throw new RangeError(
        `Request ${id} needs ${maxKv} KV tokens (prompt ${prompt} + output ${output}), exceeding capacity ${c.capacity}`,
      );
    }
    outputTokens += output;
    promptTokens += prompt;
    return {
      id,
      arrival,
      prompt,
      output,
      maxKv,
      order: index,
      status: 'future',
      kv: 0,
      hostKv: 0,
      emitted: 0,
      admitSeq: 0,
      admitStep: null,
      firstStep: null,
      doneStep: null,
      arrivalMs: null,
      startMs: null,
      firstMs: null,
      endMs: null,
      evictedAtStep: null,
      evictions: 0,
      restores: 0,
      evictedTokens: 0,
      recomputedTokens: 0,
      swapOutTokens: 0,
      swapInTokens: 0,
      restoreTarget: 0,
      lastRestoreStep: null,
      times: [],
      tokenSteps: [],
    };
  });
  if (outputTokens > MAX_OUTPUT) {
    throw new RangeError(`At most ${MAX_OUTPUT} total output tokens`);
  }
  rows.sort((a, b) => a.arrival - b.arrival || a.order - b.order);
  return {rows, outputTokens, promptTokens};
}

const ascending = (a, b) => a - b;
const percentile = (sorted, p) => sorted.length ? sorted[Math.ceil(sorted.length * p / 100) - 1] : 0;

/**
 * Swap is strictly cheaper than recompute per evicted KV token when:
 *   1 / swapOutRate + 1 / swapInRate < 1 / prefillRate
 * The restore step's baseMs overhead is paid by both modes and cancels out.
 */
export function swapBreakeven(config = {}) {
  const c = normalizeConfig(config);
  const recomputeMsPerToken = 1 / c.prefillRate;
  const swapMsPerToken = 1 / c.swapOutRate + 1 / c.swapInRate;
  const ratio = recomputeMsPerToken > 0 ? swapMsPerToken / recomputeMsPerToken : Infinity;
  const symmetricBreakevenRate = c.prefillRate * 2;
  let winner = 'tie';
  if (Math.abs(swapMsPerToken - recomputeMsPerToken) > 1e-12) {
    winner = swapMsPerToken < recomputeMsPerToken ? 'swap' : 'recompute';
  }
  return {
    recomputeMsPerToken,
    swapMsPerToken,
    symmetricBreakevenRate,
    ratio,
    winner,
  };
}

function summarize(rows, steps, ledger, outputTokens, promptTokens, c, peaks) {
  const gapsMs = [];
  const gapsSteps = [];
  const ttftMsList = [];
  const ttftStepsList = [];
  const latencyMsList = [];

  for (const row of rows) {
    row.ttftMs = row.firstMs - row.arrivalMs;
    row.ttftSteps = row.firstStep - row.arrival + 1;
    row.waitSteps = row.admitStep - row.arrival;
    row.latencyMs = row.endMs - row.arrivalMs;
    row.latencySteps = row.doneStep - row.arrival + 1;
    ttftMsList.push(row.ttftMs);
    ttftStepsList.push(row.ttftSteps);
    latencyMsList.push(row.latencyMs);

    const rowGapsMs = [];
    const rowGapsSteps = [];
    for (let i = 1; i < row.times.length; i++) {
      const gm = row.times[i] - row.times[i - 1];
      const gs = row.tokenSteps[i] - row.tokenSteps[i - 1];
      rowGapsMs.push(gm);
      rowGapsSteps.push(gs);
      gapsMs.push(gm);
      gapsSteps.push(gs);
    }
    rowGapsMs.sort(ascending);
    rowGapsSteps.sort(ascending);
    row.gap95Ms = percentile(rowGapsMs, 95);
    row.maxGapMs = rowGapsMs.at(-1) ?? 0;
    row.gap95Steps = percentile(rowGapsSteps, 95);
    row.maxGapSteps = rowGapsSteps.at(-1) ?? 0;
  }

  gapsMs.sort(ascending);
  gapsSteps.sort(ascending);
  ttftMsList.sort(ascending);
  ttftStepsList.sort(ascending);
  latencyMsList.sort(ascending);

  const firstArrivalStep = rows[0]?.arrival ?? 0;
  const lastDoneStep = rows.length ? Math.max(...rows.map(r => r.doneStep)) : 0;
  const spanSteps = rows.length ? lastDoneStep - firstArrivalStep + 1 : 0;
  const firstArrivalMs = rows.length ? Math.min(...rows.map(r => r.arrivalMs)) : 0;
  const lastEndMs = rows.length ? Math.max(...rows.map(r => r.endMs)) : 0;
  const makespanMs = lastEndMs - firstArrivalMs;

  const evictions = ledger.filter(e => e.type === 'evict').length;
  const restores = ledger.filter(e => e.type === 'restore').length;
  const evictedTokens = steps.reduce((n, s) => n + s.evictedTokens, 0);
  const recomputedTokens = steps.reduce((n, s) => n + s.recomputedTokens, 0);
  const swapOutTokens = steps.reduce((n, s) => n + s.swapOutTokens, 0);
  const swapInTokens = steps.reduce((n, s) => n + s.swapInTokens, 0);
  const evictionOverheadMs =
    recomputedTokens / c.prefillRate +
    swapOutTokens / c.swapOutRate +
    swapInTokens / c.swapInRate;

  const cleanRows = rows.map(r => ({
    id: r.id,
    arrival: r.arrival,
    prompt: r.prompt,
    output: r.output,
    maxKv: r.maxKv,
    admitStep: r.admitStep,
    firstStep: r.firstStep,
    doneStep: r.doneStep,
    waitSteps: r.waitSteps,
    ttftSteps: r.ttftSteps,
    latencySteps: r.latencySteps,
    gap95Steps: r.gap95Steps,
    maxGapSteps: r.maxGapSteps,
    arrivalMs: r.arrivalMs,
    startMs: r.startMs,
    firstMs: r.firstMs,
    endMs: r.endMs,
    ttftMs: r.ttftMs,
    latencyMs: r.latencyMs,
    gap95Ms: r.gap95Ms,
    maxGapMs: r.maxGapMs,
    evictions: r.evictions,
    restores: r.restores,
    evictedTokens: r.evictedTokens,
    recomputedTokens: r.recomputedTokens,
    swapOutTokens: r.swapOutTokens,
    swapInTokens: r.swapInTokens,
    times: r.times,
    tokenSteps: r.tokenSteps,
  }));

  return {
    rows: cleanRows,
    metrics: {
      policy: c.policy,
      capacity: c.capacity,
      slots: c.slots,
      steps: steps.length,
      firstArrivalStep,
      lastDoneStep,
      spanSteps,
      firstArrivalMs,
      lastEndMs,
      makespanMs,
      peakLiveKv: peaks.live,
      peakReservedKv: peaks.reserved,
      peakUtilization: rows.length ? peaks.live / c.capacity : 0,
      maxStrandedKv: peaks.stranded,
      pressureSteps: steps.filter(s => s.pressure).length,
      evictions,
      restores,
      evictedTokens,
      recomputedTokens,
      swapOutTokens,
      swapInTokens,
      evictionOverheadMs,
      outputTokens,
      promptTokens,
      gapCount: gapsMs.length,
      throughput: makespanMs > 0 ? outputTokens * 1000 / makespanMs : 0,
      ttft50Ms: percentile(ttftMsList, 50),
      ttft95Ms: percentile(ttftMsList, 95),
      ttftMaxMs: ttftMsList.at(-1) ?? 0,
      ttft50Steps: percentile(ttftStepsList, 50),
      ttft95Steps: percentile(ttftStepsList, 95),
      ttftMaxSteps: ttftStepsList.at(-1) ?? 0,
      gap50Ms: percentile(gapsMs, 50),
      gap95Ms: percentile(gapsMs, 95),
      maxGapMs: gapsMs.at(-1) ?? 0,
      gap50Steps: percentile(gapsSteps, 50),
      gap95Steps: percentile(gapsSteps, 95),
      maxGapSteps: gapsSteps.at(-1) ?? 0,
      latency95Ms: percentile(latencyMsList, 95),
      latencyMaxMs: latencyMsList.at(-1) ?? 0,
    },
  };
}

/**
 * Simulate one policy on a discrete integer-step KV growth model.
 *
 * Rules:
 * - Prompt-only prefill allocates `prompt` existing KV tokens and emits 0 output tokens.
 * - Each decoding step appends 1 new existing KV token and emits 1 output token
 *   (including the final output token).
 * - All existing KV tokens are released at the end of the step emitting the final token.
 * - Restore steps emit 0 output tokens (existing KV is only recovered).
 * - No request may be evicted and restored on the same step.
 * - `fifo`: no preemption, FIFO admission reserving whole `prompt + output` KV tokens.
 * - `recompute` / `swap`: dynamic admission by existing KV tokens, newest-active eviction
 *   under pressure, oldest-first restore with 2-step anti-thrash headroom, and no new
 *   admissions while any paused request waits (guaranteeing zero starvation and progress).
 *
 * Step duration:
 *   durationMs = baseMs
 *     + (prefillTokens + recomputedTokens) / prefillRate
 *     + decodeCount * decodeMs
 *     + swapOutTokens / swapOutRate
 *     + swapInTokens / swapInRate
 */
export function simulatePressure(input, config = {}) {
  const c = normalizeConfig(config);
  const {rows, outputTokens, promptTokens} = prepareRequests(input, c);
  const steps = [];
  const ledger = [];
  if (!rows.length) {
    const empty = summarize(rows, steps, ledger, 0, 0, c, {live: 0, reserved: 0, stranded: 0});
    return {config: c, ...empty, steps, ledger};
  }

  const isFifo = c.policy === 'fifo';
  const isSwap = c.policy === 'swap';

  let nextIdx = 0;
  let stepNum = 0;
  let nowMs = 0;
  let admitCounter = 0;
  let ledgerSeq = 0;
  let timelineCells = 0;

  const waiting = []; // arrived, never admitted (FIFO order)
  const active = [];  // currently holds device KV (sorted ascending by admitSeq)
  const paused = [];  // evicted requests awaiting restore (sorted ascending by admitSeq)

  const peaks = {live: 0, reserved: 0, stranded: 0};

  while (nextIdx < rows.length || waiting.length || active.length || paused.length) {
    if (steps.length >= MAX_STEPS) {
      throw new RangeError(`Replay exceeds ${MAX_STEPS} steps`);
    }

    if (!active.length && !paused.length && !waiting.length) {
      const targetStep = rows[nextIdx].arrival;
      if (stepNum === 0) {
        stepNum = targetStep;
      } else if (targetStep > stepNum + 1) {
        nowMs += (targetStep - stepNum - 1) * c.baseMs;
        stepNum = targetStep;
      } else {
        stepNum += 1;
      }
    } else {
      stepNum += 1;
    }

    // Move newly arrived requests into the FIFO waiting queue.
    while (nextIdx < rows.length && rows[nextIdx].arrival <= stepNum) {
      const req = rows[nextIdx++];
      req.status = 'waiting';
      req.arrivalMs = nowMs;
      waiting.push(req);
    }

    const stepEvicted = [];
    const stepRestored = [];
    const stepPrefilled = [];
    const stepDecoded = [];
    let prefillTokens = 0;
    let recomputedTokens = 0;
    let evictedTokens = 0;
    let swapOutTokens = 0;
    let swapInTokens = 0;

    if (isFifo) {
      // Advance existing active decoders first so they are separated from new prefills.
      const preExisting = active.slice();
      for (const req of preExisting) {
        req.kv += 1;
        stepDecoded.push(req);
      }

      let reservedKv = active.reduce((sum, r) => sum + r.maxKv, 0);

      // Admit waiting requests strictly in FIFO order while whole reservation fits and slots allow.
      while (waiting.length && active.length < c.slots) {
        const candidate = waiting[0];
        if (reservedKv + candidate.maxKv > c.capacity) break;
        waiting.shift();
        candidate.status = 'active';
        candidate.admitSeq = ++admitCounter;
        candidate.admitStep = stepNum;
        candidate.startMs = nowMs;
        candidate.kv = candidate.prompt;
        reservedKv += candidate.maxKv;
        active.push(candidate);
        stepPrefilled.push(candidate);
        prefillTokens += candidate.prompt;
      }
    } else {
      // Dynamic mode: `recompute` or `swap`.
      // Invariant: active is sorted ascending by admitSeq; oldest active is active[0].
      active.sort((a, b) => a.admitSeq - b.admitSeq);
      paused.sort((a, b) => a.admitSeq - b.admitSeq);

      // 1. Check whether existing active decoders exceed capacity when growing by +1 each.
      //    Evict newest-active first; active[0] is never evicted because maxKv <= capacity.
      let neededDecodeKv = active.reduce((sum, r) => sum + r.kv + 1, 0);
      while (neededDecodeKv > c.capacity && active.length > 1) {
        const victim = active.pop();
        const held = victim.kv;
        const neededBefore = neededDecodeKv;
        const liveBefore = active.reduce((sum, r) => sum + r.kv, 0) + held;
        const olderIds = active.map(r => r.id).join(', ');
        victim.status = 'paused';
        victim.restoreTarget = held;
        victim.evictedAtStep = stepNum;
        victim.evictions += 1;
        victim.evictedTokens += held;
        victim.kv = 0;
        if (isSwap) {
          victim.hostKv = held;
          victim.swapOutTokens += held;
          swapOutTokens += held;
        }
        evictedTokens += held;
        neededDecodeKv -= held + 1;
        paused.push(victim);
        stepEvicted.push({req: victim, held});
        ledger.push({
          seq: ++ledgerSeq,
          step: stepNum,
          timeMs: nowMs,
          endMs: null, // filled once step duration is computed
          type: 'evict',
          mode: c.policy,
          id: victim.id,
          tokens: held,
          emittedSoFar: victim.emitted,
          pausedSteps: 0,
          costMs: isSwap ? held / c.swapOutRate : 0,
          reason: `Needed ${neededBefore} KV > ${c.capacity} capacity (live ${liveBefore}); paused newest active to protect ${olderIds}`,
        });
      }
      // Maintain ascending admitSeq order for paused requests.
      paused.sort((a, b) => a.admitSeq - b.admitSeq);

      // 2. Restore paused requests oldest-first ONLY when:
      //    - they were NOT evicted on this same step (no same-step evict + restore)
      //    - slots allow
      //    - 2-step anti-thrash check passes:
      //        thisStepTotal = neededDecodeKv + restoredThisStepKv + p.restoreTarget <= capacity
      //        nextStepTotal = survivingActiveNext + restoredNextStepKv + (p.restoreTarget + 1) <= capacity
      let restoredThisStepKv = 0;
      let restoredNextStepKv = 0;
      const survivingActiveNext = active.reduce(
        (sum, r) => sum + (r.emitted + 1 < r.output ? r.kv + 2 : 0),
        0,
      );
      while (paused.length && active.length + stepRestored.length < c.slots) {
        const candidate = paused[0];
        if (candidate.evictedAtStep === stepNum) break;
        const thisStepTotal = neededDecodeKv + restoredThisStepKv + candidate.restoreTarget;
        const nextStepTotal = survivingActiveNext + restoredNextStepKv + (candidate.restoreTarget + 1);
        if (thisStepTotal > c.capacity || nextStepTotal > c.capacity) break;
        paused.shift();
        const tokens = candidate.restoreTarget;
        const pausedSteps = stepNum - candidate.evictedAtStep;
        candidate.status = 'active';
        candidate.kv = tokens;
        candidate.hostKv = 0;
        candidate.restoreTarget = 0;
        candidate.restores += 1;
        candidate.lastRestoreStep = stepNum;
        if (isSwap) {
          candidate.swapInTokens += tokens;
          swapInTokens += tokens;
        } else {
          candidate.recomputedTokens += tokens;
          recomputedTokens += tokens;
        }
        restoredThisStepKv += tokens;
        restoredNextStepKv += tokens + 1;
        stepRestored.push({req: candidate, tokens, pausedSteps});
        ledger.push({
          seq: ++ledgerSeq,
          step: stepNum,
          timeMs: nowMs,
          endMs: null,
          type: 'restore',
          mode: c.policy,
          id: candidate.id,
          tokens,
          emittedSoFar: candidate.emitted,
          pausedSteps,
          costMs: isSwap ? tokens / c.swapInRate : tokens / c.prefillRate,
          reason: isSwap
            ? `Swapped ${tokens} KV back from host after ${pausedSteps} step${pausedSteps === 1 ? '' : 's'} with headroom for next decode`
            : `Recomputed ${tokens} KV after ${pausedSteps} step${pausedSteps === 1 ? '' : 's'} with headroom for next decode`,
        });
      }

      // 3. Advance decoding for already-active requests (none were restored this step).
      for (const req of active) {
        req.kv += 1;
        stepDecoded.push(req);
      }

      // 4. Admit new FIFO waiting requests ONLY when no paused requests remain (anti-starvation),
      //    respecting slot limits across active + restored + newly prefilled requests.
      let liveKv = active.reduce((sum, r) => sum + r.kv, 0) + restoredThisStepKv;
      if (!paused.length) {
        while (waiting.length && active.length + stepRestored.length + stepPrefilled.length < c.slots) {
          const candidate = waiting[0];
          if (liveKv + candidate.prompt > c.capacity) break;
          waiting.shift();
          candidate.status = 'active';
          candidate.admitSeq = ++admitCounter;
          candidate.admitStep = stepNum;
          candidate.startMs = nowMs;
          candidate.kv = candidate.prompt;
          liveKv += candidate.prompt;
          stepPrefilled.push(candidate);
          prefillTokens += candidate.prompt;
        }
      }

      // Re-integrate restored and newly prefilled requests into active list.
      for (const {req} of stepRestored) active.push(req);
      for (const req of stepPrefilled) active.push(req);
      active.sort((a, b) => a.admitSeq - b.admitSeq);
    }

    const decodeCount = stepDecoded.length;
    const usedKv = active.reduce((sum, r) => sum + r.kv, 0);
    const reservedKv = isFifo ? active.reduce((sum, r) => sum + r.maxKv, 0) : usedKv;
    const strandedKv = reservedKv - usedKv;
    const freeKv = c.capacity - (isFifo ? reservedKv : usedKv);

    peaks.live = Math.max(peaks.live, usedKv);
    peaks.reserved = Math.max(peaks.reserved, reservedKv);
    peaks.stranded = Math.max(peaks.stranded, strandedKv);

    const durationMs =
      c.baseMs +
      (prefillTokens + recomputedTokens) / c.prefillRate +
      decodeCount * c.decodeMs +
      swapOutTokens / c.swapOutRate +
      swapInTokens / c.swapInRate;

    const endMs = nowMs + durationMs;
    if (!(endMs > nowMs)) {
      throw new RangeError('Step duration is too small at current simulation time');
    }

    // Backfill endMs for ledger events emitted on this step.
    for (let i = ledger.length - 1; i >= 0 && ledger[i].step === stepNum; i--) {
      ledger[i].endMs = endMs;
    }

    // Snapshot per-request memory-lane entries BEFORE releasing completed requests.
    const roleMap = new Map();
    for (const r of stepPrefilled) roleMap.set(r.id, 'prefill');
    for (const r of stepDecoded) roleMap.set(r.id, 'decode');
    for (const {req} of stepRestored) roleMap.set(req.id, 'restore');
    const evictedMap = new Map(stepEvicted.map(({req, held}) => [req.id, held]));

    // Guard cumulative timeline cells before allocating entry objects for this step.
    let stepEntryCount = 0;
    for (const req of rows) {
      if (req.arrival > stepNum) continue;
      if (roleMap.has(req.id) || evictedMap.has(req.id) || req.status === 'paused' || req.status === 'waiting') {
        stepEntryCount += 1;
      }
    }
    timelineCells += stepEntryCount;
    if (timelineCells > MAX_TIMELINE_CELLS) {
      throw new RangeError(`Replay exceeds ${MAX_TIMELINE_CELLS} timeline cells`);
    }

    const completed = [];
    const emittedTokenMap = new Map();

    // Emit output tokens: ONLY decode steps emit output tokens (including the final token).
    // Prompt-only prefill and restore steps emit ZERO output tokens.
    const emitToken = req => {
      req.emitted += 1;
      req.times.push(endMs);
      req.tokenSteps.push(stepNum);
      emittedTokenMap.set(req.id, req.emitted);
      if (req.emitted === 1) {
        req.firstStep = stepNum;
        req.firstMs = endMs;
      }
      if (req.emitted === req.output) {
        req.doneStep = stepNum;
        req.endMs = endMs;
        req.status = 'done';
        completed.push(req.id);
      }
    };

    for (const req of stepDecoded) emitToken(req);

    // Build sorted per-request entries for this step (stable arrival order).
    const entries = [];
    for (const req of rows) {
      if (req.arrival > stepNum) continue;
      if (roleMap.has(req.id)) {
        const role = roleMap.get(req.id);
        const deltaKv =
          role === 'prefill' ? req.prompt :
          role === 'decode' ? 1 :
          role === 'restore' ? req.kv : 0;
        entries.push({
          id: req.id,
          role,
          kv: req.kv,
          heldOnHost: 0,
          evictedKv: 0,
          deltaKv,
          emittedToken: emittedTokenMap.get(req.id) ?? null,
          completed: req.status === 'done' && req.doneStep === stepNum,
        });
      } else if (evictedMap.has(req.id)) {
        const held = evictedMap.get(req.id);
        entries.push({
          id: req.id,
          role: 'evicted',
          kv: 0,
          heldOnHost: isSwap ? held : 0,
          evictedKv: held,
          deltaKv: -held,
          emittedToken: null,
          completed: false,
        });
      } else if (req.status === 'paused') {
        entries.push({
          id: req.id,
          role: 'paused',
          kv: 0,
          heldOnHost: isSwap ? req.hostKv : 0,
          evictedKv: 0,
          deltaKv: 0,
          emittedToken: null,
          completed: false,
        });
      } else if (req.status === 'waiting') {
        entries.push({
          id: req.id,
          role: 'waiting',
          kv: 0,
          heldOnHost: 0,
          evictedKv: 0,
          deltaKv: 0,
          emittedToken: null,
          completed: false,
        });
      }
    }

    // Release KV tokens for requests completing at end of this step.
    for (let i = active.length - 1; i >= 0; i--) {
      if (active[i].status === 'done') {
        active[i].kv = 0;
        active.splice(i, 1);
      }
    }

    steps.push({
      step: stepNum,
      startMs: nowMs,
      endMs,
      durationMs,
      capacity: c.capacity,
      usedKv,
      reservedKv,
      freeKv,
      strandedKv,
      activeCount: roleMap.size,
      waitingCount: waiting.length,
      pausedCount: paused.length,
      prefillTokens,
      decodeCount,
      recomputedTokens,
      evictedTokens,
      swapOutTokens,
      swapInTokens,
      emitted: stepDecoded.length,
      pressure: stepEvicted.length > 0,
      completed,
      entries,
    });

    nowMs = endMs;
  }

  const summary = summarize(rows, steps, ledger, outputTokens, promptTokens, c, peaks);
  return {config: c, ...summary, steps, ledger};
}

/**
 * Compare FIFO (whole reservation), dynamic recompute, and dynamic host swap
 * on the exact same workload, capacity, slots, and timing assumptions.
 */
export function comparePressure(input, config = {}) {
  const {policy: _ignored, ...shared} = config ?? {};
  const base = normalizeConfig({...shared, policy: 'recompute'});
  const {policy: _p, ...sharedConfig} = base;

  const fifo = simulatePressure(input, {...sharedConfig, policy: 'fifo'});
  const recompute = simulatePressure(input, {...sharedConfig, policy: 'recompute'});
  const swap = simulatePressure(input, {...sharedConfig, policy: 'swap'});

  const byId = result => new Map(result.rows.map(r => [r.id, r]));
  const rMap = byId(recompute);
  const sMap = byId(swap);

  const paired = fifo.rows.map(f => {
    const r = rMap.get(f.id);
    const s = sMap.get(f.id);
    return {
      id: f.id,
      arrival: f.arrival,
      prompt: f.prompt,
      output: f.output,
      maxKv: f.maxKv,
      fifo: {
        firstStep: f.firstStep,
        doneStep: f.doneStep,
        ttftSteps: f.ttftSteps,
        maxGapSteps: f.maxGapSteps,
        ttftMs: f.ttftMs,
        maxGapMs: f.maxGapMs,
        latencyMs: f.latencyMs,
        evictions: f.evictions,
        evictedTokens: f.evictedTokens,
        recomputedTokens: f.recomputedTokens,
        swapOutTokens: f.swapOutTokens,
        swapInTokens: f.swapInTokens,
      },
      recompute: {
        firstStep: r.firstStep,
        doneStep: r.doneStep,
        ttftSteps: r.ttftSteps,
        maxGapSteps: r.maxGapSteps,
        ttftMs: r.ttftMs,
        maxGapMs: r.maxGapMs,
        latencyMs: r.latencyMs,
        evictions: r.evictions,
        evictedTokens: r.evictedTokens,
        recomputedTokens: r.recomputedTokens,
        swapOutTokens: r.swapOutTokens,
        swapInTokens: r.swapInTokens,
      },
      swap: {
        firstStep: s.firstStep,
        doneStep: s.doneStep,
        ttftSteps: s.ttftSteps,
        maxGapSteps: s.maxGapSteps,
        ttftMs: s.ttftMs,
        maxGapMs: s.maxGapMs,
        latencyMs: s.latencyMs,
        evictions: s.evictions,
        evictedTokens: s.evictedTokens,
        recomputedTokens: s.recomputedTokens,
        swapOutTokens: s.swapOutTokens,
        swapInTokens: s.swapInTokens,
      },
      recomputeTtftDeltaMs: r.ttftMs - f.ttftMs,
      swapTtftDeltaMs: s.ttftMs - f.ttftMs,
      recomputeGapDeltaMs: r.maxGapMs - f.maxGapMs,
      swapGapDeltaMs: s.maxGapMs - f.maxGapMs,
      swapVsRecomputeGapDeltaMs: s.maxGapMs - r.maxGapMs,
      swapVsRecomputeLatencyDeltaMs: s.latencyMs - r.latencyMs,
    };
  });

  return {
    settings: sharedConfig,
    breakeven: swapBreakeven(sharedConfig),
    fifo,
    recompute,
    swap,
    paired,
  };
}

const PRESSURE_CSV_HEADER = 'id,arrival_step,prompt,output';

export function parsePressureTrace(csv) {
  if (typeof csv !== 'string' || csv.length > maxPressureBytes) {
    throw new Error('Provide a CSV no larger than 256 KiB.');
  }
  const lines = csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const head = lines.shift();
  if (head !== PRESSURE_CSV_HEADER) {
    throw new Error(`Expected the header ${PRESSURE_CSV_HEADER}.`);
  }
  if (!lines.length || lines.length > MAX_REQUESTS) {
    throw new Error(`Supply 1 to ${MAX_REQUESTS} requests.`);
  }
  const seen = new Set();
  let totalOutput = 0;
  return lines.map((line, i) => {
    const values = line.split(',').map(v => v.trim());
    const bad = msg => { throw new Error(`Line ${i + 2}: ${msg}`); };
    if (values.length !== 4) bad('expected four unquoted fields.');
    const [id, arrival, prompt, output] = values;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,39}$/.test(id) || seen.has(id)) {
      bad('use a unique ID of 1-40 letters, digits, dots, hyphens or underscores, starting with a letter or digit.');
    }
    seen.add(id);
    if (!/^\d+$/.test(arrival) || Number(arrival) < 1 || Number(arrival) > MAX_STEPS) {
      bad(`arrival_step must be an integer from 1 to ${MAX_STEPS}.`);
    }
    if (!/^\d+$/.test(prompt) || Number(prompt) < 1 || Number(prompt) > MAX_PROMPT) {
      bad(`prompt must be a positive integer up to ${MAX_PROMPT}.`);
    }
    if (!/^\d+$/.test(output) || Number(output) < 1 || Number(output) > MAX_STEPS) {
      bad(`output must be a positive integer up to ${MAX_STEPS}.`);
    }
    totalOutput += Number(output);
    if (totalOutput > MAX_OUTPUT) bad(`total output tokens exceed ${MAX_OUTPUT}.`);
    return {id, arrival: Number(arrival), prompt: Number(prompt), output: Number(output)};
  });
}

export function pressureComparisonCSV(comparison) {
  const header = [
    'id', 'arrival_step', 'prompt', 'output', 'max_kv',
    'fifo_ttft_steps', 'recompute_ttft_steps', 'swap_ttft_steps',
    'fifo_ttft_ms', 'recompute_ttft_ms', 'swap_ttft_ms',
    'fifo_max_gap_steps', 'recompute_max_gap_steps', 'swap_max_gap_steps',
    'fifo_max_gap_ms', 'recompute_max_gap_ms', 'swap_max_gap_ms',
    'fifo_latency_ms', 'recompute_latency_ms', 'swap_latency_ms',
    'recompute_evictions', 'recompute_tokens', 'swap_out_tokens', 'swap_in_tokens',
  ].join(',');
  const lines = [header];
  for (const p of comparison.paired) {
    lines.push([
      p.id, p.arrival, p.prompt, p.output, p.maxKv,
      p.fifo.ttftSteps, p.recompute.ttftSteps, p.swap.ttftSteps,
      p.fifo.ttftMs, p.recompute.ttftMs, p.swap.ttftMs,
      p.fifo.maxGapSteps, p.recompute.maxGapSteps, p.swap.maxGapSteps,
      p.fifo.maxGapMs, p.recompute.maxGapMs, p.swap.maxGapMs,
      p.fifo.latencyMs, p.recompute.latencyMs, p.swap.latencyMs,
      p.recompute.evictions, p.recompute.recomputedTokens,
      p.swap.swapOutTokens, p.swap.swapInTokens,
    ].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}
