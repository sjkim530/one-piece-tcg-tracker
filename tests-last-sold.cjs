/* Exact sale identity, provider boundary, cache and asynchronous UI. No network/key. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const L = require('./last-sold');
const read = file => fs.readFileSync(require.resolve('./' + file), 'utf8');
const moduleUrl = text => 'data:text/javascript;base64,' + Buffer.from(text).toString('base64');
const salesUrl = moduleUrl(read('worker/last-sold.js'));
const workerSales = import(salesUrl);
const now = Date.parse('2026-12-12T15:00:00Z');
const id = L.identity('668640', 'Foil', 'NM');
const item = extra => ({ condition: 'Near Mint', variant: 'Foil', language: 'English', quantity: 1,
  price: 15.97, shipping: 25, soldAt: '2026-12-12T12:00:00Z', ...extra });
const provider = (items = [item()], extra = {}) => ({ marketplace: 'tcgplayer', product: { productId: 668640, url: 'https://evil.example' },
  items, salesHistory: 'limited', totalSales: 900, totalItems: 900, summary: { currency: 'USD', average: 999 }, ...extra });
const record = extra => ({ schema: 1, status: 'ok', ...id, language: 'English', currency: 'USD', source: 'tcgplayer', provider: 'compsniper',
  scope: 'recent_records', checkedAt: new Date(now).toISOString(), sale: { priceCents: 1597, quantity: 1,
    soldAt: '2026-12-12T12:00:00.000Z', url: L.productUrl(id.productId) }, ...extra });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
function memory() { const disk = new Map(); return { getItem: key => disk.get(key), setItem: (key, value) => disk.set(key, value), disk }; }
function cacheHarness() {
  const rows = new Map(), writes = [];
  return { rows, writes, ctx: { waitUntil: promise => writes.push(promise) },
    cache: { match: async key => rows.get(key.url)?.clone(), put: async (key, response) => rows.set(key.url, response) } };
}
const url = (product = '668640', printing = 'Foil', condition = 'NM') => new URL(`https://worker.example/sales/${product}?printing=${printing}&condition=${condition}`);

test('provider picks latest valid exact raw English sale, ignores summaries/shipping/order quantity, and fixes URLs', async () => {
  const { normalizeSales } = await workerSales;
  const data = provider([item({ price: 8, soldAt: '2026-12-10T12:00:00Z' }), item({ variant: 'Normal', price: 999 }),
    item({ condition: 'Lightly Played', price: 999 }), item({ language: 'Japanese', price: 999 }), item({ quantity: 3 }),
    item({ soldAt: '2026-12-13T12:00:00Z', price: 800 })]);
  const actual = normalizeSales(data, id, now);
  assert.equal(actual.sale.priceCents, 1597); assert.equal(actual.sale.quantity, 3);
  assert.equal(actual.sale.soldAt, '2026-12-12T12:00:00.000Z');
  assert.equal(actual.sale.url, 'https://www.tcgplayer.com/product/668640');
  assert.equal(actual.checkedAt, '2026-12-12T15:00:00.000Z'); assert.equal(actual.scope, 'recent_records');
  assert.ok(L.validate(actual, id, now));
  assert.deepEqual(Object.keys(actual.sale).sort(), ['priceCents', 'quantity', 'soldAt', 'url']);
});

test('provider fails closed on wrong product/currency/metadata and invalid cents, dates or quantity', async () => {
  const { normalizeSales } = await workerSales;
  for (const extra of [{ marketplace: 'ebay' }, { product: { productId: 668641 } }, { summary: {} }, { summary: { currency: 'EUR' } },
    { salesHistory: 'unknown' }, { items: null }, { items: Array.from({ length: 101 }, () => item()) }])
    assert.equal(normalizeSales(provider(undefined, extra), id, now), null, JSON.stringify(extra));
  for (const extra of [{ price: 0 }, { price: -1 }, { price: NaN }, { price: Infinity }, { price: 1.001 }, { price: '1e2' },
    { price: '1.999' }, { price: 0.0000000001 }, { price: Number.MAX_SAFE_INTEGER }, { currency: 'CAD' }, { quantity: 0 }, { quantity: 1.5 },
    { soldAt: '2026-02-30T12:00:00Z' }, { soldAt: '2026-12-13T00:00:00Z' }, { soldAt: 'yesterday' }, { language: undefined },
    { variant: undefined }, { condition: undefined }]) assert.equal(normalizeSales(provider([item(extra)]), id, now), null, JSON.stringify(extra));
  assert.equal(normalizeSales(provider([item({ price: 0.29 })]), id, now).sale.priceCents, 29);
  assert.equal(normalizeSales(provider([item({ price: '15.97' })]), id, now).sale.priceCents, 1597);
});

test('observed provider numeric-offset timestamp normalizes to the existing UTC client contract', async () => {
  const { normalizeSales } = await workerSales;
  const checked = Date.parse('2026-12-12T22:00:00.000Z');
  const observed = provider([{
    title: 'Crocodile - OP14-120', condition: 'Near Mint', variant: 'Foil', language: 'English', quantity: 1,
    price: 15.97, shipping: 0.99, totalPrice: 16.96, soldAt: '2026-12-12T21:59:49.347+00:00',
    listingType: 'ListingWithoutPhotos', hasPhotos: false
  }], { salesHistory: 'full', totalItems: 100 });
  const result = normalizeSales(observed, id, checked);
  assert.equal(result.sale.soldAt, '2026-12-12T21:59:49.347Z');
  assert.equal(result.sale.priceCents, 1597);
  assert.equal(result.sale.quantity, 1);
  assert.equal(result.checkedAt, '2026-12-12T22:00:00.000Z');
  assert.ok(L.validate(result, id, checked));
  assert.doesNotMatch(JSON.stringify(result.sale), /shipping|totalPrice|listingType|hasPhotos/);
});

test('numeric offsets preserve milliseconds and normalize day, month, leap-day and year crossings', async () => {
  const { normalizeSales } = await workerSales;
  for (const [soldAt, expected] of [
    ['2026-12-12T12:00:00+00:00', '2026-12-12T12:00:00.000Z'],
    ['2026-12-12T12:00:00-00:00', '2026-12-12T12:00:00.000Z'],
    ['2026-12-12T16:30:00.1+05:30', '2026-12-12T11:00:00.100Z'],
    ['2026-12-12T05:15:00.12-05:45', '2026-12-12T11:00:00.120Z'],
    ['2026-12-12T01:00:00+02:00', '2026-12-11T23:00:00.000Z'],
    ['2026-12-11T23:45:00-01:30', '2026-12-12T01:15:00.000Z'],
    ['2026-03-01T00:30:00+01:00', '2026-02-28T23:30:00.000Z'],
    ['2024-03-01T00:30:00+01:00', '2024-02-29T23:30:00.000Z'],
    ['2024-02-29T23:30:00-01:00', '2024-03-01T00:30:00.000Z'],
    ['2026-01-01T00:15:00.347+01:00', '2025-12-31T23:15:00.347Z'],
    ['2025-12-31T23:45:00-01:00', '2026-01-01T00:45:00.000Z'],
    ['2026-12-12T00:00:00+23:59', '2026-12-11T00:01:00.000Z'],
    ['2026-12-10T00:00:00-23:59', '2026-12-10T23:59:00.000Z']
  ]) {
    const result = normalizeSales(provider([item({ soldAt })]), id, now);
    assert.equal(result?.sale.soldAt, expected, soldAt);
    assert.ok(L.validate(result, id, now), soldAt);
  }
});

test('offset timestamps reject impossible calendars, times, offsets and malformed timezone syntax', async () => {
  const { normalizeSales } = await workerSales;
  for (const soldAt of [
    '2026-02-29T12:00:00+00:00', '2026-02-30T12:00:00+05:30', '2026-04-31T12:00:00-05:00',
    '2026-00-12T12:00:00+00:00', '2026-13-12T12:00:00+00:00', '2026-12-00T12:00:00+00:00',
    '2026-12-12T24:00:00+00:00', '2026-12-12T23:60:00+00:00', '2026-12-12T23:59:60+00:00',
    '2026-12-12T12:00:00+24:00', '2026-12-12T12:00:00-24:00', '2026-12-12T12:00:00+00:60',
    '2026-12-12T12:00:00+5:30', '2026-12-12T12:00:00+05:3', '2026-12-12T12:00:00+0530',
    '2026-12-12T12:00:00+05', '2026-12-12T12:00:00', '2026-12-12T12:00:00Z+00:00',
    '2026-12-12T12:00:00+00:00Z', '2026-12-12T12:00:00.1234+00:00', '2026-12-12T12:00:00+00:00 '
  ]) assert.equal(normalizeSales(provider([item({ soldAt })]), id, now), null, soldAt);
});

test('future checks and latest-sale ordering compare UTC instants after offset normalization', async () => {
  const { normalizeSales } = await workerSales;
  assert.equal(normalizeSales(provider([item({ soldAt: '2026-12-12T10:00:00.001-05:00' })]), id, now), null);
  assert.equal(normalizeSales(provider([item({ soldAt: '2026-12-11T23:59:59-23:59' })]), id, now), null);
  const exactNow = normalizeSales(provider([item({ soldAt: '2026-12-12T20:30:00+05:30' })]), id, now);
  assert.equal(exactNow.sale.soldAt, new Date(now).toISOString());
  const result = normalizeSales(provider([
    item({ price: 10, soldAt: '2026-12-12T14:30:00+04:00' }),
    item({ price: 20, soldAt: '2026-12-12T08:30:00-05:00' }),
    item({ price: 30, soldAt: '2026-12-12T10:00:00.001-05:00' })
  ]), id, now);
  assert.equal(result.sale.priceCents, 2000);
  assert.equal(result.sale.soldAt, '2026-12-12T13:30:00.000Z');
});

test('no sale is a checked exact context, and never Market Price or zero', async () => {
  const { normalizeSales } = await workerSales;
  for (const items of [[], [item({ variant: 'Normal' })], [item({ language: 'Japanese' })]]) {
    const result = normalizeSales(provider(items), id, now);
    assert.equal(result.status, 'no_sale'); assert.equal(result.sale, undefined); assert.ok(L.validate(result, id, now));
  }
});

test('sales allowlist accepts only exact product, finish, condition and unique known parameters', async () => {
  const { salesIdentity } = await workerSales;
  assert.deepEqual(salesIdentity(url()), id);
  for (const condition of Object.keys(L.CONDITIONS)) assert.equal(salesIdentity(url('1', 'Normal', condition)).condition, condition);
  for (const value of ['0', '-1', 'abc', '1/extra', '99999999999', 'https://evil.example']) assert.equal(salesIdentity(url(value)), null);
  for (const value of ['Reverse Holo', '', 'foil']) assert.equal(salesIdentity(url('1', value)), null);
  for (const suffix of ['&url=https://evil.example', '&condition=LP', '&printing=Normal', '&language=Japanese', '&key=secret']) {
    const value = url(); value.search += suffix; assert.equal(salesIdentity(value), null);
  }
});

test('missing key and capability status never call provider or cache, and errors expose no credential', async () => {
  const { handleSales } = await workerSales;
  const fail = () => { throw Error('Must not call'); };
  const cache = { match: fail, put: fail }, ctx = { waitUntil: fail };
  assert.deepEqual(await (await handleSales(url(), {}, ctx, cache, fail)).json(), { status: 'not_connected' });
  for (const [env, status] of [[{}, 'not_connected'], [{ COMPSNIPER_API_KEY: 'test-secret' }, 'configured']]) {
    const response = await handleSales(new URL('https://worker.example/sales/status'), env, ctx, cache, fail);
    assert.deepEqual(await response.json(), { status }); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
});

test('Worker makes one fixed-host call, normalizes public output and caches exact scopes for 24h', async () => {
  const { handleSales } = await workerSales, h = cacheHarness(); let calls = 0, request;
  const fetcher = async (target, options) => { calls++; request = { target: new URL(target), options }; return json(provider()); };
  const env = { COMPSNIPER_API_KEY: 'test-secret' };
  const [a, b] = await Promise.all([handleSales(url(), env, h.ctx, h.cache, fetcher), handleSales(url(), env, h.ctx, h.cache, fetcher)]);
  const result = await a.json(); assert.deepEqual(await b.json(), result); assert.equal(calls, 1);
  await Promise.all(h.writes);
  assert.equal((await handleSales(url(), env, h.ctx, h.cache, fetcher)).headers.get('Cache-Control'), 'public, max-age=86400');
  assert.equal(calls, 1); assert.equal(request.target.origin, 'https://api.compsniper.com');
  assert.equal(request.target.pathname, '/v1/tcgplayer/sold');
  assert.deepEqual(Object.fromEntries(request.target.searchParams), { productId: '668640', count: '100', condition: 'Near Mint', variant: 'Foil', language: 'English', history: 'none' });
  assert.equal(request.options.headers.Authorization, 'Bearer test-secret'); assert.equal(request.options.redirect, 'manual');
  assert.doesNotMatch(JSON.stringify(result), /test-secret|totalSales|summary|evil/);
  await handleSales(url('668640', 'Normal'), env, h.ctx, h.cache, fetcher); assert.equal(calls, 2);
  await handleSales(url('668640', 'Foil', 'LP'), env, h.ctx, h.cache, fetcher); assert.equal(calls, 3);
});

test('manual redirects work on the older Worker runtime and never follow Location or forward credentials', async () => {
  const { handleSales } = await workerSales;
  for (const upstreamStatus of [301, 302, 303, 307, 308]) {
    const h = cacheHarness(), requests = [];
    const fetcher = async (target, options) => {
      if (options.redirect === 'error') throw TypeError('Unsupported redirect mode on the older runtime');
      requests.push({ target, options });
      return new Response('private response test-secret', { status: upstreamStatus,
        headers: { Location: 'https://untrusted.example/collect?key=test-secret' } });
    };
    const response = await handleSales(url(), { COMPSNIPER_API_KEY: 'test-secret' }, h.ctx, h.cache, fetcher);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'unavailable', reason: 'upstream_http', upstreamStatus });
    assert.equal(requests.length, 1);
    assert.equal(new URL(requests[0].target).origin, 'https://api.compsniper.com');
    assert.equal(requests[0].options.redirect, 'manual');
    assert.equal(requests[0].options.headers.Authorization, 'Bearer test-secret');
    assert.equal(response.headers.get('Location'), null);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(h.rows.size, 0); assert.equal(h.writes.length, 0);
  }
});

test('provider throttles/auth failures/404/offline/malformed/oversize are explicit and never cached', async () => {
  const { handleSales } = await workerSales;
  const privateText = 'test-secret https://private.example/provider raw-body private-header';
  for (const [response, expected, reason, upstreamStatus] of [
    [() => new Response(privateText, { status: 429, headers: { 'X-Private': privateText } }), 'rate_limited', 'upstream_http', 429],
    [() => new Response(privateText, { status: 401 }), 'not_connected', 'upstream_http', 401],
    [() => new Response(privateText, { status: 403 }), 'not_connected', 'upstream_http', 403],
    [() => new Response(privateText, { status: 404 }), 'no_product', 'upstream_http', 404],
    [() => new Response(privateText, { status: 500 }), 'unavailable', 'upstream_http', 500],
    [() => json({ private: privateText }), 'unavailable', 'invalid_response'],
    [() => new Response(privateText), 'unavailable', 'invalid_response'],
    [() => new Response('x'.repeat(262145)), 'unavailable', 'invalid_response'],
    [() => new Response(privateText, { headers: { 'Content-Length': '262145' } }), 'unavailable', 'invalid_response'],
    [() => new Response(new ReadableStream({ start(controller) { controller.error(Error(privateText)); } })), 'unavailable', 'invalid_response'],
    [() => { throw Error(privateText); }, 'unavailable', 'request_failed']
  ]) {
    const h = cacheHarness(); let calls = 0;
    const fetcher = async () => { calls++; return response(); };
    const result = await handleSales(url(), { COMPSNIPER_API_KEY: 'test-secret' }, h.ctx, h.cache, fetcher);
    const text = await result.text();
    assert.deepEqual(JSON.parse(text), { status: expected, reason, ...(upstreamStatus == null ? {} : { upstreamStatus }) });
    assert.doesNotMatch(text, /test-secret|private|raw-body|Error|https?:|stack|headers/);
    assert.equal(result.status, upstreamStatus === 429 ? 429 : reason === 'upstream_http' ? 200 : 502);
    assert.equal(result.headers.get('X-Private'), null);
    assert.equal(result.headers.get('Cache-Control'), 'no-store'); assert.equal(h.rows.size, 0);
    await handleSales(url(), { COMPSNIPER_API_KEY: 'test-secret' }, h.ctx, h.cache, fetcher); assert.equal(calls, 2);
  }
});

test('client validates every identity and source timestamp before displaying or persisting data', () => {
  for (const extra of [{ productId: '123' }, { printing: 'Normal' }, { condition: 'LP' }, { language: 'Japanese' }, { currency: null },
    { source: 'ebay' }, { provider: 'other' }, { scope: 'global' }, { schema: 2 }, { checkedAt: '2026-12-13T00:00:00Z' },
    { checkedAt: '2026-02-30T00:00:00Z' }, { sale: { ...record().sale, url: 'https://evil.example' } },
    { sale: { ...record().sale, soldAt: '2026-12-12T16:00:00Z' } }, { sale: { ...record().sale, priceCents: 0 } },
    { sale: { ...record().sale, quantity: 0 } }]) assert.equal(L.validate(record(extra), id, now), null, JSON.stringify(extra));
  assert.equal(L.identity('1', null), null); assert.equal(L.identity('1', ''), null); assert.equal(L.identity('0', 'Foil'), null);
});

test('device cache deduplicates concurrent requests and keeps finish/condition/Worker source separate', async () => {
  const storage = memory(); let calls = 0, resolve, base = 'https://one.example', clock = now;
  const client = L.create({ base: () => base, storage, now: () => clock, fetcher: async target => {
    calls++; if (calls === 1) await new Promise(done => { resolve = done; });
    const u = new URL(target); return json(record({ printing: u.searchParams.get('printing'), condition: u.searchParams.get('condition') }));
  } });
  const a = client.lookup(id), b = client.lookup(id); assert.equal(a, b); resolve();
  assert.equal((await a).sale.priceCents, 1597); await b; assert.equal(calls, 1);
  await client.lookup(id); clock += L.TTL - 1; await client.lookup(id); assert.equal(calls, 1);
  clock++; await client.lookup(id); assert.equal(calls, 2);
  await client.lookup(L.identity('668640', 'Normal')); await client.lookup(L.identity('668640', 'Foil', 'LP')); assert.equal(calls, 4);
  base = 'https://two.example'; assert.equal(client.peek(id).status, 'not_checked'); await client.lookup(id); assert.equal(calls, 5);
  const restored = L.create({ base: () => base, storage, now: () => clock, fetcher: () => { throw Error('No network'); } });
  assert.equal(restored.peek(id).sale.priceCents, 1597);
});

test('stale cached reference survives failures with separate stale-check status and an old sale remains fresh-checked', async () => {
  for (const [status, http] of [['not_connected', 200], ['unavailable', 500], ['rate_limited', 429], ['unsupported_worker', 404]]) {
    const storage = memory(); let clock = now, calls = 0;
    const client = L.create({ base: () => 'https://worker.example', storage, now: () => clock,
      fetcher: async () => ++calls === 1 ? json(record()) : json({ status }, http) });
    assert.equal((await client.lookup(id)).stale, false); clock += L.TTL;
    const result = await client.lookup(id); assert.equal(result.sale.priceCents, 1597); assert.equal(result.stale, true);
    assert.equal(result.checkedAt, record().checkedAt); assert.equal(result.refreshStatus, status);
    await client.lookup(id); assert.equal(calls, 2, 'five-minute failure cooldown');
  }
  const client = L.create({ base: () => 'https://worker.example', now: () => now, storage: memory(),
    fetcher: async () => json(record({ sale: { ...record().sale, soldAt: '2026-10-01T12:00:00.000Z' } })) });
  assert.equal((await client.lookup(id)).stale, false, 'sale age does not imply stale check');
});

test('no sale caches, wrong-context responses never cache, and list peeks cost no provider requests', async () => {
  let calls = 0;
  const client = L.create({ base: () => 'https://worker.example', now: () => now, storage: memory(),
    fetcher: async () => { calls++; return json(record({ status: 'no_sale', sale: undefined })); } });
  for (let n = 0; n < 1000; n++) assert.equal(client.peek(id).status, 'not_checked'); assert.equal(calls, 0);
  assert.equal((await client.lookup(id)).status, 'no_sale'); await client.lookup(id); assert.equal(calls, 1);
  const bad = L.create({ base: () => 'https://worker.example', now: () => now, storage: memory(), fetcher: async () => json(record({ condition: 'LP' })) });
  assert.equal((await bad.lookup(id)).status, 'unavailable'); assert.equal(bad.peek(id).status, 'not_checked');
});

test('blocked storage displays confirmed session data with save warning; corrupted cache cannot invent evidence', async () => {
  const blocked = { getItem() { throw Error('blocked'); }, setItem() { throw Error('full'); } };
  const client = L.create({ base: () => 'https://worker.example', now: () => now, storage: blocked, fetcher: async () => json(record()) });
  const result = await client.lookup(id); assert.equal(result.sale.priceCents, 1597); assert.equal(result.persisted, false);
  assert.equal(client.peek(id).persisted, false);
  const storage = memory(); storage.setItem(L.STORAGE_KEY, JSON.stringify({ schema: 1, records: [{ source: 'https://worker.example', record: record({ printing: 'Other' }) }] }));
  assert.equal(L.create({ base: () => 'https://worker.example', now: () => now, storage }).peek(id).status, 'not_checked');
  storage.setItem(L.STORAGE_KEY, '{ broken'); assert.equal(L.create({ base: () => 'https://worker.example', storage }).peek(id).status, 'not_checked');
});

test('persisted cache is bounded independently of catalog, history and collection backup keys', async () => {
  const storage = memory();
  const client = L.create({ base: () => 'https://worker.example', storage, now: () => now, fetcher: async target => {
    const productId = new URL(target).pathname.split('/').at(-1);
    return json(record({ productId, sale: { ...record().sale, url: L.productUrl(productId) } }));
  } });
  for (let n = 1; n <= L.MAX_RECORDS + 5; n++) await client.lookup(L.identity(String(n), 'Foil'));
  assert.equal(JSON.parse(storage.getItem(L.STORAGE_KEY)).records.length, L.MAX_RECORDS);
  assert.equal(client.peek(L.identity(String(L.MAX_RECORDS + 5), 'Foil')).sale.priceCents, 1597);
  assert.equal(client.peek(L.identity('1', 'Foil')).status, 'not_checked');
  assert.deepEqual([...storage.disk.keys()], [L.STORAGE_KEY]);
});

test('capability checks are cheap cached configuration checks and configuration pending suppresses costly lookups', async () => {
  let calls = 0;
  const client = L.create({ base: () => 'https://worker.example', storage: memory(), now: () => now,
    fetcher: async target => { calls++; assert.ok(target.endsWith('/sales/status')); return json({ status: 'not_connected' }); } });
  assert.equal((await client.status()).status, 'not_connected'); await client.status();
  assert.equal((await client.lookup(id)).status, 'not_connected'); assert.equal(calls, 1);
  const local = L.create({ base: () => './mockapi', fetcher: () => { throw Error('Must not request'); } });
  assert.equal((await local.lookup(id)).status, 'not_connected');
});

function uiHarness() {
  const app = read('app.js'), nodes = new Map(), pending = [];
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector, { textContent: '', dataset: {} }); return nodes.get(selector); };
  const context = vm.createContext({ $, $$: () => [], OQ_LAST_SOLD: L, Date, Promise, console,
    catalogSaleRequest: 0, catalogCardKey: '668640', catalogPrinting: 'Foil', catalogSaleCondition: 'NM',
    E: { money: n => '$' + n.toFixed(2) }, esc: value => String(value ?? ''),
    lastSold: { peek: () => ({ status: 'not_checked' }), lookup: scope => new Promise(resolve => pending.push({ scope, resolve })) } });
  vm.runInContext(app.slice(app.indexOf('  function saleDate('), app.indexOf('  function renderGameplay(')), context);
  const render = productId => vm.runInContext(`renderCatalogLastSold({id:'${productId || context.catalogCardKey}'})`, context);
  return { $, context, pending, render };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('late card/finish/condition responses and closed dialogs cannot replace current last-sold display', async () => {
  const h = uiHarness(); h.render(); h.context.catalogPrinting = 'Normal'; h.render();
  h.pending[0].resolve(record()); await settle(); assert.equal(h.$('#catalog-detail-last-sold').textContent, 'Checking…');
  h.context.catalogSaleCondition = 'LP'; h.render(); h.pending[1].resolve(record()); await settle();
  assert.equal(h.$('#catalog-detail-last-sold').textContent, 'Checking…');
  h.context.catalogCardKey = '2'; h.render(); h.pending[2].resolve(record()); await settle();
  assert.equal(h.$('#catalog-detail-last-sold').textContent, 'Checking…');
  h.pending[3].resolve(record({ productId: '2', printing: 'Normal', condition: 'LP', sale: { ...record().sale, priceCents: 2034 } })); await settle();
  assert.equal(h.$('#catalog-detail-last-sold').textContent, '$20.34');
  assert.match(h.$('#catalog-last-sold-status').textContent, /Lightly Played · Normal · English/);
  h.render(); h.context.catalogSaleRequest++; h.pending[4].resolve({ status: 'not_connected' }); await settle();
  assert.equal(h.$('#catalog-detail-last-sold').textContent, 'Checking…');
});

test('UI distinctly explains missing connection, stale cached data, old sale age, no sale and storage failure; slabs never reuse raw price', async () => {
  for (const [result, pattern] of [[{ status: 'not_connected' }, /Configure the server-side feed/],
    [record({ stale: true, refreshStatus: 'rate_limited', persisted: false }), /Stale check.*limit reached.*could not be saved/],
    [record({ sale: { ...record().sale, soldAt: '2026-01-01T12:00:00.000Z' } }), /Sale over 30 days old/],
    [record({ status: 'no_sale', sale: undefined }), /No exact match in the provider’s recent records/]]) {
    const h = uiHarness(); h.render(); h.pending[0].resolve(result); await settle();
    assert.match(h.$('#catalog-last-sold-status').textContent, pattern);
    assert.equal(h.$('#catalog-detail-last-sold').textContent.includes('$0'), false);
  }
  const h = uiHarness();
  h.context.lastSold.peek = () => { throw Error('Graded references must not read raw cache'); };
  assert.match(vm.runInContext("lastSoldReference({id:'668640'},'Foil','NM',true)", h.context), /Graded feed unavailable/);
});

test('Worker catalogue routes, query-ignoring cache, methods and sales CORS remain compatible', async () => {
  const { default: worker } = await import(moduleUrl(read('worker/worker.js').replace("'./last-sold.js'", JSON.stringify(salesUrl))));
  const h = cacheHarness(), oldCaches = global.caches, oldFetch = global.fetch; let calls = 0;
  global.caches = { default: h.cache };
  global.fetch = async target => { calls++; assert.equal(target, 'https://tcgcsv.com/last-updated.txt'); return new Response('date'); };
  try {
    const response = await worker.fetch(new Request('https://worker.example/updated?random=1'), {}, h.ctx);
    assert.equal(await response.text(), 'date'); await Promise.all(h.writes);
    const cached = await worker.fetch(new Request('https://worker.example/updated?random=2'), {}, h.ctx);
    assert.equal(cached.headers.get('X-Proxy-Cache'), 'HIT'); assert.equal(calls, 1);
    assert.equal((await worker.fetch(new Request('https://worker.example/updated', { method: 'POST' }), {}, h.ctx)).status, 405);
    assert.equal((await worker.fetch(new Request('https://worker.example/sales/668640', { method: 'OPTIONS' }), {}, h.ctx)).status, 204);
    const sales = await worker.fetch(new Request(url()), {}, h.ctx);
    assert.equal(sales.headers.get('Access-Control-Allow-Origin'), '*'); assert.equal((await sales.json()).status, 'not_connected');
  } finally { global.caches = oldCaches; global.fetch = oldFetch; }
});
