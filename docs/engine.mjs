// Deterministic single-server model. Times are milliseconds, rates tokens/ms.
// These costs are user assumptions, not timings from an inference device.
export const defaults = Object.freeze({
  policy: 'chunked', slots: 8, chunk: 128, capacity: 16384,
  baseMs: 2, prefillRate: 32, decodeMs: 0.5,
});

const BLOCK = 16;
const MAX_STEPS = 100_000;
const MAX_OUTPUT = 250_000;
const MAX_PROMPT = 1_048_576;

function number(name, value, min, max, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new RangeError(`${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`);
  }
}

function settings(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new TypeError('Expected a configuration object');
  }
  for (const key of Object.keys(config)) {
    if (!Object.hasOwn(defaults, key)) throw new TypeError(`Unknown setting: ${key}`);
  }
  const c = {...defaults, ...config};
  if (c.policy !== 'whole' && c.policy !== 'chunked') throw new RangeError('Unknown policy');
  number('slots', c.slots, 1, 256, true);
  number('chunk', c.chunk, 1, MAX_PROMPT, true);
  number('capacity', c.capacity, BLOCK, 1_073_741_824, true);
  number('baseMs', c.baseMs, 0, 60_000);
  number('decodeMs', c.decodeMs, 0, 60_000);
  number('prefillRate', c.prefillRate, 0.001, 1_000_000);
  if (c.baseMs + c.decodeMs === 0) throw new RangeError('A decode step must take positive time');
  return c;
}

function prepare(input, c) {
  if (!Array.isArray(input) || input.length > 1000) {
    throw new RangeError('Expected an array of at most 1000 requests');
  }
  const ids = new Set();
  const rows = [];
  let outputTokens = 0, promptTokens = 0;
  for (const request of input) {
    const {id, arrival, prompt, output} = request ?? {};
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id)) {
      throw new TypeError('Each id must be a unique nonblank string of at most 128 characters');
    }
    ids.add(id);
    number('arrival', arrival, 0, 1e12);
    number('prompt', prompt, 1, MAX_PROMPT, true);
    number('output', output, 1, MAX_STEPS, true);
    const reserved = BLOCK * Math.ceil((prompt + output) / BLOCK);
    if (reserved > c.capacity) {
      throw new RangeError(`Request ${id} needs ${reserved} tokens of capacity`);
    }
    outputTokens += output;
    promptTokens += prompt;
    rows.push({id, arrival, prompt, output, reserved, times: []});
  }
  if (outputTokens > MAX_OUTPUT) throw new RangeError(`At most ${MAX_OUTPUT} output tokens`);
  if (c.policy === 'chunked' && promptTokens > MAX_STEPS * c.chunk) {
    throw new RangeError(`Prefill requires more than ${MAX_STEPS} steps`);
  }
  // ECMAScript stable sort preserves input order for simultaneous arrivals.
  rows.sort((a, b) => a.arrival - b.arrival);
  return {rows, outputTokens, promptTokens};
}

const ascending = (a, b) => a - b;
const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p / 100) - 1] ?? 0;

function summarize(rows, outputTokens, promptTokens, peak, lastEnd) {
  const gaps = [];
  for (const row of rows) {
    const {times} = row;
    row.first = times[0];
    row.end = times.at(-1);
    row.wait = row.start - row.arrival;
    row.ttft = row.first - row.arrival;
    row.latency = row.end - row.arrival;
    const intervals = [];
    for (let i = 1; i < times.length; i++) {
      const gap = times[i] - times[i - 1];
      intervals.push(gap);
      gaps.push(gap);
    }
    intervals.sort(ascending);
    row.gap95 = percentile(intervals, 95);
    row.maxGap = intervals.at(-1) ?? 0;
  }
  // A long answer contributes every inter-token interval, not just one tail value.
  gaps.sort(ascending);
  const ttft = rows.map(r => r.ttft).sort(ascending);
  const firstArrival = rows[0]?.arrival ?? 0;
  const makespan = lastEnd - firstArrival;
  return {
    firstArrival, lastEnd, makespan, peak, outputTokens, promptTokens,
    throughput: makespan ? outputTokens * 1000 / makespan : 0,
    ttft50: percentile(ttft, 50), ttft95: percentile(ttft, 95),
    wait95: percentile(rows.map(r => r.wait).sort(ascending), 95),
    latency95: percentile(rows.map(r => r.latency).sort(ascending), 95),
    gap50: percentile(gaps, 50), gap95: percentile(gaps, 95),
    gapCount: gaps.length, maxGap: gaps.at(-1) ?? 0,
  };
}

/**
 * Decisions happen only at step boundaries. A job reserves all 16-token
 * blocks needed for its prompt and output from admission to completion.
 * "active" and "reserved" include jobs finishing this step. "waiting" counts
 * already arrived requests left in the queue after those admissions.
 */
export function simulate(input, config = {}) {
  const c = settings(config);
  const {rows, outputTokens, promptTokens} = prepare(input, c);
  const chunked = c.policy === 'chunked';
  const steps = [];
  // [head, ready) is the FIFO waiting queue. There can be just one partially
  // prefetched prompt, since a new prompt never passes an unfinished one.
  let head = 0, ready = 0, partial = null, remaining = 0;
  let decoders = [], reserved = 0, peak = 0, now = 0;
  while (head < rows.length || partial || decoders.length) {
    if (steps.length >= MAX_STEPS) throw new RangeError(`Replay exceeds ${MAX_STEPS} steps`);
    if (!partial && !decoders.length) now = Math.max(now, rows[head].arrival);
    while (ready < rows.length && rows[ready].arrival <= now) ready++;

    const prefills = [], finishedPrompts = [];
    let budget = chunked ? c.chunk : MAX_PROMPT;
    let prefill = 0;
    while (budget > 0) {
      if (!partial) {
        if (head === ready || decoders.length + finishedPrompts.length >= c.slots) break;
        if (reserved + rows[head].reserved > c.capacity) break;
        partial = rows[head++];
        partial.start = now;
        reserved += partial.reserved;
        remaining = partial.prompt;
      }
      const tokens = Math.min(remaining, budget);
      prefills.push({id: partial.id, tokens});
      remaining -= tokens;
      budget -= tokens;
      prefill += tokens;
      if (!remaining) {
        finishedPrompts.push(partial);
        partial = null;
      }
      if (!chunked) break;
    }

    const decodeNow = chunked || !prefill;
    const decoding = decodeNow ? decoders : [];
    const decode = decoding.length;
    const duration = c.baseMs + prefill / c.prefillRate + decode * c.decodeMs;
    const end = now + duration;
    if (!(end > now)) throw new RangeError('Step duration is too small at this arrival time');
    const step = {
      start: now, end, prefill, decode, reserved,
      active: decoders.length + finishedPrompts.length + Number(Boolean(partial)),
      waiting: ready - head, emitted: decode + finishedPrompts.length,
      prefills, decoders: decoding.map(r => r.id), completed: [],
    };
    peak = Math.max(peak, reserved);

    // Only previous decoders can decode. Prompt completion itself emits
    // token one, including for jobs whose entire output is a single token.
    if (decodeNow) decoders = [];
    function emit(row) {
      row.times.push(end);
      if (row.times.length === row.output) {
        reserved -= row.reserved;
        step.completed.push(row.id);
      } else {
        decoders.push(row);
      }
    }
    for (const row of decoding) emit(row);
    for (const row of finishedPrompts) emit(row);
    steps.push(step);
    now = end;
  }
  return {rows, steps, metrics: summarize(rows, outputTokens, promptTokens, peak, now)};
}
