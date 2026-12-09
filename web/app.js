'use strict';

const FEATURES = ['ret5', 'ret20', 'px/ma50', 'ma20/ma50', 'vol/avg20', 'volatility20', 'sentiment'];
const STAGES = ['load', 'features', 'split', 'normalize', 'train', 'evaluate', 'sentiment', 'rank', 'plan', 'explain'];
const STATUS_TEXT = { idle: 'Waiting', running: 'Running', done: 'Done', warn: 'Check', failed: 'Failed' };

const state = {
  socket: null,
  reconnectTimer: null,
  pending: false,
  failed: false,
  sources: { prices: 'demo', news: 'demo', gdelt: '' },
  logs: [],
  losses: {},
  report: null,
  toastTimer: null,
  llm: false,
  startCash: 0,
  parse: null,
  chartQueued: false
};

const byId = id => document.getElementById(id);
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

/* ---------- small DOM helpers ---------- */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([key, val]) => node.setAttribute(key, val));
  return node;
}
function icon(name) {
  const svg = svgEl('svg', { class: 'ic' });
  const use = svgEl('use', { href: `#i-${name}` });
  svg.appendChild(use);
  return svg;
}
function stagger(nodes) {
  nodes.forEach((node, index) => node.style.setProperty('--i', String(index)));
  return nodes;
}

function localDateString(date) {
  const adjusted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
  return adjusted.toISOString().slice(0, 10);
}
byId('end').value = localDateString(new Date());

/* ---------- formatting ---------- */
function formatPercent(value, digits = 2) {
  return Number.isFinite(Number(value)) ? `${(Number(value) * 100).toFixed(digits)}%` : 'N/A';
}
function formatMoney(value) {
  return Number.isFinite(Number(value))
    ? new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' }).format(Number(value))
    : 'N/A';
}
function formatScore(value, digits = 4) {
  return Number.isFinite(Number(value)) ? Number(value).toFixed(digits) : 'N/A';
}
function percentNumber(text) {
  const parsed = parseFloat(String(text).replace('%', ''));
  return Number.isFinite(parsed) ? parsed : NaN;
}
function dayValue(text) {
  return Date.parse(`${text}T00:00:00Z`);
}

/* ---------- connection and run status ---------- */
function setConnection(connected) {
  const badge = byId('connection');
  badge.classList.toggle('connected', connected);
  badge.classList.toggle('disconnected', !connected);
  badge.replaceChildren(el('i'), document.createTextNode(connected ? ' Connected' : ' Reconnecting'));
}

function setRunState(kind, message) {
  const indicator = byId('run-indicator');
  indicator.classList.remove('running', 'failed');
  if (kind === 'running') indicator.classList.add('running');
  if (kind === 'failed') indicator.classList.add('failed');
  $('span', indicator).textContent = kind === 'running' ? 'Running' : kind === 'failed' ? 'Needs attention' : 'Idle';
  byId('run-status').textContent = message;
}

function toast(message, error = false) {
  const node = byId('toast');
  node.textContent = message;
  node.classList.toggle('error', error);
  node.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => node.classList.remove('show'), 4200);
}

function setPending(active) {
  state.pending = active;
  ['run-analysis', 'intro-run', 'download-prices', 'download-news'].forEach(id => {
    byId(id).disabled = active;
  });
  if (active) setRunState('running', 'Working…');
}

/* ---------- stages ---------- */
function setStage(id, status) {
  const section = byId(`stage-${id}`);
  section.dataset.state = status;
  $('.chip', section).textContent = STATUS_TEXT[status];
  const railItem = $(`#rail [data-stage="${id}"]`);
  if (railItem) railItem.dataset.state = status;
}
function stageStatus(id) {
  return byId(`stage-${id}`).dataset.state;
}
function slot(id) {
  return $('.slot', byId(`stage-${id}`));
}
function fill(id, ...nodes) {
  const target = slot(id);
  target.replaceChildren(...nodes);
}
function resetStages() {
  STAGES.forEach(id => {
    setStage(id, 'idle');
    slot(id).replaceChildren();
  });
}

/* ---------- reusable pieces ---------- */
function block(title, ...children) {
  const wrapper = el('div', 'block');
  if (title) wrapper.appendChild(el('p', 'block-title', title));
  wrapper.append(...children);
  return wrapper;
}

function statList(items) {
  const list = el('dl', 'stats');
  items.forEach(([label, value, note]) => {
    const cell = el('div');
    const dd = el('dd', '', value);
    if (note) dd.appendChild(el('small', '', note));
    cell.append(el('dt', '', label), dd);
    list.appendChild(cell);
  });
  return list;
}

function callout(kind, title, text) {
  const node = el('div', `callout ${kind}`);
  node.appendChild(icon(kind === 'info' ? 'info' : 'alert'));
  const body = el('div');
  if (title) body.appendChild(el('strong', '', title + ' '));
  body.appendChild(document.createTextNode(text));
  node.appendChild(body);
  return node;
}

function makeTable(headers, rows, numericFrom = 1) {
  const wrap = el('div', 'tbl-wrap');
  const table = el('table');
  const head = el('tr');
  headers.forEach((text, index) => head.appendChild(el('th', index >= numericFrom ? 'numeric' : '', text)));
  table.appendChild(el('thead')).appendChild(head);
  const body = el('tbody');
  rows.forEach(cells => {
    const tr = el('tr');
    cells.forEach((cell, index) => {
      const td = el('td', index >= numericFrom ? 'numeric' : '');
      if (cell instanceof Node) td.appendChild(cell);
      else if (cell && typeof cell === 'object') {
        td.textContent = cell.text;
        if (cell.className) td.classList.add(...cell.className.split(' '));
      } else td.textContent = cell;
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });
  table.appendChild(body);
  wrap.appendChild(table);
  return wrap;
}

function divergingTrack(value, limit, className) {
  const track = el('div', 'track div');
  const magnitude = Math.min(1, Math.abs(value) / (limit || 1)) * 50;
  const bar = el('i', `fill ${className || (value >= 0 ? 'pos' : 'neg')}`);
  if (value >= 0) {
    bar.style.setProperty('--from', '50%');
    bar.style.setProperty('--origin', 'left');
  } else {
    bar.style.setProperty('--from', `${50 - magnitude}%`);
    bar.style.setProperty('--origin', 'right');
  }
  bar.style.setProperty('--w', `${magnitude}%`);
  track.appendChild(bar);
  return track;
}

/* ---------- log parsing: fills early stages live ---------- */
function freshParse() {
  return {
    title: '', data: {}, split: [], features: null, cov: [], preview: [],
    norm: {}, train: {}, comparison: [], goal: [], goalValue: '', prompt: '', source: '', validation: ''
  };
}

function handleLogText(text) {
  const header = text.match(/^\s*={20,}\n(.+)\n={20,}\s*$/);
  if (header) {
    onSection(header[1].trim());
    return;
  }
  const p = state.parse;
  const section = p.title;
  if (section.startsWith('RAW PROMPT')) {
    p.prompt += (p.prompt ? '\n' : '') + text;
    return;
  }
  text.split('\n').forEach(line => ingestLine(section, line, p));
}

function ingestLine(section, line, p) {
  let m;
  if (section === 'DATA') {
    if ((m = line.match(/^(\d+) price rows \| (\S+) to (\S+)/))) Object.assign(p.data, { priceRows: +m[1], start: m[2], end: m[3] });
    else if ((m = line.match(/^Symbols: (.+)$/))) p.data.symbols = m[1].split(',').map(s => s.trim());
    else if ((m = line.match(/^News rows: (\d+)/))) p.data.newsRows = +m[1];
    else if ((m = line.match(/^(\S+) headlines: (\d+)$/))) (p.data.headlines ||= {})[m[1]] = +m[2];
  } else if (section === 'FEATURES AND DATE SPLITS') {
    if ((m = line.match(/^(Train|Validation|Test): (\S+) to (\S+) \((\d+) rows\)/))) p.split.push({ name: m[1], start: m[2], end: m[3], rows: +m[4] });
    else if (line.startsWith('Features:')) p.features = line.slice(9).split(',').map(s => s.trim()).filter(Boolean);
  } else if (section === 'SENTIMENT COVERAGE') {
    if ((m = line.match(/^(Train|Validation|Test): scored (\d+)\/(\d+) rows .*?nonzero scores (\d+); distinct scored values (\d+)/))) {
      p.cov.push({ name: m[1], scored: +m[2], rows: +m[3], nonzero: +m[4], distinct: +m[5] });
    }
  } else if (section === 'FEATURE AND LABEL PREVIEW') {
    if ((m = line.match(/^(Train|Validation|Test)\s+(\S+)\s+(\d{4}-\d\d-\d\d)\s+(\d{4}-\d\d-\d\d)\s+(.+)$/))) {
      const nums = m[5].trim().split(/\s+/);
      if (nums.length === 8) p.preview.push({ split: m[1], symbol: m[2], day: m[3], nums });
    }
  } else if (section.includes('NORMALIZATION AND TRAINING')) {
    const model = section.split(' — ')[0];
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length === 4 && FEATURES.includes(cols[0])) (p.norm[model] ||= []).push(cols);
    else if ((m = line.match(/^(.+): completed (\d+)\/(\d+) epochs \((.+)\)\.$/))) (p.train[m[1]] ||= {}).done = { epochs: +m[2], total: +m[3], reason: m[4] };
    else if ((m = line.match(/^Best validation epoch: (\d+)\. Using (.+) weights\.$/))) {
      const last = Object.values(p.train).pop();
      if (last) Object.assign(last, { best: +m[1], weights: m[2] });
    }
  } else if (section === 'MODEL COMPARISON') {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length === 3 && cols[0] !== 'Model' && !/^-+$/.test(cols[0]) && (/%$/.test(cols[1]) || cols[1] === 'N/A')) {
      p.comparison.push({ model: cols[0], direction_accuracy: cols[1], return_mse: cols[2] });
    }
  } else if (section === 'GOAL PORTFOLIO') {
    const cols = line.trim().split(/\s{2,}/);
    if (cols.length === 4 && cols[2].startsWith('$') && /^\d+$/.test(cols[1])) p.goal.push({ symbol: cols[0], shares: +cols[1], price: cols[2], value: cols[3] });
    else if ((m = line.match(/^Portfolio value: (\$[\d,.]+)/))) p.goalValue = m[1];
  } else if (section === 'EXPLANATION') {
    if ((m = line.match(/^Source: (.+?) \| Validation: (.+)$/))) { p.source = m[1]; p.validation = m[2]; }
  }
}

function onSection(title) {
  finalizeSection(state.parse.title);
  state.parse.title = title;
  flow(title);
}

function finalizeSection(title) {
  const p = state.parse;
  if (title === 'DATA') renderLoad();
  else if (title === 'FEATURES AND DATE SPLITS') { renderFeatures(); renderSplit(); }
  else if (title === 'SENTIMENT COVERAGE') renderSentiment({ coverage: coverageFromLog(), ranking: null });
  else if (title === 'FEATURE AND LABEL PREVIEW') renderPreview();
  else if (title.includes('NORMALIZATION AND TRAINING')) { renderNormalize(); renderTrain(); }
  else if (title === 'MODEL COMPARISON') renderEvaluate({ model_comparison: p.comparison });
}

function flow(title) {
  if (title === 'DATA') setStage('load', 'running');
  else if (title === 'FEATURES AND DATE SPLITS') {
    ['load', 'features', 'split'].forEach(id => setStage(id, 'done'));
    setStage('sentiment', 'running');
  } else if (title === 'FEATURE AND LABEL PREVIEW') {
    setStage('sentiment', 'done');
    setStage('normalize', 'running');
  } else if (title.includes('NORMALIZATION AND TRAINING')) {
    setStage('normalize', 'done');
    setStage('train', 'done');
  } else if (title === 'MODEL COMPARISON' || title === 'EXPANDING WALK-FORWARD EVALUATION') {
    setStage('train', 'done');
    setStage('evaluate', 'running');
  } else if (title === 'PREDICTIONS + SENTIMENT') {
    setStage('evaluate', 'done');
    setStage('rank', 'running');
  } else if (title === 'GOAL PORTFOLIO') {
    setStage('rank', 'done');
    setStage('plan', 'running');
  } else if (title === 'EXPLANATION') {
    setStage('plan', 'done');
    setStage('explain', 'running');
  }
}

function coverageFromLog() {
  const out = {};
  state.parse.cov.forEach(row => { out[row.name.toLowerCase()] = row; });
  return out;
}

/* ---------- stage renderers ---------- */
function renderLoad() {
  const d = state.parse.data;
  if (!d.priceRows) return;
  const parts = [block('', statList([
    ['Price rows', d.priceRows.toLocaleString(), 'daily bars'],
    ['Date range', d.start || '', d.end ? `to ${d.end}` : ''],
    ['Tickers', String((d.symbols || []).length), (d.symbols || []).join(' ')],
    ['Headlines', (d.newsRows ?? 0).toLocaleString(), 'timestamped']
  ]))];
  const counts = d.headlines ? Object.entries(d.headlines) : [];
  if (counts.length) {
    const peak = Math.max(1, ...counts.map(([, n]) => n));
    const bars = el('div', 'bars');
    counts.forEach(([symbol, n]) => {
      const row = el('div', 'bar-row');
      const track = el('div', 'track');
      const fillBar = el('i', 'fill accent');
      fillBar.style.setProperty('--w', `${(n / peak) * 100}%`);
      track.appendChild(fillBar);
      row.append(el('span', 'bar-label', symbol), track, el('span', 'bar-value', String(n)));
      bars.appendChild(row);
    });
    parts.push(block('Headlines per ticker', bars));
  }
  fill('load', ...stagger(parts));
}

function renderFeatures() {
  const p = state.parse;
  const names = p.features && p.features.length ? p.features : FEATURES;
  const chips = el('div', 'chips');
  names.forEach(name => chips.appendChild(el('span', name === 'sentiment' ? 'tag accent' : 'tag', name)));
  fill('features', ...stagger([
    block('Model inputs', chips),
    el('p', 'note', 'Every numeric window ends before the decision date, and each headline is older than the day it scores. The label is close[t+20] / close[t] - 1, a real return and not a yes or no.')
  ]));
}

function renderPreview() {
  const rows = state.parse.preview;
  if (!rows.length) return;
  const perSplit = {};
  const picked = rows.filter(row => (perSplit[row.split] = (perSplit[row.split] || 0) + 1) <= 2);
  const table = makeTable(
    ['Split', 'Ticker', 'Decision', ...FEATURES, 'Fwd return'],
    picked.map(row => [row.split, row.symbol, row.day, ...row.nums.map(n => Number(n).toFixed(4))]),
    3
  );
  const target = slot('features');
  const wrapper = block('Sample rows, raw and before normalization', table);
  wrapper.style.setProperty('--i', '2');
  target.appendChild(wrapper);
}

function renderSplit() {
  const segments = state.parse.split;
  if (segments.length < 3) return;
  const start = Math.min(...segments.map(s => dayValue(s.start)));
  const end = Math.max(...segments.map(s => dayValue(s.end)));
  const span = Math.max(1, end - start);
  const timeline = el('div', 'timeline');
  let previousEnd = null;
  segments.forEach(seg => {
    const left = ((dayValue(seg.start) - start) / span) * 100;
    const width = Math.max(1.5, ((dayValue(seg.end) - dayValue(seg.start)) / span) * 100);
    if (previousEnd !== null && dayValue(seg.start) > previousEnd) {
      const gap = el('i', 'gap');
      gap.style.setProperty('--left', `${((previousEnd - start) / span) * 100}%`);
      gap.style.setProperty('--w', `${((dayValue(seg.start) - previousEnd) / span) * 100}%`);
      timeline.appendChild(gap);
    }
    const node = el('div', `seg ${{ Train: 'train', Validation: 'val', Test: 'test' }[seg.name] || ''}`);
    node.style.setProperty('--left', `${left}%`);
    node.style.setProperty('--w', `${width}%`);
    node.append(document.createTextNode(seg.name), el('small', '', `${seg.rows.toLocaleString()} rows`));
    timeline.appendChild(node);
    previousEnd = dayValue(seg.end);
  });
  const axis = el('div', 'axis-dates');
  axis.append(el('span', '', segments[0].start), el('span', '', segments[segments.length - 1].end));
  const legend = el('div', 'legend-row');
  segments.forEach(seg => legend.appendChild(el('span', 'mono', `${seg.name}  ${seg.start} to ${seg.end}`)));
  const hatch = el('span');
  hatch.append(el('i', 'hatch'), document.createTextNode('Embargo: labels crossing a boundary are dropped'));
  legend.appendChild(hatch);
  fill('split', ...stagger([block('', timeline, axis, legend)]));
}

function renderSentiment({ coverage, ranking, reasonsOnly }) {
  const rows = ['train', 'validation', 'test'].filter(key => coverage && coverage[key]).map(key => {
    const c = coverage[key];
    const percent = c.rows ? (100 * c.scored) / c.rows : 0;
    return [key[0].toUpperCase() + key.slice(1), `${c.scored} / ${c.rows}`, `${percent.toFixed(1)}%`, String(c.nonzero), String(c.distinct)];
  });
  const parts = [];
  if (rows.length) parts.push(block('Score coverage by split', makeTable(['Split', 'Scored rows', 'Coverage', 'Non-zero', 'Distinct values'], rows)));
  const trainDistinct = coverage && coverage.train ? coverage.train.distinct : 0;
  if (!state.llm) {
    parts.push(callout('info', 'Local LLM is off.', 'Every sentiment score is neutral, so the sentiment model matches the price-only model. Switch on Local LLM in the control bar to score headlines.'));
  } else if (trainDistinct <= 1) {
    parts.push(callout('warn', 'No variation in training sentiment.', 'The network cannot learn a sentiment effect from constant scores. Load historical news that covers the training dates.'));
  }
  if (ranking && ranking.some(item => Math.abs(item.sentiment) > 1e-9)) {
    const bars = el('div', 'bars');
    ranking.forEach(item => {
      const row = el('div', 'bar-row');
      const label = el('span', 'bar-label', item.symbol);
      const value = el('span', `bar-value ${item.sentiment > 0 ? 'positive' : item.sentiment < 0 ? 'negative' : ''}`, formatScore(item.sentiment, 2));
      row.append(label, divergingTrack(item.sentiment, 1), value);
      if (item.reason) row.appendChild(el('span', 'reason', item.reason));
      bars.appendChild(row);
    });
    parts.push(block('Score per stock, -1 to +1', bars));
  }
  fill('sentiment', ...stagger(parts));
}

function renderNormalize() {
  const names = Object.keys(state.parse.norm);
  if (!names.length) return;
  const key = names.find(name => name.includes('+')) || names[0];
  const rows = state.parse.norm[key].map(cols => [cols[0], cols[1], cols[2]]);
  fill('normalize', ...stagger([
    el('p', 'note', 'Fitted on training rows only. The same means and spreads scale validation and test, so nothing from the future leaks backward.'),
    block(`Training statistics, ${key.toLowerCase()} model`, makeTable(['Feature', 'Training mean', 'Spread (std)'], rows))
  ]));
}

function renderTrain() {
  const entries = Object.entries(state.parse.train).filter(([, t]) => t.done);
  if (!entries.length) return;
  const tiles = el('div', 'tiles');
  entries.forEach(([name, t]) => {
    const series = state.losses[name] || [];
    const last = series[series.length - 1];
    const tile = el('div', 'tile');
    tile.appendChild(el('h3', '', name));
    tile.appendChild(el('div', 'big', `${t.done.epochs} / ${t.done.total}`));
    const bits = [];
    if (t.best) bits.push(`Best validation epoch ${t.best}`);
    if (t.weights) bits.push(`${t.weights} weights`);
    if (last) bits.push(`train ${last.train.toFixed(4)}, validation ${last.validation.toFixed(4)}`);
    tile.appendChild(el('small', '', bits.join(' · ') || t.done.reason));
    tiles.appendChild(tile);
  });
  fill('train', ...stagger([tiles]));
}

function renderEvaluate(data) {
  const rows = data.model_comparison || [];
  if (!rows.length) return;
  const accs = rows.map(row => percentNumber(row.direction_accuracy)).filter(Number.isFinite);
  const parts = [];
  if (accs.length) {
    const lo = Math.min(40, Math.floor((Math.min(...accs) - 5) / 5) * 5);
    const hi = Math.max(85, Math.ceil((Math.max(...accs) + 5) / 5) * 5);
    const at = value => ((value - lo) / (hi - lo)) * 100;
    const baselineRow = rows.find(row => /baseline/i.test(row.model));
    const baseline = baselineRow ? percentNumber(baselineRow.direction_accuracy) : NaN;
    const bars = el('div', 'bars');
    rows.forEach(row => {
      const acc = percentNumber(row.direction_accuracy);
      const line = el('div', 'bar-row');
      const label = el('span', 'bar-label', row.model);
      const mse = /^N\/A/.test(row.return_mse) ? row.return_mse.replace(/^N\/A\s*/, '').replace(/[()]/g, '') : `return MSE ${row.return_mse}`;
      if (mse) label.appendChild(el('small', '', mse));
      const track = el('div', 'track');
      const zone = el('i', 'zone');
      zone.style.setProperty('--at', `${at(80)}%`);
      track.appendChild(zone);
      if (Number.isFinite(acc)) {
        const fillBar = el('i', `fill ${/ANN/.test(row.model) ? 'accent' : ''}`);
        fillBar.style.setProperty('--w', `${Math.max(0, at(acc))}%`);
        track.appendChild(fillBar);
      }
      if (Number.isFinite(baseline)) {
        const mark = el('i', 'mark');
        mark.style.setProperty('--at', `${at(baseline)}%`);
        track.appendChild(mark);
      }
      line.append(label, track, el('span', 'bar-value', Number.isFinite(acc) ? `${acc.toFixed(1)}%` : 'N/A'));
      bars.appendChild(line);
    });
    const note = el('div', 'scale-note');
    const baseNote = el('span');
    baseNote.append(el('i'), document.createTextNode('Majority-class baseline'));
    const zoneNote = el('span');
    zoneNote.append(el('i', 'zone'), document.createTextNode('Above 80% is a bug, not a discovery'));
    note.append(baseNote, zoneNote, el('span', 'mono', `Axis ${lo}% to ${hi}%`));
    parts.push(block('Direction accuracy on the test split', bars, note));
    if (accs.some(value => value > 80)) {
      parts.push(callout('danger', 'Suspiciously high accuracy.', 'Direction accuracy above 80% almost always means leakage. Check the split dates, the normalization fit and the headline timestamps.'));
    }
  }
  if (rows.some(row => /sentiment feature/i.test(row.model) && row.direction_accuracy === 'N/A')) {
    parts.push(callout('info', 'Sentiment-feature model skipped.', 'Training sentiment never varied, so there is nothing for the network to learn from. Compare with and without it after loading historical news.'));
  }
  const wf = data.walk_forward;
  if (wf) {
    const tiles = el('div', 'tiles');
    [['ANN baseline', wf.ann], ['Sentiment overlay', wf.overlay], ...(wf.sentiment_feature ? [['Learned sentiment', wf.sentiment_feature]] : [])].forEach(([name, metrics]) => {
      const tile = el('div', 'tile');
      tile.append(el('h3', '', name), el('div', 'big', formatPercent(metrics.direction_accuracy)),
        el('small', '', `MSE ${formatScore(metrics.return_mse, 6)} · top picks ${formatPercent(metrics.mean_top_pick_return, 2)}`));
      tiles.appendChild(tile);
    });
    parts.push(block(`Walk-forward, ${wf.folds} expanding folds over ${wf.rows.toLocaleString()} rows`, tiles));
  } else if (data.skipped_folds && data.skipped_folds.length) {
    parts.push(callout('warn', 'No walk-forward folds.', data.skipped_folds.join(' ')));
  }
  if (data.test_top_pick_returns) {
    parts.push(block('Mean daily forward return of the top picks, test split', statList([
      ['Network', formatPercent(data.test_top_pick_returns.ann, 3), 'gross, before fees'],
      ['With sentiment overlay', formatPercent(data.test_top_pick_returns.overlay, 3), 'gross, before fees']
    ])));
  }
  fill('evaluate', ...stagger(parts));
}

function renderRank(report) {
  const ranking = report.ranking || [];
  const picks = new Set(Object.entries(report.portfolio.target || {}).filter(([, shares]) => shares > 0).map(([symbol]) => symbol));
  const limit = Math.max(0.0001, ...ranking.map(item => Math.abs(item.predicted_return)));
  const bars = el('div', 'bars');
  const head = el('div', 'bar-row wide head');
  ['Ticker', 'Forecast return', 'Forecast', 'Score'].forEach((text, index) => head.appendChild(el('span', index > 1 ? 'bar-value' : 'bar-label', text)));
  bars.appendChild(head);
  ranking.forEach((item, index) => {
    const row = el('div', 'bar-row wide');
    const label = el('span', 'bar-label');
    label.append(document.createTextNode(`${index + 1}  ${item.symbol}  `));
    if (picks.has(item.symbol)) label.appendChild(el('span', 'pill pick', 'PICK'));
    row.append(label, divergingTrack(item.predicted_return, limit),
      el('span', `bar-value ${item.predicted_return >= 0 ? 'positive' : 'negative'}`, formatPercent(item.predicted_return, 2)),
      el('span', 'bar-value', formatScore(item.score, 4)));
    bars.appendChild(row);
  });
  fill('rank', ...stagger([
    el('p', 'note', `Final score is the price-only forecast plus the validation-tuned sentiment weight times sentiment. Decision date ${report.decision_date}.`),
    bars
  ]));
}

function cashChart(trades, startCash) {
  const width = 640, height = 210, left = 62, right = 16, top = 16, bottom = 30;
  const values = [startCash, ...trades.map(t => t.cash)];
  const realMin = Math.min(...values), realMax = Math.max(...values);
  let min = realMin, max = realMax;
  if (max - min < 1) { max += 1; min -= 1; }
  const pad = (max - min) * 0.08;
  min -= pad; max += pad;
  const x = i => left + (i / trades.length) * (width - left - right);
  const y = v => top + (1 - (v - min) / (max - min)) * (height - top - bottom);
  const svg = svgEl('svg', { class: 'stepchart', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': 'Cash balance after each trade' });
  [realMin, (realMin + realMax) / 2, realMax].forEach(value => {
    svg.appendChild(svgEl('line', { class: 'grid', x1: left, x2: width - right, y1: y(value), y2: y(value) }));
    const label = svgEl('text', { x: left - 8, y: y(value) + 3.5, 'text-anchor': 'end' });
    label.textContent = formatMoney(value).replace(/\.\d+$/, '');
    svg.appendChild(label);
  });
  let path = `M ${x(0)} ${y(values[0])}`;
  values.slice(1).forEach((value, index) => { path += ` H ${x(index + 1)} V ${y(value)}`; });
  svg.appendChild(svgEl('path', { class: 'area', d: `${path} V ${height - bottom} H ${x(0)} Z` }));
  svg.appendChild(svgEl('path', { class: 'line', d: path }));
  svg.appendChild(svgEl('circle', { class: 'pt-start', cx: x(0), cy: y(values[0]), r: 4.5 }));
  trades.forEach((trade, index) => {
    svg.appendChild(svgEl('circle', { class: trade.action === 'BUY' ? 'pt-buy' : 'pt-sell', cx: x(index + 1), cy: y(trade.cash), r: 4.5 }));
  });
  const startLabel = svgEl('text', { x: x(0), y: height - 8, 'text-anchor': 'start' });
  startLabel.textContent = 'start';
  const endLabel = svgEl('text', { x: width - right, y: height - 8, 'text-anchor': 'end' });
  endLabel.textContent = `trade ${trades.length}`;
  svg.append(startLabel, endLabel);
  return svg;
}

function renderPlan(report) {
  const portfolio = report.portfolio;
  const parts = [block('', statList([
    ['Trades', String(portfolio.trades.length), 'legal quantities'],
    ['Total fees', formatMoney(portfolio.total_fee)],
    ['Cash left', formatMoney(portfolio.remaining_cash)],
    ['Goal tolerance', `${formatScore(portfolio.tolerance, 2)}%`]
  ]))];
  const goalByRow = {};
  state.parse.goal.forEach(row => { goalByRow[row.symbol] = row; });
  const symbols = Array.from(new Set([...Object.keys(portfolio.target || {}), ...Object.keys(portfolio.achieved || {})])).sort();
  if (symbols.length) {
    parts.push(block('Goal portfolio', makeTable(['Ticker', 'Target', 'Achieved', 'Price', 'Position value'],
      symbols.map(symbol => [symbol, String(portfolio.target[symbol] ?? 0), String(portfolio.achieved[symbol] ?? 0),
        goalByRow[symbol] ? goalByRow[symbol].price : '', goalByRow[symbol] ? goalByRow[symbol].value : '']))));
  }
  if (portfolio.trades.length) {
    parts.push(block('Cash after each trade', cashChart(portfolio.trades, state.startCash)));
    parts.push(block('Trade sequence', makeTable(['#', 'Action', 'Shares', 'Ticker', 'Price', 'Fee', 'Cash after'],
      portfolio.trades.map((trade, index) => [String(index + 1), el('span', `pill ${trade.action === 'BUY' ? 'buy' : 'sell'}`, trade.action),
        String(trade.shares), trade.symbol, formatMoney(trade.price), formatMoney(trade.fee), formatMoney(trade.cash)]), 2)));
  } else {
    parts.push(callout('info', 'No trades needed.', 'Current holdings already match the goal within the tolerance.'));
  }
  parts.push(el('p', 'note', 'Execution prices are the supplied adjusted closes. This is a simulation and does not place orders.'));
  fill('plan', ...stagger(parts));
}

function renderExplain(report) {
  const p = state.parse;
  const text = el('p', 'explain-text', report.explanation || 'No explanation was generated.');
  const badges = el('div', 'badge-row');
  const labels = { validated_qwen: ['Validated Qwen output', 'ok'], template: ['Code-written template', ''], template_fallback: ['Template fallback', 'warn'] };
  const [labelText, tone] = labels[p.source] || [p.source || 'Explanation', ''];
  badges.appendChild(el('span', `badge ${tone}`, labelText));
  if (p.validation) badges.appendChild(el('span', 'badge', p.validation));
  const parts = [text, badges];
  if (p.prompt) {
    const details = el('details', 'prompt');
    details.appendChild(el('summary', '', 'Raw prompt sent to the model'));
    details.appendChild(el('pre', 'raw', p.prompt));
    parts.push(details);
  }
  fill('explain', ...stagger(parts));
}

function renderHero(report) {
  const portfolio = report.portfolio;
  const held = Object.entries(portfolio.achieved || {}).filter(([, shares]) => shares > 0).sort();
  byId('hero-eyebrow').textContent = `Recommended plan · decision ${report.decision_date}`;
  byId('hero-title').textContent = held.length ? `Hold ${held.map(([symbol]) => symbol).join(', ')}` : 'No positions recommended';
  byId('hero-explanation').textContent = report.explanation || '';
  const goalByRow = {};
  state.parse.goal.forEach(row => { goalByRow[row.symbol] = row; });
  byId('hero-goal').replaceChildren(...held.map(([symbol, shares]) => {
    const item = el('div', 'goal-item');
    item.append(el('b', '', symbol), el('span', '', `${shares} sh${goalByRow[symbol] ? ' · ' + goalByRow[symbol].value : ''}`));
    return item;
  }));
  const wf = report.walk_forward;
  const stats = byId('hero-stats');
  stats.replaceChildren();
  [
    ['Planned trades', String(portfolio.trades.length), `fees ${formatMoney(portfolio.total_fee)}`],
    ['Cash left', formatMoney(portfolio.remaining_cash), ''],
    ['Walk-forward accuracy', wf ? formatPercent(wf.overlay.direction_accuracy, 1) : 'N/A', wf ? `${wf.rows.toLocaleString()} held-out rows` : 'no valid folds']
  ].forEach(([label, value, note]) => {
    const cell = el('div');
    const dd = el('dd', '', value);
    if (note) dd.appendChild(el('small', '', note));
    cell.append(el('dt', '', label), dd);
    stats.appendChild(cell);
  });
  byId('hero').hidden = false;
  byId('hero').style.animation = 'none';
  void byId('hero').offsetWidth;
  byId('hero').style.animation = '';
}

function renderReport(report) {
  finalizeSection(state.parse.title);
  state.report = report;
  renderEvaluate(report);
  renderSentiment({ coverage: report.sentiment_coverage, ranking: report.ranking });
  renderRank(report);
  renderPlan(report);
  renderExplain(report);
  renderHero(report);
  const suspicious = report.model_comparison.some(row => percentNumber(row.direction_accuracy) > 80);
  const noSignal = state.llm && report.sentiment_coverage.train.distinct <= 1;
  STAGES.forEach(id => {
    if (stageStatus(id) === 'failed') return;
    setStage(id, (id === 'evaluate' && suspicious) || (id === 'sentiment' && noSignal) ? 'warn' : 'done');
  });
  scheduleChart();
  requestAnimationFrame(() => byId('hero').scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

/* ---------- activity log ---------- */
function appendActivity(line) {
  state.logs.push(String(line));
  if (state.logs.length > 5000) state.logs.splice(0, state.logs.length - 5000);
  byId('activity-count').textContent = String(state.logs.length);
  const log = byId('activity-log');
  log.textContent = state.logs.join('\n');
  log.scrollTop = log.scrollHeight;
}

/* ---------- websocket ---------- */
function connect() {
  clearTimeout(state.reconnectTimer);
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(`${scheme}//${location.host}/ws`);
  state.socket = socket;
  socket.addEventListener('open', () => setConnection(true));
  socket.addEventListener('close', () => {
    setConnection(false);
    state.reconnectTimer = setTimeout(connect, 1600);
  });
  socket.addEventListener('error', () => socket.close());
  socket.addEventListener('message', event => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      toast('Received an unreadable server message.', true);
      return;
    }
    handleMessage(message);
  });
}

function send(payload) {
  if (!state.socket || state.socket.readyState !== WebSocket.OPEN) {
    toast('The server connection is not ready yet.', true);
    return false;
  }
  state.socket.send(JSON.stringify(payload));
  return true;
}

function setSource(kind, path, label) {
  state.sources[kind] = path;
  const node = byId(`${kind}-source`);
  node.textContent = label;
  node.classList.toggle('selected', path !== 'demo');
}

function failRunningStage(message) {
  const running = STAGES.find(id => stageStatus(id) === 'running');
  if (!running) return;
  setStage(running, 'failed');
  fill(running, callout('danger', 'This stage stopped.', message));
}

function handleMessage(message) {
  if (message.type === 'connected') return;
  if (message.type === 'progress') {
    byId('run-status').textContent = message.message;
    appendActivity(`• ${message.message}`);
    return;
  }
  if (message.type === 'log') {
    appendActivity(message.message);
    if (state.pending && state.parse) handleLogText(message.message);
    return;
  }
  if (message.type === 'loss') {
    state.losses[message.model] ||= [];
    state.losses[message.model].push(message);
    if (stageStatus('train') !== 'running') {
      setStage('normalize', 'done');
      setStage('train', 'running');
    }
    byId('run-status').textContent =
      `${message.model}: epoch ${message.epoch} · train ${message.train.toFixed(5)} · validation ${message.validation.toFixed(5)}`;
    scheduleChart();
    return;
  }
  if (message.type === 'prices_downloaded') {
    state.failed = false;
    setSource('prices', message.path, `${message.rows.toLocaleString()} rows`);
    const text = `${message.cached ? 'Loaded cached' : 'Downloaded'} ${message.rows.toLocaleString()} price rows for ${message.symbols.join(', ')} (${message.start} to ${message.end}).`;
    setRunState('idle', text);
    setPending(false);
    toast(text);
    return;
  }
  if (message.type === 'news_downloaded') {
    state.failed = false;
    setSource('news', message.path, `${message.rows} headlines`);
    const text = `${message.cached ? 'Loaded cached' : 'Downloaded'} ${message.rows} headlines (${message.start} to ${message.end}).`;
    setRunState('idle', text);
    setPending(false);
    toast(text);
    (message.notices || []).forEach(appendActivity);
    (message.preview || []).forEach(row => appendActivity(`${row.date} | ${row.symbol} | ${row.headline}`));
    return;
  }
  if (message.type === 'error') {
    state.failed = true;
    failRunningStage(message.message);
    setRunState('failed', message.message);
    setPending(false);
    toast(message.message, true);
    appendActivity(`ERROR: ${message.message}`);
    return;
  }
  if (message.type === 'result') {
    renderReport(message.data);
    return;
  }
  if (message.type === 'job_complete') {
    setPending(false);
    if (state.failed) setRunState('failed', 'Pipeline failed. Open the run log for details.');
    else setRunState('idle', 'Pipeline complete. The recommended plan is at the top.');
  }
}

/* ---------- actions ---------- */
function value(id) {
  return byId(id).value.trim();
}

function startAnalysis() {
  if (state.pending) return;
  state.failed = false;
  const settings = {
    prices: state.sources.prices,
    news: state.sources.news,
    news_sampling: value('gdelt-sampling'),
    train_end: value('train-end'),
    val_end: value('val-end'),
    hidden: value('hidden'),
    lr: value('learning-rate'),
    epochs: value('epochs'),
    weight: value('sentiment-weight'),
    picks: value('picks'),
    cash: value('cash'),
    fee: value('fee'),
    holdings: value('holdings'),
    trees: value('forest-trees'),
    depth: value('forest-depth'),
    sell_only: value('sell-only'),
    tolerance: value('tolerance'),
    trade_quantities: value('trade-quantities'),
    early_stopping: byId('early-stopping').checked
  };
  state.logs = [];
  state.losses = {};
  state.report = null;
  state.parse = freshParse();
  state.llm = byId('use-qwen').checked;
  state.startCash = Number(settings.cash) || 0;
  byId('activity-log').textContent = '';
  byId('activity-count').textContent = '0';
  byId('intro').hidden = true;
  byId('hero').hidden = true;
  resetStages();
  setStage('load', 'running');
  const accepted = send({ action: 'run', settings, llm: state.llm });
  if (accepted) {
    setPending(true);
    scheduleChart();
  } else {
    resetStages();
    byId('intro').hidden = false;
  }
}

function downloadPrices() {
  if (state.pending) return;
  state.failed = false;
  const accepted = send({
    action: 'download_prices',
    tickers: value('tickers'),
    start: value('start'),
    end: value('end'),
    refresh: byId('refresh-cache').checked
  });
  if (accepted) setPending(true);
}

function downloadNews() {
  if (state.pending) return;
  state.failed = false;
  const accepted = send({
    action: 'download_news',
    tickers: value('tickers'),
    count: value('news-count'),
    refresh: byId('refresh-cache').checked,
    mode: value('news-mode'),
    sampling: value('gdelt-sampling'),
    gdelt_path: state.sources.gdelt,
    aliases: value('gdelt-aliases'),
    start: value('start'),
    end: value('end')
  });
  if (accepted) setPending(true);
}

async function uploadCsv(kind, input) {
  const file = input.files[0];
  if (!file) return;
  const data = new FormData();
  data.append('file', file);
  try {
    const response = await fetch(`/api/upload/${kind}`, { method: 'POST', body: data });
    const result = await response.json();
    if (!response.ok) throw new Error(result.detail || 'Upload failed.');
    setSource(kind, result.path, file.name);
    toast(`${file.name}: ${result.rows.toLocaleString()} valid rows uploaded.`);
    setRunState('idle', `${kind === 'prices' ? 'Prices' : 'News'} CSV ready: ${file.name}`);
  } catch (error) {
    state.failed = true;
    toast(error.message, true);
    setRunState('failed', error.message);
  } finally {
    input.value = '';
  }
}

/* ---------- loss chart ---------- */
function scheduleChart() {
  if (state.chartQueued) return;
  state.chartQueued = true;
  requestAnimationFrame(() => {
    state.chartQueued = false;
    drawLossChart();
  });
}

function drawLossChart() {
  const canvas = byId('loss-chart');
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 100 || rect.height < 80) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.floor(rect.width * ratio);
  canvas.height = Math.floor(rect.height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  const width = rect.width;
  const height = rect.height;
  const left = 50, right = width - 12, top = 24, bottom = height - 28;
  const points = Object.values(state.losses).flat();
  const css = getComputedStyle(document.documentElement);
  const themeColor = name => css.getPropertyValue(name).trim();
  ctx.clearRect(0, 0, width, height);
  ctx.font = '11px ui-monospace, "SF Mono", Menlo, monospace';
  ctx.fillStyle = themeColor('--chart-text');
  if (!points.length) {
    ctx.fillText('Waiting for training epochs…', left, height / 2);
    return;
  }
  const maxEpoch = Math.max(1, ...points.map(point => point.epoch));
  const maxLoss = Math.max(0.000001, ...points.flatMap(point => [point.train, point.validation])) * 1.08;
  [0, .5, 1].forEach(fraction => {
    const y = bottom - fraction * (bottom - top);
    ctx.strokeStyle = themeColor('--chart-grid');
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.fillStyle = themeColor('--chart-text');
    ctx.textAlign = 'right';
    ctx.fillText((fraction * maxLoss).toPrecision(2), left - 8, y + 3.5);
  });
  ctx.textAlign = 'left';
  ctx.fillText('epoch 1', left, height - 8);
  ctx.textAlign = 'right';
  ctx.fillText(`epoch ${maxEpoch}`, right, height - 8);
  ctx.textAlign = 'left';
  const colors = {
    'ANN zero sentiment': [themeColor('--chart-a1'), themeColor('--chart-a2')],
    'ANN + sentiment': [themeColor('--chart-b1'), themeColor('--chart-b2')]
  };
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  let legendX = left;
  Object.entries(state.losses).forEach(([name, series]) => {
    const palette = colors[name] || ['#5b72a4', '#98a5c5'];
    [[0, palette[0], 'train'], [1, palette[1], 'validation']].forEach(([index, color, label]) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = index === 0 ? 2.2 : 1.6;
      ctx.setLineDash(index === 0 ? [] : [5, 4]);
      ctx.beginPath();
      series.forEach((point, position) => {
        const x = left + ((point.epoch - 1) / Math.max(1, maxEpoch - 1)) * (right - left);
        const val = index === 0 ? point.train : point.validation;
        const y = bottom - (val / maxLoss) * (bottom - top);
        if (position === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = color;
      ctx.fillRect(legendX, 6, 14, 3);
      ctx.fillStyle = themeColor('--chart-text');
      const legendText = `${name.replace('ANN ', '')} ${label}`;
      ctx.fillText(legendText, legendX + 20, 11);
      legendX += ctx.measureText(legendText).width + 40;
    });
  });
}

/* ---------- settings drawer ---------- */
let drawerOpener = null;
function openDrawer(opener) {
  drawerOpener = opener || byId('settings-open');
  const drawer = byId('drawer');
  const scrim = byId('scrim');
  scrim.hidden = false;
  drawer.removeAttribute('inert');
  drawer.setAttribute('aria-hidden', 'false');
  requestAnimationFrame(() => {
    drawer.classList.add('open');
    scrim.classList.add('show');
    byId('settings-close').focus();
  });
}
function closeDrawer() {
  const drawer = byId('drawer');
  const scrim = byId('scrim');
  drawer.classList.remove('open');
  scrim.classList.remove('show');
  drawer.setAttribute('aria-hidden', 'true');
  drawer.setAttribute('inert', '');
  setTimeout(() => { if (!drawer.classList.contains('open')) scrim.hidden = true; }, 320);
  if (drawerOpener) drawerOpener.focus();
}

/* ---------- theme ---------- */
function isDarkTheme() {
  const chosen = document.documentElement.dataset.theme;
  return chosen ? chosen === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
}
function syncThemeToggle() {
  byId('theme-toggle').setAttribute('aria-label', isDarkTheme() ? 'Switch to light theme' : 'Switch to dark theme');
}

/* ---------- wiring ---------- */
byId('run-analysis').addEventListener('click', startAnalysis);
byId('intro-run').addEventListener('click', startAnalysis);
byId('intro-settings').addEventListener('click', event => openDrawer(event.currentTarget));
byId('settings-open').addEventListener('click', event => openDrawer(event.currentTarget));
byId('settings-close').addEventListener('click', closeDrawer);
byId('scrim').addEventListener('click', closeDrawer);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && byId('drawer').classList.contains('open')) closeDrawer();
});
byId('download-prices').addEventListener('click', downloadPrices);
byId('download-news').addEventListener('click', downloadNews);
byId('prices-file').addEventListener('change', event => uploadCsv('prices', event.target));
byId('news-file').addEventListener('change', event => uploadCsv('news', event.target));
byId('gdelt-file').addEventListener('change', event => uploadCsv('gdelt', event.target));
byId('clear-activity').addEventListener('click', event => {
  event.preventDefault();
  event.stopPropagation();
  state.logs = [];
  byId('activity-log').textContent = '';
  byId('activity-count').textContent = '0';
});
byId('reset-settings').addEventListener('click', () => location.reload());

byId('theme-toggle').addEventListener('click', () => {
  const next = isDarkTheme() ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('theme', next); } catch (error) { /* storage unavailable: choice lasts for this page only */ }
  syncThemeToggle();
  scheduleChart();
});
syncThemeToggle();
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  syncThemeToggle();
  scheduleChart();
});
window.addEventListener('resize', scheduleChart);

if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver(entries => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      $$('#rail li').forEach(item => item.classList.toggle('current', item.dataset.stage === entry.target.dataset.stage));
    });
  }, { rootMargin: '-35% 0px -55% 0px' });
  $$('.stage').forEach(section => observer.observe(section));
}

state.parse = freshParse();
connect();
