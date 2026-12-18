/* Market dashboard: exact observed-price comparisons and view-only filtering. */
const OQ_DASHBOARD = (() => {
  'use strict';
  const history = typeof module === 'object' && module.exports ? require('./price-history') : OQ_HISTORY;
  const periods = [7, 30, 90];
  const calls = ['Buy Now', 'Sell Now', 'Hold', 'Insufficient data'];
  const priority = ['Sell Now', 'Buy Now', 'Hold', 'Insufficient data'];
  const movementVersion = 1;

  function packMovements(points, today) {
    const clean = history.cleanPoints(points, today), latest = clean.at(-1);
    if (!latest || points.some(point => Array.isArray(point) && point[0] > today && Number.isFinite(point[1]) && point[1] >= 0)) return null;
    return { day: latest[0], price: latest[1], baselines: history.comparisons(clean).slice(0, 3).map(row => row.baseline?.[1] ?? null) };
  }

  function movements(points, today) {
    const clean = history.cleanPoints(points, today), latest = clean.at(-1);
    const future = (points || []).some(point => Array.isArray(point) && Number.isInteger(point[0]) && point[0] > today && Number.isFinite(point[1]) && point[1] >= 0);
    const fresh = !!latest && latest[0] >= today - 3 && !future;
    return { latest, fresh, future, periods: history.comparisons(clean).slice(0, 3).map(row => ({
      days: row.days, target: row.target, baseline: row.baseline?.[1] ?? null,
      change: fresh ? row.change : null,
      reason: future ? 'Future-dated quote; change unavailable.' : !latest ? 'No recorded quote.' : !fresh ? 'Stale quote; change unavailable.' :
        row.baseline == null ? 'No exact quote on the baseline date.' : row.baseline[1] === 0 ? 'Baseline is zero; percentage unavailable.' : ''
    })) };
  }

  function cachedMovements(saved, latest, version, today) {
    if (version !== movementVersion || !saved || !Array.isArray(latest) || !Number.isInteger(latest[0]) || latest[0] > today ||
        !Number.isFinite(latest[1]) || latest[1] < 0 || saved.day !== latest[0] || saved.price !== latest[1] ||
        !Array.isArray(saved.baselines) || saved.baselines.length !== periods.length ||
        saved.baselines.some(price => price !== null && (!Number.isFinite(price) || price < 0))) return null;
    return movements([...saved.baselines.flatMap((price, i) => price == null ? [] : [[saved.day - periods[i], price, null]]), latest], today);
  }

  function ownedPrintings(items, resolveFinish, keyFor, quantity) {
    return new Set(items.flatMap(item => {
      const finish = resolveFinish(item);
      return finish == null || quantity(item) <= 0 ? [] : [keyFor(item.key, finish)];
    }));
  }

  function select(rows, state, owned, matchesGroup) {
    const invalid = state.badPrice || state.min < 0 || state.max < 0 ? 'Enter a valid price of $0 or more.' :
      Number.isFinite(state.min) && Number.isFinite(state.max) && state.min > state.max ? 'Minimum price must be no greater than maximum price.' : '';
    if (invalid) return { rows: [], base: [], counts: Object.fromEntries(calls.map(call => [call, 0])), covered: 0, excluded: 0, invalid };
    const tokens = state.query.split(' ').filter(Boolean), compact = tokens.join('');
    const unique = new Map(rows.map(row => [row.id, row]));
    const list = value => Array.isArray(value) ? value : value ? [value] : [];
    const groups = list(state.group), rarities = list(state.rarity), variants = list(state.variant);
    const base = [...unique.values()].filter(row => {
      const price = row.latest?.[1];
      return !(state.scope === 'owned' && !owned.has(row.holdingId) || groups.length && !groups.some(group => matchesGroup(row.card, group)) ||
        rarities.length && !rarities.includes(row.printedRarity || row.rarity) ||
        variants.length && !variants.includes(row.variant) || Number.isFinite(state.min) && (price == null || price < Math.round(state.min * 100)) ||
        Number.isFinite(state.max) && (price == null || price > Math.round(state.max * 100)) ||
        tokens.length && !row.number.startsWith(compact) && !tokens.every(token => row.search.includes(token)));
    });
    const counts = Object.fromEntries(calls.map(call => [call, 0]));
    let covered = 0;
    const change = row => row.movements?.periods.find(period => period.days === state.period)?.change ?? null;
    for (const row of base) {
      if (!row.analysisPending) counts[calls.includes(row.analysis.call) ? row.analysis.call : 'Insufficient data']++;
      if (change(row) != null) covered++;
    }
    const filtered = base.filter(row => (!state.call || !row.analysisPending && row.analysis.call === state.call) &&
      (state.view === 'gainers' ? change(row) > 0 : state.view === 'decliners' ? change(row) != null && change(row) < 0 : true));
    const tie = (a, b) => a.card.card_name.localeCompare(b.card.card_name) || a.number.localeCompare(b.number, undefined, { numeric: true }) || a.id.localeCompare(b.id);
    const numeric = (a, b, get, dir) => {
      const x = get(a), y = get(b);
      return x == null || y == null ? Number(x == null) - Number(y == null) : (x - y) * dir;
    };
    filtered.sort((a, b) => {
      const sort = state.sort === 'recommended' ? (state.view === 'gainers' ? 'change-high' : state.view === 'decliners' ? 'change-low' : 'signal') : state.sort;
      let result = 0;
      if (sort === 'signal') result = priority.indexOf(a.analysis.call) - priority.indexOf(b.analysis.call);
      if (sort.startsWith('change-')) result = numeric(a, b, change, sort === 'change-high' ? -1 : 1);
      if (sort.startsWith('price-')) result = numeric(a, b, row => row.latest?.[1] ?? null, sort === 'price-high' ? -1 : 1);
      return result || tie(a, b);
    });
    return { rows: filtered, base, counts, covered, excluded: base.length - covered };
  }

  return { periods, calls, movementVersion, packMovements, movements, cachedMovements, ownedPrintings, select };
})();
if (typeof module === 'object' && module.exports) module.exports = OQ_DASHBOARD;
