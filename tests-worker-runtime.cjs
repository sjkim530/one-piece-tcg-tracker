/* Run the real deployed modules in workerd, with only the outbound transport replaced. */
const assert = require('node:assert/strict');
const { readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { Miniflare, Response } = require('miniflare');
const { parse } = require('smol-toml');

const workerDir = path.join(__dirname, 'worker');
const config = parse(readFileSync(path.join(workerDir, 'wrangler.toml'), 'utf8'));
assert.equal(typeof config.compatibility_date, 'string', 'Worker compatibility_date is required');
assert.equal(typeof config.main, 'string', 'Worker main is required');
const runtimeRelease = require('miniflare/package.json').dependencies.workerd.match(/^\d+\.(\d{4})(\d{2})(\d{2})\./);
assert.ok(runtimeRelease, 'Expected the pinned workerd release to include its supported date');
assert.ok(config.compatibility_date <= runtimeRelease.slice(1).join('-'),
  'Update the pinned Miniflare dependency: workerd must support the configured compatibility_date without falling back');
const ORIGIN = 'https://runtime.test';
const TEST_KEY = 'local-runtime-fixture-not-a-real-key';
const salePath = '/sales/668640?printing=Foil&condition=NM';

function runtime(t, handler, configured = true) {
  const requests = [];
  const mf = new Miniflare({
    host: '127.0.0.1',
    cf: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [{
      config: {
        name: 'worker-runtime-check',
        compatibilityDate: config.compatibility_date,
        compatibilityFlags: config.compatibility_flags || [],
        manifest: {
          mainModule: path.relative(workerDir, path.resolve(workerDir, config.main)).split(path.sep).join('/'),
          modulesRoot: workerDir,
          modules: Object.fromEntries(readdirSync(workerDir).filter(name => name.endsWith('.js')).map(name =>
            [name, { type: 'esm', contents: readFileSync(path.join(workerDir, name), 'utf8') }]))
        },
        env: configured ? { COMPSNIPER_API_KEY: { type: 'text', value: TEST_KEY } } : {}
      },
      dev: {
        rootPath: workerDir,
        // This replaces the network service, not global fetch/Request/Response.
        // Native workerd fetch-option validation therefore still runs first.
        outboundService: {
          type: 'fetcher',
          handler(request) {
            requests.push({ url: request.url, authorization: request.headers.get('Authorization') });
            return handler(request);
          }
        }
      }
    }]
  });
  t.after(() => mf.dispose());
  return { mf, requests, fetch: (pathname, init) => mf.dispatchFetch(ORIGIN + pathname, init) };
}

function fixture() {
  return {
    marketplace: 'tcgplayer', product: { productId: 668640 }, summary: { currency: 'USD' }, salesHistory: 'full',
    items: [{ condition: 'Near Mint', variant: 'Foil', language: 'English', price: 15.97, quantity: 1,
      soldAt: '2026-07-01T13:30:49.347+05:30' },
      { condition: 'Near Mint', variant: 'Foil', language: 'English', price: 16, quantity: 3,
        soldAt: '2026-06-30T08:00:00Z' }]
  };
}

test('workerd reads the deployed compatibility settings and normalizes a sale through native fetch', { timeout: 30000 }, async t => {
  const h = runtime(t, request => {
    const target = new URL(request.url);
    assert.equal(target.origin + target.pathname, 'https://api.compsniper.com/v1/tcgplayer/sold');
    assert.deepEqual(Object.fromEntries(target.searchParams), { productId: '668640', count: '100', condition: 'Near Mint',
      variant: 'Foil', language: 'English', history: 'none' });
    assert.equal(request.headers.get('Authorization'), 'Bearer ' + TEST_KEY);
    return Response.json(fixture());
  });
  const response = await h.fetch(salePath + '&recent=10', { headers: { Origin: 'https://app.test' } });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(data.status, 'ok', JSON.stringify(data));
  assert.equal(data.productId, '668640');
  assert.equal(data.printing, 'Foil');
  assert.equal(data.condition, 'NM');
  assert.equal(data.sale.priceCents, 1597);
  assert.equal(data.sale.soldAt, '2026-07-01T08:00:49.347Z');
  assert.equal(data.sale.url, 'https://www.tcgplayer.com/product/668640');
  assert.equal(data.recentSales.length, 2);
  assert.deepEqual(data.recentSales[0], data.sale);
  assert.equal(data.recentSales[1].priceCents, 1600);
  assert.equal(data.recentSales[1].quantity, 3);
  assert.equal((await (await h.fetch(salePath + '&recent=10')).json()).recentSales.length, 2);
  assert.equal(h.requests.length, 1, 'Exactly one fixture request; no live provider is contacted');
});

test('workerd handles an absent secret without making an upstream request', { timeout: 30000 }, async t => {
  const h = runtime(t, () => { throw Error('No upstream call is allowed'); }, false);
  for (const pathname of ['/sales/status', salePath]) {
    const response = await h.fetch(pathname);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'not_connected' });
  }
  assert.equal(h.requests.length, 0);
});

test('workerd refuses provider redirects without following Location or forwarding the key', { timeout: 30000 }, async t => {
  const h = runtime(t, request => {
    if (new URL(request.url).hostname === 'api.compsniper.com') {
      return new Response(null, { status: 302, headers: { Location: 'https://redirect.invalid/credential-trap' } });
    }
    // Unexpected destinations remain inside this fixture; they can never reach the network.
    return new Response('Unexpected redirect followed', { status: 500 });
  });
  const response = await h.fetch(salePath);
  assert.deepEqual(await response.json(), { status: 'unavailable', reason: 'upstream_http', upstreamStatus: 302 });
  assert.equal(h.requests.length, 1, 'Location must not be followed');
  assert.equal(new URL(h.requests[0].url).hostname, 'api.compsniper.com');
  assert.equal(h.requests[0].authorization, 'Bearer ' + TEST_KEY);
});

test('workerd preserves catalogue routing, real cache behavior, CORS and method guards', { timeout: 30000 }, async t => {
  const h = runtime(t, request => {
    assert.equal(request.url, 'https://tcgcsv.com/last-updated.txt');
    assert.equal(request.headers.get('Authorization'), null, 'Provider key must never reach catalogue upstream');
    return new Response('2026-07-01T20:00:00Z', { headers: { 'Content-Type': 'text/plain' } });
  }, false);
  const first = await h.fetch('/updated?first=1', { headers: { Origin: 'https://app.test' } });
  assert.equal(await first.text(), '2026-07-01T20:00:00Z');
  assert.equal(first.headers.get('X-Proxy-Cache'), 'MISS');
  assert.equal(first.headers.get('Access-Control-Allow-Origin'), '*');
  const cached = await h.fetch('/updated?second=2');
  assert.equal(cached.headers.get('X-Proxy-Cache'), 'HIT');
  assert.equal(await cached.text(), '2026-07-01T20:00:00Z');
  assert.equal(h.requests.length, 1);
  assert.equal((await h.fetch('/unknown')).status, 404);
  assert.equal((await h.fetch('/updated', { method: 'POST' })).status, 405);
  const options = await h.fetch('/sales/668640', { method: 'OPTIONS', headers: { Origin: 'https://app.test' } });
  assert.equal(options.status, 204);
  assert.equal(options.headers.get('Access-Control-Allow-Origin'), '*');
});
