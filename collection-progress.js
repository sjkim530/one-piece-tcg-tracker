/* Loaded catalog product coverage. Prices and finish choices do not affect ownership. */
const OQ_COMPLETION = (() => {
  'use strict';
  function build(cards, placed, resolve, qtyOf, groupKey) {
    const catalog = new Map(), groups = new Map(), copies = new Map();
    for (const card of cards) {
      if (card.id == null || String(card.id) === '' || catalog.has(String(card.id))) continue;
      const id = String(card.id), key = groupKey(card);
      catalog.set(id, card);
      if (!groups.has(key)) groups.set(key, { total: 0, owned: 0, duplicates: 0, copies: 0 });
      groups.get(key).total++;
    }
    for (const item of placed) {
      const qty = qtyOf(item), card = resolve(item), id = card?.id == null ? '' : String(card.id);
      if (!qty || !catalog.has(id)) continue;
      copies.set(id, (copies.get(id) || 0) + qty);
    }
    const all = { total: catalog.size, owned: 0, duplicates: 0, copies: 0 };
    for (const [id, qty] of copies) {
      for (const result of [all, groups.get(groupKey(catalog.get(id)))]) {
        result.owned++;
        result.copies += qty;
        if (qty >= 2) result.duplicates++;
      }
    }
    const percent = row => ({ ...row, missing: row.total - row.owned,
      percent: row.total ? row.owned === row.total ? 100 : Math.min(99, Math.round(row.owned / row.total * 100)) : null });
    return { all: percent(all), copies, groups: new Map([...groups].map(([key, row]) => [key, percent(row)])) };
  }
  function matches(qty, filter) {
    return filter === 'owned' ? qty > 0 : filter === 'missing' ? !qty : filter === 'duplicates' ? qty >= 2 : true;
  }
  function coverage(group, feed = {}) {
    if (!group?.cardCount) return group?.failed ? 'Card listings unavailable' : 'No loaded card listings';
    if (group.failed) return 'Saved listings · refresh unavailable';
    if (group.saved) return 'Saved grouping · catalog coverage unverified';
    if (feed.partial) return 'Partial catalog update · loaded listings only';
    if (feed.stale) return 'Saved catalog · refresh unavailable';
    return 'Loaded catalog listings';
  }
  return { build, matches, coverage };
})();
if (typeof module === 'object' && module.exports) module.exports = OQ_COMPLETION;
