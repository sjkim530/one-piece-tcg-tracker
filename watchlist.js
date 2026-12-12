/* Exact-printing watch targets and local, observed alert transitions. Prices are cents. */
const OQ_WATCHLIST = (() => {
  'use strict';
  const market = typeof module === 'object' && module.exports ? require('./market-analysis') : OQ_MARKET;
  const keyFor = (id, printing) => JSON.stringify([String(id), printing]);
  const cents = value => Number.isSafeInteger(value) && value >= 0;
  const safeKey = value => (typeof value === 'string' && value.trim() !== '' || Number.isSafeInteger(value)) &&
    !Object.hasOwn(Object.prototype, String(value)) && value !== 'prototype';
  const mode = row => row.targetMode === 'market' ? 'market' : 'legacy';
  const samePrinting = (row, id, printing) => String(row.id) === String(id) && row.printing === printing;
  const target = (row, side) => row[mode(row) === 'market' ? side === 'buy' ? 'marketBuy' : 'marketSell' : side] ?? null;
  const inputMoney = value => value == null ? '' : `${Math.floor(value / 100)}.${String(value % 100).padStart(2, '0')}`;
  const signature = row => JSON.stringify([mode(row), target(row, 'buy'), target(row, 'sell'),
    mode(row) === 'legacy' ? row.shipping : null, row.addedAt ?? null]);

  function parseMoney(value) {
    const raw = String(value).trim();
    if (!raw) return null;
    if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) throw new Error('Use dollars with at most two decimal places.');
    const [whole, fraction = ''] = raw.split('.');
    const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (result > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Enter a safe dollar amount of $0 or more.');
    return Number(result);
  }

  function valid(row) {
    return !!row && typeof row.printing === 'string' && safeKey(row.id) && safeKey(row.key) &&
      (mode(row) !== 'market' || row.key === keyFor(row.id, row.printing)) &&
      (row.targetMode == null || ['market', 'legacy'].includes(row.targetMode)) &&
      (row.buy == null || cents(row.buy)) && (row.sell == null || cents(row.sell)) &&
      (row.marketBuy == null || cents(row.marketBuy)) && (row.marketSell == null || cents(row.marketSell)) &&
      (mode(row) !== 'market' || row.buy == null && row.sell == null) &&
      (mode(row) !== 'legacy' || row.marketBuy == null && row.marketSell == null) &&
      (row.addedAt == null || cents(row.addedAt)) &&
      (mode(row) === 'market' ? row.shipping == null || cents(row.shipping) : cents(row.shipping));
  }

  function targets(row, quote, today) {
    const fresh = !!quote && Number.isInteger(quote[0]) && quote[0] <= today && quote[0] >= today - 3 &&
      cents(quote[1]) && quote[1] > 0;
    if (mode(row) === 'legacy') {
      const result = market.watchTargets(row, fresh ? quote : null, today);
      return { ...result, fresh, buyKnown: fresh && quote[2] > 0, sellKnown: fresh,
        basis: 'Legacy: lowest listing buy / estimated net sell' };
    }
    return { fresh, buyKnown: fresh, sellKnown: fresh, net: null, basis: 'Market Price',
      buyHit: fresh && row.marketBuy != null && quote[1] <= row.marketBuy,
      sellHit: fresh && row.marketSell != null && quote[1] >= row.marketSell };
  }

  const empty = () => ({ version: 1, states: {}, events: [] });
  function cleanState(raw, watches) {
    const keys = new Set(watches.map(row => String(row.key)));
    const state = empty();
    if (raw?.version !== 1) return state;
    for (const [key, value] of Object.entries(raw.states || {})) {
      if (keys.has(key) && value && typeof value === 'object') state.states[key] = { ...value };
    }
    state.events = (Array.isArray(raw.events) ? raw.events : []).filter(event => event && keys.has(String(event.key)) &&
      typeof event.id === 'string' && Number.isInteger(event.day) && Number.isInteger(event.quoteDay)).slice(0, 60);
    return state;
  }

  function observe(raw, watches, observations, today, strategy) {
    const next = cleanState(raw, watches);
    const watched = new Map(watches.filter(valid).map(row => [String(row.key), row]));
    for (const observation of observations) {
      const row = watched.get(String(observation.key));
      if (!row || signature(row) !== observation.signature || observation.unavailable) continue;
      const quote = observation.quote, result = targets(row, quote, today);
      if (!result.fresh) continue;
      const stored = next.states[row.key] || {};
      const old = (stored.instance ?? null) === (row.addedAt ?? null) ? stored : {};
      if (Number.isInteger(old.quoteDay) && quote[0] < old.quoteDay) continue;
      const state = { ...old, instance: row.addedAt ?? null, quoteDay: quote[0] }, config = signature(row);
      const changed = old.targetSignature !== config;
      if (changed) { delete state.buyHit; delete state.sellHit; }
      const add = (kind, detail) => {
        // A same-day recrossing is intentionally coalesced; read/dismiss does not reset this receipt.
        const receipt = JSON.stringify([config, kind, detail, today]);
        if (state.receipts?.includes(receipt)) return;
        state.receipts = [...(state.receipts || []).filter(value => {
          try { return JSON.parse(value)[3] >= today - 7; } catch { return false; }
        }), receipt];
        const id = JSON.stringify([row.key, receipt]);
        if (!next.events.some(event => event.id === id)) next.events.unshift({ id, key: row.key,
          day: today, quoteDay: quote[0], kind, detail, name: row.name || '', printing: row.printing, read: false });
      };
      for (const side of ['buy', 'sell']) {
        if (target(row, side) == null || !result[side + 'Known']) continue;
        const hit = result[side + 'Hit'];
        if (hit && state[side + 'Hit'] !== true) add(side, mode(row));
        state[side + 'Hit'] = hit;
      }
      state.targetSignature = config;
      const call = observation.call;
      if (['Buy Now', 'Sell Now', 'Hold'].includes(call)) {
        if (old.strategy === strategy && old.call && old.call !== call && call !== 'Hold') add('call', call);
        state.call = call;
        state.strategy = strategy;
      } else if (old.strategy !== strategy) {
        delete state.call;
        state.strategy = strategy;
      }
      next.states[row.key] = state;
    }
    next.events = next.events.slice(0, 60);
    return next;
  }

  return { keyFor, mode, samePrinting, target, inputMoney, signature, parseMoney, valid, targets, empty, cleanState, observe };
})();
if (typeof module === 'object' && module.exports) module.exports = OQ_WATCHLIST;
