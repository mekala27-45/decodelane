import {defaults} from './engine.mjs';

const header = 'prefill,decode,duration_ms';
const decimal = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function checkCount(n) {
  if (n < 15 || n > 5000) throw new RangeError('Supply 15 to 5,000 timing steps in chronological order.');
}

function validate(row, index) {
  const {prefill, decode, durationMs} = row ?? {};
  const bad = reason => { throw new RangeError('Line ' + (index + 2) + ': ' + reason); };
  if (!Number.isInteger(prefill) || prefill < 0 || prefill > 1048576)
    bad('prefill must be an integer from 0 to 1,048,576 tokens.');
  if (!Number.isInteger(decode) || decode < 0 || decode > 256)
    bad('decode must be an integer from 0 to 256 streams.');
  if (prefill + decode === 0) bad('a timed step needs prefill or decode work.');
  if (!Number.isFinite(durationMs) || durationMs <= 0 || durationMs > 60000)
    bad('duration_ms must be positive and at most 60,000 ms.');
  return row;
}

export function parseSteps(csv) {
  if (typeof csv !== 'string') throw new TypeError('Expected timing CSV text.');
  const lines = csv.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/, 5002);
  if (lines.shift() !== header) throw new Error('Expected the header ' + header + '.');
  checkCount(lines.length);
  return lines.map((line, i) => {
    const fields = line.split(',', 4);
    if (fields.length !== 3) throw new Error('Line ' + (i + 2) + ': expected three unquoted fields.');
    const [p, d, t] = fields;
    return validate({
      prefill: /^\d+$/.test(p) ? Number(p) : NaN,
      decode: /^\d+$/.test(d) ? Number(d) : NaN,
      durationMs: decimal.test(t) ? Number(t) : NaN,
    }, i);
  });
}

// Householder QR on a column-major augmented matrix [X | y]. Each reflection
// also transforms y, so we never form X'X or square the condition number.
function triangularize(columns) {
  const n = columns[0].length;
  for (let k = 0; k < columns.length - 1; k++) {
    const v = columns[k];
    let squared = 0;
    for (let i = k; i < n; i++) squared += v[i] * v[i];
    const norm = Math.sqrt(squared);
    if (norm <= Number.EPSILON * n * Math.sqrt(n))
      throw new Error('Rank-deficient training steps. Vary prefill and decode independently in the training prefix.');
    const pivot = v[k] < 0 ? norm : -norm;
    v[k] -= pivot;
    const halfSquared = -pivot * v[k];
    for (let j = k + 1; j < columns.length; j++) {
      const col = columns[j];
      let dot = 0;
      for (let i = k; i < n; i++) dot += v[i] * col[i];
      const factor = dot / halfSquared;
      for (let i = k; i < n; i++) col[i] -= factor * v[i];
    }
    v[k] = pivot;
    v.fill(0, k + 1);
  }
}

function fit(train) {
  // [1, prefill, decode] has rank three iff some three points are not collinear.
  // Both integer cross products fit exactly (at most 2^20 * 2^8), even when a
  // million-token offset hides the dependence in a floating-point QR pivot.
  const first = train[0];
  const other = train.find(r => r.prefill !== first.prefill || r.decode !== first.decode);
  if (!other || !train.some(r =>
    (r.prefill - first.prefill) * (other.decode - first.decode) !==
    (r.decode - first.decode) * (other.prefill - first.prefill)))
    throw new Error('Rank-deficient training steps. Vary prefill and decode independently in the training prefix.');

  // Remove constant offsets before factoring the scaled columns. Restore
  // the original origin in R so nonnegativity still constrains the intercept.
  const scales = [1, 1, 1];
  for (const {prefill, decode} of train) {
    scales[1] = Math.max(scales[1], prefill);
    scales[2] = Math.max(scales[2], decode);
  }
  const design = [new Float64Array(train.length).fill(1),
    Float64Array.from(train, r => (r.prefill - first.prefill) / scales[1]),
    Float64Array.from(train, r => (r.decode - first.decode) / scales[2]),
    Float64Array.from(train, r => r.durationMs - first.durationMs)];
  triangularize(design);
  design[1][0] += design[0][0] * first.prefill / scales[1];
  design[2][0] += design[0][0] * first.decode / scales[2];
  design[3][0] += design[0][0] * first.durationMs;

  // Only the first three transformed residuals depend on the coefficients.
  // For every possible set of free coefficients, refit those columns jointly.
  // Clipping the unconstrained solution would bias the other two estimates.
  let best = Infinity, winner;
  for (let mask = 0; mask < 8; mask++) {
    const free = [0, 1, 2].filter(j => mask & (1 << j));
    const cols = [...free, 3].map(j => design[j].slice(0, 3));
    triangularize(cols);
    const y = cols.at(-1);
    const beta = [0, 0, 0];
    for (let i = free.length - 1; i >= 0; i--) {
      let rhs = y[i];
      for (let j = i + 1; j < free.length; j++) rhs -= cols[j][i] * beta[free[j]];
      beta[free[i]] = rhs / cols[i][i];
    }
    if (beta.some(value => value < 0)) continue;
    let loss = 0;
    for (let i = free.length; i < 3; i++) loss += y[i] * y[i];
    if (loss < best) {
      best = loss;
      winner = beta.map((value, j) => value / scales[j]);
    }
  }
  return winner;
}

function bounded(name, value, min, max) {
  // Tolerate floating-point roundoff exactly at an inclusive UI endpoint.
  if (!Number.isFinite(value) || value < min - 1e-10 || value > max * (1 + 1e-10))
    throw new RangeError('Fitted ' + name + ' is outside the supported range ' + min + ' to ' + max + '. Check units and training coverage.');
  return Math.min(max, Math.max(min, value));
}

function predict({prefill, decode}, {baseMs, prefillRate, decodeMs}) {
  return baseMs + prefill / prefillRate + decode * decodeMs;
}

/** Fit once on the chronological prefix. All reported errors use the untouched suffix. */
export function calibrate(rows) {
  if (!Array.isArray(rows)) throw new TypeError('Expected an array of timing steps.');
  checkCount(rows.length);
  for (let i = 0; i < rows.length; i++) validate(rows[i], i);
  const testCount = Math.ceil(rows.length / 5);
  const trainCount = rows.length - testCount;
  const [base, perToken, perStream] = fit(rows.slice(0, trainCount));
  const settings = {
    baseMs: bounded('baseMs', base, 0.01, 1000),
    prefillRate: bounded('prefillRate', 1 / perToken, 0.1, 10000),
    decodeMs: bounded('decodeMs', perStream, 0, 1000),
  };
  const errors = [];
  let signed = 0, absolute = 0, baseline = 0;
  for (const row of rows.slice(trainCount)) {
    const delta = predict(row, settings) - row.durationMs;
    signed += delta;
    absolute += Math.abs(delta);
    baseline += Math.abs(predict(row, defaults) - row.durationMs);
    errors.push(Math.abs(delta));
  }
  errors.sort((a, b) => a - b);
  return {
    settings, trainCount, testCount, maeMs: absolute / testCount,
    p95ErrorMs: errors[Math.ceil(95 * testCount / 100) - 1],
    biasMs: signed / testCount, baselineMaeMs: baseline / testCount,
  };
}
