import {
  comparePressure,
  maxPressureBytes,
  parsePressureTrace,
  presets,
  pressureComparisonCSV,
  pressureDefaults,
} from './pressure-engine.mjs';

const MAX_RENDERED_STEPS = 24;
const MAX_RENDERED_ROWS = 24;
const MAX_RENDERED_LEDGER = 25;

const el = id => document.getElementById(id);

const state = {
  presetId: 'hand',
  viewPolicy: 'recompute',
  customRequests: null,
  customName: '',
  comparison: null,
  selectedStepIndex: 0,
  windowStart: 0,
  rowWindowStart: 0,
  ledgerWindowStart: 0,
  uploadSeq: 0,
};

const fmt = (n, d = 5) => {
  if (!Number.isFinite(n)) return '—';
  const rounded = Number(n.toFixed(d));
  return String(rounded);
};

function clearNode(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

function makeCell(text, tag = 'td', className = '') {
  const cell = document.createElement(tag);
  cell.textContent = text;
  if (className) cell.className = className;
  return cell;
}

function readConfig() {
  const capacity = Number(el('capacityInput').value);
  const slots = Number(el('slotsInput').value);
  const baseMs = Number(el('baseMsInput').value);
  const prefillRate = Number(el('prefillRateInput').value);
  const decodeMs = Number(el('decodeMsInput').value);
  const swapOutRate = Number(el('swapOutRateInput').value);
  const swapInRate = Number(el('swapInRateInput').value);
  return {capacity, slots, baseMs, prefillRate, decodeMs, swapOutRate, swapInRate};
}

function setInputsFromConfig(cfg) {
  el('capacityInput').value = String(cfg.capacity);
  el('slotsInput').value = String(cfg.slots);
  el('baseMsInput').value = String(cfg.baseMs);
  el('prefillRateInput').value = String(cfg.prefillRate);
  el('decodeMsInput').value = String(cfg.decodeMs);
  el('swapOutRateInput').value = String(cfg.swapOutRate);
  el('swapInRateInput').value = String(cfg.swapInRate);
}

function activeWorkload(cfg) {
  if (state.presetId === 'custom') {
    return {
      name: state.customName || 'Uploaded CSV',
      requests: state.customRequests,
      summary: 'Custom local trace (processed entirely in this browser tab).',
    };
  }
  const p = presets[state.presetId];
  const modified = cfg && (cfg.capacity !== p.capacity || cfg.slots !== p.slots);
  const summary = modified
    ? `Modified from ${p.name} (preset default: ${p.capacity} KV, ${p.slots} slots). Current run: ${cfg.capacity} KV, ${cfg.slots} slots.`
    : p.summary;
  return {name: p.name, requests: p.requests, summary};
}

function showError(message) {
  const banner = el('statusMsg');
  banner.textContent = message;
  banner.classList.add('error');
  el('labContent').hidden = true;
  el('exportCsvBtn').disabled = true;
}

function showStatus(message) {
  const banner = el('statusMsg');
  banner.textContent = message;
  banner.classList.remove('error');
  el('labContent').hidden = false;
  el('exportCsvBtn').disabled = false;
}

function buildTakeaway(cmp) {
  const fi = cmp.fifo.metrics;
  const rec = cmp.recompute.metrics;
  const sw = cmp.swap.metrics;
  if (rec.evictions === 0 && sw.evictions === 0) {
    const ttftEqual = fi.ttft95Ms === rec.ttft95Ms && rec.ttft95Ms === sw.ttft95Ms;
    const gapEqual = fi.maxGapMs === rec.maxGapMs && rec.maxGapMs === sw.maxGapMs;
    const eqNote = ttftEqual && gapEqual
      ? `Across FIFO, recompute, and swap, TTFT p95 is ${fmt(rec.ttft95Ms)} ms and worst gap is ${fmt(rec.maxGapMs)} ms.`
      : `TTFT p95 is ${fmt(fi.ttft95Ms)} ms (FIFO), ${fmt(rec.ttft95Ms)} ms (recompute), and ${fmt(sw.ttft95Ms)} ms (swap); worst gap is ${fmt(fi.maxGapMs)} ms (FIFO), ${fmt(rec.maxGapMs)} ms (recompute), and ${fmt(sw.maxGapMs)} ms (swap).`;
    return `At capacity ${cmp.settings.capacity} KV, there are 0 evictions and peak live KV is ${rec.peakLiveKv} (FIFO peak reserved ${fi.peakReservedKv} KV). ${eqNote}`;
  }
  const cheaper = cmp.breakeven.winner === 'swap'
    ? `Host swap beats recompute on restore cost (${fmt(sw.makespanMs)} ms vs ${fmt(rec.makespanMs)} ms makespan).`
    : cmp.breakeven.winner === 'recompute'
      ? `Recompute beats host swap on restore cost (${fmt(rec.makespanMs)} ms vs ${fmt(sw.makespanMs)} ms makespan).`
      : `Recompute and host swap tie on per-token restore cost.`;
  const ttftDelta = rec.ttft95Ms - fi.ttft95Ms;
  const gapDelta = rec.maxGapMs - fi.maxGapMs;
  const ttftPhrase = ttftDelta < 0
    ? `cuts p95 TTFT from ${fmt(fi.ttft95Ms)} to ${fmt(rec.ttft95Ms)} ms`
    : ttftDelta > 0
      ? `raises p95 TTFT from ${fmt(fi.ttft95Ms)} to ${fmt(rec.ttft95Ms)} ms`
      : `keeps p95 TTFT at ${fmt(rec.ttft95Ms)} ms`;
  const gapPhrase = gapDelta > 0
    ? `while raising worst gap from ${fmt(fi.maxGapMs)} to ${fmt(rec.maxGapMs)} ms`
    : gapDelta < 0
      ? `while cutting worst gap from ${fmt(fi.maxGapMs)} to ${fmt(rec.maxGapMs)} ms`
      : `with worst gap unchanged at ${fmt(rec.maxGapMs)} ms`;
  return `Compared with FIFO, dynamic recompute ${ttftPhrase} ${gapPhrase} (${rec.evictions} eviction${rec.evictions === 1 ? '' : 's'}). ${cheaper}`;
}

function renderPolicyChart(cmp) {
  const container = el('policyChart');
  clearNode(container);

  const metrics = [
    {
      key: 'ttft95Ms',
      title: 'P95 time to first token',
      hint: 'lower is faster start',
    },
    {
      key: 'maxGapMs',
      title: 'Worst token gap',
      hint: 'lower is smoother stream',
    },
  ];

  const rows = [
    {id: 'fifo', label: 'FIFO', m: cmp.fifo.metrics},
    {id: 'recompute', label: 'Recompute', m: cmp.recompute.metrics},
    {id: 'swap', label: 'Swap', m: cmp.swap.metrics},
  ];

  for (const metric of metrics) {
    const group = document.createElement('div');
    group.className = 'chart-group';

    const title = document.createElement('h3');
    title.className = 'chart-group-title';
    title.textContent = metric.title;
    const hint = document.createElement('span');
    hint.textContent = metric.hint;
    title.appendChild(hint);
    group.appendChild(title);

    const maxVal = Math.max(...rows.map(r => r.m[metric.key] || 0));

    for (const r of rows) {
      const val = r.m[metric.key] || 0;
      const pct = maxVal > 0 ? Math.max(0, Math.min(100, (val / maxVal) * 100)) : 0;

      const row = document.createElement('div');
      row.className = 'chart-row';

      const policyLabel = document.createElement('span');
      policyLabel.className = 'chart-policy';
      policyLabel.textContent = r.label;

      const track = document.createElement('div');
      track.className = 'chart-track';
      const bar = document.createElement('div');
      bar.className = `chart-bar ${r.id}`;
      bar.style.width = `${pct.toFixed(2)}%`;
      track.appendChild(bar);

      const valLabel = document.createElement('span');
      valLabel.className = 'chart-val';
      valLabel.textContent = `${fmt(val)} ms`;

      row.append(policyLabel, track, valLabel);
      group.appendChild(row);
    }

    container.appendChild(group);
  }
}

function renderComparison(cmp) {
  const body = el('compareBody');
  clearNode(body);
  for (const name of ['fifo', 'recompute', 'swap']) {
    const m = cmp[name].metrics;
    const tr = document.createElement('tr');
    if (name === state.viewPolicy) tr.className = 'is-active';
    tr.appendChild(makeCell(name.toUpperCase()));
    tr.appendChild(makeCell(String(m.steps)));
    tr.appendChild(makeCell(String(m.peakLiveKv)));
    tr.appendChild(makeCell(String(m.peakReservedKv)));
    tr.appendChild(makeCell(String(m.evictions)));
    tr.appendChild(makeCell(String(m.recomputedTokens)));
    tr.appendChild(makeCell(`${m.swapOutTokens} / ${m.swapInTokens}`));
    tr.appendChild(makeCell(fmt(m.ttft95Ms)));
    tr.appendChild(makeCell(fmt(m.maxGapMs)));
    tr.appendChild(makeCell(fmt(m.makespanMs)));
    body.appendChild(tr);
  }
}

function renderInspector(run, stepIdx) {
  const step = run.steps[stepIdx];
  if (!step) return;
  el('inspectorTitle').textContent = `Step ${step.step}${step.pressure ? ' · Pressure' : ''}`;
  el('inspectorTime').textContent = `${fmt(step.startMs, 3)}–${fmt(step.endMs, 3)} ms`;

  const pct = step.capacity > 0 ? Math.min(100, (step.usedKv / step.capacity) * 100) : 0;
  const fill = el('kvMeterFill');
  fill.style.width = `${pct.toFixed(1)}%`;
  fill.classList.toggle('is-pressure', Boolean(step.pressure));
  fill.classList.toggle('is-full', !step.pressure && step.usedKv >= step.capacity);
  el('kvMeterCaption').textContent = `${Math.round(pct)}% live KV (${step.usedKv}/${step.capacity})`;

  const dl = el('inspectorStats');
  clearNode(dl);
  const pairs = [
    ['Used KV', `${step.usedKv} / ${step.capacity}`],
    ['Reserved KV', `${step.reservedKv}`],
    ['Free KV', `${step.freeKv}`],
    ['Active slots', `${step.activeCount}`],
    ['Emitted tokens', `${step.emitted}`],
    ['Duration', `${fmt(step.durationMs, 3)} ms`],
  ];
  for (const [k, v] of pairs) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    dl.append(dt, dd);
  }

  const list = el('inspectorList');
  clearNode(list);
  for (const entry of step.entries) {
    const box = document.createElement('div');
    box.className = 'insp-item';
    const top = document.createElement('div');
    top.className = 'insp-item-top';
    const left = document.createElement('span');
    left.textContent = `${entry.id} · ${entry.role}`;
    const right = document.createElement('span');
    right.textContent = `${entry.kv} KV`;
    top.append(left, right);

    const detail = document.createElement('div');
    const parts = [];
    if (entry.deltaKv !== 0) parts.push(`ΔKV ${entry.deltaKv > 0 ? '+' : ''}${entry.deltaKv}`);
    if (entry.evictedKv > 0) parts.push(`evicted ${entry.evictedKv} KV`);
    if (entry.heldOnHost > 0) parts.push(`host ${entry.heldOnHost} KV`);
    if (entry.emittedToken !== null) parts.push(`emitted #${entry.emittedToken}`);
    if (entry.completed) parts.push('completed & released');
    detail.textContent = parts.length ? parts.join(' · ') : 'no KV change';

    box.append(top, detail);
    list.appendChild(box);
  }
}

function renderTimeline(run, {followSelection = true, scrollActive = false, restoreFocus = false} = {}) {
  const steps = run.steps;
  if (!steps.length) return;
  if (state.selectedStepIndex >= steps.length) state.selectedStepIndex = steps.length - 1;
  if (state.selectedStepIndex < 0) state.selectedStepIndex = 0;

  const needsWindow = steps.length > MAX_RENDERED_STEPS;
  const maxStart = Math.max(0, steps.length - MAX_RENDERED_STEPS);
  if (followSelection) {
    if (state.selectedStepIndex < state.windowStart) {
      state.windowStart = state.selectedStepIndex;
    }
    if (state.selectedStepIndex >= state.windowStart + MAX_RENDERED_STEPS) {
      state.windowStart = state.selectedStepIndex - MAX_RENDERED_STEPS + 1;
    }
  }
  state.windowStart = Math.min(Math.max(0, state.windowStart), maxStart);

  if (!followSelection) {
    const winEnd = state.windowStart + MAX_RENDERED_STEPS - 1;
    if (state.selectedStepIndex < state.windowStart) {
      state.selectedStepIndex = state.windowStart;
    } else if (state.selectedStepIndex > winEnd) {
      state.selectedStepIndex = Math.min(steps.length - 1, state.windowStart);
    }
  }

  const visibleSteps = needsWindow
    ? steps.slice(state.windowStart, state.windowStart + MAX_RENDERED_STEPS)
    : steps;

  const winControls = el('windowControls');
  winControls.hidden = !needsWindow;
  if (needsWindow) {
    const first = visibleSteps[0].step;
    const last = visibleSteps[visibleSteps.length - 1].step;
    el('windowLabel').textContent = `Showing steps ${first}–${last} of ${steps.length}`;
    el('winPrevBtn').disabled = state.windowStart === 0;
    el('winNextBtn').disabled = state.windowStart >= maxStart;
  }

  const needsRowWindow = run.rows.length > MAX_RENDERED_ROWS;
  const maxRowStart = Math.max(0, run.rows.length - MAX_RENDERED_ROWS);
  state.rowWindowStart = Math.min(Math.max(0, state.rowWindowStart), maxRowStart);
  const visibleRows = needsRowWindow
    ? run.rows.slice(state.rowWindowStart, state.rowWindowStart + MAX_RENDERED_ROWS)
    : run.rows;

  const rowControls = el('rowWindowControls');
  rowControls.hidden = !needsRowWindow;
  if (needsRowWindow) {
    const rFirst = state.rowWindowStart + 1;
    const rLast = state.rowWindowStart + visibleRows.length;
    el('rowWindowLabel').textContent = `Showing requests ${rFirst}–${rLast} of ${run.rows.length}`;
    el('rowPrevBtn').disabled = state.rowWindowStart === 0;
    el('rowNextBtn').disabled = state.rowWindowStart >= maxRowStart;
  }

  const head = el('laneHead');
  const body = el('laneBody');
  clearNode(head);
  clearNode(body);

  let activeBtn = null;
  const hr = document.createElement('tr');
  hr.appendChild(makeCell('Req / Step', 'th', 'sticky-col'));
  visibleSteps.forEach((step, offset) => {
    const absIdx = state.windowStart + offset;
    const th = document.createElement('th');
    th.scope = 'col';
    if (step.pressure) th.classList.add('step-col-pressure');
    if (absIdx === state.selectedStepIndex) th.classList.add('cell-active-col');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'step-btn';
    const isSelected = absIdx === state.selectedStepIndex;
    btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    btn.setAttribute('aria-label', `Inspect step ${step.step}`);
    btn.textContent = `S${step.step}`;
    if (isSelected) activeBtn = btn;
    btn.addEventListener('click', () => {
      state.selectedStepIndex = absIdx;
      renderTimeline(run, {followSelection: true, scrollActive: true, restoreFocus: true});
    });
    th.appendChild(btn);
    hr.appendChild(th);
  });
  head.appendChild(hr);

  const kvRow = document.createElement('tr');
  kvRow.appendChild(makeCell('Live KV', 'td', 'sticky-col'));
  visibleSteps.forEach((step, offset) => {
    const absIdx = state.windowStart + offset;
    const td = makeCell(`${step.usedKv}/${step.capacity}`);
    if (step.pressure) td.classList.add('step-col-pressure');
    if (absIdx === state.selectedStepIndex) td.classList.add('cell-active-col');
    kvRow.appendChild(td);
  });
  body.appendChild(kvRow);

  for (const row of visibleRows) {
    const tr = document.createElement('tr');
    tr.appendChild(makeCell(row.id, 'td', 'sticky-col'));
    visibleSteps.forEach((step, offset) => {
      const absIdx = state.windowStart + offset;
      const td = document.createElement('td');
      if (absIdx === state.selectedStepIndex) td.classList.add('cell-active-col');
      const entry = step.entries.find(e => e.id === row.id);
      if (!entry) {
        const empty = document.createElement('span');
        empty.className = 'chip-empty';
        empty.textContent = '·';
        td.appendChild(empty);
      } else {
        const chip = document.createElement('span');
        chip.className = `lane-chip ${entry.role}`;
        const label = document.createElement('span');
        label.textContent =
          entry.role === 'prefill' ? `PRE ${entry.kv}` :
          entry.role === 'decode' ? `DEC ${entry.kv}` :
          entry.role === 'restore' ? `RST ${entry.kv}` :
          entry.role === 'evicted' ? `EV -${entry.evictedKv}` :
          entry.role === 'paused' ? 'PAUSE' : 'WAIT';
        chip.appendChild(label);
        if (entry.emittedToken !== null) {
          const tok = document.createElement('span');
          tok.textContent = `t${entry.emittedToken}${entry.completed ? '✓' : ''}`;
          chip.appendChild(tok);
        }
        td.appendChild(chip);
      }
      tr.appendChild(td);
    });
    body.appendChild(tr);
  }

  if (restoreFocus && activeBtn) {
    activeBtn.focus({preventScroll: true});
  }
  if (scrollActive && activeBtn) {
    activeBtn.scrollIntoView({block: 'nearest', inline: 'nearest'});
  }

  renderInspector(run, state.selectedStepIndex);
}

function renderLedger(run) {
  const body = el('ledgerBody');
  clearNode(body);
  el('ledgerCount').textContent = `${run.ledger.length} event${run.ledger.length === 1 ? '' : 's'} (${state.viewPolicy.toUpperCase()})`;

  const needsLedgerWindow = run.ledger.length > MAX_RENDERED_LEDGER;
  const maxLedgerStart = Math.max(0, run.ledger.length - MAX_RENDERED_LEDGER);
  state.ledgerWindowStart = Math.min(Math.max(0, state.ledgerWindowStart), maxLedgerStart);

  const ledgerControls = el('ledgerWindowControls');
  ledgerControls.hidden = !needsLedgerWindow;
  const visibleEvents = needsLedgerWindow
    ? run.ledger.slice(state.ledgerWindowStart, state.ledgerWindowStart + MAX_RENDERED_LEDGER)
    : run.ledger;

  if (needsLedgerWindow) {
    const first = state.ledgerWindowStart + 1;
    const last = state.ledgerWindowStart + visibleEvents.length;
    el('ledgerWindowLabel').textContent = `Showing events ${first}–${last} of ${run.ledger.length}`;
    el('ledgerPrevBtn').disabled = state.ledgerWindowStart === 0;
    el('ledgerNextBtn').disabled = state.ledgerWindowStart >= maxLedgerStart;
  }

  if (!run.ledger.length) {
    const tr = document.createElement('tr');
    const td = makeCell('No eviction or restore events for this policy and capacity.', 'td');
    td.colSpan = 8;
    td.style.textAlign = 'left';
    tr.appendChild(td);
    body.appendChild(tr);
    return;
  }
  for (const ev of visibleEvents) {
    const tr = document.createElement('tr');
    tr.appendChild(makeCell(`S${ev.step}`));
    tr.appendChild(makeCell(ev.type));
    tr.appendChild(makeCell(ev.id));
    tr.appendChild(makeCell(String(ev.tokens)));
    tr.appendChild(makeCell(String(ev.emittedSoFar)));
    tr.appendChild(makeCell(String(ev.pausedSteps)));
    tr.appendChild(makeCell(fmt(ev.costMs, 3)));
    tr.appendChild(makeCell(ev.reason));
    body.appendChild(tr);
  }
}

function recompute() {
  let cfg;
  try {
    cfg = readConfig();
  } catch (err) {
    state.comparison = null;
    showError(`Invalid simulation settings: ${err.message}`);
    return;
  }
  const wl = activeWorkload(cfg);
  if (!wl.requests) {
    state.comparison = null;
    showError('Select a local CSV file with header id,arrival_step,prompt,output.');
    return;
  }
  try {
    const cmp = comparePressure(wl.requests, cfg);
    state.comparison = cmp;
    el('presetSummary').textContent = wl.summary;
    el('operatorTakeaway').textContent = buildTakeaway(cmp);
    el('breakevenNote').textContent =
      `Per-token restore cost: recompute ${fmt(cmp.breakeven.recomputeMsPerToken, 4)} ms/tok vs swap ${fmt(cmp.breakeven.swapMsPerToken, 4)} ms/tok (symmetric breakeven: ${fmt(cmp.breakeven.symmetricBreakevenRate, 2)} tok/ms).`;
    renderPolicyChart(cmp);
    renderComparison(cmp);
    const run = cmp[state.viewPolicy];
    renderTimeline(run, {followSelection: true});
    renderLedger(run);
    showStatus(`${wl.name} · ${cmp.settings.capacity} KV capacity · ${cmp.settings.slots} slots`);
  } catch (err) {
    state.comparison = null;
    showError(`Invalid simulation settings or trace: ${err.message}`);
  }
}

function bindEvents() {
  document.querySelectorAll('input[name="preset"]').forEach(radio => {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.uploadSeq += 1;
      state.presetId = radio.value;
      state.selectedStepIndex = 0;
      state.windowStart = 0;
      state.rowWindowStart = 0;
      state.ledgerWindowStart = 0;
      el('csvUploadWrap').hidden = state.presetId !== 'custom';
      if (state.presetId !== 'custom') {
        const p = presets[state.presetId];
        setInputsFromConfig({...pressureDefaults, capacity: p.capacity, slots: p.slots});
      }
      recompute();
    });
  });

  document.querySelectorAll('input[name="viewPolicy"]').forEach(radio => {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.viewPolicy = radio.value;
      state.ledgerWindowStart = 0;
      if (state.comparison) {
        renderComparison(state.comparison);
        renderTimeline(state.comparison[state.viewPolicy], {followSelection: true});
        renderLedger(state.comparison[state.viewPolicy]);
      }
    });
  });

  for (const id of [
    'capacityInput', 'slotsInput', 'baseMsInput', 'prefillRateInput',
    'decodeMsInput', 'swapOutRateInput', 'swapInRateInput',
  ]) {
    el(id).addEventListener('change', recompute);
  }

  el('csvFile').addEventListener('change', async e => {
    const token = ++state.uploadSeq;
    const file = e.target.files?.[0];
    if (!file) {
      state.customRequests = null;
      state.customName = '';
      state.comparison = null;
      showError('Select a local CSV file with header id,arrival_step,prompt,output.');
      return;
    }
    if (file.size > maxPressureBytes) {
      state.customRequests = null;
      state.customName = '';
      state.comparison = null;
      showError('Provide a CSV file no larger than 256 KiB.');
      return;
    }
    try {
      const text = await file.text();
      if (token !== state.uploadSeq || state.presetId !== 'custom') return;
      state.customRequests = parsePressureTrace(text);
      state.customName = file.name;
      state.selectedStepIndex = 0;
      state.windowStart = 0;
      state.rowWindowStart = 0;
      state.ledgerWindowStart = 0;
      recompute();
    } catch (err) {
      if (token !== state.uploadSeq || state.presetId !== 'custom') return;
      state.customRequests = null;
      state.customName = '';
      state.comparison = null;
      showError(err.message);
    }
  });

  el('resetBtn').addEventListener('click', () => {
    state.uploadSeq += 1;
    state.presetId = 'hand';
    state.viewPolicy = 'recompute';
    state.customRequests = null;
    state.customName = '';
    state.selectedStepIndex = 0;
    state.windowStart = 0;
    state.rowWindowStart = 0;
    state.ledgerWindowStart = 0;
    el('csvUploadWrap').hidden = true;
    el('csvFile').value = '';
    const handRadio = document.querySelector('input[name="preset"][value="hand"]');
    if (handRadio) handRadio.checked = true;
    const recRadio = document.querySelector('input[name="viewPolicy"][value="recompute"]');
    if (recRadio) recRadio.checked = true;
    setInputsFromConfig({...pressureDefaults, capacity: presets.hand.capacity, slots: presets.hand.slots});
    recompute();
  });

  el('exportCsvBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    const csv = pressureComparisonCSV(state.comparison);
    const blob = new Blob([csv], {type: 'text/csv;charset=utf-8'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `decodelane-pressure-${state.presetId}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  el('winPrevBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    state.windowStart = Math.max(0, state.windowStart - MAX_RENDERED_STEPS);
    renderTimeline(state.comparison[state.viewPolicy], {followSelection: false, scrollActive: true});
  });

  el('winNextBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    const run = state.comparison[state.viewPolicy];
    const maxStart = Math.max(0, run.steps.length - MAX_RENDERED_STEPS);
    state.windowStart = Math.min(maxStart, state.windowStart + MAX_RENDERED_STEPS);
    renderTimeline(run, {followSelection: false, scrollActive: true});
  });

  el('rowPrevBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    state.rowWindowStart = Math.max(0, state.rowWindowStart - MAX_RENDERED_ROWS);
    renderTimeline(state.comparison[state.viewPolicy], {followSelection: true});
  });

  el('rowNextBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    const run = state.comparison[state.viewPolicy];
    const maxRowStart = Math.max(0, run.rows.length - MAX_RENDERED_ROWS);
    state.rowWindowStart = Math.min(maxRowStart, state.rowWindowStart + MAX_RENDERED_ROWS);
    renderTimeline(run, {followSelection: true});
  });

  el('ledgerPrevBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    state.ledgerWindowStart = Math.max(0, state.ledgerWindowStart - MAX_RENDERED_LEDGER);
    renderLedger(state.comparison[state.viewPolicy]);
  });

  el('ledgerNextBtn').addEventListener('click', () => {
    if (!state.comparison) return;
    const run = state.comparison[state.viewPolicy];
    const maxLedgerStart = Math.max(0, run.ledger.length - MAX_RENDERED_LEDGER);
    state.ledgerWindowStart = Math.min(maxLedgerStart, state.ledgerWindowStart + MAX_RENDERED_LEDGER);
    renderLedger(run);
  });

  el('laneScroll').addEventListener('keydown', e => {
    if (!state.comparison) return;
    const run = state.comparison[state.viewPolicy];
    if (!run.steps.length) return;
    const hadBtnFocus = e.target && e.target.classList && e.target.classList.contains('step-btn');
    let next = state.selectedStepIndex;
    if (e.key === 'ArrowRight') next = Math.min(run.steps.length - 1, next + 1);
    else if (e.key === 'ArrowLeft') next = Math.max(0, next - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = run.steps.length - 1;
    else return;
    e.preventDefault();
    state.selectedStepIndex = next;
    renderTimeline(run, {followSelection: true, scrollActive: true, restoreFocus: hadBtnFocus});
  });
}

setInputsFromConfig({...pressureDefaults, capacity: presets.hand.capacity, slots: presets.hand.slots});
bindEvents();
recompute();
