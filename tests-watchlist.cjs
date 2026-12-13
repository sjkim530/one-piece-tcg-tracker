/* Exact printing, target semantics, observed alerts and async persistence. No browser/network. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const W = require('./watchlist');
const M = require('./market-analysis');
const DASH = require('./market-dashboard');
const T = require('./transactions');
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const legacy = patch => ({ key: W.keyFor('1', 'Foil'), id: '1', name: 'Luffy', number: 'OP01-001',
  set: 'Romance Dawn', printing: 'Foil', buy: 800, sell: 700, shipping: 100, ...patch });
const modern = patch => ({ ...legacy(), buy: null, sell: null, shipping: null,
  targetMode: 'market', marketBuy: 900, marketSell: 1200, addedAt: 123, ...patch });
const observation = (row, day, price, call = 'Hold', low = price) => ({ key: row.key,
  signature: W.signature(row), quote: [day, price, low], call });
const observe = (state, row, day, price, call = 'Hold', low = price, strategy = 'rules') =>
  W.observe(state, [row], [observation(row, day, price, call, low)], day, strategy);
const copy = object => JSON.parse(JSON.stringify(object));

function backupApi() {
  const context = vm.createContext({ OQ_TRANSACTIONS: T });
  vm.runInContext(fs.readFileSync(require.resolve('./backup.js'), 'utf8') + ';this.B = OQ_BACKUP;', context);
  return context.B;
}
const B = backupApi();
const data = watch => ({ cols: [], items: [], opens: [], watch, comps: [], transactions: [] });
const backupFile = (watch, version) => JSON.stringify({ format: 'grand-line-vault', version, data: data(watch) });

test('money preserves blank versus exact zero and rejects fraction cents, exponent and unsafe inputs', () => {
  for (const [value, expected] of [['', null], ['  ', null], ['0', 0], ['0.00', 0], ['12.3', 1230],
    ['90071992547409.91', Number.MAX_SAFE_INTEGER]]) assert.equal(W.parseMoney(value), expected);
  for (const value of ['1.001', '1e3', '-1', '+1', 'Infinity', 'NaN', '12,000', '90071992547409.92']) assert.throws(() => W.parseMoney(value));
  for (const value of [0, 1, 1234, Number.MAX_SAFE_INTEGER]) assert.equal(W.parseMoney(W.inputMoney(value)), value);
  assert.equal(W.inputMoney(null), '');
});

test('new targets compare only Market Price while missing mode retains lowest listing/net legacy', () => {
  const day = 100;
  assert.equal(W.targets(modern(), [day, 850, 1500], day).buyHit, true);
  assert.equal(W.targets(modern(), [day, 950, 1], day).buyHit, false);
  assert.equal(W.targets(modern(), [day, 1200, 1], day).sellHit, true);
  const old = legacy();
  assert.deepEqual(W.targets(old, [day, 1000, 500], day).net, M.saleProceeds(1000, 100));
  assert.equal(W.targets(old, [day, 1000, 500], day).buyHit, true);
  assert.equal(W.targets(old, [day, 1000, 900], day).buyHit, false);
  assert.equal(W.targets(legacy({ sell: 900 }), [day, 1000, 1], day).sellHit, false);
  assert.ok(W.valid(modern({ marketBuy: null, marketSell: null })));
  assert.ok(W.valid(modern({ marketBuy: 0, marketSell: 0 })));
  assert.equal(W.valid(modern({ buy: 1 })), false);
  assert.equal(W.valid(modern({ marketBuy: .1 })), false);
});

test('portable v1/v2 legacy semantics and v3 targetless, zero and explicit conversion round-trip exactly', () => {
  for (const version of [1, 2]) {
    const old = legacy();
    assert.deepEqual(copy(B.decode(backupFile([old], version)).watch), [old]);
    assert.equal(W.mode(B.decode(backupFile([old], version)).watch[0]), 'legacy');
  }
  const watches = [legacy(), modern({ key: W.keyFor('2', ''), id: '2', printing: '', marketBuy: null, marketSell: 0 })];
  const encoded = B.encode(data(watches));
  assert.equal(JSON.parse(encoded).version, 3);
  assert.deepEqual(copy(B.decode(encoded)), data(watches));
  for (const row of [modern({ marketBuy: .01 }), modern({ marketSell: Number.MAX_SAFE_INTEGER + 1 }),
    modern({ buy: 100 }), modern({ key: W.keyFor('1', 'Normal') }), modern({ targetMode: 'unknown' })]) {
    assert.throws(() => B.decode(backupFile([row], 3)));
  }
});

test('opaque legacy backup keys remain unchanged in every supported format and still observe exact quotes', () => {
  for (const key of ['123:Foil', 'old-watch-alias', 123]) {
    const row = legacy({ key, sell: null });
    for (const version of [1, 2, 3]) assert.deepEqual(copy(B.decode(backupFile([row], version)).watch), [row]);
    assert.ok(W.valid(row));
    let state = observe(null, row, 100, 1000, 'Hold', 500);
    assert.equal(state.events[0].key, key);
    state = observe(copy(state), row, 100, 1000, 'Hold', 500);
    assert.equal(state.events.length, 1);
    assert.equal(W.valid({ ...row, targetMode: 'market', buy: null, sell: null, marketBuy: 100 }), false);
  }
});

test('initial known call is a baseline, current target hit alerts once, reload and next day hit do not spam', () => {
  const row = modern();
  let state = observe(null, row, 100, 800, 'Buy Now');
  assert.deepEqual(state.events.map(event => event.kind), ['buy']);
  const event = copy(state.events[0]);
  state = observe(copy(state), row, 100, 800, 'Buy Now');
  state = observe(copy(state), row, 101, 800, 'Buy Now');
  assert.deepEqual(state.events, [event]);
  assert.equal(state.states[row.key].call, 'Buy Now');
});

test('only observed crossings notify, same-day recross coalesces and dismissal cannot recreate unchanged hit', () => {
  const row = modern();
  let state = observe(null, row, 100, 1000);
  state = observe(state, row, 100, 800);
  assert.equal(state.events.length, 1);
  state.events = [];
  state = observe(state, row, 100, 1000);
  state = observe(state, row, 100, 800);
  assert.equal(state.events.length, 0);
  state = observe(state, row, 101, 1000);
  state = observe(state, row, 101, 800);
  assert.equal(state.events.length, 1);
});

test('missing/stale/future quotes and unavailable calls never reset target or known signal state', () => {
  const row = modern();
  let state = observe(null, row, 100, 800, 'Buy Now');
  const before = copy(state.states[row.key]);
  for (const quote of [null, [96, 1000, 1000], [101, 1000, 1000], [100, 0, 1000]]) {
    state = W.observe(state, [row], [{ ...observation(row, 100, 1000), quote, call: 'Hold' }], 100, 'rules');
    assert.deepEqual(state.states[row.key], before);
  }
  state = observe(state, row, 101, 800, 'Insufficient data');
  assert.equal(state.states[row.key].call, 'Buy Now');
  state = observe(state, row, 102, 800, 'Buy Now');
  assert.equal(state.events.length, 1);
});

test('known Hold resets call state, transitions into Buy/Sell alert, strategy change rebaselines', () => {
  const row = modern({ marketBuy: null, marketSell: null });
  let state = observe(null, row, 100, 1000, 'Buy Now');
  state = observe(state, row, 101, 1000, 'Hold');
  state = observe(state, row, 102, 1000, 'Buy Now');
  assert.equal(state.events.length, 1);
  state = observe(state, row, 103, 1000, 'Sell Now');
  assert.equal(state.events.length, 2);
  state = observe(state, row, 104, 1000, 'Buy Now', 1000, 'new-rules');
  assert.equal(state.events.length, 2);
  state = observe(state, row, 105, 1000, 'Sell Now', 1000, 'new-rules');
  assert.equal(state.events.length, 3);
});

test('opposite Buy and Sell changes on one date remain separate while repeating either is coalesced', () => {
  const row = modern({ marketBuy: null, marketSell: null });
  let state = observe(null, row, 100, 1000, 'Hold');
  state = observe(state, row, 100, 1000, 'Buy Now');
  state = observe(state, row, 100, 1000, 'Sell Now');
  assert.deepEqual(state.events.map(event => event.detail), ['Sell Now', 'Buy Now']);
  state = observe(state, row, 100, 1000, 'Buy Now');
  assert.equal(state.events.length, 2);
});

test('legacy missing listing preserves buy crossing and changed target waits for comparable quote', () => {
  let row = legacy({ sell: null });
  let state = observe(null, row, 100, 1000, 'Hold', 500);
  state = observe(state, row, 101, 1000, 'Hold', null);
  assert.equal(state.states[row.key].buyHit, true);
  state = observe(state, row, 102, 1000, 'Hold', 500);
  assert.equal(state.events.length, 1);
  row = { ...row, buy: 600 };
  state = observe(state, row, 103, 1000, 'Hold', null);
  state = observe(state, row, 104, 1000, 'Hold', 500);
  assert.equal(state.events.length, 2);
});

test('different finish, deleted watch, stale configuration and older quote cannot alter baselines', () => {
  const row = modern();
  let state = observe(null, row, 100, 1000);
  const before = copy(state);
  for (const obs of [{ ...observation(row, 100, 800), key: W.keyFor('1', 'Normal') },
    { ...observation(row, 100, 800), signature: 'old' }, observation(row, 99, 800)]) {
    state = W.observe(state, [row], [obs], 100, 'rules');
    assert.deepEqual(state, before);
  }
  state = W.observe(state, [], [observation(row, 100, 800)], 100, 'rules');
  assert.deepEqual(state, W.empty());
});

test('removed/re-added instance starts call baseline and bounded events retain dedupe receipts', () => {
  let row = modern({ marketBuy: null, marketSell: null });
  let state = observe(null, row, 100, 1000, 'Buy Now');
  row = { ...row, addedAt: 456 };
  state = observe(state, row, 101, 1000, 'Sell Now');
  assert.equal(state.events.length, 0);
  for (let i = 102; i < 180; i++) state = observe(state, row, i, 1000, i % 2 ? 'Buy Now' : 'Sell Now');
  assert.equal(state.events.length, 60);
  assert.ok(state.states[row.key].receipts.length <= 8);
});

function appHarness(watches = [modern()]) {
  const nodes = new Map(), storage = new Map(), requests = [], handlers = new Map();
  let disk = { backupId: 'original-backup', rows: { cols: [{ id: 'keep' }], items: [{ id: 'held', qty: 2 }],
    opens: [], transactions: [{ id: 'transaction' }] }, watch: copy(watches), comps: [] };
  let fails = false, writes = 0;
  const $ = selector => {
    if (!nodes.has(selector)) nodes.set(selector, { textContent: '', innerHTML: '', hidden: false, open: false,
      dataset: {}, setAttribute() {}, focus() {} });
    if (selector === '#watch-form' && !nodes.get(selector).elements) nodes.get(selector).elements = {
      mode: { value: 'market', disabled: false }, buy: { value: '' }, sell: { value: '' }, shipping: { value: '' }
    };
    return nodes.get(selector);
  };
  const card = { id: '1', printing: 'Foil', alt_printing: { printing: 'Normal' }, card_name: 'Luffy', rarity: 'SR' };
  const S = { tab: 'watchlist', byKey: { '1': card }, fetchedAt: 1 };
  const context = vm.createContext({ $, $$: () => [], S, console, Date, Promise, JSON, OQ_WATCHLIST: W,
    on: (selector, event, work) => handlers.set(selector + ':' + event, work),
    document: { addEventListener() {} }, openCatalogSearch() {},
    OQ_MARKET: M, OQ_DASHBOARD: DASH, E: { money: n => '$' + n.toFixed(2), rarityBadge: () => ({ text: 'SR' }) },
    C: { cardTitle: name => name || '' }, signalLabels: { 'Buy Now': 'Buy', 'Sell Now': 'Sell', Hold: 'Hold' },
    esc: value => String(value ?? ''), cardArt: () => '<img>', lastSoldReference: () => '',
    userRecords: (snapshot, name) => snapshot[name] || [], collectionState: () => copy(disk),
    localStorage: { getItem: key => storage.get(key) || null },
    save(key, next) { if (fails) return false; writes++; storage.set(key, JSON.stringify(next)); return true; },
    saveUserRecords(name, rows) { if (fails) return false; disk[name] = copy(rows); return true; },
    OQ_HISTORY: { dateLabel: day => String(day), scan(rows, analyze) { return new Promise(resolve => requests.push({ rows, analyze, resolve })); } },
    catalogCardKey: '1', catalogPrinting: 'Foil', watchEditorKey: null, watchRun: null,
    printingKey: W.keyFor, watchMoney: cents => cents == null ? '—' : '$' + (cents / 100).toFixed(2) });
  const block = source.slice(source.indexOf('  function watchedCards()'), source.indexOf('  const compConditions'));
  vm.runInContext(block + ';this.api={refreshWatchlist,readWatchAlerts,updateWatchAlerts,removeWatchTarget,toggleWatch,renderWatchEditor,wireWatchlist};', context);
  return { $, S, context, api: context.api, requests, storage, handlers, disk: () => disk,
    submit() { handlers.get('#watch-form:submit')({ preventDefault() {}, currentTarget: $('#watch-form') }); },
    changeMode(mode) { $('#watch-form').elements.mode.value = mode; handlers.get('#watch-target-mode:change')({ target: { value: mode } }); },
    fail: value => { fails = value; }, writes: () => writes, replace: next => { disk = copy(next); },
    finish(index, price = 800, call) {
      const request = requests[index], day = Math.floor(Date.now() / 86400000);
      const rows = request.rows.map(row => request.analyze(row, [[day, price, price]]));
      if (call) rows.forEach(row => { row.analysis.call = call; });
      request.resolve({ rows, unavailable: 0, storageUnavailable: false });
    } };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('async scan cannot resurrect removed watch or overwrite a newer scan/catalog/restore epoch', async () => {
  const h = appHarness(); h.api.refreshWatchlist(); await settle();
  assert.equal(h.requests.length, 1);
  h.api.removeWatchTarget(modern().key);
  h.finish(0); await settle();
  assert.equal(h.api.readWatchAlerts().events.length, 0);
  assert.equal(h.disk().watch.length, 0);
  const other = appHarness(); other.api.refreshWatchlist(); await settle();
  other.S.fetchedAt = 2; other.api.refreshWatchlist(); await settle();
  other.finish(1, 1000, 'Hold'); await settle();
  other.finish(0, 800, 'Buy Now'); await settle();
  assert.equal(other.api.readWatchAlerts().events.length, 0);
  const restored = appHarness(); restored.api.refreshWatchlist(); await settle();
  restored.replace({ ...restored.disk(), watchAlertEpoch: 'new-restore' });
  restored.finish(0, 800, 'Buy Now'); await settle();
  assert.equal(restored.api.readWatchAlerts().events.length, 0);
});

test('alert persistence failure keeps baseline retryable and latest disk read/dismiss is preserved', async () => {
  const h = appHarness(); h.api.refreshWatchlist(); await settle();
  const before = [...h.storage.values()]; h.fail(true); h.finish(0); await settle();
  assert.deepEqual([...h.storage.values()], before);
  assert.match(h.$('#watch-alert-status').textContent, /could not be saved/);
  h.fail(false); h.api.refreshWatchlist(true); await settle(); h.finish(1); await settle();
  const event = h.api.readWatchAlerts().events[0]; assert.equal(event.kind, 'buy');
  h.api.updateWatchAlerts(raw => { raw.events[0].read = true; return raw; });
  const count = h.writes(); h.api.refreshWatchlist(true); await settle(); h.finish(2); await settle();
  assert.equal(h.api.readWatchAlerts().events[0].read, true);
  assert.equal(h.writes(), count);
});

test('one-tap exact finish persists targetless rows, preserves holdings/transaction identity and rolls back failure', () => {
  const h = appHarness([]), before = copy(h.disk());
  h.api.toggleWatch({ dataset: { watchSave: '1', printing: 'Normal' } });
  assert.equal(h.disk().watch.length, 1); assert.equal(h.disk().watch[0].printing, 'Normal');
  assert.equal(h.disk().watch[0].marketBuy, null); assert.equal(h.disk().watch[0].buy, null);
  assert.deepEqual(h.disk().rows, before.rows); assert.equal(h.disk().backupId, before.backupId);
  h.fail(true); h.api.toggleWatch({ dataset: { watchSave: '1', printing: 'Foil' } });
  assert.equal(h.disk().watch.length, 1);
  assert.match(h.$('#collection-storage-status').textContent, /could not be saved/);
  h.api.toggleWatch({ dataset: { watchSave: '1', printing: 'Unknown' } });
  assert.equal(h.disk().watch.length, 1);
});

test('save buttons are sibling controls per exact finish with accessible saved state', () => {
  const h = appHarness();
  vm.runInContext(source.slice(source.indexOf('  function browseCardTile('), source.indexOf('  function renderBrowseGrid(')) + ';this.tile=browseCardTile;', h.context);
  h.context.NAV = { printedNumber: () => 'OP01-001' }; h.context.E.cardKey = card => card.id;
  const markup = h.context.tile({ card: h.S.byKey['1'], title: 'Luffy' });
  assert.equal((markup.match(/data-watch-save=/g) || []).length, 2);
  assert.match(markup, /aria-pressed="true"/); assert.match(markup, /aria-pressed="false"/);
  assert.match(markup, /<\/button>\s*<div class="catalog-watch-actions">/);
  assert.match(markup, /Save Luffy, Normal to Watchlist/);
});


test('actual snapshot watch writer rereads latest holdings/transactions, retains backup identity and rolls back quota failure', () => {
  let disk = { backupId: 'linked-backup', watchAlertEpoch: 'restored-epoch',
    rows: { cols: [{ id: 'keep' }], items: [{ id: 'held', qty: 2 }], opens: [], transactions: [{ id: 'latest-transaction' }] },
    watch: [legacy()], comps: [{ id: 'sale' }] };
  let fail = false, backupChanges = 0;
  const original = copy(disk);
  const KEY = { collection: 'state', legacyCollection: 'old-state', cards: 'cache', watch: 'old-watch', comps: 'old-comps' };
  const context = vm.createContext({ KEY, S: {}, structuredClone, C: { uid: () => 'unused-new-id' }, $: () => null,
    load: (key, fallback) => key === 'state' ? copy(disk) : fallback,
    save: (key, value) => { if (fail) return false; assert.equal(key, 'state'); disk = copy(value); return true; },
    localStorage: { removeItem() {} }, backup: { change() { backupChanges++; } } });
  const declarations = source.slice(source.indexOf('  const collectionFields'), source.indexOf('  function backupData('));
  const persistence = source.slice(source.indexOf('  function persistCollection('), source.indexOf('  function renderBackupStatus('));
  vm.runInContext(declarations + persistence + ';this.writeWatch=rows=>saveUserRecords("watch",rows);', context);
  assert.equal(context.writeWatch([modern()]), true);
  assert.deepEqual(disk.rows, original.rows); assert.equal(disk.backupId, original.backupId);
  assert.equal(disk.watchAlertEpoch, original.watchAlertEpoch); assert.deepEqual(disk.comps, original.comps);
  assert.deepEqual(disk.watch, [modern()]); assert.equal(backupChanges, 1);
  const committed = copy(disk); fail = true;
  assert.equal(context.writeWatch([]), false); assert.deepEqual(disk, committed); assert.equal(backupChanges, 1);
});


test('Load more moves keyboard focus to the first appended card button inside its wrapper', () => {
  let focused = false;
  const grid = { children: [{}, { querySelector(selector) {
    assert.equal(selector, 'button[data-key]'); return { focus() { focused = true; } };
  } }], insertAdjacentHTML(position) { assert.equal(position, 'beforeend'); } };
  grid.children.length = 1;
  grid.insertAdjacentHTML = position => { assert.equal(position, 'beforeend'); grid.children.push({ querySelector(selector) {
    assert.equal(selector, 'button[data-key]'); return { focus() { focused = true; } };
  } }); };
  const nodes = new Map([['#catalog-grid', grid]]);
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector, {}); return nodes.get(selector); };
  const context = vm.createContext({ $, browseCardTile: () => '<article><button data-key="2"></button></article>' });
  vm.runInContext(source.slice(source.indexOf('  function renderBrowseGrid('), source.indexOf('  function renderCatalogResults(')) + ';this.render=renderBrowseGrid;', context);
  context.render('catalog', [{row:{}}, {row:{}}], 2, true);
  assert.equal(focused, true);
});


test('legacy alias is saved by id/finish, edits retain raw key, and conversion replaces only its alias and alert state', async () => {
  const row = legacy({ key: '1:Foil' });
  const h = appHarness([row]);
  h.api.wireWatchlist(); h.api.renderWatchEditor(h.S.byKey['1'], true);
  assert.equal(h.$('#watch-form').elements.mode.value, 'legacy');
  assert.match(h.$('#catalog-watch-save').innerHTML, /aria-pressed="true"/);
  h.$('#watch-form').elements.buy.value = '8.25'; h.submit();
  assert.equal(h.disk().watch.length, 1); assert.equal(h.disk().watch[0].key, '1:Foil');
  assert.equal(h.disk().watch[0].buy, 825);
  await settle(); h.finish(0, 500, 'Hold'); await settle();
  assert.ok(h.api.readWatchAlerts().states['1:Foil']);
  const oldAmount = h.disk().watch[0].buy;
  h.changeMode('market');
  assert.equal(h.$('#watch-form').elements.buy.value, '');
  assert.equal(h.disk().watch[0].buy, oldAmount);
  h.$('#watch-form').elements.buy.value = '9.00'; h.submit();
  assert.equal(h.disk().watch.length, 1);
  const converted = h.disk().watch[0];
  assert.equal(converted.key, W.keyFor('1', 'Foil')); assert.equal(converted.buy, null);
  assert.equal(converted.marketBuy, 900); assert.ok(W.valid(converted));
  assert.equal(h.api.readWatchAlerts().states['1:Foil'], undefined);
  assert.equal(h.api.readWatchAlerts().events.some(event => event.key === '1:Foil'), false);
  assert.deepEqual(copy(B.decode(B.encode(data(h.disk().watch)))).watch, h.disk().watch);
});

test('one-tap removes an existing alias without creating a duplicate or changing another finish', () => {
  const h = appHarness([legacy({ key: '1:Foil' }), modern({ key: W.keyFor('1', 'Normal'), printing: 'Normal' })]);
  h.api.toggleWatch({ dataset: { watchSave: '1', printing: 'Foil' } });
  assert.equal(h.disk().watch.length, 1); assert.equal(h.disk().watch[0].printing, 'Normal');
  const numeric = appHarness([legacy({ key: 123 })]);
  assert.equal(numeric.api.removeWatchTarget('123'), true); assert.equal(numeric.disk().watch.length, 0);
});

test('converting an alias refuses to overwrite another saved canonical row for that exact printing', () => {
  const alias = legacy({ key: 'alias' }), canonical = modern();
  const h = appHarness([alias, canonical]);
  h.api.wireWatchlist(); h.context.watchEditorKey = 'alias'; h.api.renderWatchEditor(h.S.byKey['1'], true);
  h.changeMode('market'); h.$('#watch-form').elements.buy.value = '9.00';
  const before = copy(h.disk()); h.submit();
  assert.deepEqual(h.disk(), before);
  assert.match(h.$('#watch-editor-status').textContent, /already has a saved watch/);
});


test('main navigation exposes unread alert count and read/dismiss clears badge without changing More name', async () => {
  const h = appHarness([modern({ marketSell: 700 })]); h.api.wireWatchlist();
  h.api.refreshWatchlist(); await settle(); h.finish(0); await settle();
  assert.equal(h.$('#nav-watch-unread').textContent, '2'); assert.equal(h.$('#nav-watch-unread').hidden, false);
  assert.equal(h.$('#nav-watch-unread-description').textContent, '2 unread Watchlist alerts');
  const id = h.api.readWatchAlerts().events[0].id;
  h.handlers.get('#watch-alerts:click')({ target: { closest: () => ({ dataset: { alertDismiss: id } }) } });
  assert.equal(h.$('#nav-watch-unread').textContent, '1');
  assert.equal(h.$('#nav-watch-unread-description').textContent, '1 unread Watchlist alert');
  h.handlers.get('#watch-alert-read-all:click')();
  assert.equal(h.$('#nav-watch-unread').hidden, true); assert.equal(h.$('#nav-watch-unread').textContent, '');
  assert.equal(h.$('#nav-watch-unread-description').textContent, '');
  const html = fs.readFileSync(require.resolve('./index.html'), 'utf8');
  assert.match(html, /id="tab-more"[^>]*aria-describedby="nav-watch-unread-description"[^>]*>.*<span>More<\/span>/);
  assert.match(html, /id="nav-watch-unread"[^>]*aria-hidden="true"[^>]*hidden/);
});


test('unchanged browser collection-backup fixtures pass roundtrip, legacy restore and invalid-file checks', () => {
  const html = fs.readFileSync(require.resolve('./tests.html'), 'utf8');
  const start = html.indexOf("  describe('collection backup');");
  const end = html.indexOf('  /* ----------------------------------------------------------- render --- */', start);
  assert.ok(start > 0 && end > start);
  let cases = 0;
  const context = vm.createContext({ OQ_BACKUP: B, OQ_TRANSACTIONS: T,
    describe() {}, it(name, work) { work(); cases++; },
    eq(actual, expected) { assert.deepEqual(copy(actual), copy(expected)); }, ok: value => assert.ok(value) });
  vm.runInContext(html.slice(start, end), context);
  assert.equal(cases, 3);
});


function enableUpstreamRefresh(h, timestamp, fullRefresh) {
  const counts = { timestamp: 0, full: 0, migrate: 0, invalidate: 0, settings: 0, active: 0 };
  h.S.cards = [h.S.byKey['1']];
  h.S.catalogFeed = { schema: 5, updated: 'old', source: 'feed' };
  h.context.CATALOG_SCHEMA = 5;
  h.context.SRC = { base: () => 'feed', loadUpdated: () => { counts.timestamp++; return timestamp(); } };
  h.context.fetchCurrentCards = async updated => {
    counts.full++;
    h.S.catalogFeed = { schema: 5, updated, source: 'feed' };
    return fullRefresh ? fullRefresh(updated) : { fromCache: false, failed: [] };
  };
  h.context.runKeyMigration = () => { counts.migrate++; };
  h.context.invalidate = () => { counts.invalidate++; };
  h.context.renderSettings = () => { counts.settings++; };
  h.context.renderActive = () => { counts.active++; h.api.refreshWatchlist(); };
  vm.runInContext(source.slice(source.indexOf('  async function refreshCachedCards('), source.indexOf('  async function fetchCurrentCards(')), h.context);
  h.api.wireWatchlist();
  return { counts, click: () => h.handlers.get('#watch-refresh:click')() };
}

test('visible Refresh checks upstream timestamp once across concurrent clicks and unchanged feed avoids full reload', async () => {
  const h = appHarness(); let confirm;
  const upstream = enableUpstreamRefresh(h, () => new Promise(resolve => { confirm = resolve; }));
  const first = upstream.click(), repeated = upstream.click();
  assert.equal(first, repeated); assert.equal(h.$('#watch-refresh').disabled, true);
  assert.match(h.$('#watch-status').textContent, /Checking upstream/);
  await settle(); assert.equal(upstream.counts.timestamp, 1); assert.equal(h.requests.length, 0);
  confirm('old'); await settle();
  assert.equal(upstream.counts.full, 0); assert.equal(h.requests.length, 1);
  assert.equal(h.$('#watch-refresh').disabled, true);
  h.finish(0); await first;
  assert.equal(h.$('#watch-refresh').disabled, false); assert.equal(h.$('#watch-refresh').textContent, 'Refresh');
  assert.match(h.$('#watch-status').textContent, /Upstream prices checked/);
  assert.deepEqual(upstream.counts, { timestamp: 1, full: 0, migrate: 1, invalidate: 1, settings: 1, active: 1 });
});

test('changed upstream feed waits for its new history write before scanning and refresh keeps alert dedupe', async () => {
  const h = appHarness(), before = copy(h.disk()); let written;
  const history = new Promise(resolve => { written = resolve; });
  const upstream = enableUpstreamRefresh(h, async () => 'new', () => {
    h.S.fetchedAt = 2; h.S.historyWrite = history; return { fromCache: false, failed: [] };
  });
  const refresh = upstream.click(); await settle();
  assert.equal(upstream.counts.full, 1); assert.equal(h.S.historyWrite, history);
  assert.equal(h.requests.length, 0); assert.equal(h.$('#watch-refresh').disabled, true);
  written(); await settle(); assert.equal(h.requests.length, 1);
  h.finish(0); await refresh;
  assert.deepEqual(h.disk(), before); assert.equal(h.api.readWatchAlerts().events.length, 1);
  const again = upstream.click(); await settle(); h.finish(1); await again;
  assert.equal(upstream.counts.full, 1); assert.equal(h.api.readWatchAlerts().events.length, 1);
});

test('failed and partial upstream checks retain saved watches with an honest refresh status', async () => {
  const h = appHarness(), before = copy(h.disk());
  const upstream = enableUpstreamRefresh(h, async () => { throw new Error('offline'); });
  const refresh = upstream.click(); await settle(); h.finish(0); await refresh;
  assert.equal(h.S.catalogFeed.stale, true); assert.deepEqual(h.disk(), before);
  assert.match(h.$('#watch-status').textContent, /Refresh unavailable; using saved prices/);
  assert.doesNotMatch(h.$('#watch-status').textContent, /Upstream prices checked/);
  assert.equal(h.$('#watch-refresh').disabled, false);
  const partial = appHarness();
  const part = enableUpstreamRefresh(partial, async () => 'new', () => {
    partial.S.catalogFeed.partial = true; partial.S.loadFailures = [{ set: 'missing' }];
    return { fromCache: false, failed: partial.S.loadFailures };
  });
  const checking = part.click(); await settle(); partial.finish(0); await checking;
  assert.match(partial.$('#watch-status').textContent, /Some groups could not refresh/);
  assert.doesNotMatch(partial.$('#watch-status').textContent, /Upstream prices checked/);
});
