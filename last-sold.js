/* Exact raw TCGplayer sale references. Separate from catalog, history and backups. */
const OQ_LAST_SOLD = (() => {
  'use strict';
  const TTL = 86400000, STORAGE_KEY = 'oq.lastSold.v1', MAX_RECORDS = 200;
  const CONDITIONS = { NM: 'Near Mint', LP: 'Lightly Played', MP: 'Moderately Played', HP: 'Heavily Played', DMG: 'Damaged' };
  function identity(productId, printing, condition = 'NM') {
    const id = String(productId ?? '');
    return /^[1-9]\d{0,9}$/.test(id) && ['Normal', 'Foil'].includes(printing) && Object.hasOwn(CONDITIONS, condition)
      ? { productId: id, printing, condition } : null;
  }
  const keyOf = row => JSON.stringify([row.productId, row.printing, row.condition]);
  const timestamp = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19) ? Date.parse(value) : NaN;
  const productUrl = id => 'https://www.tcgplayer.com/product/' + id;
  function cleanSale(sale, expected, checked) {
    const sold = timestamp(sale?.soldAt);
    if (!Number.isSafeInteger(sale?.priceCents) || sale.priceCents <= 0 || !Number.isSafeInteger(sale.quantity) || sale.quantity < 1 ||
        !Number.isFinite(sold) || sold <= 0 || sold > checked || sale.url !== productUrl(expected.productId)) return null;
    return { priceCents: sale.priceCents, quantity: sale.quantity, soldAt: new Date(sold).toISOString(), url: productUrl(expected.productId) };
  }
  function recentMedian(row) {
    if (!Array.isArray(row?.recentSales) || !row.recentSales.length || row.recentSales.length > 10 ||
        row.recentSales.some(sale => !Number.isSafeInteger(sale?.priceCents) || sale.priceCents <= 0)) return null;
    const prices = row.recentSales.map(sale => sale.priceCents).sort((a, b) => a - b), middle = Math.floor(prices.length / 2);
    return { count: prices.length, medianCents: prices.length % 2 ? prices[middle] : prices[middle - 1] + (prices[middle] - prices[middle - 1]) / 2 };
  }
  function validate(row, expected, now = Date.now()) {
    if (!row || !expected || row.schema !== 1 || !['ok', 'no_sale'].includes(row.status) ||
        row.source !== 'tcgplayer' || row.provider !== 'compsniper' || row.scope !== 'recent_records' ||
        row.language !== 'English' || row.currency !== 'USD' ||
        !identity(row.productId, row.printing, row.condition) || keyOf(row) !== keyOf(expected)) return null;
    const checked = timestamp(row.checkedAt);
    if (!Number.isFinite(checked) || checked > now || checked <= 0) return null;
    const clean = { schema: 1, status: row.status, ...expected, language: 'English', currency: 'USD',
      source: 'tcgplayer', provider: 'compsniper', scope: 'recent_records', checkedAt: new Date(checked).toISOString() };
    if (row.status === 'ok') {
      clean.sale = cleanSale(row.sale, expected, checked);
      if (!clean.sale) return null;
    }
    if (Object.hasOwn(row, 'recentSales')) {
      if (!Array.isArray(row.recentSales) || row.recentSales.length > 10 ||
          (row.status === 'ok' ? !row.recentSales.length : row.recentSales.length)) return null;
      clean.recentSales = row.recentSales.map(sale => cleanSale(sale, expected, checked));
      if (clean.recentSales.some(sale => !sale) || clean.recentSales.some((sale, i, sales) => i && sale.soldAt > sales[i - 1].soldAt) ||
          clean.sale && JSON.stringify(clean.sale) !== JSON.stringify(clean.recentSales[0])) return null;
    }
    return clean;
  }
  function create({ base, fetcher = (...args) => fetch(...args), storage, now = () => Date.now() } = {}) {
    if (!storage) { try { storage = localStorage; } catch (_) {} }
    const records = new Map(), pending = new Map(), failures = new Map();
    let capability;
    const source = () => String(base?.() || '').replace(/\/+$/, '');
    const scopedKey = (src, id) => JSON.stringify([src, keyOf(id)]);
    try {
      const saved = JSON.parse(storage?.getItem(STORAGE_KEY) || 'null');
      if (saved?.schema === 1 && Array.isArray(saved.records)) for (const entry of saved.records.slice(0, MAX_RECORDS).reverse()) {
        const id = identity(entry?.record?.productId, entry?.record?.printing, entry?.record?.condition);
        const row = validate(entry?.record, id, now());
        if (typeof entry.source === 'string' && row) records.set(scopedKey(entry.source, id), { source: entry.source, record: row });
      }
    } catch (_) { /* A damaged or unavailable cache never becomes evidence. */ }
    function persist() {
      const entries = [...records.entries()].reverse().sort((a, b) => Date.parse(b[1].record.checkedAt) - Date.parse(a[1].record.checkedAt));
      for (const [key] of entries.slice(MAX_RECORDS)) records.delete(key);
      try {
        if (!storage) return false;
        storage.setItem(STORAGE_KEY, JSON.stringify({ schema: 1, records: entries.slice(0, MAX_RECORDS).map(([, entry]) => ({ source: entry.source, record: entry.record })) }));
        for (const entry of records.values()) entry.persisted = true;
        return true;
      }
      catch (_) { return false; }
    }
    function peek(id, src = source()) {
      if (!id) return { status: 'unsupported' };
      const key = scopedKey(src, id), entry = records.get(key), failure = failures.get(key);
      if (failure && now() - failure.at < 300000) return { ...failure.result, retryAt: new Date(failure.at + 300000).toISOString() };
      const row = validate(entry?.record, id, now());
      return row ? { ...row, stale: now() - Date.parse(row.checkedAt) >= TTL, persisted: entry.persisted !== false }
        : { status: 'not_checked' };
    }
    async function request(path) {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
      try {
        const response = await fetcher(path, { signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error' });
        const text = await response.text();
        if (text.length > 8192) return { status: 'unavailable', reason: 'invalid_response' };
        let result;
        try { result = JSON.parse(text); } catch (_) { result = { status: 'unavailable', reason: 'invalid_response' }; }
        if (!response.ok) result = { ...result,
          status: [400, 404].includes(response.status) ? 'unsupported_worker' : response.status === 429 ? 'rate_limited' : 'unavailable' };
        return result;
      } catch (_) { return { status: 'unavailable', reason: 'request_failed' }; }
      finally { clearTimeout(timer); }
    }
    function lookup(id, { recent = false } = {}) {
      const src = source(), cached = peek(id, src);
      if (!id || !src || src === './mockapi') return Promise.resolve({ status: id ? 'not_connected' : 'unsupported' });
      if (cached.checkedAt && !cached.stale && (!recent || Array.isArray(cached.recentSales))) return Promise.resolve(cached);
      const key = scopedKey(src, id), previous = failures.get(key);
      if (pending.has(key)) return pending.get(key);
      if (previous && now() - previous.at < 300000) return Promise.resolve(previous.result);
      if (capability?.source === src && capability.status === 'not_connected' && now() - capability.at < 300000)
        return Promise.resolve(cached.checkedAt ? { ...cached, refreshStatus: 'not_connected' } : { status: 'not_connected' });
      const task = (async () => {
        const query = new URLSearchParams({ printing: id.printing, condition: id.condition, recent: '10' });
        const raw = await request(src + '/sales/' + id.productId + '?' + query);
        const row = validate(raw, id, now());
        if (row) {
          records.delete(key);
          records.set(key, { source: src, record: row });
          const persisted = persist();
          const entry = records.get(key); if (entry) entry.persisted = persisted;
          failures.delete(key);
          return { ...row, stale: now() - Date.parse(row.checkedAt) >= TTL, persisted: persisted && !!entry };
        }
        const status = ['not_connected', 'rate_limited', 'unsupported_worker', 'no_product'].includes(raw?.status) ? raw.status : 'unavailable';
        if (status === 'not_connected') capability = { source: src, status, at: now() };
        const reason = ['ok', 'no_sale'].includes(raw?.status) ? 'invalid_response'
          : ['upstream_http', 'invalid_response', 'request_failed'].includes(raw?.reason) ? raw.reason : undefined;
        const upstreamStatus = reason === 'upstream_http' && Number.isInteger(raw.upstreamStatus) && raw.upstreamStatus >= 300 && raw.upstreamStatus <= 599
          ? raw.upstreamStatus : undefined;
        const diagnostic = { ...(reason ? { reason } : {}), ...(upstreamStatus ? { upstreamStatus } : {}) };
        const result = cached.checkedAt ? { ...cached, refreshStatus: status, ...diagnostic } : { status, ...diagnostic };
        result.retryAt = new Date(now() + 300000).toISOString();
        failures.set(key, { at: now(), result });
        if (failures.size > MAX_RECORDS) failures.delete(failures.keys().next().value);
        return result;
      })().finally(() => pending.delete(key));
      pending.set(key, task);
      return task;
    }
    async function status() {
      const src = source();
      if (!src || src === './mockapi') return { status: 'not_connected' };
      if (capability?.source === src && now() - capability.at < 300000) return capability;
      const result = await request(src + '/sales/status');
      const state = ['configured', 'not_connected', 'unsupported_worker'].includes(result?.status) ? result.status : 'unavailable';
      capability = { source: src, status: state, at: now() };
      return capability;
    }
    return { peek, lookup, status };
  }
  return { TTL, STORAGE_KEY, MAX_RECORDS, CONDITIONS, identity, keyOf, timestamp, productUrl, recentMedian, validate, create };
})();
if (typeof module !== 'undefined' && module.exports) module.exports = OQ_LAST_SOLD;
