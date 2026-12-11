/* Collector navigation and display grouping. Catalog/holding identities stay unchanged. */
const OQ_NAV = (() => {
  'use strict';
  const categories = ['Main', 'Promo', 'Special', 'Starter'];
  const routes = { library: 'Sets', catalog: 'Search', collection: 'Collection', signals: 'Market', more: 'More',
    watchlist: 'Watchlist', rip: 'Rip vs Buy', sets: 'Opening Analysis', settings: 'Settings' };
  const primaryRoute = route => ['library', 'collection', 'signals'].includes(route) ? route : route === 'catalog' ? 'library' : 'more';
  function category(group) {
    const code = String(group.abbreviation || group.short || '').toUpperCase();
    const name = String(group.name || '').toLowerCase();
    if (/^ST-?\d/.test(code) || /^(SD01|LT-01)$/.test(code) || group.kind === 'deck' || /^(starter|ultra|structure) deck/.test(name)) return 'Starter';
    if (/^(PRB-?\d|OP-CS|OP-RP)/.test(code) || /\b(collection sets?|revision pack|premium booster)\b/.test(name)) return 'Special';
    if (/^OP-(PR|DD)$/.test(code) || /(?:^|[ -])(PRE|RE|ANN)$/.test(code) || /\b(pre-release|prerelease|release event|anniversary|promotion|tournament|demo deck)\b/.test(name)) return 'Promo';
    if (/^(OP|EB)-?\d/.test(code) && !/\b(PRE|RE|ANN)\b/.test(code)) return 'Main';
    return 'Special';
  }
  const savedKey = card => 'saved:' + JSON.stringify([card.set_id || '', card.originSet || '', card.set_name || '']);
  function groupKey(card) {
    return card.groupId != null && String(card.groupId) !== '' ? 'group:' + String(card.groupId)
      : savedKey(card);
  }
  const matchesGroup = (card, key) => key.startsWith('saved:') ? savedKey(card) === key : groupKey(card) === key;
  function libraryRows(cards, groups = [], products = []) {
    const rows = new Map();
    for (const group of groups) {
      if (group.group == null) continue;
      const key = 'group:' + String(group.group);
      rows.set(key, { key, groupId: String(group.group), name: group.name || group.short || 'Catalog group',
        code: group.abbreviation || group.short || 'Set', category: category(group), publishedOn: group.publishedOn || '',
        failed: !!group.failed, saved: false, cardIds: new Set(), productIds: new Set() });
    }
    const add = (item, product) => {
      // Old caches did not retain the source group of sealed products. Do not
      // invent a group from a box/gift product's title; legacy tools keep it.
      if (product && item.groupId == null && !item.set_name) return;
      const key = groupKey(item);
      if (!rows.has(key)) {
        const code = item.originSet || item.set_id || 'Saved';
        const group = { name: item.set_name || item.name || 'Saved catalog group', short: code,
          kind: item.productKind === 'booster' ? 'booster' : item.productKind || (/^(OP|EB|PRB)-\d+$/.test(item.set_id || '') ? 'booster' : '') };
        rows.set(key, { key, groupId: item.groupId == null ? null : String(item.groupId), name: group.name,
          code, category: category(group), publishedOn: '', failed: false, saved: item.groupId == null,
          cardIds: new Set(), productIds: new Set() });
      }
      rows.get(key)[product ? 'productIds' : 'cardIds'].add(String(item.id));
    };
    cards.forEach(card => add(card, false)); products.forEach(product => add(product, true));
    return [...rows.values()].map(({ cardIds, productIds, ...row }) => ({ ...row, cardCount: cardIds.size, productCount: productIds.size }))
      .sort((a, b) => b.publishedOn.localeCompare(a.publishedOn) || b.code.localeCompare(a.code, undefined, { numeric: true }) || a.name.localeCompare(b.name));
  }
  return { categories, routes, primaryRoute, category, groupKey, matchesGroup, libraryRows };
})();
if (typeof module === 'object' && module.exports) module.exports = OQ_NAV;
