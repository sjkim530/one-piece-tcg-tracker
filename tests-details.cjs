/* Card-details finish and asynchronous state wiring; no browser, network, or mockapi. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const NAV = require('./navigation');
const source = fs.readFileSync(require.resolve('./app.js'), 'utf8');
const block = (start, end) => source.slice(source.indexOf('  function ' + start), source.indexOf('  ' + end));
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness() {
  const nodes = new Map(), requests = [];
  const field = () => ({ valueAsNumber: 0, textContent: '', addEventListener() {} });
  const $ = selector => {
    if (selector === '#catalog-rip') return null;
    if (!nodes.has(selector)) nodes.set(selector, { value: '', textContent: '', innerHTML: '', dataset: {}, hidden: false,
      scrollTop: 0, open: false, addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; }, querySelector: field });
    return nodes.get(selector);
  };
  const card = { id: '1', card_name: 'Example (Alternate Art)', card_set_id: 'OP01-001', set_id: 'OP-01',
    set_name: 'Romance Dawn', rarity: 'SR', printing: 'Normal', market_price: 7, inventory_price: 6,
    alt_printing: { printing: 'Foil', market: 12, low: 10 }, card_image: 'https://example.com/card.jpg' };
  const S = { byKey: { '1': card, '2': { ...card, id: '2', card_name: 'Another card', market_price: 19 } }, cards: [card], cols: [], fetchedAt: 1 };
  const context = vm.createContext({ $, $$: () => [], S, NAV, console, Promise, Date,
    OQ_LAST_SOLD: require('./last-sold'), lastSold: { peek: () => ({ status: 'not_checked' }), lookup: async () => ({ status: 'not_connected' }) },
    catalogSaleCondition: 'NM', catalogSaleRequest: 0,
    catalogCardKey: '1', catalogPrinting: 'Normal', catalogHistoryKey: null, catalogHistoryRequest: 0, watchEditorKey: null,
    E: { rarityBadge: card => card.rarity === 'DON' ? { text: 'DON', label: 'DON!!' } : { text: 'SR', label: 'Alternate Art' },
      classify: card => ({ variantLabel: card.rarity === 'DON' ? 'DON!!' : 'Alternate Art' }),
      money: value => '$' + value.toFixed(2), pct: value => String(value * 100) + '%' },
    C: { cardTitle: name => name, live: () => [] }, esc: value => String(value ?? ''), searchWords: NAV.words,
    cardArt: () => '<img alt="Example">', artFlag: () => null, setName: () => 'Romance Dawn', isPullable: () => false,
    catalogDate: () => 'TCGplayer via TCGCSV · Dec 11, 2026', catalogPrice: value => value > 0 ? '$' + value.toFixed(2) : 'Unavailable',
    catalogOptions() {}, renderGameplay() {}, renderCatalogComps() {}, renderWatchEditor() {}, renderCatalogOwnership() {}, clearCatalogFeedback() {},
    showPriceHistory(container, id, printings, callback) {
      let resolve, reject;
      const result = new Promise((yes, no) => { resolve = yes; reject = no; });
      requests.push({ container, id, printings, callback, resolve, reject }); return result;
    },
    OQ_HISTORY: { dateLabel: day => 'day-' + day },
    OQ_MARKET: { analyze: points => ({ call: points.length ? ({ 100: 'Buy Now', 200: 'Sell Now', 300: 'Hold' }[points.at(-1)[1]] || 'Hold') : 'Insufficient data',
      reason: points.length ? 'Existing market-rule reason.' : 'Not enough recorded history.' }) },
    marketContextMarkup: () => '', signalLabels: {}
  });
  vm.runInContext(block('renderCatalogCard()', 'function renderGameplay(') + '\n' +
    block('openCatalogCard(', 'function renderCatalogMarketState(') + '\n' +
    block('renderCatalogMarketState(', 'let catalogFeedbackTimer;'), context);
  const render = () => vm.runInContext('renderCatalogCard()', context);
  const respond = (index, cents, printing = requests[index].printings[0]) => {
    requests[index].callback({ printing, points: cents == null ? [] : [[Math.floor(Date.now() / 86400000), cents]] });
    requests[index].resolve();
  };
  return { $, context, S, card, requests, render, respond };
}

test('selected finish controls current quotes and the exact-finish history request', async () => {
  const h = harness(); h.render();
  assert.equal(h.$('#catalog-detail-market').textContent, '$7.00');
  assert.equal(h.$('#catalog-call').textContent, 'Loading');
  h.respond(0, 100); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Buy');
  assert.match(h.$('#catalog-analysis-date').textContent, /Normal · Analyzed \$1.00 on day-/);
  h.context.catalogPrinting = 'Foil'; h.render();
  assert.equal(h.$('#catalog-detail-market').textContent, '$12.00');
  assert.equal(h.$('#catalog-detail-low').textContent, '$10.00');
  assert.deepEqual(Array.from(h.requests[1].printings), ['Foil']);
  assert.equal(h.$('#catalog-call').textContent, 'Loading');
  assert.equal(h.$('#catalog-analysis-date').textContent, '');
  h.respond(1, 200); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Sell');
  assert.match(h.$('#catalog-analysis-date').textContent, /Foil · Analyzed \$2.00/);
  assert.equal(h.$('#catalog-reason').textContent, 'Existing market-rule reason.');
  h.render(); assert.equal(h.requests.length, 2); assert.equal(h.$('#catalog-call').textContent, 'Sell');
});

test('late callbacks and failures from another card or finish cannot replace the current summary', async () => {
  const h = harness(); h.render();
  h.context.catalogPrinting = 'Foil'; h.render();
  h.respond(0, 100); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Loading');
  h.context.catalogCardKey = '2'; h.render();
  h.requests[1].reject(Error('old request')); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Loading');
  h.respond(2, 300); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Hold');
  assert.match(h.$('#catalog-card').innerHTML, /Another card/);
  h.requests[1].callback({ printing: 'Foil', points: [[1, 100]] });
  assert.equal(h.$('#catalog-call').textContent, 'Hold');
});

test('failed, missing, and wrong-finish analysis shows Unavailable without inventing Hold', async () => {
  for (const mode of ['reject', 'empty', 'wrong-finish', 'no-callback']) {
    const h = harness(); h.render();
    if (mode === 'reject') h.requests[0].reject(Error('offline'));
    if (mode === 'empty') h.respond(0, null);
    if (mode === 'wrong-finish') h.respond(0, 100, 'Foil');
    if (mode === 'no-callback') h.requests[0].resolve();
    await settle();
    assert.equal(h.$('#catalog-call').textContent, 'Unavailable', mode);
    assert.doesNotMatch(h.$('#catalog-reason').textContent, /Existing market-rule reason/);
  }
});

test('missing finish clears prior card evidence while empty-string Default remains valid', async () => {
  const h = harness(); h.render(); h.respond(0, 100); await settle();
  h.S.byKey['2'].printing = null; delete h.S.byKey['2'].alt_printing;
  h.context.catalogCardKey = '2'; h.render();
  assert.equal(h.$('#catalog-call').textContent, 'Unavailable');
  assert.equal(h.$('#catalog-detail-market').textContent, 'Unavailable');
  assert.equal(h.$('#catalog-analysis-date').textContent, '');
  assert.equal(h.$('#catalog-market').textContent, '');
  h.card.printing = ''; h.context.catalogCardKey = '1'; h.context.catalogPrinting = ''; h.render();
  assert.equal(h.$('#catalog-detail-market').textContent, '$7.00');
  assert.deepEqual(Array.from(h.requests[1].printings), ['']);
  h.respond(1, 300); await settle();
  assert.equal(h.$('#catalog-call').textContent, 'Hold');
  assert.match(h.$('#catalog-card').innerHTML, /Default finish/);
});

test('new card opens at its top, retains the underlying browse state, and never shows internal DON IDs', () => {
  const h = harness(); h.card.rarity = 'DON'; h.card.card_set_id = h.card.id;
  h.$('.catalog-dialog-body').scrollTop = 900;
  h.S.searchBrowse = { query: 'nami', sort: 'price-high', limit: 96 };
  const before = JSON.stringify(h.S.searchBrowse);
  vm.runInContext("openCatalogCard('1', 'Foil')", h.context);
  assert.equal(h.$('.catalog-dialog-body').scrollTop, 0);
  assert.equal(h.$('#catalog-quantity').value, '1');
  assert.equal(JSON.stringify(h.S.searchBrowse), before);
  assert.match(h.$('#catalog-card').innerHTML, />DON!!<\/span>/);
  assert.equal(h.$('#catalog-card').innerHTML.match(/>DON!!<\/span>/g).length, 1);
  assert.doesNotMatch(h.$('#catalog-card').innerHTML, />DON<\/span>/);
  assert.doesNotMatch(h.$('#catalog-card').innerHTML, />1<\/span>/);
});
