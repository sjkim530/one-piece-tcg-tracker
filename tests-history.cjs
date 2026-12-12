/* Calendar math and the real shared-chart interactions; no browser or network. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const H = require('./price-history');
const DAY = 86400000;
const day = date => Date.parse(date + 'T00:00:00Z') / DAY;
const series = (start, count, price = 100) => Array.from({ length: count }, (_, i) => [start + i, typeof price === 'function' ? price(i) : price, null]);

test('UTC ranges include their boundary dates, retain today anchoring, and clamp calendar months', () => {
  const end = day('2026-12-11'), points = series(end - 400, 402);
  for (const [range, count] of [['7D', 7], ['30D', 30], ['90D', 90]]) {
    const found = H.selectRange(points, range, end * DAY + DAY - 1);
    assert.equal(found.length, count); assert.equal(found[0][0], end - count + 1); assert.equal(found.at(-1)[0], end);
  }
  assert.equal(H.rangeBounds('6M', day('2026-08-31') * DAY).start, day('2026-02-28'));
  assert.equal(H.rangeBounds('1Y', day('2024-02-29') * DAY).start, day('2023-02-28'));
  assert.equal(H.rangeBounds('6M', day('2024-08-31') * DAY).start, day('2024-02-29'));
  assert.equal(H.selectRange([[end - 9, 100]], '7D', end * DAY).length, 0);
  assert.equal(H.selectRange(points, 'All', end * DAY).at(-1)[0], end);
});

test('daily observations are sorted, deduplicated, and reject future/invalid values while keeping zero safe', () => {
  const points = H.cleanPoints([[3, 300], [2, 0, 0], [3, 350, 10], [4, 400], [1, NaN], [1.5, 100], [0, -1], null], 3);
  assert.deepEqual(points, [[2, 0, null], [3, 350, 10]]);
  assert.equal(H.rangeSummary(points).change, null);
  assert.equal(H.rangeSummary([]), null);
  assert.equal(H.rangeSummary([[2, 100]]).change, null);
  assert.deepEqual(H.rangeSummary([[1, 100], [3, 100]]), { first: [1, 100], last: [3, 100], low: 100, high: 100, missing: 1, change: 0 });
});

test('historical comparisons use the latest recorded day and exact dates, never a nearby or incomplete baseline', () => {
  const end = day('2026-12-01'), points = series(end - 365, 366, i => 100 + i);
  const full = H.comparisons(points);
  assert.deepEqual(full.map(row => row.target), [end - 7, end - 30, end - 90, end - 365]);
  assert.equal(full[0].quotes, 8); assert.equal(full[3].quotes, 366);
  assert.ok(Math.abs(full[3].change - 3.65) < 1e-12);
  const missing = H.comparisons(points.filter(point => point[0] !== end - 30));
  assert.equal(missing[1].change, null); assert.match(missing[1].reason, /No quote on/);
  const short = H.comparisons(points.slice(-20));
  assert.equal(short[1].change, null); assert.match(short[1].reason, /History starts after/);
  assert.equal(H.comparisons([[end - 7, 0], [end, 10]])[0].change, null);
  assert.ok(H.comparisons([]).every(row => row.change === null));
});

test('weekly medians use distinct calendar windows with at least four observations in each', () => {
  const points = H.cleanPoints([[1, 100], [2, 100], [4, 100], [7, 100], [8, 200], [9, 200], [11, 200], [14, 200]], 14);
  const result = H.weeklyTrend(points);
  assert.equal(result.current.count, 4); assert.equal(result.prior.count, 4); assert.equal(result.change, 1);
  assert.equal(H.weeklyTrend(points.filter(point => point[0] !== 7)).change, null);
  assert.equal(H.weeklyTrend(series(1, 14, 0)).change, null);
  assert.equal(H.weeklyTrend([]), null);
  assert.equal(H.weeklyTrend(series(1, 14, 100)).change, 0);
  assert.deepEqual(H.rollingMedians(points).at(-1), [14, 200]);
  assert.ok(!H.rollingMedians(points).some(point => point[0] === 10));
});

test('inspection snaps to actual dates, clamps arrows, and supports Home and End', () => {
  const points = [[10, 100], [13, 200], [21, 300]];
  assert.equal(H.nearestIndex(points, 15), 1); assert.equal(H.nearestIndex([], 10), -1);
  assert.equal(H.keyboardIndex(points, 0, 'ArrowLeft'), 0);
  assert.equal(H.keyboardIndex(points, 2, 'ArrowRight'), 2);
  assert.equal(H.keyboardIndex(points, 2, 'Home'), 0);
  assert.equal(H.keyboardIndex(points, 0, 'End'), 2);
});

// Small DOM/canvas surface for dispatching events through the shipped renderer.
// It records drawing operations so gap/overlay behavior is checked directly.
class Element {
  constructor(tag = 'div') {
    this.tagName = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.handlers = {};
    this.hidden = false; this.disabled = false; this.checked = false; this.value = ''; this._text = '';
    this.clientWidth = 320; this.clientHeight = 230; this.draws = [];
  }
  setAttribute(key, value) {
    this.attributes[key] = String(value);
    if (key === 'class') this.className = value;
    if (key === 'value') this.value = String(value);
    if (key.startsWith('data-')) this.dataset[key.slice(5)] = value;
    if (['hidden', 'disabled', 'checked'].includes(key)) this[key] = true;
  }
  getAttribute(key) { return this.attributes[key]; }
  append(...nodes) { for (const node of nodes) { this.children.push(node); node.parentElement = this; } }
  replaceChildren(...nodes) { this.children.forEach(node => node.parentElement = null); this.children = []; this._text = ''; this.append(...nodes); }
  add(node) { this.append(node); if (this.children.length === 1) this.value = node.value; }
  set textContent(value) { this.replaceChildren(); this._text = String(value); }
  get textContent() { return this._text + this.children.map(node => node.textContent).join(' '); }
  get firstElementChild() { return this.children[0]; }
  get lastElementChild() { return this.children.at(-1); }
  set innerHTML(html) {
    this.replaceChildren(); const stack = [this];
    for (const token of html.match(/<[^>]+>|[^<]+/g) || []) {
      if (token.startsWith('</')) { stack.pop(); continue; }
      if (token.startsWith('<')) {
        const tag = token.match(/^<([\w-]+)/)[1], node = new Element(tag);
        for (const attr of token.slice(tag.length + 1, -1).matchAll(/([\w-]+)(?:="([^"]*)")?/g)) node.setAttribute(attr[1], attr[2] ?? '');
        stack.at(-1).append(node); if (!['input', 'br'].includes(tag)) stack.push(node);
      } else stack.at(-1)._text += token.trim();
    }
  }
  querySelectorAll(selector) {
    const matches = node => selector.startsWith('.') ? node.className?.split(' ').includes(selector.slice(1)) :
      selector.startsWith('[') ? Object.hasOwn(node.attributes, selector.slice(1, -1)) : node.tagName === selector;
    return this.children.flatMap(node => [...(matches(node) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0]; }
  addEventListener(type, fn) { this.handlers[type] = fn; }
  emit(type, values = {}) {
    const event = { preventDefault() { this.prevented = true; }, pointerType: 'touch', pointerId: 1, button: 0, clientX: 0, clientY: 0, ...values };
    this.handlers[type]?.(event); return event;
  }
  getBoundingClientRect() { return { left: 0 }; }
  setPointerCapture() { this.captured = true; }
  getContext() {
    return new Proxy({ measureText: text => ({ width: text.length * 6 }) }, {
      get: (target, key) => key in target ? target[key] : (...args) => this.draws.push([key, ...args]),
      set: (target, key, value) => { target[key] = value; return true; }
    });
  }
}

async function chartHarness(points, extra = {}) {
  const end = day('2026-12-11'), observers = [];
  class Clock extends Date { static now() { return end * DAY + 12 * 3600000; } }
  const context = vm.createContext({ module: { exports: {} }, Intl, Date: Clock, console,
    document: { createElement: tag => new Element(tag) }, window: { devicePixelRatio: 2 },
    Option: function (text, value) { const node = new Element('option'); node.textContent = text; node.value = String(value); return node; },
    getComputedStyle: () => ({ getPropertyValue: name => ({ '--ink-2': '#ddd', '--line': '#444', '--brass': '#fc8', '--sea': '#f98' })[name] }),
    ResizeObserver: class { constructor(callback) { this.callback = callback; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } }
  });
  vm.runInContext(fs.readFileSync(require.resolve('./price-history'), 'utf8'), context);
  const container = new Element();
  await context.module.exports.holdingsChart(container, Promise.resolve({ points, ...extra }));
  return { container, root: container.firstElementChild, observers, H: context.module.exports, end };
}

test('real chart keeps inspection through mouse leave, range/display changes, and resizing without relabeling holdings', async () => {
  const end = day('2026-12-11'), h = await chartHarness(series(end - 40, 41, i => 100 + i));
  const canvas = h.root.querySelector('canvas'), readout = h.root.querySelector('.history-point');
  assert.match(readout.textContent, /Dec 11, 2026/); assert.match(readout.textContent, /Estimated value \$1.40/);
  assert.equal(h.root.querySelectorAll('[data-mode]')[0].textContent, 'Value');
  assert.match(h.root.querySelector('.history-trend').textContent, /Describes historical estimated values/);
  canvas.emit('keydown', { key: 'Home' }); assert.match(readout.textContent, /Nov 1, 2026/);
  canvas.emit('pointerleave'); assert.match(readout.textContent, /Nov 1, 2026/);
  h.root.querySelectorAll('[data-range]').find(button => button.dataset.range === '7D').emit('click');
  assert.match(readout.textContent, /Dec 5, 2026/); // Nearest still-visible date, not an invalid old index.
  h.root.querySelectorAll('[data-mode]')[1].emit('click');
  assert.match(h.root.querySelector('.history-legend').textContent, /0% = first recorded price.*Dec 5, 2026/);
  canvas.clientWidth = 280; h.observers[0].callback(); assert.match(readout.textContent, /Dec 5, 2026/);
  canvas.emit('keydown', { key: 'End' }); assert.match(readout.textContent, /Dec 11, 2026/);
  canvas.emit('pointermove', { pointerType: 'mouse', clientX: 80 });
  const selected = readout.textContent; canvas.emit('pointerleave'); assert.equal(readout.textContent, selected);
  assert.match(h.root.querySelector('.history-comparison').textContent, /As of Dec 11, 2026/);
});

test('touch taps and horizontal drags persist while vertical gestures leave scrolling unblocked', async () => {
  const end = day('2026-12-11'), h = await chartHarness(series(end - 6, 7));
  const canvas = h.root.querySelector('canvas'), readout = h.root.querySelector('.history-point');
  canvas.emit('pointerdown', { clientX: 65, clientY: 10 });
  const vertical = canvas.emit('pointermove', { clientX: 66, clientY: 70 });
  assert.equal(vertical.prevented, undefined); assert.equal(canvas.captured, undefined);
  canvas.emit('pointercancel'); assert.match(readout.textContent, /Dec 11, 2026/);
  canvas.emit('pointerdown', { clientX: 10, clientY: 10 }); canvas.emit('pointerup', { clientX: 10, clientY: 10 });
  assert.match(readout.textContent, /Dec 5, 2026/);
  canvas.emit('pointerdown', { clientX: 65, clientY: 10 }); canvas.emit('pointermove', { clientX: 300, clientY: 11 });
  assert.equal(canvas.captured, true); assert.match(readout.textContent, /Dec 11, 2026/);
  canvas.emit('pointerup', { clientX: 300, clientY: 11 }); canvas.emit('pointerleave');
  assert.match(readout.textContent, /Dec 11, 2026/);
});

test('chart does not connect absent days and median overlay uses observations before the selected range', async () => {
  const end = day('2026-12-11'), points = series(end - 15, 16, i => 100 + i).filter(point => point[0] !== end - 2);
  const h = await chartHarness(points), canvas = h.root.querySelector('canvas');
  h.root.querySelectorAll('[data-range]').find(button => button.dataset.range === '7D').emit('click');
  const check = h.root.querySelector('input'); check.checked = true;
  canvas.draws = []; check.emit('change');
  const paths = []; let path = [];
  for (const command of canvas.draws) {
    if (command[0] === 'beginPath') path = [];
    if (['moveTo', 'lineTo'].includes(command[0])) path.push(command);
    if (command[0] === 'stroke') paths.push(path);
  }
  const curves = paths.filter(path => path.length > 2);
  assert.equal(curves.length, 2); // Median and observations, each with a break at the missing date.
  assert.ok(curves.every(path => path.filter(command => command[0] === 'moveTo').length === 2));
  assert.equal(curves[0].length, 6); // First visible median already has pre-range coverage.
  assert.match(h.root.querySelector('.history-legend').textContent, /Dashed: rolling 7-day median/);
});

test('empty, zero, single-date, flat, and stale charts have finite axes and honest unavailable states', async () => {
  const end = day('2026-12-11');
  for (const points of [[], [[end, 0]], [[end, 100]], series(end - 6, 7, 100), [[end - 200, 100]]]) {
    const h = await chartHarness(points), canvas = h.root.querySelector('canvas');
    for (const command of canvas.draws) for (const value of command.slice(1)) {
      if (typeof value === 'number') assert.ok(Number.isFinite(value), command.join(','));
    }
    if (!points.length || end - points.at(-1)[0] > 190) assert.equal(canvas.hidden, true);
    if (points[0]?.[1] === 0) assert.equal(h.root.querySelectorAll('[data-mode]')[1].disabled, true);
    if (points.at(-1)?.[0] === end - 200) assert.match(h.root.querySelector('.history-status').textContent, /Stale: 200 days old/);
  }
});

test('card references reuse the full exact-finish market analysis, and stale/future quotes cannot invent a current Sell', () => {
  const M = require('./market-analysis'), source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  const code = source.slice(source.indexOf('  function renderCatalogMarketState('), source.indexOf('  let catalogFeedbackTimer;'));
  const today = Math.floor(Date.now() / DAY), nodes = new Map();
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, new Element());
    return nodes.get(selector);
  };
  const context = vm.createContext({ $, Date, S: { byKey: { card: { rarity: 'SR' } } }, catalogCardKey: 'card',
    OQ_MARKET: M, OQ_HISTORY: H, esc: value => String(value ?? ''), marketContextMarkup: () => '',
    E: { rarityBadge: () => ({ text: 'SR' }), money: value => '$' + value.toFixed(2), pct: value => (value * 100).toFixed(2) + '%' }
  });
  vm.runInContext(code, context);
  const render = points => {
    context.series = { printing: 'Foil', points };
    vm.runInContext('renderCardMarket(series)', context);
    return $('#catalog-market').querySelector('.catalog-price-position').textContent;
  };
  const full = series(today - 119, 120, 1000);
  const current = render(full);
  assert.match(current, /30-day high reference \$10.00/); assert.match(current, /90-day high reference \$10.00/);
  assert.match(current, /Foil/); assert.match(current, /Full recorded history is used regardless/);
  assert.equal($('#catalog-call').textContent, 'Sell');
  const gainPoints = full.map(([date, price]) => [date, date === today ? 1541 : price]);
  render(gainPoints);
  assert.equal($('#catalog-call').textContent, 'Sell');
  assert.equal($('#catalog-reason').textContent, 'Sell · +54.1% vs 30-day median');
  assert.match($('#catalog-analysis-date').textContent, /Foil · Analyzed \$15\.41/);
  assert.doesNotMatch($('#catalog-reason').textContent, /below|decline|profit/);
  const stale = render(full.map(([date, price]) => [date - 5, price]));
  assert.match(stale, /Stale quote; these are historical references/); assert.match(stale, /90-day high reference \$10.00/);
  assert.equal($('#catalog-call').textContent, 'Unavailable');
  assert.match($('#catalog-analysis-date').textContent, /Latest recorded.*Stale quote/);
  const future = render([...full, [today + 1, 999999]]);
  assert.match(future, /90-day high reference \$10.00/); assert.doesNotMatch(future, /9,999|9999/);
  assert.match(future, new RegExp(H.dateLabel(today)));
  assert.equal($('#catalog-call').textContent, 'Unavailable');
  const short = render(full.slice(-10));
  assert.match(short, /Not enough history/); assert.doesNotMatch(short, /Stale quote/);
});
