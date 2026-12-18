/* Dashboard math, identity and async scan regressions. No network or sample feed. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const H = require('./price-history');
const M = require('./market-analysis');
const D = require('./market-dashboard');
const NAV = require('./navigation');
const today = Math.floor(Date.now() / 86400000);
const series = (end = today, count = 201, price = i => 1000 + i) => Array.from({ length: count }, (_, i) => [end - count + 1 + i, typeof price === 'function' ? price(i) : price, 900]);
const state = extra => ({ scope: 'all', call: '', group: '', rarity: '', min: NaN, max: NaN, query: '', period: 30, sort: 'recommended', view: 'signals', ...extra });
const row = (id, change = .1, call = 'Buy Now', extra = {}) => ({ id, holdingId: id,
  card: { id, card_name: 'Card ' + id, card_set_id: 'OP01-001', set_id: 'PROMO', groupId: '1' },
  search: 'card ' + id + ' alternate art foil op01 001', number: 'op01001', rarity: 'Alternate Art',
  latest: [today, 1000, 900], analysis: { call },
  movements: { fresh: true, periods: [7, 30, 90].map(days => ({ days, change })) }, ...extra });
const select = (rows, extra = {}, owned = new Set()) => D.select(rows, state(extra), owned, NAV.matchesGroup);

test('exact price changes reuse history comparisons, anchor to latest quote, and preserve flat zero', () => {
  const points = series(today - 1), actual = D.movements(points, today);
  assert.equal(actual.latest[0], today - 1);
  assert.deepEqual(actual.periods.map(p => p.change), H.comparisons(points).slice(0, 3).map(p => p.change));
  assert.deepEqual(actual.periods.map(p => p.target), [today - 8, today - 31, today - 91]);
  assert.ok(D.movements(series(today, 100, 1000), today).periods.every(p => p.change === 0));
});

test('missing exact baselines, zero baselines, stale, future and empty series never become current movers', () => {
  const points = series();
  const missing = D.movements(points.filter(p => p[0] !== today - 30), today);
  assert.equal(missing.periods[1].change, null); assert.match(missing.periods[1].reason, /No exact quote/);
  for (const data of [[], series(today - 4), [[today + 1, 1200]], [...points, [today + 1, 1200]]]) {
    assert.ok(D.movements(data, today).periods.every(p => p.change === null));
  }
  assert.equal(D.movements(series(today - 3), today).fresh, true);
  assert.equal(D.movements([[today - 30, 0], [today, 100]], today).periods[1].change, null);
  assert.equal(D.movements([[today - 30, 100], [today, 0]], today).periods[1].change, -1);
});

test('optional compact data and raw history are equivalent for complete, missing, stale and zero observations', () => {
  for (const points of [series(), series().filter(p => p[0] !== today - 30), series(today - 4), series(today, 201, 1000),
    [[today - 90, 0], [today - 30, 10], [today, 0]]]) {
    const compact = D.packMovements(points, today);
    const cached = D.cachedMovements(compact, points.at(-1), D.movementVersion, today), raw = D.movements(points, today);
    assert.deepEqual(cached, raw);
  }
});

test('legacy, malformed, mismatched and future cached data requests fallback instead of using momentum', () => {
  const points = series(), latest = points.at(-1), saved = D.packMovements(points, today);
  for (const [data, quote, version] of [[saved, latest, undefined], [null, latest, 1], [{ ...saved, price: 9 }, latest, 1],
    [{ ...saved, day: today - 1 }, latest, 1], [{ ...saved, baselines: [NaN, 1, 1] }, latest, 1],
    [{ ...saved, baselines: [1] }, latest, 1], [saved, [today + 1, latest[1]], 1]]) {
    assert.equal(D.cachedMovements(data, quote, version, today), null);
  }
  assert.equal(D.packMovements([...points, [today + 1, 100]], today), null);
});

test('counts deduplicate printings after other filters and before call or mover predicates', () => {
  const rows = [row('1'), row('1'), row('2', -.2, 'Sell Now'), row('3', 0, 'Hold'), row('4', null, 'Insufficient data')];
  const result = select(rows, { view: 'gainers', call: 'Buy Now' });
  assert.deepEqual(result.rows.map(r => r.id), ['1']);
  assert.deepEqual(result.counts, { 'Buy Now': 1, 'Sell Now': 1, Hold: 1, 'Insufficient data': 1 });
  assert.equal(result.covered, 3); assert.equal(result.excluded, 1);
  assert.equal(select(rows, { min: 11 }).base.length, 0);
  assert.equal(select(rows, { rarity: 'SR' }).base.length, 0);
  assert.equal(select(rows, { query: 'op01 001' }).base.length, 4);
  assert.equal(select(rows, { query: 'alternate foil' }).base.length, 4);
  assert.deepEqual(select(rows, { view: 'decliners' }).rows.map(r => r.id), ['2']);
});

test('source-group filters keep promo and reprint namespaces exact with an honest legacy fallback', () => {
  const a = row('1'), b = row('2', .1, 'Hold', { card: { ...a.card, id: '2', groupId: '2' } });
  const legacy = row('3', .1, 'Hold', { card: { id: '3', card_name: 'Saved', set_id: 'PROMO', set_name: 'Saved event', originSet: 'OP-PR' } });
  assert.deepEqual(select([a, b, legacy], { group: 'group:1' }).rows.map(r => r.id), ['1']);
  assert.deepEqual(select([a, b, legacy], { group: NAV.groupKey(legacy.card) }).rows.map(r => r.id), ['3']);
  assert.equal(NAV.libraryRows([legacy.card])[0].saved, true);
});

test('sorts keep missing values last, preserve zero as flat, and break ties deterministically', () => {
  const rows = [row('z', null), row('b', 0), row('a', 0), row('c', -.1), row('d', .1)];
  assert.deepEqual(select(rows, { sort: 'change-high' }).rows.map(r => r.id), ['d', 'a', 'b', 'c', 'z']);
  assert.deepEqual(select(rows, { sort: 'change-low' }).rows.map(r => r.id), ['c', 'a', 'b', 'd', 'z']);
  assert.deepEqual(select(rows, { view: 'gainers' }).rows.map(r => r.id), ['d']);
  const priced = [row('a', 0, 'Hold', { latest: undefined }), row('b', 0, 'Hold', { latest: [today, 0] }), row('c')];
  assert.deepEqual(select(priced, { sort: 'price-low' }).rows.map(r => r.id), ['b', 'c', 'a']);
});

test('pending recommendations do not count as No clear signal, and invalid prices have explicit feedback', () => {
  assert.equal(select([row('1', null, 'Insufficient data', { analysisPending: true })]).counts['Insufficient data'], 0);
  assert.equal(select([row('1', null, 'Insufficient data', { analysisPending: true })], { call: 'Insufficient data' }).rows.length, 0);
  for (const input of [{ min: -1 }, { max: -1 }, { badPrice: true }, { min: 20, max: 10 }]) assert.ok(select([row('1')], input).invalid);
});

const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
test('ownership uses live placed holdings and exact finishes, deduplicates copies, and never changes holdings', () => {
  const context = vm.createContext({ console });
  for (const file of ['data.js', 'engine.js', 'collection.js']) vm.runInContext(fs.readFileSync(require.resolve('./' + file), 'utf8'), context);
  const C = vm.runInContext('OQ_COLLECTION', context), S = { byKey: { '1': { printing: 'Normal', alt_printing: { printing: 'Foil' } }, '2': { printing: 'Normal' } } };
  const items = [
    { id: 'a', key: '1', printing: 'Foil', qty: 2, colId: 'live', grader: 'PSA', value: 3000 },
    { id: 'b', key: '1', printing: 'Foil', qty: 4, colId: 'live' }, { id: 'c', key: '1', qty: 1, colId: 'live' },
    { id: 'd', key: '1', printing: 'Normal', qty: 1, colId: 'gone' }, { id: 'e', key: '2', qty: 1, colId: 'live', deleted: true },
    { id: 'f', key: '2', qty: 1, colId: 'stranded' }, { id: 'g', key: '2', qty: 0, colId: 'live' }
  ], cols = [{ id: 'live' }, { id: 'gone', deleted: true }];
  const before = JSON.stringify({ items, cols });
  const printingCode = app.slice(app.indexOf('  function holdingPrinting('), app.indexOf('  function priceForKey('));
  const printing = vm.runInNewContext(printingCode + '\nholdingPrinting', { S });
  const key = (id, finish) => JSON.stringify([id, finish]);
  const owned = D.ownedPrintings(C.livePlaced(items, cols), printing, key, C.qtyOf);
  assert.deepEqual([...owned], [key('1', 'Foil')]);
  assert.deepEqual(select([row('f', .1, 'Hold', { holdingId: key('1', 'Foil') }), row('n', .1, 'Hold', { holdingId: key('1', 'Normal') })], { scope: 'owned' }, owned).rows.map(r => r.id), ['f']);
  assert.equal(JSON.stringify({ items, cols }), before);
});

function scanHarness(points, summary) {
  const card = { id: '1', printing: 'Foil', card_name: 'Exact card', card_set_id: 'OP01-001', set_id: 'OP-01', rarity: 'SR' };
  const S = { cards: [card], catalogFeed: { updated: new Date(today * 86400000).toISOString(), source: 'fixture' }, catalogGroups: [], products: [], historyWrite: Promise.resolve() };
  const context = vm.createContext({ S, OQ_DASHBOARD: D, OQ_MARKET: M, NAV, console,
    OQ_HISTORY: { ...H, scan: async (entries, evaluate, progress) => { context.scans++; progress(1, 1); return { rows: entries.map(entry => evaluate(entry, points)), unavailable: 0, storageUnavailable: false }; } },
    E: { cardKey: card => String(card.id), rarityBadge: () => ({ label: 'Super Rare', text: 'SR' }) },
    setName: value => value, holdingKey: (key, finish) => JSON.stringify([key, finish]), searchWords: NAV.words,
    loadMarketSummary: async () => summary, renderScannerResults() { context.renders++; }, renderSignalTracking() {},
    summaryRow: (summary, card, finish) => summary.rows[card.id + ':' + finish],
    $: () => ({ textContent: '' }), scans: 0, renders: 0 });
  const code = app.slice(app.indexOf('  const scannerPage ='), app.indexOf('  async function renderSignalTracking('));
  vm.runInContext(code, context);
  const run = () => vm.runInContext('scannerRun = { cards: S.cards, today: ' + today + ', feed: S.catalogFeed }; scanSignals(scannerRun)', context);
  const get = () => vm.runInContext('scannerRun', context);
  return { context, S, run, get };
}

test('app scan gives identical raw analysis and exact moves for cached, legacy and absent summaries', async () => {
  const points = series(), latest = points.at(-1), analysis = M.analyze(points, today, 'SR');
  const saved = { day: today, movementsVersion: D.movementVersion, rows: { '1:Foil': { latest, analysis, movements: D.packMovements(points, today) } } };
  const results = [];
  for (const summary of [saved, { ...saved, movementsVersion: undefined }, null]) {
    const h = scanHarness(points, summary); await h.run();
    assert.equal(h.get().complete, true);
    assert.equal(h.context.scans, summary === saved ? 0 : 1);
    results.push(JSON.parse(JSON.stringify(h.get().rows[0])));
  }
  assert.deepEqual(results[0], results[1]); assert.deepEqual(results[1], results[2]);
  assert.deepEqual(results[0].analysis, analysis);
});

test('app rejects mismatched optional movements and preserves raw analysis rather than analyzing one latest point', async () => {
  const points = series(), latest = points.at(-1), analysis = M.analyze(points, today, 'SR');
  const h = scanHarness(points, { movementsVersion: 1, rows: { '1:Foil': { latest, analysis,
    movements: { ...D.packMovements(points, today), price: 999 } } } });
  await h.run(); assert.equal(h.context.scans, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.get().rows[0].analysis)), analysis);
});

test('obsolete scans cannot replace a retry or a refreshed feed, and failures remain retryable', async () => {
  for (const refreshFeed of [false, true]) {
    const h = scanHarness(series(), null);
    let release;
    h.context.loadMarketSummary = () => new Promise(resolve => { release = resolve; });
    const task = h.run();
    if (refreshFeed) h.S.catalogFeed = { ...h.S.catalogFeed, source: 'new-source' };
    else vm.runInContext('scannerRun = { retry: true }', h.context);
    release(null); await task;
    assert.equal(h.context.scans, 0); assert.equal(h.context.renders, 0);
  }
  const h = scanHarness(series(), null);
  h.context.OQ_HISTORY.scan = async () => { throw Error('Unavailable'); };
  h.context.console = { warn() {} };
  await h.run(); assert.equal(h.get().error, true); assert.equal(h.get().movementLoading, 0);
  assert.equal(h.get().rows[0].analysisPending, false);
  assert.match(h.get().rows[0].analysis.reason, /Retry/);
});

test('a late full-history scan cannot overwrite a retry after its initial summary render', async () => {
  const h = scanHarness(series(), null);
  let release;
  h.context.OQ_HISTORY.scan = () => new Promise(resolve => { release = resolve; });
  const task = h.run();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(typeof release, 'function');
  const renders = h.context.renders;
  vm.runInContext('scannerRun = { retry: true }', h.context);
  release({ rows: [], unavailable: 0, storageUnavailable: false });
  await task;
  assert.equal(h.get().retry, true); assert.equal(h.context.renders, renders);
});

test('market combines multiple printed rarities and source sets with artwork', () => {
  const rows = ['SR','SP','R','SR'].map((printedRarity, i) => row(String(i), .1, 'Hold', {
    printedRarity, variant: i === 3 ? 'Regular' : 'Alternate', card: { card_name: 'Card ' + i, groupId: String(i + 1) }
  }));
  const result = select(rows, { group: ['group:1','group:2','group:3','group:4'], rarity: ['SR','SP'], variant: ['Alternate'] });
  assert.deepEqual(result.rows.map(r => r.id).sort(), ['0','1']);
});
