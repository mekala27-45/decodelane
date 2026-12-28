#!/usr/bin/env node
import {readFileSync, statSync} from 'node:fs';
import {
  comparePressure,
  maxPressureBytes,
  parsePressureTrace,
  presets,
  pressureDefaults,
} from './docs/pressure-engine.mjs';

function readCSV(filePath) {
  const stats = statSync(filePath);
  if (!stats.isFile() || stats.size > maxPressureBytes) {
    throw new Error('Supply a CSV file up to 256 KiB.');
  }
  return readFileSync(filePath, 'utf8');
}

function helpText() {
  return [
    'node pressure-cli.mjs [file.csv | --preset hand|control|burst|long-context]',
    '                      [--capacity N] [--slots N] [--base-ms N]',
    '                      [--prefill-rate N] [--decode-ms N]',
    '                      [--swap-out-rate N] [--swap-in-rate N] [--json]',
    '',
    'Compares FIFO whole-reservation (prompt + output), dynamic recompute,',
    'and dynamic host swap on a discrete integer-step KV growth model.',
    'All presets and timings are synthetic simulation assumptions.',
    'CSV format: id,arrival_step,prompt,output (1-based integer arrival_step).',
  ].join('\n');
}

function run(args) {
  let filePath = null;
  let presetName = null;
  let json = false;
  const overrides = {};
  const seen = new Set();
  const numericFlags = {
    capacity: 'capacity',
    slots: 'slots',
    'base-ms': 'baseMs',
    'prefill-rate': 'prefillRate',
    'decode-ms': 'decodeMs',
    'swap-out-rate': 'swapOutRate',
    'swap-in-rate': 'swapInRate',
  };

  while (args.length) {
    const arg = args.shift();
    if (arg === '--help' || arg === '-h') {
      console.log(helpText());
      return;
    }
    if (!arg.startsWith('-')) {
      if (filePath) throw new Error('Pass just one CSV trace.');
      filePath = arg;
      continue;
    }
    if (seen.has(arg)) throw new Error('Duplicate option ' + arg);
    seen.add(arg);
    if (arg === '--json') {
      json = true;
    } else if (arg === '--preset') {
      const value = args.shift();
      if (!value || !Object.hasOwn(presets, value)) {
        throw new Error('Choose a preset: ' + Object.keys(presets).join(', '));
      }
      presetName = value;
    } else if (arg.startsWith('--') && Object.hasOwn(numericFlags, arg.slice(2))) {
      const value = args.shift();
      if (!/^\d+(?:\.\d+)?$/.test(value ?? '')) {
        throw new Error('Expected a non-negative number after ' + arg);
      }
      overrides[numericFlags[arg.slice(2)]] = Number(value);
    } else {
      throw new Error('Unknown option ' + arg);
    }
  }

  if (filePath && presetName) {
    throw new Error('Choose either a CSV file path or --preset.');
  }

  let workload;
  let requests;
  let config;
  if (filePath) {
    requests = parsePressureTrace(readCSV(filePath));
    workload = {id: 'custom', name: filePath, synthetic: false};
    config = {...pressureDefaults, ...overrides};
  } else {
    const chosen = presets[presetName ?? 'hand'];
    requests = chosen.requests;
    workload = {id: chosen.id, name: chosen.name, synthetic: chosen.synthetic};
    config = {
      ...pressureDefaults,
      capacity: chosen.capacity,
      slots: chosen.slots,
      ...overrides,
    };
  }

  const {policy: _unused, ...shared} = config;
  const comparison = comparePressure(requests, shared);

  if (json) {
    console.log(JSON.stringify({
      simulated: true,
      synthetic: workload.synthetic,
      workload: workload.id,
      workloadName: workload.name,
      settings: comparison.settings,
      breakeven: comparison.breakeven,
      metrics: {
        fifo: comparison.fifo.metrics,
        recompute: comparison.recompute.metrics,
        swap: comparison.swap.metrics,
      },
      paired: comparison.paired,
      ledger: {
        recompute: comparison.recompute.ledger,
        swap: comparison.swap.ledger,
      },
    }, null, 2));
    return;
  }

  const {settings, breakeven} = comparison;
  console.log(
    `DecodeLane KV Pressure Lab (simulated${workload.synthetic ? ', synthetic preset' : ''}) · ` +
    `${workload.name} · capacity ${settings.capacity} KV · ${settings.slots} slots`,
  );
  console.log(
    `Timing: base ${settings.baseMs} ms · prefill ${settings.prefillRate} tok/ms · ` +
    `decode ${settings.decodeMs} ms/stream · swap out ${settings.swapOutRate} tok/ms · ` +
    `swap in ${settings.swapInRate} tok/ms`,
  );
  console.log(
    `Per-token restore cost: recompute ${breakeven.recomputeMsPerToken.toFixed(4)} ms/tok vs ` +
    `swap ${breakeven.swapMsPerToken.toFixed(4)} ms/tok ` +
    `(cheaper: ${breakeven.winner}; symmetric swap breakeven: ${breakeven.symmetricBreakevenRate} tok/ms)`,
  );
  console.table(['fifo', 'recompute', 'swap'].map(name => {
    const m = comparison[name].metrics;
    return {
      policy: name,
      steps: m.steps,
      'peak live KV': m.peakLiveKv,
      'peak rsvd KV': m.peakReservedKv,
      evictions: m.evictions,
      recompute: m.recomputedTokens,
      'swap out': m.swapOutTokens,
      'swap in': m.swapInTokens,
      'TTFT p95 ms': +m.ttft95Ms.toFixed(3),
      'worst gap ms': +m.maxGapMs.toFixed(3),
      'makespan ms': +m.makespanMs.toFixed(3),
    };
  }));
}

try {
  run(process.argv.slice(2));
} catch (error) {
  console.error('DecodeLane pressure CLI: ' + error.message);
  process.exitCode = 1;
}
