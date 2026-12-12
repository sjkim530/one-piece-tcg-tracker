/* Rarity-aware market policy and offline/live parity. Run node tests-market.cjs. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const market = require('./market-analysis');
const today = 20200;
const stamp = new Date(today * 86400000).toISOString();
function sellSeries(price = 100) {
  return Array.from({ length: 201 }, (_, day) => [today - 200 + day,
    day === 200 ? price : day >= 194 ? Math.round(price * .95) : day >= 187 ? Math.round(price * .9) : day >= 167 && day <= 186 ? price
      : Math.max(1, Math.round(price * (.4 + day % 40 / 100))), price]);
}
function buySeries(price = 1000, weakening = false) {
  return Array.from({ length: 201 }, (_, day) => [today - 200 + day,
    day >= 194 ? price : !weakening && day >= 187 ? Math.round(price * .9) : day >= 167 && day <= 173 ? Math.round(price * .8)
      : Math.round(price * (1.4 + day % 40 / 100)), Math.round(price * .9)]);
}
function engine() {
  const context = vm.createContext({});
  for (const file of ['data.js', 'engine.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, file), 'utf8'), context);
  return vm.runInContext('OQ_ENGINE', context);
}

test('R sale eligibility changes exactly at $1 while timing gates stay unchanged', () => {
  const below = market.analyze(sellSeries(99), today, 'R');
  const at = market.analyze(sellSeries(100), today, 'R');
  assert.equal(below.call, 'Hold'); assert.equal(below.sellEligible, false);
  assert.match(below.sellReason, /at least \$1/);
  assert.equal(at.call, 'Sell Now'); assert.equal(at.sellEligible, true); assert.equal(at.buyEligible, true);
  for (const rarity of ['SR', 'SEC', 'SP', 'TR', 'L', 'PR', 'DON']) {
    assert.equal(market.analyze(sellSeries(20), today, rarity).call, 'Sell Now', rarity);
    assert.equal(market.eligibility(1, rarity).sellEligible, true, rarity + ' positive-cent policy');
  }
});

test('C/UC, unknown rarity and nonpositive price are excluded from both directions', () => {
  for (const rarity of ['C', 'UC', '', '?', undefined, 'new-unknown-rarity']) {
    for (const series of [sellSeries(50000), buySeries(50000)]) {
      const verdict = market.analyze(series, today, rarity);
      assert.equal(verdict.call, 'Hold', String(rarity));
      assert.equal(verdict.sellEligible, false); assert.equal(verdict.buyEligible, false);
    }
  }
  for (const price of [0, -1, NaN, Infinity]) {
    assert.equal(market.eligibility(price, 'SR').sellEligible, false);
    assert.equal(market.eligibility(price, 'SR').buyEligible, false);
    assert.notEqual(market.analyze(sellSeries(price), today, 'SR').call, 'Sell Now');
  }
});

test('printed rarity uses canonical SP/TR overrides while starred C/UC/R keep base restrictions', () => {
  const E = engine();
  for (const rarity of ['C', 'UC', 'R']) {
    const badge = E.rarityBadge({ card_name: 'Example (Alternate Art)', rarity });
    assert.equal(badge.text, rarity); assert.equal(badge.star, true);
    assert.equal(market.analyze(sellSeries(99), today, badge.text).sellEligible, false);
    assert.equal(market.analyze(buySeries(99), today, badge.text).buyEligible, false);
  }
  for (const [tag, card] of [['SP', { card_name: 'Example (SP)', rarity: 'C' }], ['TR', { card_name: 'Example', rarity: 'TR' }]]) {
    const badge = E.rarityBadge(card);
    assert.equal(badge.text, tag);
    assert.equal(market.analyze(sellSeries(20), today, badge.text).call, 'Sell Now');
  }
});

test('sub-$10 Buy uses the same rarity policy as Sell, including the exact R $1 boundary', () => {
  assert.equal(market.strategy, 'gain-taking-sell-90d-v1');
  assert.equal(market.analyze(buySeries(99), today, 'R').call, 'Hold');
  assert.equal(market.analyze(buySeries(100), today, 'R').call, 'Buy Now');
  for (const rarity of ['SR', 'SEC', 'SP', 'TR', 'L', 'PR', 'DON']) {
    const verdict = market.analyze(buySeries(20), today, rarity);
    assert.equal(verdict.call, 'Buy Now', rarity);
    assert.equal(market.eligibility(20, rarity).buyEligible, market.eligibility(20, rarity).sellEligible);
    assert.equal(market.eligibility(1, rarity).buyEligible, true);
  }
});

test('new Buy eligibility does not bypass freshness, history, rising momentum, lower percentile or listing gates', () => {
  const points = buySeries(100);
  assert.equal(market.analyze(points, today + 4, 'R').call, 'Insufficient data');
  assert.notEqual(market.analyze(points.slice(-18), today, 'R').call, 'Buy Now');
  for (const low of [49, 96]) {
    const changed = points.map(point => point.slice()); changed.at(-1)[2] = low;
    assert.notEqual(market.analyze(changed, today, 'R').call, 'Buy Now');
  }
  for (const low of [50, 95]) {
    const changed = points.map(point => point.slice()); changed.at(-1)[2] = low;
    assert.equal(market.analyze(changed, today, 'R').call, 'Buy Now');
  }
  const falling = points.map(point => point.slice());
  for (let i = 167; i <= 173; i++) falling[i][1] = 180;
  assert.notEqual(market.analyze(falling, today, 'R').call, 'Buy Now');
  const aboveRange = points.map((point, i) => [point[0], i < 167 || i > 173 && i < 194 ? 40 + i % 40 : point[1], point[2]]);
  assert.notEqual(market.analyze(aboveRange, today, 'R').call, 'Buy Now');
});

test('frozen legacy Buy fixtures retain their exact predicates and historical fields', () => {
  // Expected values captured from the pre-gain analyzer; CI needs no external baseline.
  const baseline = Array.from({ length: 201 }, (_, i) => [today - 200 + i,
    i >= 194 ? 1000 : i >= 187 ? 900 : i >= 167 && i <= 173 ? 800 : 1400 + i % 40 * 10, 900]);
  const expectedBuy = { price: 1451, minListing: 500, maxListing: 950, priceMet: true, trendMet: true, listingMet: true, eligible: true };
  const fixtures = [
    { call: 'Buy Now', change() {} },
    { call: 'Hold', change(p) { for (let i = 167; i <= 173; i++) p[i][1] = 1800; },
      buy: { price: 1511, trendMet: false }, momentum: -4 / 9, year: [1410, 1760], recentRange: [1000, 1781] },
    { call: 'Hold', change(p) { p.at(-1)[2] = 960; }, buy: { listingMet: false } },
    { call: 'Hold', rarity: 'C', change() {}, buy: { eligible: false } },
    { call: 'Buy Now', change(p) { for (let i = 118; i <= 133; i++) p[i][1] = 5000; },
      buy: { price: 1540 }, year: [1360.000000000001, 1780], recentRange: [900, 5000] }
  ];
  for (const f of fixtures) {
    const points = baseline.map(p => p.slice()); f.change(points);
    const result = market.analyze(points, today, f.rarity || 'SR');
    assert.equal(result.call, f.call); assert.equal(result.evidence, 'full');
    assert.deepEqual(result.buy, { ...expectedBuy, ...f.buy }); assert.equal(result.buyEligible, result.buy.eligible);
    assert.equal(result.momentum, f.momentum ?? .25);
    assert.deepEqual(result.year, f.year || [1360.000000000001, 1741]);
    assert.deepEqual(result.recentRange, f.recentRange || [900, 1750]);
    assert.equal(result.historicalGain.triggered, false);
  }
});

test('freshness, history, falling momentum, upper percentile and 90–125% listing gates remain required', () => {
  const points = sellSeries();
  assert.equal(market.analyze(points, today + 4, 'SR').call, 'Insufficient data');
  assert.notEqual(market.analyze(points.slice(-18), today, 'SR').call, 'Sell Now');
  for (const low of [89, 126]) {
    const changed = points.map(point => point.slice()); changed.at(-1)[2] = low;
    assert.notEqual(market.analyze(changed, today, 'SR').call, 'Sell Now');
  }
  for (const low of [90, 125]) {
    const changed = points.map(point => point.slice()); changed.at(-1)[2] = low;
    assert.equal(market.analyze(changed, today, 'SR').call, 'Sell Now');
  }
  const rising = points.map(point => point.slice());
  for (let i = 167; i <= 173; i++) rising[i][1] = 50;
  assert.notEqual(market.analyze(rising, today, 'SR').call, 'Sell Now');
});

function earlySeries(price = 9700, length = 96) {
  return Array.from({ length }, (_, i) => [today - length + 1 + i, i >= length - 4 ? price : 10000, null]);
}

test('recent Sell confirms on one snapshot at exactly 3% with 95 elapsed days and no listing', () => {
  const points = earlySeries();
  const result = market.analyze(points, today, 'SR');
  assert.equal(result.call, 'Sell Now'); assert.equal(result.evidence, 'recent');
  assert.equal(result.sellPath, 'recent-decline'); assert.equal(result.earlyExit.confirmed, true);
  assert.equal(result.earlyExit.requiredConfirmations, 1); assert.equal(result.earlyExit.reference, 10000);
  assert.equal(result.earlyExit.currentMedian, 9700); assert.equal(result.earlyExit.priorMedian, 10000);
  assert.equal(result.earlyExit.elapsedDays, 95); assert.equal(result.low, null);
  assert.equal(market.analyze(earlySeries(9701), today, 'SR').call, 'Sell Now');
  assert.equal(market.analyze(earlySeries(9700, 35), today, 'SR').call, 'Hold');
  assert.equal(market.analyze(points, today + 3, 'SR').call, 'Sell Now');
  assert.equal(market.analyze(points, today + 4, 'SR').call, 'Insufficient data');
  assert.equal(market.analyze(points, today - 1, 'SR').call, 'Insufficient data');
  const next = [...points, [today + 1, 9700, null]];
  assert.equal(market.analyze(next, today + 1, 'SR').earlyExit.confirmed, true);
});

test('recent Sell uses calendar windows, quote coverage and valid weekly medians', () => {
  const points = earlySeries();
  const gap = points.filter((_, i) => i < points.length - 26 || i > points.length - 21);
  assert.equal(market.analyze(gap, today, 'SR').earlyExit.quotes30, 24);
  assert.equal(market.analyze(gap, today, 'SR').call, 'Sell Now');
  assert.notEqual(market.analyze(gap.filter(point => point[0] !== today - 19), today, 'SR').call, 'Sell Now');
  for (const indexes of [[89, 90, 91, 92], [82, 83, 84, 85]]) {
    const missingWeek = points.filter((_, i) => !indexes.includes(i));
    assert.notEqual(market.analyze(missingWeek, today, 'SR').call, 'Sell Now');
  }
  const outlier = points.map((point, i) => [point[0], i === points.length - 1 ? 9700 : 10000, null]);
  assert.equal(market.analyze(outlier, today, 'SR').call, 'Sell Now');
  const rawSpike = earlySeries(9800).map((point, i) => [point[0], i === 15 ? 20000 : point[1], null]);
  assert.equal(market.analyze(rawSpike, today, 'SR').call, 'Sell Now');
});

test('recent Sell is causal, ignores expired references and keeps its own $1 floor', () => {
  const points = earlySeries();
  const extended = [...points, [today + 1, 20000, null]];
  assert.deepEqual(market.recentExit(extended, today, market.eligibility(9700, 'SR')),
    market.recentExit(points, today, market.eligibility(9700, 'SR')));
  const expired = Array.from({ length: 101 }, (_, i) => [today - 100 + i, i < 40 ? 20000 : i > 96 ? 9700 : 10000, null]);
  assert.equal(market.analyze(expired, today, 'SR').earlyExit.reference, 10000);
  const cheap = points.map(point => [point[0], point[1] === 9700 ? 99 : 103, null]);
  assert.notEqual(market.analyze(cheap, today, 'SR').call, 'Sell Now');
  const dollar = cheap.map(point => [point[0], point[1] === 99 ? 100 : 104, null]);
  assert.equal(market.analyze(dollar, today, 'R').call, 'Sell Now');
  for (const rarity of ['C', 'UC', '?', undefined]) assert.notEqual(market.analyze(points, today, rarity).call, 'Sell Now');
  assert.equal(market.analyze(sellSeries(20), today, 'SR').sellPath, 'percentile');
});

test('recent Sell takes priority over a simultaneously qualified original Buy and bypasses distinct percentile thresholds', () => {
  const collision = Array.from({ length: 201 }, (_, i) => [today - 200 + i,
    i >= 194 ? 1000 : i >= 174 ? 1032 : i >= 167 ? 800 : 1000 + i % 40, 900]);
  const overlapping = market.analyze(collision, today, 'SR');
  assert.equal(overlapping.buy.eligible && overlapping.buy.priceMet && overlapping.buy.trendMet && overlapping.buy.listingMet, true);
  assert.equal(overlapping.call, 'Sell Now'); assert.equal(overlapping.earlyExit.confirmed, true);
  const flat = Array.from({ length: 201 }, (_, i) => [today - 200 + i, i >= 197 ? 9700 : 10000, 9700]);
  const result = market.analyze(flat, today, 'SR');
  assert.equal(result.buy.price, result.sell.price); assert.equal(result.call, 'Sell Now');
  assert.equal(result.sell.eligible, false); assert.equal(result.sellEligible, true);
  assert.doesNotMatch(result.sellReason, /need distinct/);
});

test('inclusive 0–5% window rejects prices above the high, 5.01% and every larger drop', () => {
  for (const [price, call] of [[10000, 'Sell Now'], [10001, 'Hold'], [9700, 'Sell Now'], [9500, 'Sell Now'], [9499, 'Hold'], [5510, 'Hold']]) {
    const points = price > 10000 ? earlySeries(10000).map(p => [p[0], p[0] === today ? price : p[1], p[2]]) : earlySeries(price);
    const result = market.analyze(points, today, 'SR');
    assert.equal(result.call, call); assert.equal(result.earlyExit.confirmed, call === 'Sell Now');
    if (price < 9500) { assert.equal(result.sellBlockedByWindow, true); assert.match(result.reason, /outside the 5% exit window/); }
  }
});

test('original percentile Sell cannot bypass the cap or an unavailable recent-high reference; Buy remains possible', () => {
  const oldSell = Array.from({ length: 201 }, (_, i) => [today - 200 + i,
    i >= 194 ? 100 : i >= 167 && i <= 173 ? 180 : Math.round(100 * (.4 + i % 40 / 100)), 100]);
  const result = market.analyze(oldSell, today, 'SR');
  assert.equal(result.sell.priceMet && result.sell.trendMet && result.sell.listingMet, true);
  assert.equal(result.call, 'Hold'); assert.equal(result.sellBlockedByWindow, true);
  assert.equal(result.sellEligible, false); assert.equal(result.earlyExit.outsideWindow, true);
  const sparse = sellSeries(100).filter(point => point[0] < today - 29 || point[0] % 2 === 0);
  const unavailable = market.analyze(sparse, today, 'SR');
  assert.equal(unavailable.evidence, 'full'); assert.equal(unavailable.earlyExit.ready, false);
  assert.notEqual(unavailable.call, 'Sell Now'); assert.match(unavailable.sellReason, /valid recent-high reference/);
  const buy = market.analyze(buySeries(1000, true), today, 'SR');
  assert.equal(buy.earlyExit.outsideWindow, true); assert.equal(buy.call, 'Buy Now');
  for (const rarity of ['C', 'UC', '?']) {
    const excluded = market.analyze(earlySeries(5510), today, rarity);
    assert.equal(excluded.call, 'Hold'); assert.equal(excluded.sellBlockedByWindow, false);
    assert.doesNotMatch(excluded.reason, /outside the 5% exit window/);
  }
});

test('recent-only and full-history Sell details render their evidence without undefined ranges or forced fee calculator', () => {
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const renderer = source.slice(source.indexOf('  function renderCatalogMarketState('), source.indexOf('  let catalogFeedbackTimer;'));
  const markup = source.slice(source.indexOf('  function marketContextMarkup('), source.indexOf('  function scannerExplanation('));
  for (const points of [earlySeries(), sellSeries(100), gainSeries(15410)]) {
    const controls = { valueAsNumber: 1, textContent: '', addEventListener() {} };
    const host = { innerHTML: '', querySelector: () => controls };
    const context = vm.createContext({ $: selector => selector === '#catalog-call' ? null : host, Date: { now: () => today * 86400000 },
      S: { byKey: { card: { rarity: 'SR' } } }, catalogCardKey: 'card', OQ_MARKET: market,
      E: { rarityBadge: card => ({ text: card.rarity }), money: value => '$' + value.toFixed(2), pct: value => (value * 100).toFixed(2) + '%' },
      OQ_HISTORY: { dateLabel: day => new Date(day * 86400000).toISOString().slice(0, 10) },
      signalLabels: { 'Sell Now': 'Sell' }, esc: value => String(value ?? '')
    });
    vm.runInContext(markup + renderer + '\nthis.render=renderCardMarket;', context);
    context.render({ printing: 'Foil', points });
    assert.doesNotMatch(host.innerHTML, /NaN|undefined/);
    assert.match(host.innerHTML, /data-call="Sell Now">Sell</);
    assert.match(host.innerHTML, /Online sale proceeds \(optional\)/);
    assert.doesNotMatch(host.innerHTML, /<details[^>]*\bopen\b/);
    if (points.at(-1)[1] === 15410) {
      assert.match(host.innerHTML, /Sell · \+54\.1% vs 30-day median/);
      assert.doesNotMatch(host.innerHTML, /These do not trigger Sell|informational and never trigger Sell|milestones remain informational/);
      assert.match(host.innerHTML, /15% floor \/ \+20% milestone/);
    }
    if (points.at(-1)[1] === 9700) {
      assert.match(host.innerHTML, /Recent high reference/); assert.match(host.innerHTML, /\$100\.00/);
      assert.match(host.innerHTML, /Latest \/ previous 7-day median/); assert.match(host.innerHTML, /\$97\.00 \/ \$100\.00/);
      assert.doesNotMatch(host.innerHTML, /Typical one-year range/);
    }
  }
});

test('price context uses at least 24 distinct prior calendar quotes and excludes the latest date and future', () => {
  const prior = Array.from({ length: 30 }, (_, i) => [today - 30 + i, 10000, null]);
  const points = [[today - 31, 999999, null], ...prior, [today, 20000, null], [today + 1, 999999, null]];
  const context = market.priceContext(points, today, 20000);
  assert.equal(context.median, 10000); assert.equal(context.gain, 1); assert.equal(context.priorQuotes, 30);
  assert.deepEqual(context, market.priceContext(points.slice(0, -1), today, 20000));
  assert.equal(market.priceContext(prior.slice(-24), today, 11500).median, 10000);
  const lacking = market.priceContext([...prior.slice(-23), prior.at(-1), [today, 10000]], today, 11500);
  assert.equal(lacking.priorQuotes, 23); assert.equal(lacking.median, null); assert.equal(lacking.gain, null);
  assert.equal(lacking.price15, null); assert.equal(lacking.nextPrice, null);
  assert.equal(market.priceContext(points, today, 0), null);
});

test('15% and 20% milestones use exact cent targets and stop inventing targets after 20%', () => {
  const points = Array.from({ length: 30 }, (_, i) => [today - 30 + i, 10000]);
  for (const [price, milestone, next] of [[11499, 0, 11500], [11500, 15, 12000], [11999, 15, 12000], [12000, 20, null]]) {
    const context = market.priceContext(points, today, price);
    assert.equal(context.milestone, milestone); assert.equal(context.nextPrice, next);
    assert.equal(context.price15, 11500); assert.equal(context.price20, 12000);
  }
  const fractional = points.map(point => [point[0], 10001]);
  const context = market.priceContext(fractional, today, 11501);
  assert.equal(context.price15, 11502); assert.equal(context.milestone, 0);
});

function gainSeries(price = 11500, rallyDays = 1, length = 96, baseline = 10000) {
  return Array.from({ length }, (_, i) => [today - length + 1 + i, i >= length - rallyDays ? price : baseline, null]);
}

test('historical-gain Sell uses the rounded-up 15% floor and 20% milestone, without a listing or upper high cap', () => {
  for (const [price, expected, milestone] of [[11499, false, 0], [11500, true, 15], [11999, true, 15], [12000, true, 20]]) {
    const verdict = market.analyze(gainSeries(price, 7), today, 'SR');
    assert.equal(verdict.sellPath === 'historical-gain', expected);
    assert.equal(verdict.historicalGain.triggered, expected); assert.equal(verdict.priceContext.milestone, milestone);
  }
  const spike = market.analyze(gainSeries(15410), today, 'SR');
  assert.equal(spike.sellPath, 'historical-gain'); assert.equal(spike.earlyExit.inWindow, false);
  assert.equal(spike.reason, 'Sell · +54.1% vs 30-day median');
  assert.ok(spike.market > spike.earlyExit.reference); assert.ok(spike.market > spike.earlyExit.longerHigh.reference);
  const halves = gainSeries(11501, 1, 96, 10000).map((p, i) => [p[0], i === 95 ? p[1] : i % 2 ? 10001 : 10000, p[2]]);
  const below = market.analyze(halves, today, 'SR');
  assert.equal(below.priceContext.median, 10000.5); assert.equal(below.historicalGain.price, 11501);
  assert.equal(below.sellPath, 'historical-gain');
  halves.at(-1)[1] = 11500; assert.equal(market.analyze(halves, today, 'SR').historicalGain.triggered, false);
  const full = market.analyze(gainSeries(12500, 7, 201), today, 'SR');
  assert.equal(full.sellPath, 'historical-gain'); assert.equal(full.evidence, 'full');
  assert.equal(full.low, null); assert.ok(full.buy && full.sell && full.year && full.recentRange);
  assert.equal(full.buy.listingMet, false); assert.equal(full.sell.listingMet, false);
});

test('historical-gain Sell requires 24 distinct prior quotes, fresh exact-date prices and printed-rarity eligibility', () => {
  const points = gainSeries();
  const at24 = points.filter(p => p[0] < today - 30 || p[0] > today - 25);
  assert.equal(market.analyze(at24, today, 'SR').priceContext.priorQuotes, 24);
  assert.equal(market.analyze(at24, today, 'SR').sellPath, 'historical-gain');
  const at23 = at24.filter(p => p[0] !== today - 24);
  at23.splice(at23.length - 1, 0, at23.at(-2));
  assert.equal(market.analyze(at23, today, 'SR').priceContext.priorQuotes, 23);
  assert.notEqual(market.analyze(at23, today, 'SR').call, 'Sell Now');
  assert.equal(market.analyze(points, today + 3, 'SR').sellPath, 'historical-gain');
  for (const day of [today + 4, today - 1]) assert.equal(market.analyze(points, day, 'SR').call, 'Insufficient data');
  for (const rarity of ['C', 'UC', '?', undefined]) assert.notEqual(market.analyze(points, today, rarity).call, 'Sell Now');
  for (const rarity of ['SR', 'SEC', 'SP', 'TR', 'L', 'PR', 'DON']) {
    assert.equal(market.analyze(gainSeries(23, 1, 96, 20), today, rarity).sellPath, 'historical-gain');
  }
  assert.notEqual(market.analyze(gainSeries(99, 1, 96, 80), today, 'R').call, 'Sell Now');
  assert.equal(market.analyze(gainSeries(100, 1, 96, 80), today, 'R').sellPath, 'historical-gain');
});

test('historical-gain Sell keeps both high caps inclusive and cannot sell a large loss above its median', () => {
  const points = gainSeries(11400, 4, 121, 9000).map(p => [p[0], p[0] >= today - 29 && p[0] <= today - 26 ? 12000 : p[1], p[2]]);
  const at30 = market.analyze(points, today, 'SR');
  assert.equal(at30.earlyExit.reference, 12000); assert.equal(at30.sellPath, 'historical-gain');
  const outside30 = points.map(p => [p[0], p[0] >= today - 3 ? 11399 : p[1], p[2]]);
  const fail30 = market.analyze(outside30, today, 'SR');
  assert.equal(fail30.historicalGain.priceMet, true); assert.equal(fail30.call, 'Hold'); assert.equal(fail30.sellBlockedByWindow, true);
  const long = gainSeries(11700, 4, 121, 10000).map(p => [p[0], p[0] >= today - 75 && p[0] <= today - 65 ? 13000 : p[1], p[2]]);
  const at90 = market.analyze(long, today, 'SR');
  assert.equal(at90.earlyExit.longerHigh.reference, 13000); assert.equal(at90.sellPath, 'historical-gain');
  const outside90 = long.map(p => [p[0], p[0] >= today - 3 ? 11699 : p[1], p[2]]);
  const fail90 = market.analyze(outside90, today, 'SR');
  assert.equal(fail90.historicalGain.priceMet, true); assert.equal(fail90.call, 'Hold'); assert.equal(fail90.sellBlockedByLongHigh, true);
  const loss = gainSeries(12000, 4, 121, 10000).map(p => [p[0], p[0] >= today - 80 && p[0] <= today - 60 ? 20000 : p[1], p[2]]);
  const blocked = market.analyze(loss, today, 'SR');
  assert.ok(blocked.priceContext.gain >= .15); assert.equal(blocked.earlyExit.longerHigh.drop, .4);
  assert.equal(blocked.call, 'Hold'); assert.match(blocked.reason, /40\.0% below the 90-day/);
});

test('historical-gain Sell needs 95 elapsed days and both actual-quote coverage guards', () => {
  assert.equal(market.analyze(gainSeries(12500, 7, 95), today, 'SR').call, 'Hold');
  assert.equal(market.analyze(gainSeries(12500, 7, 96), today, 'SR').sellPath, 'historical-gain');
  const points = gainSeries(12500, 7, 121);
  const at72 = points.filter(p => p[0] < today - 89 || p[0] > today - 72);
  const at71 = points.filter(p => p[0] < today - 89 || p[0] > today - 71);
  assert.equal(market.analyze(at72, today, 'SR').sellPath, 'historical-gain');
  const fail = market.analyze(at71, today, 'SR');
  assert.equal(fail.earlyExit.longerHigh.quotes90, 71); assert.equal(fail.call, 'Hold'); assert.equal(fail.sellMissingLongHistory, true);
  const missingMedian = points.filter(p => p[0] < today - 6 || p[0] > today - 3);
  assert.equal(market.recentExit(missingMedian, today, market.eligibility(12500, 'SR')).ready, false);
  assert.notEqual(market.analyze(missingMedian, today, 'SR').call, 'Sell Now');
});

test('a strong 25% rally sells with coverage; a rally under 15% remains Hold', () => {
  const rising = gainSeries(12500, 7);
  const result = market.analyze(rising, today, 'SR');
  assert.equal(result.call, 'Sell Now'); assert.equal(result.sellPath, 'historical-gain');
  assert.equal(result.priceContext.milestone, 20); assert.ok(result.earlyExit.weekMomentum > .02);
  assert.equal(result.priceContext.nextPrice, null); assert.equal(result.priceContext.gain, .25);
  assert.equal(market.analyze(gainSeries(11499, 7), today, 'SR').call, 'Hold');
  assert.equal(market.analyze(rising.slice(-36), today, 'SR').call, 'Hold');
  const mixed = Array.from({ length: 201 }, (_, i) => [today - 200 + i, i >= 194 ? 11820 : i >= 187 ? 12260 : 10000, null]);
  const decline = market.analyze(mixed, today, 'SR');
  assert.ok(decline.priceContext.gain > 0); assert.ok(decline.priceContext.recentHighChange < 0);
  assert.equal(decline.priceContext.recentHigh, decline.earlyExit.reference);
  assert.equal(market.analyze(mixed, today + 4, 'SR').priceContext, undefined);
});

function guardedSeries(price = 9000, high = 10000, recent = 9300, length = 121) {
  return Array.from({ length }, (_, i) => [today - length + 1 + i,
    i >= length - 4 ? price : i < length - 61 ? high : recent, null]);
}

test('90-day Sell guard includes exactly 10% and rejects 10.01% without disabling Buy', () => {
  const at = market.analyze(guardedSeries(), today, 'SR');
  assert.equal(market.summaryVersion, 9); assert.equal(market.strategy, 'gain-taking-sell-90d-v1');
  assert.equal(at.call, 'Sell Now'); assert.equal(at.earlyExit.longerHigh.reference, 10000);
  assert.equal(at.earlyExit.longerHigh.withinCap, true);
  const beyond = market.analyze(guardedSeries(8999), today, 'SR');
  assert.equal(beyond.call, 'Hold'); assert.equal(beyond.earlyExit.inWindow, true);
  assert.equal(beyond.earlyExit.longerHigh.withinCap, false); assert.equal(beyond.sellBlockedByLongHigh, true);
  assert.match(beyond.reason, /90-day high reference.*10% Sell limit/);
  assert.equal(market.analyze(buySeries(1000, true), today, 'SR').call, 'Buy Now');
});

test('90-day coverage requires 95 elapsed days and 72 actual quotes; missing history is not a pass', () => {
  const short = market.analyze(earlySeries(9700, 36), today, 'SR');
  assert.equal(short.earlyExit.ready, true); assert.equal(short.earlyExit.matched, true);
  assert.equal(short.call, 'Hold'); assert.equal(short.sellMissingLongHistory, true);
  assert.equal(short.sellEligible, false); assert.match(short.reason, /95 elapsed history days.*72 quotes/);
  assert.equal(market.analyze(earlySeries(9700, 95), today, 'SR').earlyExit.longerHigh.ready, false);
  assert.equal(market.analyze(earlySeries(9700, 96), today, 'SR').earlyExit.longerHigh.ready, true);
  const points = guardedSeries();
  const at = points.filter(p => p[0] < today - 89 || p[0] > today - 72);
  const below = points.filter(p => p[0] < today - 89 || p[0] > today - 71);
  const pass = market.analyze(at, today, 'SR'), fail = market.analyze(below, today, 'SR');
  assert.equal(pass.earlyExit.longerHigh.quotes90, 72); assert.equal(pass.call, 'Sell Now');
  assert.equal(fail.earlyExit.longerHigh.quotes90, 71); assert.equal(fail.call, 'Hold');
  assert.equal(fail.sellMissingLongHistory, true);
});

test('sustained older highs guard a renewed decline, while isolated spikes and expired references do not', () => {
  const points = guardedSeries(9700, 15000, 10000);
  const sustained = market.analyze(points, today, 'SR');
  assert.equal(sustained.earlyExit.reference, 10000); assert.equal(sustained.earlyExit.inWindow, true);
  assert.equal(sustained.earlyExit.longerHigh.reference, 15000); assert.equal(sustained.call, 'Hold');
  assert.equal(sustained.sellBlockedByLongHigh, true); assert.match(sustained.reason, /35\.3% below the 90-day/);
  const spike = points.map((p, i) => [p[0], i === 50 ? 15000 : i >= points.length - 4 ? 9700 : 10000, p[2]]);
  const isolated = market.analyze(spike, today, 'SR');
  assert.equal(isolated.earlyExit.longerHigh.reference, 10000); assert.equal(isolated.call, 'Sell Now');
  const expired = Array.from({ length: 181 }, (_, i) => [today - 180 + i, i < 50 ? 15000 : i >= 177 ? 9700 : 10000, null]);
  assert.equal(market.analyze(expired, today, 'SR').earlyExit.longerHigh.reference, 10000);
  assert.equal(market.analyze(expired, today, 'SR').call, 'Sell Now');
  const future = [...points, [today + 1, 50000, null]];
  assert.deepEqual(market.recentExit(future, today, market.eligibility(9700, 'SR')),
    market.recentExit(points, today, market.eligibility(9700, 'SR')));
});

test('original percentile Sell cannot bypass an old high or missing 90-day coverage', () => {
  const points = sellSeries(100).map((p, i) => [p[0], i >= 118 && i <= 133 ? 150 : p[1], p[2]]);
  const result = market.analyze(points, today, 'SR');
  assert.equal(result.earlyExit.withinCap, true); assert.equal(result.sell.priceMet && result.sell.trendMet && result.sell.listingMet, true);
  assert.equal(result.earlyExit.longerHigh.reference, 150); assert.equal(result.sell.eligible, false);
  assert.equal(result.call, 'Hold'); assert.equal(result.sellBlockedByLongHigh, true);
  const extraHistory = Array.from({ length: 60 }, (_, i) => [today - 260 + i, 50 + i % 20, 100]);
  const missing = [...extraHistory, ...sellSeries(100)].filter(p => p[0] < today - 89 || p[0] > today - 65);
  const sparse = market.analyze(missing, today, 'SR');
  assert.equal(sparse.evidence, 'full'); assert.equal(sparse.earlyExit.ready, true);
  assert.equal(sparse.earlyExit.longerHigh.ready, false); assert.equal(sparse.call, 'Hold');
  assert.equal(sparse.sellMissingLongHistory, true); assert.match(sparse.sellReason, /95 elapsed history days/);
});

test('blocked scanner cards show a single correct guard reason, not extra near-trade hints', () => {
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const code = source.slice(source.indexOf('  function scannerExplanation('), source.indexOf('  function renderScannerResults('));
  const context = vm.createContext({ esc: value => String(value), signalLabels: { 'Buy Now': 'Buy', 'Sell Now': 'Sell' },
    E: { money: value => '$' + value.toFixed(2) } });
  vm.runInContext(code + '\nthis.explain=scannerExplanation;', context);
  for (const points of [guardedSeries(8999), earlySeries(9700, 36)]) {
    const verdict = market.analyze(points, today, 'SR'), html = context.explain(verdict);
    assert.equal((html.match(/<span class="small muted">/g) || []).length, 1);
    assert.doesNotMatch(html, /scanner-condition|Sell can also qualify/);
    assert.match(html, /90-day|90 days/);
  }
});

function weeklySeries(current = 10200, prior = 10000, reference = 10400) {
  return Array.from({ length: 96 }, (_, i) => [today - 95 + i, i >= 89 ? current : i >= 82 ? prior : reference, null]);
}

test('near-high Sell allows falling, flat and exactly +2% weekly medians, but rejects +2.01%', () => {
  for (const [current, prior, reference, expected] of [[10200, 10000, 10400, 'Sell Now'],
    [10201, 10000, 10400, 'Hold'], [10000, 10000, 10000, 'Sell Now'], [9800, 10000, 10000, 'Sell Now']]) {
    const result = market.analyze(weeklySeries(current, prior, reference), today, 'SR');
    assert.equal(result.call, expected); assert.equal(result.earlyExit.trendMet, expected === 'Sell Now');
    if (expected === 'Sell Now') assert.doesNotMatch(result.reason, /weakening|turned down|predict.*decline/);
  }
  const flat = market.analyze(earlySeries(10000), today, 'SR');
  assert.equal(flat.earlyExit.threshold, 0); assert.equal(flat.earlyExit.maximumWeekMomentum, .02);
  assert.match(flat.reason, /at its 30-day high reference/);
  const late = market.analyze(weeklySeries(9180, 9000, 10400), today, 'SR');
  assert.equal(late.earlyExit.trendMet, true); assert.equal(late.call, 'Hold');
  assert.equal(late.sellBlockedByWindow, true); assert.match(late.reason, /outside the 5% exit window/);
});

test('near-high Sell intentionally takes priority over a valid Buy even at zero drawdown', () => {
  const points = Array.from({ length: 201 }, (_, i) => [today - 200 + i,
    i >= 174 ? 1000 : i >= 167 ? 800 : 1000 + i % 40, 900]);
  const result = market.analyze(points, today, 'SR');
  assert.equal(result.buy.eligible && result.buy.priceMet && result.buy.trendMet && result.buy.listingMet, true);
  assert.equal(result.call, 'Sell Now'); assert.equal(result.sellPath, 'recent-decline');
  assert.equal(result.earlyExit.drop, 0); assert.equal(result.earlyExit.weekMomentum, 0);
});

test('Issho observed December 3 prices and explicit December 2 screenshot append qualify at +1.626%', () => {
  // Actual Sep–Dec3 quotes, relative dates preserve the missing Dec2 archive quote.
  const prices = [4009,4037,4018,4030,4030,4030,4030,4030,4028,4033,4039,4039,4039,4028,4028,4028,4028,4010,4010,4010,4010,4025,4059,4059,4063,4063,4063,4063,4046,4008,4008,4008,4008,4008,4008,4008,4008,4008,3981,3998,3971,3924,3924,3963,3973,3991,3991,4005,4005,4021,4021,4021,4021,4021,4008,4008,4008,3997,3994,3994,3959,3953,3949,3949,3949,3949,3949,3949,3945,3971,3971,3971,3967,3967,3956,3956,3926,3883,3883,3883,3883,3883,3883,3883,3870,3888,3856,3856,3875,3875,3875,3882,3938,3938,3941,3941];
  const points = prices.map((price, i) => [today - 96 + i + (i === prices.length - 1 ? 1 : 0), price, 3750]);
  const screenshot = [...points.filter(p => p[0] <= today - 2), [today - 1, 3941, 3750]];
  for (const [series, day] of [[points, today], [screenshot, today - 1]]) {
    const result = market.analyze(series, day, 'SR');
    assert.equal(result.call, 'Sell Now'); assert.equal(result.earlyExit.reference, 3967);
    assert.equal(result.earlyExit.longerHigh.reference, 4063);
    assert.ok(Math.abs(result.earlyExit.weekMomentum - .01625806451612899) < 1e-12);
    assert.doesNotMatch(result.reason, /weakening|turned down/); assert.match(result.reason, /0\.7% below/);
  }
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'optcg-market-'));
  for (const file of ['market-analysis.js', 'market-dashboard.js', 'price-history.js', 'build-market-summary.cjs', 'track-market-signals.cjs']) fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
  const archive = path.join(dir, 'price-history'); fs.mkdirSync(archive);
  const cards = { '1': { rarity: 'R' }, '2': { rarity: 'SR' }, '3': { rarity: 'C' }, '5': { rarity: 'R' }, '6': { rarity: 'SR' }, '7': { rarity: 'SR' } };
  const series = { '1:Foil': sellSeries(100), '2:Foil': sellSeries(20), '3:Foil': sellSeries(50000), '4:Foil': sellSeries(100), '5:Foil': sellSeries(100).slice(-18), '6:Foil': buySeries(20), '7:Foil': earlySeries() };
  fs.writeFileSync(path.join(archive, 'status.json'), JSON.stringify({ sourceUpdatedAt: stamp }));
  fs.writeFileSync(path.join(archive, 'singles.json'), JSON.stringify({ sourceUpdatedAt: stamp, products: { 1: 'Character', 2: 'Character', 3: 'Character', 4: 'Character', 6: 'Character', 7: 'Character' } }));
  fs.writeFileSync(path.join(dir, 'card-metadata.json'), JSON.stringify({ version: 1, sourceUpdatedAt: stamp, cards }));
  for (let bucket = 0; bucket < 256; bucket++) fs.writeFileSync(path.join(archive, bucket + '.json'), JSON.stringify(bucket ? {} : Object.fromEntries(
    Object.entries(series).map(([key, points]) => [key, points.slice().reverse().flat()]))));
  const run = file => execFileSync(process.execPath, [path.join(dir, file)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return { dir, series, cards, run, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('precomputed summary equals live analysis with identical canonical rarity and price data', () => {
  const f = fixture();
  try {
    f.run('build-market-summary.cjs');
    const summary = JSON.parse(fs.readFileSync(path.join(f.dir, 'market-summary.json')));
    assert.equal(summary.version, market.summaryVersion); assert.equal(summary.strategy, market.strategy);
    for (const [key, points] of Object.entries(f.series)) {
      const live = market.analyze(points, today, f.cards[key.split(':')[0]]?.rarity);
      assert.deepEqual(summary.rows[key].analysis, live);
    }
    assert.equal(summary.rows['2:Foil'].analysis.call, 'Sell Now');
    assert.equal(summary.rows['3:Foil'].analysis.call, 'Hold');
    assert.equal(summary.rows['4:Foil'].analysis.sellEligible, false);
    assert.equal(summary.rows['5:Foil'].analysis.evidence, 'limited');
    assert.equal(summary.rows['5:Foil'].analysis.rarity, 'R');
    assert.equal(summary.rows['6:Foil'].analysis.call, 'Buy Now');
    assert.equal(summary.rows['7:Foil'].analysis.sellPath, 'recent-decline');
  } finally { f.clean(); }
});

test('new tracker flags follow rarity policy and old same-day snapshots stay byte-for-byte untouched', () => {
  const f = fixture();
  try {
    f.run('track-market-signals.cjs');
    const file = path.join(f.dir, 'signal-ledger', today + '.json');
    const snapshot = JSON.parse(fs.readFileSync(file));
    assert.equal(snapshot.strategy, market.strategy);
    assert.deepEqual(snapshot.calls.map(row => row.key).sort(), ['1:Foil', '2:Foil', '6:Foil', '7:Foil']);
    const report = JSON.parse(fs.readFileSync(path.join(f.dir, 'signal-performance.json')));
    assert.equal(report.version, 2); assert.equal(report.strategy, market.strategy); assert.equal(report.trackedDays, 1);
    for (const strategy of [undefined, 'rarity-sell-v1', 'rarity-trades-v1', 'direct-sell-v1', 'bounded-sell-v1', 'bounded-sell-90d-v1', 'near-high-sell-90d-v1']) {
      const old = JSON.stringify({ version: 1, strategy, day: today, calls: [{ key: '3:Foil', call: 'Sell Now' }], peers: {} });
      fs.writeFileSync(file, old); f.run('track-market-signals.cjs');
      assert.equal(fs.readFileSync(file, 'utf8'), old);
      const legacy = JSON.parse(fs.readFileSync(path.join(f.dir, 'signal-performance.json')));
      assert.equal(legacy.trackedDays, 0); assert.equal(legacy.legacyDays, 1);
      assert.ok(legacy.results.every(row => row.total === 0));
    }
  } finally { f.clean(); }
});

test('current forward UI excludes the old strategy and describes an empty new-strategy report honestly', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const code = source.slice(source.indexOf('  async function renderSignalTracking('), source.indexOf('  function marketContextMarkup('));
  for (const strategy of ['near-high-sell-90d-v1', market.strategy]) {
    const host = { textContent: '' }, context = vm.createContext({
      $: () => host, scannerCurrent: () => true, OQ_MARKET: market,
      fetch: async () => ({ ok: true, json: async () => ({ version: 2, strategy, trackedDays: 0, results: [] }) })
    });
    vm.runInContext(code + '\nthis.render=renderSignalTracking;', context);
    await context.render({});
    assert.match(host.textContent, strategy === market.strategy ? /historical-gain Sell strategy starts with the next daily snapshot/ : /current-rule forward report is unavailable/);
    assert.doesNotMatch(host.textContent, /Current near-high|Tracking since/);
  }
});

test('headless publication fails rather than silently treating stale metadata as current', () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.dir, 'card-metadata.json'), JSON.stringify({ version: 1, sourceUpdatedAt: 'old', cards: f.cards }));
    for (const file of ['build-market-summary.cjs', 'track-market-signals.cjs']) {
      assert.throws(() => f.run(file), /Current card rarity metadata/);
    }
  } finally { f.clean(); }
});

test('equivalent timestamp offsets refer to the same metadata snapshot', () => {
  const f = fixture();
  try {
    const offset = new Date(Date.parse(stamp) - 5 * 3600000).toISOString().replace('Z', '-05:00');
    fs.writeFileSync(path.join(f.dir, 'card-metadata.json'), JSON.stringify({ version: 1, sourceUpdatedAt: offset, cards: f.cards }));
    f.run('build-market-summary.cjs'); f.run('track-market-signals.cjs');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'signal-performance.json'))).trackedDays, 1);
  } finally { f.clean(); }
});
