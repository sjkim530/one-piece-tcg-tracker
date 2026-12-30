/* Collector navigation and display grouping. Catalog/holding identities stay unchanged. */
const OQ_NAV = (() => {
  'use strict';
  const categories = ['Main', 'Promo', 'Special', 'Starter'];
  const routes = { library: 'Sets', set: 'Set', catalog: 'Search', collection: 'Collection', signals: 'Market', more: 'More',
    watchlist: 'Watchlist', rip: 'Rip vs Buy', sets: 'Opening Analysis', settings: 'Settings' };
  const primaryRoute = route => ['library', 'collection', 'signals'].includes(route) ? route : ['catalog','set'].includes(route) ? 'library' : 'more';
  const words = value => String(value || '').normalize('NFKD').toLowerCase()
    .replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
  // Some source DON records use their product ID when no printed number exists.
  const printedNumber = card => /^[A-Z]{1,5}\d{0,2}-\d{3}$/i.test(card.card_set_id || '') ? card.card_set_id : '';
  // TCGplayer labels these Event Manga prints as Parallel or Alternate Art.
  // Match products, since regulars and reprints share their collector numbers.
  const eventManga = new Set([617054,632377,632453,632493,643769,643797,
    653833,653834,653835,653836,657341,670874,670875,685428,685475,696100,711425,734013]);
  function treatment(badge, card) {
    if (card?.card_type === 'Event' && (eventManga.has(Number(card.id)) ||
        /\((?:Event Manga|Manga Event|Manga)\)/i.test(card.card_name))) return 'Event Manga';
    if (badge.tone === 'MANGA') return 'Manga';
    if (badge.tone === 'GOLD' || badge.tone === 'SILVER') return badge.tone === 'GOLD' ? 'Gold' : 'Silver';
    if (badge.star) return 'Alternate';
    if (badge.label?.endsWith('Foil')) return badge.label;
    return ['SP','TR'].includes(badge.text) ? 'Special' : 'Regular';
  }
  const selected = values => Array.isArray(values) ? values : values ? [values] : [];
  const attributes = card => (card.attribute || '').split(/[,;/]+/).map(value=>value.trim()).filter(Boolean);
  function browseRows(rows, state) {
    const query = words(state.query), tokens = query.split(' ').filter(Boolean), code = query.replace(/ /g, '');
    const groups = selected(state.group), rarities = selected(state.rarity), types = selected(state.type);
    const colors = selected(state.color).map(words), variants = selected(state.variant), attacks = selected(state.attribute);
    const matches = rows.flatMap(row => {
      const card = row.card;
      if (groups.length && !groups.some(key => matchesGroup(card, key)) ||
          rarities.length && !rarities.includes(row.badge.text || row.badge.label) ||
          variants.length && !variants.includes(treatment(row.badge, card)) ||
          types.length && !types.includes(card.card_type) ||
          colors.length && !words(card.card_color).split(' ').some(color => colors.includes(color)) ||
          attacks.length && !attributes(card).some(attack => attacks.includes(attack))) return [];
      const identity = !query || row.number.startsWith(code) || tokens.every(token => row.name.includes(token));
      if (!identity && !(state.includeText && tokens.every(token => row.terms.includes(token)))) return [];
      const score = !query ? 0 : code === row.number ? 4 : query === row.name ? 3 : row.name.startsWith(query) || row.number.startsWith(code) ? 2 : identity ? 1 : 0;
      return [{row,score,textOnly:!identity}];
    });
    const number = (a,b) => {
      const x=printedNumber(a.row.card),y=printedNumber(b.row.card);
      return Number(!!y)-Number(!!x) || x.localeCompare(y,undefined,{numeric:true}) ||
        a.row.name.localeCompare(b.row.name) || String(a.row.card.id).localeCompare(String(b.row.card.id),undefined,{numeric:true});
    };
    return matches.sort((a,b) => {
      if (state.sort === 'match' && a.score !== b.score) return b.score-a.score;
      if (state.sort === 'name') return a.row.name.localeCompare(b.row.name) || number(a,b);
      if (['price-low','price-high'].includes(state.sort)) {
        const x=a.row.card.market_price, y=b.row.card.market_price;
        if (!(x>0) || !(y>0)) return Number(y>0)-Number(x>0) || number(a,b);
        return (state.sort === 'price-low' ? x-y : y-x) || number(a,b);
      }
      return number(a,b);
    });
  }
  function category(group) {
    const code = String(group.abbreviation || group.short || '').toUpperCase();
    const name = String(group.name || '').toLowerCase();
    if (/^ST-?\d/.test(code) || /^(SD01|LT-01)$/.test(code) || group.kind === 'deck' || /^(starter|ultra|structure) deck/.test(name)) return 'Starter';
    if (/^(P(?:E|R)B-?\d|OP-CS|OP-RP)/.test(code) || /\b(collection sets?|revision pack|premium booster)\b/.test(name)) return 'Special';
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
  return { categories, routes, primaryRoute, category, groupKey, matchesGroup, libraryRows, words, browseRows, printedNumber, treatment, selected, attributes };
})();
if (typeof module === 'object' && module.exports) module.exports = OQ_NAV;
