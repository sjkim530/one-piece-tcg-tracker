/* CompSniper is optional. Only this module uses its server-side secret. */
const CONDITIONS = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played', DMG: 'Damaged' };
const TTL = 86400, MAX_BYTES = 262144;
const pending = new Map();
const json = (data, status = 200, ttl = 0) => new Response(JSON.stringify(data), { status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': ttl ? `public, max-age=${ttl}` : 'no-store' } });

export function salesIdentity(url) {
  const match = url.pathname.match(/^\/sales\/([1-9]\d{0,9})$/);
  const printing = url.searchParams.get('printing'), condition = url.searchParams.get('condition');
  if (!match || !['Normal', 'Foil'].includes(printing) || !Object.hasOwn(CONDITIONS, condition) ||
      [...url.searchParams.keys()].some(key => !['printing', 'condition', 'recent'].includes(key)) ||
      url.searchParams.getAll('printing').length !== 1 || url.searchParams.getAll('condition').length !== 1 ||
      url.searchParams.has('recent') && (url.searchParams.getAll('recent').length !== 1 || url.searchParams.get('recent') !== '10')) return null;
  return { productId: match[1], printing, condition };
}
function cents(value) {
  if (typeof value === 'string') {
    if (!/^\d+(?:\.\d{1,2})?$/.test(value)) return null;
    value = Number(value);
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  const result = Math.round(value * 100);
  return Number.isSafeInteger(result) && result > 0 && Math.abs(value * 100 - result) < 0.0000001 ? result : null;
}
function date(value) {
  if (typeof value !== 'string') return NaN;
  const match = value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)(Z|([+-])(\d{2}):(\d{2}))$/);
  if (!match || Number(match[4] || 0) > 23 || Number(match[5] || 0) > 59) return NaN;
  // Validate the stated calendar/time before applying an offset. Date.parse
  // alone can silently roll an impossible day or 24:00 into the next date.
  const local = Date.parse(match[1] + 'Z');
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== match[1].slice(0, 19)) return NaN;
  const minutes = Number(match[4] || 0) * 60 + Number(match[5] || 0);
  return local - (match[3] === '-' ? -minutes : minutes) * 60000;
}
export function normalizeSales(data, id, now = Date.now()) {
  if (!data || data.marketplace !== 'tcgplayer' || String(data.product?.productId) !== id.productId ||
      data.summary?.currency !== 'USD' || !['full', 'limited'].includes(data.salesHistory) ||
      !Array.isArray(data.items) || data.items.length > 100) return null;
  let matched = 0;
  const sales = [], seen = new Set();
  for (const [order, item] of data.items.entries()) {
    if (!item || typeof item.condition !== 'string' || typeof item.variant !== 'string' || typeof item.language !== 'string') return null;
    if (item?.condition !== CONDITIONS[id.condition] || item.variant !== id.printing || item.language !== 'English') continue;
    matched++;
    const priceCents = cents(item.price), sold = date(item.soldAt);
    if (priceCents == null || !Number.isSafeInteger(item.quantity) || item.quantity < 1 ||
        item.currency != null && item.currency !== 'USD' || !Number.isFinite(sold) || sold <= 0 || sold > now) continue;
    const saleId = typeof item.saleId === 'string' && item.saleId ? item.saleId : null;
    sales.push({ time: sold, priceCents, quantity: item.quantity, order, saleId });
  }
  // Malformed exact-match records are unavailable, rather than evidence of no sales.
  if (matched && !sales.length) return null;
  sales.sort((a, b) => b.time - a.time || a.order - b.order);
  const recentSales = sales.filter(sale => {
    if (sale.saleId && seen.has(sale.saleId)) return false;
    if (sale.saleId) seen.add(sale.saleId);
    return true;
  }).slice(0, 10).map(sale => ({ priceCents: sale.priceCents, quantity: sale.quantity,
    soldAt: new Date(sale.time).toISOString(), url: 'https://www.tcgplayer.com/product/' + id.productId }));
  const result = { schema: 1, status: recentSales.length ? 'ok' : 'no_sale', ...id, language: 'English', currency: 'USD',
    source: 'tcgplayer', provider: 'compsniper', scope: 'recent_records', checkedAt: new Date(now).toISOString() };
  // Additive schema-1 field: older clients still use sale, older cached records
  // simply lack recentSales. No second provider request is needed for the list.
  result.recentSales = recentSales;
  if (recentSales.length) result.sale = recentSales[0];
  return result;
}
async function boundedJson(response) {
  if (Number(response.headers.get('Content-Length')) > MAX_BYTES) throw Error('Response too large');
  const reader = response.body.getReader();
  const decoder = new TextDecoder(); let bytes = 0, text = '';
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) throw Error('Response too large');
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally { await reader.cancel().catch(() => {}); }
}
export async function handleSales(url, env, ctx, cache = caches.default, fetcher = fetch) {
  if (url.pathname === '/sales/status' && !url.search) return json({ status: env.COMPSNIPER_API_KEY ? 'configured' : 'not_connected' });
  const id = salesIdentity(url);
  if (!id) return json({ status: 'invalid_request' }, 400);
  if (!env.COMPSNIPER_API_KEY) return json({ status: 'not_connected' });
  const cacheQuery = new URLSearchParams({ printing: id.printing, condition: id.condition });
  if (url.searchParams.has('recent')) cacheQuery.set('recent', '10');
  const cacheKey = new Request(url.origin + '/sales/' + id.productId + '?' + cacheQuery);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  const key = cacheKey.url;
  if (pending.has(key)) return (await pending.get(key)).clone();
  const task = (async () => {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10000);
    try {
      const target = new URL('https://api.compsniper.com/v1/tcgplayer/sold');
      target.search = new URLSearchParams({ productId: id.productId, count: '100', condition: CONDITIONS[id.condition],
        variant: id.printing, language: 'English', history: 'none' });
      const upstream = await fetcher(target.href, { headers: { Authorization: 'Bearer ' + env.COMPSNIPER_API_KEY, Accept: 'application/json' },
        redirect: 'manual', signal: controller.signal });
      if (!upstream.ok) {
        const status = upstream.status === 429 ? 'rate_limited' : [401, 403].includes(upstream.status) ? 'not_connected' : upstream.status === 404 ? 'no_product' : 'unavailable';
        if (upstream.body) await upstream.body.cancel().catch(() => {});
        return json({ status, reason: 'upstream_http', upstreamStatus: upstream.status }, upstream.status === 429 ? 429 : 200);
      }
      let data;
      try { data = await boundedJson(upstream); }
      catch (_) { return json({ status: 'unavailable', reason: 'invalid_response' }, 502); }
      const normalized = normalizeSales(data, id);
      if (!normalized) return json({ status: 'unavailable', reason: 'invalid_response' }, 502);
      const response = json(normalized, 200, TTL);
      ctx.waitUntil(cache.put(cacheKey, response.clone()));
      return response;
    } catch (_) { return json({ status: 'unavailable', reason: 'request_failed' }, 502); }
    finally { clearTimeout(timer); }
  })().finally(() => pending.delete(key));
  pending.set(key, task);
  return (await task).clone();
}
