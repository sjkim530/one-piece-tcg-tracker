/* ============================================================================
   OPTCG QUANT — app.js
   State, persistence, rendering.
   ========================================================================== */

(function (D, E, C) {
  'use strict';

  const APP_VERSION = '4.9.11';
  const NAV = OQ_NAV;
  const lastSold = OQ_LAST_SOLD.create({ base: () => SRC.base() });

  const $  = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));

  const KEY = {
    cards:  'oq.cards.v1',
    boxes:  'oq.boxes.v1',
    perCase: 'oq.percase.v1',
    rates:  'oq.rates.v1',
    setRates: 'oq.setrates.v1',
    prefs:  'oq.prefs.v1',
    collapse: 'oq.collapse.v1',
    cols:   'oq.collections.v1',
    items:  'oq.items.v1',
    comps:  'oq.ebayComps.v1',
    watch:  'oq.watchlist.v1',
    opens:  'oq.opens.v1',
    collection: 'oq.collection.v3',
    legacyCollection: 'oq.collection.v2',
    hist:   'oq.hist.v1'
  };

  /* ------------------------------------------------------------- storage -- */
  function load(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (_) { return fallback; }
  }
  /**
   * Returns false when the write did not happen.
   *
   * This used to swallow failures silently, which is fine for the card cache
   * (it just refetches) and NOT fine for the collection — a full localStorage
   * would drop your binder on the next reload with no warning at all.
   */
  function save(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); return true; }
    catch (_) { return false; }
  }

  const collectionFields = ['cols', 'items', 'opens', 'transactions'];
  let collectionStorageReady = false, collectionStorageError = '';
  function normalizeCollection(snapshot) {
    return { ...snapshot, rows: Object.fromEntries(collectionFields.map(key =>
      [key, Array.isArray(snapshot?.rows?.[key]) ? snapshot.rows[key] : []])) };
  }
  const collectionState = () => normalizeCollection(load(KEY.collection, null) || load(KEY.legacyCollection, null) || {
    rows: Object.fromEntries(collectionFields.map(key => [key, KEY[key] ? load(KEY[key], []) : []])),
    watch: load(KEY.watch, []), comps: load(KEY.comps, [])
  });
  let committedCollection = collectionState();

  function reportCollectionStorage(message = '') {
    collectionStorageError = message;
    const node = $('#collection-storage-status');
    if (node) { node.hidden = !message; node.textContent = message; }
  }

  function prepareCollectionStorage() {
    collectionStorageReady = false;
    if (!load(KEY.collection, null)) {
      const imported = collectionState();
      imported.backupId = imported.backupId || C.uid();
      if (!save(KEY.collection, imported)) {
        try { localStorage.removeItem(KEY.cards); } catch (_) {}
        if (!save(KEY.collection, imported)) {
          reportCollectionStorage('Collection upgrade paused: this device could not save the new collection format. Free browser storage and retry your change. Your previous data is preserved.');
          return false;
        }
      }
    }
    // Older open tabs write only v2 and cannot preserve transaction rows.
    // Keep their data recoverable, but retire their automatic-backup identity
    // only after the v3 import is durable. A failed retirement blocks writes.
    const legacy = load(KEY.legacyCollection, null);
    if (legacy?.backupId != null && !save(KEY.legacyCollection, { ...legacy, backupId: null })) {
      reportCollectionStorage('Collection upgrade paused: your data was copied, but the older backup connection could not be retired. New changes and automatic backups are paused. Free browser storage and retry your change; your previous data is preserved.');
      return false;
    }
    collectionStorageReady = true;
    reportCollectionStorage();
    return true;
  }

  function userRecords(snapshot, name) {
    const rows = snapshot[name] ?? load(KEY[name], []);
    return Array.isArray(rows) ? rows : [];
  }

  function backupData() {
    const snapshot = collectionState();
    return { ...snapshot.rows, watch: userRecords(snapshot, 'watch'), comps: userRecords(snapshot, 'comps'),
      ...(snapshot.srChecklist?.length ? {srChecklist:snapshot.srChecklist} : {}) };
  }

  const backup = OQ_BACKUP.create({ read: backupData,
    identity: () => collectionStorageReady ? collectionState().backupId : null, status: renderBackupStatus });

  /* --------------------------------------------------------------- state -- */
  const S = {
    cards: [],
    bySet: {},
    byKey: {},                       // cardKey -> card, for collection lookups
    tab: 'library',
    libraryCategory: 'Main', catalogGroups: [], catalogScope: null, catalogReturn: 'library',
    searchBrowse: {query:'',rarity:'',type:'',color:'',sort:'match',includeText:false,limit:48},
    setBrowse: {key:null,kind:'cards',query:'',rarity:'',type:'',color:'',sort:'number',limit:48}, routeScroll: {},
    boxes:  load(KEY.boxes, {}),     // setId -> user box price (Set Explorer only)
    perCase: load(KEY.perCase, {}),  // setId -> boxes per case, when it is not 12
    rates:    load(KEY.rates, {}),     // profile -> { perBox, packsPerBox }
    setRates: load(KEY.setRates, {}),  // setId   -> { perBox, packsPerBox }
    prefs:  load(KEY.prefs, { friction: 100, advanced: false }),
    ripSet: null, ripCard: null, ripSearch: '', ripRarity: 'all', ripColor: 'all',
    gridLimit: 150,                 // raised by the "show all" control
    rateScope: null,                 // which scope the pull-rate editor is on
    fetchedAt: null,
    indexCache: {},
    sort: { sets: { by: 'roi', dir: -1 } },

    // ---- collection
    ...structuredClone(committedCollection.rows),
    curCol:  null,
    addSet:  null,
    addSearch: '',
    browseSets: null
  };

  /* ------------------------------------------------------------- helpers -- */
  const setMeta   = id => D.SETS.find(s => s.id === id) ||
                          (S.browseSets || []).find(s => s.id === id);
  const setName   = id => { const m = setMeta(id); return m ? m.name : id; };
  const setShort  = id => { const m = setMeta(id); return m ? m.short : id; };
  const profileOf = id => { const m = setMeta(id); return (m && m.profile) || 'STANDARD'; };

  /**
   * Effective pull-rate config for a set.
   *
   * Three layers, most specific wins:
   *   profile default -> your profile override -> your per-set override
   *
   * Per-set matters because sets genuinely differ: OP-01 to OP-03 have no SP
   * cards at all, OP-13 swapped Manga Rares for Super Alt Arts, and OP-14/15
   * are simply bigger sets. Pool SIZE is already per-set everywhere in the app
   * (a card's odds are rate ÷ pool ÷ packs), so a set with 5 Manga Rares
   * correctly gives each one a fifth of the odds. What this adds is per-set
   * control of the RATE itself.
   */
  function configFor(setId) {
    const prof  = profileOf(setId);
    const base  = D.PROFILES[prof];
    const pOver = S.rates[prof] || {};
    const sOver = S.setRates[setId] || {};
    return {
      profile: prof,
      label: base.label,
      verified: base.verified !== false && setMeta(setId)?.verified !== false,
      customised: !!S.setRates[setId],
      packsPerBox: sOver.packsPerBox != null ? sOver.packsPerBox
                 : pOver.packsPerBox != null ? pOver.packsPerBox
                 : base.packsPerBox,
      cardsPerPack: base.cardsPerPack,
      perBox: Object.assign({}, base.perBox, pOver.perBox || {}, sOver.perBox || {})
    };
  }

  /* Three tiers, most trustworthy first:
       1. what YOU typed        — you know what you actually paid
       2. TCGplayer's live box  — real market, new in v2
       3. the estimate in data.js — only when a set has no sealed listing at
          all, which happens for sold-out and not-yet-released sets

     Only tier 3 is marked EST. v1 marked everything EST because every box
     price was a hardcoded guess. */
  function boxPrice(setId) {
    if (S.boxes[setId] != null) return S.boxes[setId];
    const live = sealedPrice(setId, 'box');
    if (live != null) return live;
    const m = setMeta(setId);
    return m ? m.box : 0;
  }
  const boxIsEstimate = setId =>
    S.boxes[setId] == null && sealedPrice(setId, 'box') == null;

  /** Live case price. No estimate fallback — an unlisted case is simply unknown. */
  const casePrice = setId => sealedPrice(setId, 'case');

  /* Boxes in a sealed case. 12 is standard for OP boosters, but I have not
     verified it for Premium Boosters and the source does not state it, so it
     is editable per set rather than asserted. */
  const DEFAULT_PER_CASE = 12;
  const boxesPerCase = setId => Number(S.perCase[setId]) || DEFAULT_PER_CASE;

  /**
   * Is a case cheaper per box than buying boxes?
   *
   * Worth asking because the answer is not consistent — measured across the
   * catalogue it ranges from 27.6% cheaper (PRB-02) to 8.1% MORE expensive
   * (OP-13). Returns null when either price is missing rather than guessing.
   */
  function caseDeal(setId) {
    const box = sealedPrice(setId, 'box');
    const kase = casePrice(setId);
    if (!box || !kase) return null;

    const per = boxesPerCase(setId);
    const perBox = kase / per;
    const saving = 1 - (perBox / box);      // >0 means the case is cheaper
    return {
      box, case: kase, per, perBox, saving,
      // A few percent either way is noise against shipping and the cash
      // you tie up, so only a real gap is called either way.
      verdict: saving >= 0.05 ? 'case' : saving <= -0.05 ? 'boxes' : 'even'
    };
  }

  const priceOf = card => card.market_price || 0;

  function holdingPrinting(item, card = S.byKey[item.key]) {
    return item.printing || (card?.alt_printing ? null : (card?.printing ?? null));
  }

  function priceForKey(key, finish) {
    const card = S.byKey[key];
    const printing = holdingPrinting({ key, printing: finish }, card);
    if (!card || printing == null) return null;
    const price = printing === card.printing ? card.market_price :
      printing === card.alt_printing?.printing ? card.alt_printing.market : null;
    return price > 0 ? price : null;
  }

  const holdingKey = (key, printing) => JSON.stringify([String(key), printing]);

  function indexFor(setId) {
    if (S.indexCache[setId]) return S.indexCache[setId];
    const idx = E.buildSetIndex(setId, S.bySet[setId] || [], priceOf);
    S.indexCache[setId] = idx;
    return idx;
  }
  const invalidate = () => { S.indexCache = {}; };

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /**
   * Size a card grid to show whole rows only.
   *
   * Tile height depends on column width (the art is aspect-ratio locked), so a
   * hard-coded max-height cannot stay right — 460px happened to slice the third
   * row in half. Measure a real tile and snap the container to N rows.
   */
  function fitGridRows(sel, rows) {
    const apply = () => {
      const grid = $(sel);
      if (!grid) return;
      const tile = grid.querySelector('.pick');
      if (!tile) { grid.style.maxHeight = ''; return; }
      const gap = parseFloat(getComputedStyle(grid).rowGap) || 10;
      const h = tile.getBoundingClientRect().height;
      if (!h) return;
      // Exactly N rows: no slack, or the next row peeks through and it reads
      // as a cut-off row rather than a scrollable list.
      grid.style.maxHeight = Math.round(rows * h + (rows - 1) * gap) + 'px';
      grid.classList.add('rows-set');
    };

    // Measure twice: once now, once after layout settles. The first pass runs
    // before the card images have sized, which reported tiles 10px taller and
    // left 2.1 rows showing instead of 2.
    apply();
    requestAnimationFrame(apply);
    const img = $(sel + ' .pick img');
    if (img && !img.complete) img.addEventListener('load', apply, { once: true });
  }

  /* Column count changes with width, which changes tile height. */
  let refitTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(refitTimer);
    refitTimer = setTimeout(() => {
      fitGridRows('#rip-grid', 2);
      fitGridRows('#add-grid', 3);
    }, 150);
  });

  /**
   * Card art, or a labelled placeholder when the source has none.
   * A handful of DON!! records come back with a null image; an <img> with an
   * empty src renders as an invisible gap that just looks like a bug.
   */
  function cardArt(card, extraClass) {
    const cls = extraClass ? ' ' + extraClass : '';
    const fl = artFlag(card);
    // A file exists, but it is the source's "coming soon" graphic wearing 30
    // different names. Drawing it would claim to show you a card it does not.
    if (!card.card_image || (fl && fl.kind === 0)) {
      return `<div class="noart${cls}" title="${esc(card.card_name)}">
        <span>no image</span></div>`;
    }
    return `<img class="${esc((extraClass || '').trim())}" src="${esc(card.card_image)}"
      alt="${esc(card.card_name)}" loading="lazy"
      onerror="this.outerHTML='&lt;div class=\\'noart${cls}\\'&gt;&lt;span&gt;no image&lt;/span&gt;&lt;/div&gt;'">`;
  }

  /** Rarity chip for a card thumbnail, sitting where the real card prints it. */
  function rarityChip(card) {
    const b = E.rarityBadge(card);
    return `<span class="rchip r-${esc(b.tone)}" title="${esc(b.label)}">` +
           `${b.star ? '<span class="star">★</span>' : ''}${esc(b.text)}</span>`;
  }

  /* ============================================================== DATA ==== */

  /**
   * DON!! cards come back in a different shape: no set_id, no card_set_id, and
   * the set only appears as a trailing code inside optcg_don_name, e.g.
   * "DON!! Card (Egghead) - The Azure Sea's Seven (OP14)".
   *
   * Reshaped here into the same record every other part of the app expects, so
   * nothing downstream needs to know DON!! cards are special.
   */
  function normaliseDons(rows) {
    if (!Array.isArray(rows)) return [];
    const out = [];

    // Fallback lookup by set NAME. The OP-16 alt-art DON!! is labelled
    // "DON!! Card (Alternate Art) - The Time of Battle" with no trailing code
    // at all, so code matching alone loses it entirely.
    const byName = {};
    for (const s of D.SETS) byName[s.name.toLowerCase()] = s.id;

    for (const d of rows) {
      const label = d.optcg_don_name || d.card_name || '';
      // Trailing "(CODE)" is the product it belongs to.
      const m = label.match(/\(([A-Z]{2,4}-?[A-Z0-9]{0,2})\)\s*$/);
      const code = m ? m[1] : null;
      let setId = code ? D.DON_SET_CODES[code] : null;

      if (!setId) {
        // " - <Set Name>" tail, with any trailing code stripped off.
        const tail = label.replace(/\s*\([^()]*\)\s*$/, '').split(' - ').pop();
        if (tail) setId = byName[tail.trim().toLowerCase()] || null;
      }

      // Which non-booster product is it from, if any?
      const product = D.DON_NON_BOOSTER.find(p => label.indexOf(p) > -1) || null;
      const booster = !!setId && !product;

      out.push({
        card_set_id: 'DON',
        card_image_id: d.card_image_id,
        card_name: d.card_name,
        // Unmapped DONs (promos, starter decks) are parked under their code so
        // they stay searchable instead of vanishing.
        set_id: setId || ('DON-' + (code || 'OTHER')),
        set_name: label,
        rarity: 'DON',
        market_price: d.market_price,
        inventory_price: d.inventory_price,
        card_color: '', card_type: 'DON!!',
        // 4 DON!! records ship with a null image upstream (incl. the OP-16
        // Gold alt-art). Normalised to '' so rendering can show a placeholder
        // rather than a blank hole.
        card_image: d.card_image || '',
        date_scraped: d.date_scraped,
        donBooster: booster,
        donProduct: product || (setId ? null : 'Promo or starter deck DON!!'),
        donVariant: /\(Gold\)/.test(d.card_name) ? 'Gold DON!!'
                  : /\(Silver\)/.test(d.card_name) ? 'Silver DON!!'
                  : /Manga/.test(d.card_name) ? 'Manga DON!!'
                  : /Alternate Art/.test(d.card_name) ? 'Alt Art DON!!' : 'DON!!'
      });
    }
    return out;
  }

  /* The card cache was 3,092 KB of a ~5 MB localStorage budget — 62% spent on
     one key, with the user's collection sharing the same quota.

     Four fields are removed on the way in:
       card_image (485 KB)  derivable from id — it IS the id in a fixed URL
       set_name             only when exactly derivable from D.SETS
       direct_low (133 KB)  null on every single card; TCGplayer never fills it
       high_price (112 KB)  polluted with $9,999 placeholder listings and
                            deliberately never displayed

     Everything still needed is rebuilt on read, so the rest of the app never
     learns this happened. */
  const IMG_BASE = 'https://tcgplayer-cdn.tcgplayer.com/product/';
  const CATALOG_SCHEMA = 5;

  function slimCard(c) {
    const o = Object.assign({}, c);
    delete o.card_image;
    const set = D.SETS.find(s => s.id === c.set_id);
    if (set && set.name === c.set_name) delete o.set_name;
    delete o.high_price; delete o.direct_low_price;
    // Only drop the image when it is exactly what we can rebuild.
    if (c.card_image !== IMG_BASE + c.id + '_400w.jpg') o.card_image = c.card_image;
    return o;
  }

  function fatCard(c) {
    if (c.card_image == null) c.card_image = IMG_BASE + c.id + '_400w.jpg';
    if (c.set_name == null) {
      const m = D.SETS.find(s => s.id === c.set_id);
      c.set_name = m ? m.name : c.set_id;
    }
    return c;
  }

  function cachedCatalog() {
    const cached = load(KEY.cards, null);
    // Schemas 2 and 3 have usable card identities, but need an online rebuild
    // for current set classification and names. Never borrow another source.
    return cached && Array.isArray(cached.rows) && cached.rows.length &&
      cached.feed?.source === SRC.base() && [2, 3, 4, CATALOG_SCHEMA].includes(cached.feed.schema)
      ? cached : null;
  }

  function useCachedCards(cached, stale) {
    const cards = cached.rows.map(c => fatCard({ ...c }));
    const products = cached.products || [];
    const feed = { ...cached.feed, stale: !!stale };
    applyCards(cards, cached.at, products, feed);
    S.loadFailures = [];
    if (!stale && cards[0].printing !== undefined) saveDailyPrices(feed, cards, products);
    return { fromCache: true };
  }

  async function fetchCards(force) {
    const cached = cachedCatalog();
    if (!force && [4, CATALOG_SCHEMA].includes(cached?.feed.schema)) return useCachedCards(cached, cached.feed.schema !== CATALOG_SCHEMA);
    // v2: one CSV per set from TCGCSV, through the Worker. source.js does the
    // parsing and shaping; this function only decides what to keep and when.
    //
    // New booster groups remain browsable without inventing pull rates.
    try {
      return await fetchCurrentCards(await SRC.loadUpdated());
    } catch (error) {
      if (cached && cached.feed.source === SRC.base()) return useCachedCards(cached, true);
      throw error;
    }
  }

  async function refreshCachedCards() {
    try {
      const updated = await SRC.loadUpdated();
      if (!updated) throw new Error('Feed update time unavailable');
      if (S.catalogFeed?.schema === CATALOG_SCHEMA && S.catalogFeed.updated === updated && S.catalogFeed.source === SRC.base() &&
          !S.loadFailures?.length && !S.catalogFeed.stale) return;
      return await fetchCurrentCards(updated);
    } catch (error) {
      if (!S.cards.length || S.catalogFeed?.source !== SRC.base()) throw error;
      S.catalogFeed = { ...S.catalogFeed, stale: true };
      return { fromCache: true };
    }
  }

  async function fetchCurrentCards(updated) {
    const source = SRC.base();
    const mock = SRC.isMock();
    const sets = await SRC.buildSets(D.SETS);
    const result = await SRC.loadAll(sets);
    const { cards, products, failed } = result;

    if (!cards.length) {
      throw new Error(failed.length
        ? `No cards loaded. First failure: ${failed[0].set} — ${failed[0].error}`
        : 'No cards returned by the data source');
    }

    // A partial load is worth keeping — 83 of 84 sets is far better than
    // nothing — but it must not be cached as if it were complete, or one bad
    // afternoon would freeze a hole in the data until the next manual refresh.
    const complete = failed.length === 0;
    let migrationPending = false;

    if (!complete) {
      // Several event groups share PROMO, and some decks share a set ID. Keep
      // missing rows conservatively in failed namespaces; fresh IDs win.
      const previous = S.catalogFeed?.source === source && S.cards.length
        ? { rows: S.cards, products: S.products, feed: S.catalogFeed } : cachedCatalog();
      // Older catalogs can misclassify a future booster as PROMO. Until a
      // complete refresh, its old namespace cannot identify which group failed.
      migrationPending = [2, 3, 4].includes(previous?.feed?.schema) || !!previous?.feed?.migrationPending;
      const failedSets = new Set(failed.map(f => f.set));
      const failedGroups = new Set(failed.filter(f => f.group != null).map(f => String(f.group)));
      const keepSaved = row => migrationPending || (row.groupId != null && failedGroups.size
        ? failedGroups.has(String(row.groupId)) : failedSets.has(row.set_id));
      const cardKeys = new Set(cards.map(E.cardKey));
      const productIds = new Set(products.map(p => String(p.id)));
      for (const card of previous?.rows || []) {
        if (keepSaved(card) && !cardKeys.has(E.cardKey(card))) {
          cards.push(fatCard({ ...card }));
          cardKeys.add(E.cardKey(card));
        }
      }
      for (const product of previous?.products || []) {
        if (keepSaved(product) && !productIds.has(String(product.id))) {
          products.push(product);
          productIds.add(String(product.id));
        }
      }
    }

    const at = new Date().toISOString();
    const groups = sets.map(set => ({ group: String(set.group), setId: set.id, name: set.catalogName || set.name,
      short: set.short, abbreviation: set.abbreviation || set.short, kind: set.kind, publishedOn: set.publishedOn || '',
      failed: failed.some(row => row.group != null ? String(row.group) === String(set.group) : row.set === set.id) }));
    const feed = { updated, mock, source, schema: CATALOG_SCHEMA, partial: !complete, migrationPending, groups };
    if (complete) save(KEY.cards, { at, rows: cards.map(slimCard), products, feed });
    applyCards(cards, at, products, feed);
    if (complete) saveDailyPrices(feed, cards, products);
    S.loadFailures = failed;
    return { fromCache: false, failed };
  }

  function saveDailyPrices(feed, cards, products) {
    S.historyWrite = OQ_HISTORY.record(feed, cards, products).catch(error => {
      console.warn('[optcg] could not save daily prices', error);
    });
    return S.historyWrite;
  }

  function applyCards(rows, at, products, feed) {
    S.fetchedAt = at;
    S.catalogFeed = feed;
    S.catalogGroups = feed?.groups || [];
    S.bySet = {};
    S.byKey = {};
    // Dedupe is kept even though productId is unique, because it costs nothing
    // and the cost of being wrong is a card counted twice in its slot pool,
    // which quietly skews that slot's average and every EV built on it.
    const deduped = [];
    for (const c of rows) {
      const k = E.cardKey(c);
      if (S.byKey[k]) continue;
      S.byKey[k] = c;
      deduped.push(c);
      (S.bySet[c.set_id] = S.bySet[c.set_id] || []).push(c);
    }
    S.cards = deduped;
    S.catalogIndex = null;

    // Sealed products, indexed by set. v1 had none of this — box prices were
    // hardcoded estimates in data.js.
    S.products = products || [];
    S.sealedBySet = {};
    for (const p of S.products) {
      (S.sealedBySet[p.set_id] = S.sealedBySet[p.set_id] || []).push(p);
    }

    S.browseSets = null;        // rebuilt lazily from the new card data
    invalidate();
  }

  /* Live sealed price for a set, or null when TCGplayer has no listing —
     a set can be sold out, or not on sale yet. Callers fall back to the
     estimate in data.js and mark it EST. */
  /* Share of a set's cards that carry a market price. */
  function pricedShare(setId) {
    const rows = S.bySet[setId] || [];
    if (!rows.length) return 0;
    let n = 0;
    for (const c of rows) if (c.market_price > 0) n++;
    return n / rows.length;
  }

  /* The newest set worth LANDING on.

     "Newest" alone is wrong. TCGplayer creates product records for a set
     before it has data: OP-17 arrives with 45 cards, 3 of them priced, and
     images that return 403 — so defaulting to it meant a first-time user
     opened the app on a grid of empty placeholders with no numbers. Walk back
     from the newest until a set has enough real data to be worth showing. */
  function defaultSetId(sets) {
    if (!sets || !sets.length) return null;
    for (let i = sets.length - 1; i >= 0; i--) {
      if (pricedShare(sets[i].id) >= 0.5) return sets[i].id;
    }
    return sets[sets.length - 1].id;
  }

  function sealedPrice(setId, kind) {
    // Called from boxPrice, which renders before the first load completes.
    const list = (S.sealedBySet && S.sealedBySet[setId]) || [];
    const hit = list.find(p => p.kind === kind && p.market_price > 0);
    return hit ? hit.market_price : null;
  }

  /* Wrong-artwork flagging is GONE in v2, and that is the point.
     optcgapi stored one picture per card NUMBER, so 55 cards were served
     another printing's artwork and 30 more got a "coming soon" placeholder;
     imgflags.js existed to own up to that. TCGplayer stores one picture per
     PRODUCT, so OP-16 Vista and Vista (TR) are different files — verified.
     Nothing left to flag, so the flag is deleted rather than left returning
     null forever. */
  const artFlag = () => null;
  const artFlagText = () => '';

  /**
   * Booster products only. Everything that computes odds, box EV or supply
   * signals uses this — a starter deck has no pull rate and a judge card
   * cannot come out of a pack.
   */
  function liveSets() {
    return D.SETS.filter(s => (S.bySet[s.id] || []).length > 0);
  }

  /**
   * Every product with cards, including starter decks and promos, for
   * browsing and collecting. Built from the fetched data rather than a
   * hardcoded list so new decks appear without a code change.
   */
  function browseSets() {
    if (S.browseSets) return S.browseSets;

    const extra = [];
    const seen = {};
    for (const c of S.cards) {
      if (!c.productKind || seen[c.set_id]) continue;
      seen[c.set_id] = true;
      extra.push({
        id: c.set_id,
        name: c.productKind === 'promo' ? 'Promos, winners, judge & event cards'
                                        : (c.set_name || c.set_id),
        short: c.productKind === 'promo' ? 'PROMO' : c.set_id.replace('-', ''),
        kind: c.productKind
      });
    }
    extra.sort((a, b) => a.kind === b.kind ? a.id.localeCompare(b.id)
                                           : (a.kind === 'promo' ? -1 : 1));
    S.browseSets = liveSets().concat(extra);
    return S.browseSets;
  }

  /* ========================================================== RIP vs BUY == */

  const poolOf = setId => indexFor(setId).all;

  /**
   * Every card in a product, for browsing and collecting — including the ones
   * that can never be pulled. buildSetIndex deliberately drops promos, box
   * toppers and non-booster DON!!, which is right for odds and wrong for a
   * collection: you still own the judge card.
   */
  function browsePool(setId) {
    const meta = setMeta(setId);
    if (meta && meta.kind && meta.kind !== 'booster') {
      const ck = 'browse|' + setId;
      if (S.indexCache[ck]) return S.indexCache[ck];
      /* Same unpriced-card problem as buildSetIndex, minus the slots: promos
         and deck cards have no pull slot to average over, so the proxy is the
         average of priced cards sharing the same printed RARITY in this group.
         An unpriced SEC then ranks with the other SECs instead of below every
         common in the set. */
      const rows = (S.bySet[setId] || []).map(c => ({
        card: c, key: E.cardKey(c), price: priceOf(c),
        slot: null, variantLabel: E.classify(c).variantLabel || null
      }));
      const byRarity = {};
      for (const r of rows) {
        if (!(r.price > 0)) continue;
        const k = r.card.rarity || '?';
        (byRarity[k] = byRarity[k] || []).push(r.price);
      }
      // Same fallback as buildSetIndex: a rarity where nothing is priced would
      // otherwise average to zero and sink every card in it.
      const allPriced = rows.filter(r => r.price > 0).map(r => r.price);
      const groupAvg = allPriced.length
        ? allPriced.reduce((x, y) => x + y, 0) / allPriced.length : 0;
      const avgFor = k => {
        const a = byRarity[k];
        return a && a.length ? a.reduce((x, y) => x + y, 0) / a.length : groupAvg;
      };
      for (const r of rows) {
        r.unpriced = !(r.price > 0);
        r.sortPrice = r.unpriced ? avgFor(r.card.rarity || '?') : r.price;
      }
      rows.sort((a, b) => b.sortPrice - a.sortPrice);
      S.indexCache[ck] = rows;
      return rows;
    }
    const idx = indexFor(setId);
    // Booster sets: pullable cards first, then the excluded ones so a box
    // topper you own is still findable.
    return idx.all.concat(idx.excluded.map(x => {
      const price = priceOf(x.card);
      return { card: x.card, key: E.cardKey(x.card), price,
               unpriced: !(price > 0), sortPrice: price,
               slot: null, variantLabel: x.reason || null };
    }));
  }

  /**
   * With no query, show the selected set's pack pool.
   *
   * With a query, search EVERY set — because a card's number does not tell you
   * which pack it comes out of. OP08-106 Nami (SP) is pulled from OP-09 boxes,
   * so hunting for it inside OP-08 finds nothing. Searching only the open set
   * hides exactly the cards people go looking for.
   */
  /** Everything in scope, before the rarity and colour filters are applied. */
  function ripBasePool() {
    const q = S.ripSearch.trim().toLowerCase();
    let rows;
    if (!q) {
      rows = poolOf(S.ripSet);
    } else {
      rows = [];
      for (const s of liveSets()) {
        for (const e of poolOf(s.id)) {
          if (e.card.card_name.toLowerCase().includes(q) ||
              e.card.card_set_id.toLowerCase().includes(q)) {
            rows.push(Object.assign({ fromSet: s.id }, e));
          }
        }
      }
    }
    return rows;
  }

  const isBoosterSet = id => D.SETS.some(s => s.id === id);

  function ripCardOptions() {
    const q = S.ripSearch.trim().toLowerCase();
    const slot = S.ripRarity || 'all';
    let rows;

    if (!q) {
      rows = browsePool(S.ripSet);
    } else {
      // Search spans EVERY group — boosters, decks and promos alike.
      rows = [];
      for (const s of browseSets()) {
        for (const e of browsePool(s.id)) {
          if (e.card.card_name.toLowerCase().includes(q) ||
              e.card.card_set_id.toLowerCase().includes(q)) {
            rows.push(Object.assign({ fromSet: s.id }, e));
          }
        }
      }
    }
    // Chase tiers are what you actually hunt; commons make the list unusable.
    if (slot === 'chase') rows = rows.filter(e =>
      ['SEC', 'ALT', 'SP', 'MANGA', 'ULTRA', 'TR'].indexOf(e.slot) > -1);
    else if (slot !== 'all') rows = rows.filter(e => e.slot === slot);

    // Colour stacks with rarity rather than replacing it. Multicolour cards
    // match every colour they contain, which is how a player thinks about them.
    const col = S.ripColor || 'all';
    if (col !== 'all') {
      rows = rows.filter(e => hasColor(e.card, col));
    }

    // Sort on the same key the pools use, so an unpriced chase keeps its
    // place instead of dropping to the bottom the moment a filter is applied.
    rows.sort((a, b) => (b.sortPrice != null ? b.sortPrice : b.price)
                      - (a.sortPrice != null ? a.sortPrice : a.price));
    return rows;
  }

  /** Could this card have come out of a booster pack at all? */
  function isPullable(key) {
    const card = S.byKey[key];
    if (!card) return false;
    const meta = D.SETS.find(s => s.id === card.set_id);
    return !!meta && E.classify(card).slot !== null;
  }

  const hasColor = (card, color) =>
    (card.card_color || '').split(/\s+/).indexOf(color) > -1;

  /**
   * Both filters stack, so each is counted against the OTHER's current
   * selection — picking Red then opening Rarity shows how many Red alt arts
   * exist, not how many alt arts exist overall.
   */
  function renderRarityFilter() {
    const raritySel = $('#rip-rarity'), colorSel = $('#rip-color');
    if (!raritySel || !colorSel) return;

    const base = ripBasePool();
    const color = S.ripColor || 'all';
    const slot = S.ripRarity || 'all';
    const chaseKeys = ['SEC', 'ALT', 'SP', 'MANGA', 'ULTRA', 'TR'];

    // ---- rarity options, counted within the chosen colour
    const forRarity = color === 'all' ? base : base.filter(e => hasColor(e.card, color));
    const rCounts = {};
    for (const e of forRarity) rCounts[e.slot] = (rCounts[e.slot] || 0) + 1;
    const chaseCount = chaseKeys.reduce((s, k) => s + (rCounts[k] || 0), 0);

    const rOpts = [
      `<option value="all">All rarities (${forRarity.length})</option>`,
      `<option value="chase">Chase only (${chaseCount})</option>`
    ];
    for (const sl of D.SLOTS) {
      if (!rCounts[sl.key]) continue;                 // hide what is not there
      rOpts.push(`<option value="${esc(sl.key)}">${esc(sl.label)} (${rCounts[sl.key]})</option>`);
    }
    raritySel.innerHTML = rOpts.join('');
    raritySel.value = slot;
    // The chosen rarity may not exist in this colour — fall back rather than
    // silently showing an empty grid.
    if (raritySel.value !== slot) { S.ripRarity = 'all'; raritySel.value = 'all'; }

    // ---- colour options, counted within the chosen rarity
    const forColor = slot === 'all' ? base
      : slot === 'chase' ? base.filter(e => chaseKeys.indexOf(e.slot) > -1)
      : base.filter(e => e.slot === slot);
    const cCounts = {};
    for (const e of forColor) {
      for (const c of D.COLORS) if (hasColor(e.card, c)) cCounts[c] = (cCounts[c] || 0) + 1;
    }
    const cOpts = [`<option value="all">All colours (${forColor.length})</option>`];
    for (const c of D.COLORS) {
      if (!cCounts[c]) continue;
      cOpts.push(`<option value="${esc(c)}">${esc(c)} (${cCounts[c]})</option>`);
    }
    colorSel.innerHTML = cOpts.join('');
    colorSel.value = color;
    if (colorSel.value !== color) { S.ripColor = 'all'; colorSel.value = 'all'; }
  }

  function renderRipControls() {
    /* Every group, not just the 22 rippable boosters.

       This tab is where you look a card up, and until now it could only see
       booster sets — so starter decks, promos, judge and winner cards, event
       packs, Dash Packs and anniversary sets were all unreachable, even though
       the app had already loaded them. 6,798 cards were in memory and 3,600 of
       them could not be found. */
    const sets = browseSets();
    if (!S.ripSet || !sets.some(s => s.id === S.ripSet)) S.ripSet = defaultSetId(liveSets());

    // A set TCGplayer has created but not populated is marked, so choosing it
    // and finding empty art and no numbers is an informed decision rather than
    // a bug you have to diagnose.
    $('#rip-set').innerHTML = sets.map(s =>
      `<option value="${esc(s.id)}"${s.id === S.ripSet ? ' selected' : ''}>${
        esc(s.short)} · ${esc(s.name)}${
        isBoosterSet(s.id) && pricedShare(s.id) < 0.5 ? ' — no data yet' : ''}</option>`
    ).join('');

    const thin = isBoosterSet(S.ripSet) && pricedShare(S.ripSet) < 0.5;
    const note = $('#rip-thin');
    if (note) {
      note.innerHTML = thin
        ? `<div class="note warn small" style="margin-bottom:10px">
             <b>${esc(setShort(S.ripSet))} has almost no data yet.</b> TCGplayer lists the cards
             but has not published prices or artwork for most of them, so odds and value here
             are not meaningful. Nothing is broken — the set is simply too new.</div>`
        : '';
    }

    renderRarityFilter();
    const opts = ripCardOptions();
    if (!S.ripCard || !opts.some(o => o.key === S.ripCard)) S.ripCard = opts.length ? opts[0].key : null;

    // A card game deserves card art, not a 155-row text dropdown. Same grid
    // component as the collection picker, so both places behave identically.
    const searching = !!S.ripSearch.trim();
    $('#rip-count').textContent = opts.length
      ? opts.length + (searching ? ' across all sets' : ' cards') : '';

    /* A listbox, not a pile of divs.

       These were <div class="pick"> with a click handler: no tabindex, no
       role, no accessible name — the card name lived only in `title`. Picking
       a card is the whole point of this tab and it was mouse-only, and silent
       to a screen reader.

       Roving tabindex rather than tabindex="0" on all 150: making every tile a
       tab stop would put 150 presses between the filters and the rest of the
       page. One stop enters the grid, arrows move inside it — the standard
       listbox pattern.

       The aria-label carries everything the tile shows visually plus the name,
       so the <img> inside stays alt="" on purpose: labelling both would make a
       screen reader announce the card twice. */
    const grid = $('#rip-grid');
    grid.setAttribute('role', 'listbox');
    grid.setAttribute('aria-label', 'Cards' + (searching ? ' matching your search' : ' in this set'));

    /* The cap used to be a bare slice(0, 150) with nothing said about it.

       Cards are sorted by price descending, so the cull always fell on the
       CHEAPEST — and an unpriced card sorts as $0. That is exactly backwards
       for a chase: OP-13's Red Super Alternate Art Luffy and Ace have no
       market price yet because they barely trade, so they sorted last and were
       cut, while the app cheerfully said "177 cards". Across the catalogue
       2,951 cards were unreachable this way, 2,322 of them promos.

       Still capped, because PROMO is 2,472 tiles and rendering every image at
       once is slow — but the count is now honest and the rest is one click. */
    const limit = S.gridLimit;
    const shown = Math.min(opts.length, limit);
    grid.innerHTML = opts.slice(0, limit).map(e => {
      const fl = artFlag(e.card);
      const selected = e.key === S.ripCard;
      const from = e.fromSet
        ? (isBoosterSet(e.fromSet) ? ', pulled from ' + setShort(e.fromSet) + ' packs'
                                   : ', from ' + setShort(e.fromSet))
        : '';
      const label = `${e.card.card_name}${e.variantLabel ? ', ' + e.variantLabel : ''}` +
                    `, ${e.card.card_set_id}, ${e.unpriced ? 'no market price yet' : E.money(e.price)}${from}` +
                    `${fl ? '. ' + artFlagText(fl) : ''}`;
      return `
      <div class="pick${selected ? ' sel' : ''}${fl ? ' badart' : ''}"
           role="option"
           aria-selected="${selected}"
           tabindex="${selected ? '0' : '-1'}"
           aria-label="${esc(label)}"
           data-key="${esc(e.key)}"
           data-set="${esc(e.fromSet || S.ripSet)}">
        ${cardArt(e.card)}
        <div class="pmeta"><span class="pp${e.unpriced ? ' nopx' : ''}">${
          e.unpriced ? 'no price' : E.money(e.price)}</span>${rarityChip(e.card)}</div>
        <div class="pn">${searching ? esc(setShort(e.fromSet)) + ' · ' : ''}${esc(e.card.card_set_id)}</div>
      </div>`;
    }).join('') || `<div class="small muted">No cards match.</div>`;

    const more = $('#rip-more');
    if (more) {
      more.innerHTML = opts.length > shown
        ? `<button class="btn ghost small" id="rip-showall">
             Showing ${shown} of ${opts.length} — show the rest</button>`
        : '';
      const b = $('#rip-showall');
      if (b) b.addEventListener('click', () => { S.gridLimit = Infinity; renderRip(); });
    }

    // Nothing selected yet (an empty filter, say) still needs a way in.
    if (!grid.querySelector('.pick[tabindex="0"]')) {
      const first = grid.querySelector('.pick');
      if (first) first.tabIndex = 0;
    }

    const pickCard = el => {
      if (el.dataset.key === S.ripCard) return;
      // A search hit may live in a different set's pool — follow it there, or
      // the odds lookup would run against the wrong box.
      if (el.dataset.set && el.dataset.set !== S.ripSet) S.ripSet = el.dataset.set;
      S.ripCard = el.dataset.key;
      renderRip();
      const sel = $('#rip-grid .pick.sel');
      if (sel) sel.scrollIntoView({ block: 'nearest' });

      /* On a phone the answer renders ~800px below the fold, so tapping a card
         looked like it did nothing until you scrolled most of a screen. On a
         wide layout the panel is already beside the grid, so scrolling there
         would yank the page for no reason — hence the width check, not a
         blanket scroll. */
      if (window.matchMedia('(max-width: 860px)').matches) {
        const out = $('#rip-out');
        if (out) {
          const before = window.scrollY;
          out.scrollIntoView({ behavior: 'smooth', block: 'start' });
          // Smooth scrolling is a silent no-op in some engines — measured here,
          // where it left scrollY at 0 while a plain call moved 771px. Landing
          // the user nowhere is far worse than landing them there abruptly, so
          // if nothing has moved shortly after, do it the guaranteed way.
          setTimeout(() => {
            if (Math.abs(window.scrollY - before) < 8) {
              out.scrollIntoView({ block: 'start' });
            }
          }, 350);
        }
      }
    };

    $$('#rip-grid .pick').forEach(el => el.addEventListener('click', () => pickCard(el)));

    /* Keyboard operation of the grid.

       Enter/Space select, arrows move. Arrow keys only move FOCUS and the
       roving tabindex — they do not select, so arrowing across 150 cards does
       not re-render the odds panel 150 times. Home/End jump to the ends, which
       matters when the grid is the whole set. */
    const gridEl = $('#rip-grid');
    if (gridEl) gridEl.addEventListener('keydown', ev => {
      const tile = ev.target.closest('.pick');
      if (!tile) return;

      if (ev.key === 'Enter' || ev.key === ' ' || ev.key === 'Spacebar') {
        ev.preventDefault();
        pickCard(tile);
        return;
      }

      const tiles = [...gridEl.querySelectorAll('.pick')];
      const i = tiles.indexOf(tile);
      if (i < 0) return;

      // Column count comes from the rendered grid, so Up/Down move a visual
      // row rather than a guessed one — the grid reflows between phone and
      // desktop and a hardcoded stride would jump to the wrong card.
      const cols = Math.max(1, getComputedStyle(gridEl).gridTemplateColumns.split(' ').filter(Boolean).length);

      let next = null;
      if (ev.key === 'ArrowRight') next = tiles[i + 1];
      else if (ev.key === 'ArrowLeft') next = tiles[i - 1];
      else if (ev.key === 'ArrowDown') next = tiles[Math.min(i + cols, tiles.length - 1)];
      else if (ev.key === 'ArrowUp') next = tiles[Math.max(i - cols, 0)];
      else if (ev.key === 'Home') next = tiles[0];
      else if (ev.key === 'End') next = tiles[tiles.length - 1];
      else return;

      if (!next) return;
      ev.preventDefault();
      tile.tabIndex = -1;
      next.tabIndex = 0;
      next.focus();
      next.scrollIntoView({ block: 'nearest' });
    });

    fitGridRows('#rip-grid', 2);
  }

  /**
   * Verdict from odds and price alone — no box cost, no resale assumptions.
   *
   * The question "should I rip or buy this card" really only needs two facts:
   * how many packs it takes to expect one, and what the card costs. Thresholds
   * are in boxes because that is the unit you actually buy in.
   */
  function oddsVerdict(expectedPacks, packsPerBox, single) {
    const boxes = expectedPacks / packsPerBox;
    if (single < 2)  return { code: 'TRIVIAL',  title: 'NOT A CHASE' };
    if (boxes <= 2)  return { code: 'RIP',      title: 'RIP FOR IT' };
    if (boxes <= 10) return { code: 'COINFLIP', title: 'YOUR CALL' };
    return { code: 'BUY', title: 'BUY THE SINGLE' };
  }

  /* Everything sealed for the current set: what it costs, whether a case beats
     boxes, what the cards inside are worth, and the products v1 could not see
     at all (Double Pack Sets, sleeved packs, DON!! packs). */
  function renderSealed() {
    const out = $('#sealed-out');
    if (!out) return;
    const setId = S.ripSet;
    const list = (S.sealedBySet[setId] || []).filter(p => p.market_price > 0);

    if (!list.length) {
      out.innerHTML = `<div class="panel" style="margin-bottom:18px"><div class="panel-b small muted">
        No sealed product listed for ${esc(setShort(setId))} — usually means it is sold out
        or not on sale yet. Box price falls back to the estimate in settings.</div></div>`;
      return;
    }

    const deal = caseDeal(setId);
    const idx = indexFor(setId);
    const cfg = configFor(setId);
    const evBox = idx ? E.evaluate(idx, cfg).evBox : null;
    const box = sealedPrice(setId, 'box');

    // Order the way you would actually shop: biggest commitment first.
    const rank = { case: 0, box: 1, display: 2, deck: 3, sleevedpack: 4, pack: 5, other: 6 };
    list.sort((a, b) => (rank[a.kind] ?? 9) - (rank[b.kind] ?? 9) || b.market_price - a.market_price);

    const dealBox = !deal ? '' : `
      <div class="verdict ${deal.verdict === 'case' ? 'RIP' : deal.verdict === 'boxes' ? 'BUY' : 'COINFLIP'}"
           style="text-align:left;margin-bottom:14px">
        <div class="lbl">Case or boxes</div>
        <div class="big">${
          deal.verdict === 'case'  ? `Buy the case — ${E.pct(deal.saving, 0)} cheaper per box`
        : deal.verdict === 'boxes' ? `Buy boxes — the case costs ${E.pct(-deal.saving, 0)} more per box`
        :                            'Either — under 5% apart'}</div>
        <div class="sub">
          A case is <b>${E.money(deal.case)}</b> for <b>${deal.per}</b> boxes, so
          <b>${E.money(deal.perBox)}</b> each against <b>${E.money(deal.box)}</b> buying singly.
          ${boxesPerCase(setId) === DEFAULT_PER_CASE
            ? `<span class="muted">Assumes ${DEFAULT_PER_CASE} boxes per case — change it in Settings if this product differs.</span>` : ''}
        </div>
      </div>`;

    // The comparison you asked for: two measured numbers, no projection.
    const evBlock = (box && evBox != null) ? `
      <div class="grid g-2" style="gap:12px;margin-bottom:12px">
        ${stat('Box costs', E.money(box), 'live TCGplayer market')}
        ${stat('Cards inside are worth', E.money(evBox),
               'modelled from pull rates', evBox >= box ? 'hero' : '')}
      </div>
      <div class="small muted" style="margin-bottom:14px;line-height:1.5">
        ${evBox >= box
          ? `The cards model out <b class="up">${E.money(evBox - box)}</b> above what the box costs.`
          : `The box costs <b class="down">${E.money(box - evBox)}</b> more than the cards model out to.`}
        Both numbers are real, but they are not the same kind of number: the box price is
        what the market charges today, the card value is an <em>average</em> across the
        whole set — most boxes land under it, a few far above. It also assumes you sell
        everything at market, which no one does.
      </div>` : '';

    out.innerHTML = `
      <div class="panel" data-collapse="sealed" data-collapse-mobile style="margin-bottom:18px">
        <div class="panel-h"><h2>Sealed — ${esc(setShort(setId))}</h2>
          <span class="small muted" style="margin-left:auto">${list.length} product${list.length === 1 ? '' : 's'}</span>
        </div>
        <div class="panel-b">
          ${dealBox}
          ${evBlock}
          <div class="tbl-scroll"><table class="tbl">
            <thead><tr><th>Product</th><th class="num">Market</th><th class="num">Lowest</th><th>Price history</th><th></th></tr></thead>
            <tbody>${list.map(p => `
              <tr>
                <td>${esc(p.name)}</td>
                <td class="num" data-l="Market price"><b>${E.money(p.market_price)}</b></td>
                <td class="num muted" data-l="Lowest listing">${p.low_price ? E.money(p.low_price) : '—'}</td>
                <td data-l="Price history"><button class="btn small" type="button" data-sealed-history="${esc(p.id)}">Chart</button></td>
                <td class="num">${p.buy_url
                  ? `<a class="btn ghost small" href="${esc(p.buy_url)}" target="_blank" rel="noopener nofollow">Buy</a>`
                  : ''}</td>
              </tr>`).join('')}
            </tbody>
          </table></div>
        </div>
      </div>`;
    out.querySelectorAll('[data-sealed-history]').forEach(button => button.addEventListener('click', () => {
      const product = list.find(item => String(item.id) === button.dataset.sealedHistory);
      const dialog = $('#sealed-history-dialog');
      $('#sealed-history-title').textContent = product.name;
      dialog.showModal();
      const chart = $('#sealed-history-chart');
      if (product.printing == null) chart.textContent = 'Refresh card data to identify this product for the chart.';
      else showPriceHistory(chart, product.id, [product.printing]);
    }));
    wireCollapsibles();
  }

  /* The card page for anything you cannot pull from a pack.

     Same layout as the odds page minus the probability block: art, rarity,
     both prices, the supply read and a buy link. Everything you would want
     when price-checking a promo or a starter-deck card. */
  function renderPriceOnlyCard(out, why) {
    const card = S.byKey[S.ripCard];
    if (!card) { out.innerHTML = panelMsg('Pick a card.'); return; }

    const sig    = E.spreadSignal(card);
    const single = priceOf(card);
    const owned  = ownedSummary(S.ripCard);
    const badge  = E.rarityBadge(card);
    const origin = card.originSet ? ' · ' + card.originSet : '';

    out.innerHTML = `
      <div class="panel" style="margin-bottom:18px">
        <div class="panel-b">
          <div class="cardhero">
            ${card.card_image
              ? `<img src="${esc(card.card_image)}" alt="${esc(card.card_name)}" loading="lazy"
                     class="zoomable" id="hero-img" tabindex="0" role="button" title="Click to enlarge">`
              : `<div class="noart" id="hero-img"><span>no image<br>available</span></div>`}
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                <span class="tag">${esc(badge.label || badge.text)}</span>
                <span class="mono small muted">${esc(card.card_set_id || '')}</span>
                ${owned ? `<span class="tag" style="color:var(--up);border-color:#2a6b4a">✓ you own ${owned.qty}</span>` : ''}
              </div>
              <h3 class="cardtitle" title="${esc(card.card_name)}">${esc(card.card_name)}</h3>
              <div class="small muted setline">${esc(setShort(card.set_id))}${esc(origin)}</div>

              <div class="grid g-2" style="gap:12px;margin:12px 0 8px">
                ${stat('Market price', E.money(single), 'recent sold average')}
                ${stat('Lowest listing', sig ? E.money(sig.inventory) : '—',
                       sig ? 'cheapest listed now' : 'no listing data')}
              </div>
              ${sig ? `<div class="small muted" style="margin-bottom:14px">
                Listing is <b>${E.pct(sig.ratio, 0)}</b> of market — <b>${esc(sig.state)}</b> supply.</div>` : ''}
              ${card.buy_url ? `<a class="btn primary" href="${esc(card.buy_url)}" target="_blank"
                   rel="noopener nofollow" style="display:inline-block">View on TCGplayer</a>` : ''}
            </div>
          </div>

          <div class="note small" style="margin-top:16px">
            <b>No pack odds for this card.</b>
            ${esc(why || 'It comes from a starter deck, promo, event or other sealed product rather than a booster pack, so there is nothing to calculate odds against.')}
            Price and supply above are live.
          </div>
        </div>
      </div>`;

    const hero = $('#hero-img');
    if (hero && card.card_image) {
      hero.addEventListener('click', () => openLightbox(card));
      hero.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLightbox(card); }
      });
    }
  }

  function renderRip() {
    renderRipControls();
    renderSealed();
    const out = $('#rip-out');

    if (!S.ripSet || !S.ripCard) {
      out.innerHTML = panelMsg('Pick a card to see its odds and price trend.');
      return;
    }

    /* A promo, a deck card or a box topper has no pack odds — there is no pack.
       That used to dead-end on "not in this set's pack pool", which is true and
       useless: you came to look the card up, and the price is the answer. Show
       the card and its market data, and say plainly why there are no odds. */
    if (!isBoosterSet(S.ripSet)) { renderPriceOnlyCard(out); return; }

    const idx  = indexFor(S.ripSet);
    const cfg  = configFor(S.ripSet);
    const prob = E.perPackProbability(idx, cfg, S.ripCard);

    if (!prob) { renderPriceOnlyCard(out, 'This card is in the set but not in its pack pool — a box topper, promo insert or similar.'); return; }

    const card   = prob.entry.card;
    const single = prob.entry.price;
    const packs  = cfg.packsPerBox;

    if (prob.impossible) {
      out.innerHTML = panelMsg(
        `<b>${esc(card.card_name)}</b> sits in the <b>${esc(prob.slot)}</b> slot, which your current pull
         rates set to zero per box — so it cannot be pulled from this product at all.
         If that is wrong, raise it in Settings.`);
      return;
    }

    const expectedPacks = 1 / prob.p;
    const packsFor = q => Math.log(1 - q) / Math.log(1 - prob.p);
    const packs90 = packsFor(0.9);
    const pPerBox = 1 - Math.pow(1 - prob.p, packs);
    const boxesToHit = expectedPacks / packs;

    const v = oddsVerdict(expectedPacks, packs, single);

    const verdictLine =
      v.code === 'TRIVIAL'
        ? `At <b>${E.money(single)}</b> this card costs about the same as a pack. There is no chase to run —
           buy it, and rip for the cards actually worth hunting.`
      : v.code === 'RIP'
        ? `About <b>${boxesToHit.toFixed(1)} boxes</b> to expect one. That is well inside normal ripping,
           so you will run into it on your own.`
      : v.code === 'COINFLIP'
        ? `About <b>${boxesToHit.toFixed(1)} boxes</b> to expect one. Reachable if you were opening this set
           anyway — a bad plan if you are only after this card.`
        : `About <b>${Math.round(boxesToHit)} boxes</b> to expect one, and <b>${Math.round(packs90 / packs)}</b>
           to be 90% sure. Those are lottery odds. At <b>${E.money(single)}</b>, buy it.`;

    const owned = ownedSummary(S.ripCard);
    const sig = E.spreadSignal(card);
    const fitNote = configWarning(idx, cfg);
    const heroFlag = artFlag(card);

    out.innerHTML = `
      <div class="panel" style="margin-bottom:18px">
        <div class="panel-b">
          <div class="cardhero">
            ${card.card_image && !(heroFlag && heroFlag.kind === 0)
              ? `<img src="${esc(card.card_image)}" alt="${esc(card.card_name)}" loading="lazy"
                     class="zoomable${heroFlag ? ' badart-img' : ''}" id="hero-img" tabindex="0" role="button"
                     title="Click to enlarge">`
              : `<div class="noart" id="hero-img" title="${esc(card.card_name)} — no image in the source data">
                   <span>no image<br>available</span></div>`}
            <div style="flex:1;min-width:0">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                <span class="tag slot-${esc(prob.slot)}">${esc(prob.entry.variantLabel || (D.RARITY[prob.slot] || {}).label || prob.slot)}</span>
                <span class="mono small muted">${esc(card.card_set_id)}</span>

                ${owned ? `<span class="tag" style="color:var(--up);border-color:#2a6b4a">✓ you own ${owned.qty}</span>` : ''}
                ${heroFlag
                  ? `<span class="tag est" title="${esc(artFlagText(heroFlag))}">⚠ ${
                       heroFlag.kind === 0 ? 'no artwork in source' : 'artwork is not this card'}</span>`
                  : ''}
              </div>
              <h3 class="cardtitle" title="${esc(card.card_name)}">${esc(card.card_name)}</h3>
              <div class="small muted setline">
                ${esc(setShort(S.ripSet))} · ${esc(setName(S.ripSet))}
                ${reprintNote(card, S.ripSet)}
              </div>
              ${heroFlag ? `<div class="artwarn">${esc(artFlagText(heroFlag))}</div>` : ''}

              <div class="grid g-2" style="gap:12px;margin-bottom:8px">
                ${stat('Market price', E.money(single),
                       'recent sold average, near mint')}
                ${stat('Lowest listing', sig ? E.money(sig.inventory) : '—',
                       sig ? 'cheapest listed now · condition unknown' : 'no listing data')}
              </div>
              <div class="small muted" style="margin-bottom:14px;line-height:1.5">
                ${sig ? `Listing is <b>${E.pct(sig.ratio, 0)}</b> of market — <b>${esc(sig.state)}</b> supply. ` : ''}
                ${card.alt_printing ? `<br><b>${esc(card.alt_printing.printing)} printing:</b> ` +
                  `${E.money(card.alt_printing.market)}` +
                  ` <span class="muted">— TCGplayer lists both under one product id; the figure above is the Normal printing.</span>` : ''}
                <span title="Market price is TCGplayer's weighted average of recent completed sales. The listing is the cheapest copy for sale right now — no condition breakdown is published, so it is whatever the seller listed. The gap between them widens with price: at $500+ the median card is listed AT or above its sold average.">
                  Why these differ ⓘ</span>
              </div>
              ${card.buy_url ? `
                <a class="btn primary" href="${esc(card.buy_url)}" target="_blank" rel="noopener nofollow"
                   style="margin-bottom:14px;display:inline-block">View on TCGplayer</a>` : ''}

              <div class="verdict ${v.code}" style="text-align:left">
                <div class="lbl">Verdict</div>
                <div class="big">${v.title}</div>
                <div class="sub">${verdictLine}</div>
                ${owned ? `<div class="sub muted" style="margin-top:9px;font-size:12.5px">
                  You already have <b>${owned.qty}</b> in ${esc(owned.where)}.</div>` : ''}
              </div>
            </div>
          </div>
        </div>
      </div>

      <div class="grid g-3" style="margin-bottom:18px">
        ${stat('Odds per pack', E.odds(prob.p), `${E.pct(prob.p, 3)} · ${prob.poolSize} cards share the ${esc(prob.slot)} slot`)}
        ${stat('Chance per box', E.pct(pPerBox), `${packs} packs per box`)}
        ${stat('Boxes to 90% odds', Math.ceil(packs90 / packs).toLocaleString(), `${Math.round(packs90).toLocaleString()} packs`)}
      </div>

      ${fitNote}

      <div class="note small" style="margin-top:18px">
        Odds assume every card in the <b>${esc(prob.slot)}</b> slot is equally likely — Bandai does not publish
        per-card weighting, so nobody can do better than that. Real boxes are also not independent:
        hits are distributed per box, which makes a single box slightly more predictable than this model,
        and a long chase across many boxes slightly less.
      </div>`;

    const hero = $('#hero-img');
    // A placeholder has nothing to enlarge, so it is not made clickable.
    if (hero && card.card_image) {
      hero.addEventListener('click', () => openLightbox(card));
      hero.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLightbox(card); }
      });
    }
  }

  /* ---- full-size card view ---------------------------------------------- */
  function openLightbox(card) {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="modal-bg lightbox" id="lb">
        <figure class="lb-fig">
          <img src="${esc(card.card_image)}" alt="${esc(card.card_name)}"
               onerror="this.style.visibility='hidden'">
          <figcaption>
            <b>${esc(card.card_name)}</b>
            <span>${esc(card.card_set_id)} · ${esc(setName(card.set_id))}</span>
          </figcaption>
        </figure>
        <button class="lb-close" id="lb-close" aria-label="Close">×</button>
      </div>`;

    const close = () => {
      root.innerHTML = '';
      document.removeEventListener('keydown', onKey);
      const hero = $('#hero-img');
      if (hero) hero.focus();          // put focus back where it came from
    };
    const onKey = e => { if (e.key === 'Escape') close(); };

    document.addEventListener('keydown', onKey);
    $('#lb-close').addEventListener('click', close);
    // Click the backdrop to dismiss, but not the card itself.
    $('#lb').addEventListener('click', e => { if (e.target.id === 'lb') close(); });
    $('#lb-close').focus();
  }

  /**
   * A card numbered for one set but pulled from another's packs.
   *
   * This is normal — SP and reprint chases are seeded into later sets — but it
   * is genuinely confusing, because looking for OP08-106 Nami (SP) inside OP-08
   * finds nothing: it comes out of OP-09 boxes. Say so on the card rather than
   * letting the number and the set silently disagree.
   */
  function reprintNote(card, setId) {
    // DON!! cards carry no set number, so there is nothing to disagree about.
    if (card.rarity === 'DON') return '';
    const numbered = (card.card_set_id || '').split('-')[0];
    const from = String(setId).replace('-', '').replace(/EB0?4$/, '');
    if (!numbered || numbered === from) return '';
    return `<br><span class="tag est" style="margin-top:5px;display:inline-block">
      numbered ${esc(numbered)} · pulled from ${esc(setShort(setId))} packs</span>`;
  }

  /** Do I already own this card, and where? Drives the "you own N" badge. */
  function ownedSummary(key) {
    const mine = C.live(S.items).filter(it => it.key === key);
    if (!mine.length) return null;
    const qty = mine.reduce((s, it) => s + (Number(it.qty) || 0), 0);
    if (!qty) return null;
    const names = [];
    for (const it of mine) {
      const col = S.cols.find(c => sameBinder(c.id, it.colId));
      const n = col ? col.name : 'a binder';
      if (names.indexOf(n) === -1) names.push(n);
    }
    return { qty, where: names.join(' and ') };
  }

  /**
   * Banner for products whose pack structure Bandai never published, or whose
   * pull-rate config does not fit the set's actual card pool.
   */
  function configWarning(idx, cfg) {
    const fit = E.configFit(idx, cfg);
    if (cfg.verified && fit.ok && !fit.issues.length) return '';

    const bits = [];
    if (!cfg.verified) {
      bits.push(`<b>${esc(cfg.label)} structure is not officially documented.</b>
        Pack and box counts are confirmed, but the rarity split per pack is inferred from the
        set's own card pool. Treat this set's expected value as a rough read, not a number to
        buy a case on.`);
    }
    for (const i of fit.issues) bits.push(esc(i.message));

    return `<div class="note warn small" style="margin-bottom:18px">${bits.join('<br>')}</div>`;
  }

  const panelMsg = html => `<div class="panel"><div class="panel-b muted">${html}</div></div>`;

  function stat(k, v, s, cls) {
    return `<div class="stat${cls ? ' ' + cls : ''}">
      <div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ''}</div>`;
  }

  /* ======================================================= SET EXPLORER == */

  let sealedRun;
  let openSealedSet;
  let marketSummary;

  function loadMarketSummary(today) {
    const feedStamp = S.catalogFeed?.updated;
    const feedSource = S.catalogFeed?.source;
    if (marketSummary?.today !== today || marketSummary.feedStamp !== feedStamp || marketSummary.feedSource !== feedSource) marketSummary = null;
    if (!marketSummary) {
      const request = { today, feedStamp, feedSource };
      request.result = fetch('./market-summary.json', { cache: 'no-cache' }).then(async response => {
        if (!response.ok) throw new Error('Market summary unavailable');
        const summary = await response.json();
        if (summary.version !== OQ_MARKET.summaryVersion || summary.strategy !== OQ_MARKET.strategy || !Number.isSafeInteger(summary.day) || !summary.rows ||
            Math.floor(Date.parse(summary.sourceUpdatedAt) / 86400000) !== summary.day) {
          throw new Error('Invalid market summary');
        }
        const currentDay = Math.floor(Date.parse(feedStamp) / 86400000);
        if (summary.day > today || summary.day < today - 3 ||
            (!S.catalogFeed?.mock && summary.day < currentDay)) throw new Error('Market summary is out of date');
        return summary;
      }).catch(() => {
        if (marketSummary === request) marketSummary = null;
        return null;
      });
      marketSummary = request;
    }
    return marketSummary.result;
  }

  function summaryRow(summary, card, printing = card.printing) {
    return summary.rows[card.id + ':' + printing];
  }

  function applySealedSummary(run, summary, boxes, pools) {
    const singlesBySet = new Map(pools);
    run.calls = new Map();
    run.singlesPrices = new Map();
    const movesByDay = new Map();
    for (const box of boxes) {
      const quote = summaryRow(summary, box)?.sealed || {};
      const offset = summary.day - quote.day;
      const key = box.set_id + ':' + quote.day;
      const singles = singlesBySet.get(box.set_id) || [];
      if (!movesByDay.has(key) && quote.day >= run.today - 3 && quote.day <= run.today) {
        const prices = new Map();
        const moves = [];
        for (const { card } of singles) {
          const [price, move] = summaryRow(summary, card)?.recent?.[offset] || [];
          if (price != null) prices.set(E.cardKey(card), price / 100);
          if (move != null) moves.push(move);
        }
        run.singlesPrices.set(key, prices);
        movesByDay.set(key, moves);
      }
      run.calls.set(String(box.id), OQ_MARKET.analyzeSealedQuote(quote, run.today, movesByDay.get(key) || [], singles.length));
    }
  }

  function sealedBoxes(setId) {
    const listing = product => product.low_price > 0 ? product.low_price : Infinity;
    return (S.sealedBySet?.[setId] || []).filter(product => product.kind === 'box')
      .sort((a, b) => listing(a) - listing(b) || Number(a.id) - Number(b.id));
  }

  function loadSealedCalls() {
    const today = Math.floor(Date.now() / 86400000);
    if (sealedRun?.cards === S.cards && sealedRun.today === today) return;
    const run = sealedRun = { cards: S.cards, today };
    const sets = liveSets();
    const boxes = sets.flatMap(set => sealedBoxes(set.id)).filter(box => box.printing != null);
    const pools = sets.map(set => [set.id, indexFor(set.id).all]);
    const scan = (entries, evaluate) => OQ_HISTORY.scan(entries, evaluate, () => {});
    (async () => {
      const summary = await loadMarketSummary(today);
      if (sealedRun !== run) return;
      if (summary) {
        applySealedSummary(run, summary, boxes, pools);
        return;
      }
      await S.historyWrite;
      const quotes = await scan(boxes.map(box => ({ card: box, printing: box.printing })),
        ({ card }, points) => ({ box: card, points }));
      if (sealedRun !== run) return;
      const daysBySet = new Map();
      for (const { box, points } of quotes.rows) {
        const day = points.at(-1)?.[0];
        if (day == null || day > today || today - day > 3) continue;
        if (!daysBySet.has(box.set_id)) daysBySet.set(box.set_id, new Set());
        daysBySet.get(box.set_id).add(day);
      }
      const entries = pools.flatMap(([setId, pool]) => daysBySet.has(setId)
        ? pool.filter(entry => entry.card.printing != null).map(({ card }) => ({
          card, printing: card.printing, setId
        })) : []);
      const moves = new Map();
      const prices = run.singlesPrices = new Map();
      const singles = await scan(entries, ({ card, setId }, points) => {
        for (const day of daysBySet.get(setId)) {
          const key = setId + ':' + day;
          const quote = points.findLast(point => point[0] <= day);
          if (quote?.[0] === day) {
            if (!prices.has(key)) prices.set(key, new Map());
            prices.get(key).set(E.cardKey(card), quote[1] / 100);
          }
          const move = OQ_MARKET.marketWindow(points, day);
          if (move != null) {
            if (!moves.has(key)) moves.set(key, []);
            moves.get(key).push(move);
          }
        }
      });
      if (sealedRun !== run) return;
      const counts = new Map(pools.map(([id, pool]) => [id, pool.length]));
      run.calls = new Map(quotes.rows.map(({ box, points }) => [String(box.id),
        OQ_MARKET.analyzeSealed(points, today, moves.get(box.set_id + ':' + points.at(-1)?.[0]) || [],
          counts.get(box.set_id))]));
      run.incomplete = quotes.unavailable || singles.unavailable ||
        quotes.storageUnavailable || singles.storageUnavailable;
    })().catch(error => {
      run.error = true;
      console.warn('[optcg] sealed analysis failed', error);
    }).finally(() => {
      if (sealedRun !== run || S.tab !== 'sets') return;
      updateSealedCalls();
      if ($('#set-analysis-dialog').open) renderSetAnalysis();
    });
  }

  function sealedCall(box) {
    if (!box) return { call: 'Insufficient data', reason: 'No booster box was found for this set.' };
    if (box.printing == null) return { call: 'Insufficient data', reason: 'Refresh the catalog to identify this box printing.' };
    if (sealedRun.error) return { call: 'Insufficient data', reason: 'The price history could not load.' };
    if (!sealedRun.calls) return { call: 'Loading…', reason: 'Loading box and singles history.' };
    return sealedRun.calls.get(String(box.id)) || { call: 'Insufficient data', reason: 'No box history is available.' };
  }

  const sealedLabels = { Buy: 'Discount candidate', Pass: 'Price caution', Watch: 'Watch' };

  function updateSealedCalls() {
    $$('[data-set-call]').forEach(button => {
      const box = sealedBoxes(button.dataset.setCall)[0];
      const { call } = sealedCall(box);
      button.textContent = sealedLabels[call] || call;
      button.dataset.call = call;
      button.title = box?.name || 'Set analysis';
      button.setAttribute('aria-label', `${sealedLabels[call] || call} · ${box?.name || setName(button.dataset.setCall)}`);
    });
    $('#sets-analysis-status').textContent = sealedRun.error ? 'The analysis could not load.' :
      sealedRun.incomplete ? 'Some price history could not load.' : '';
    $('#sets-analysis-retry').hidden = !(sealedRun.error || sealedRun.incomplete);
  }

  function renderSetAnalysis() {
    const { id } = openSealedSet;
    const box = sealedBoxes(id).find(product => String(product.id) === $('#set-box-product').value);
    const analysis = sealedCall(box);
    const money = cents => cents == null ? '—' : E.money(cents / 100, 2);
    const trend = value => value == null ? '—' : (value > 0 ? '+' : '') + E.pct(value);
    const prices = sealedRun.singlesPrices?.get(id + ':' + analysis.day);
    const index = E.buildSetIndex(id, S.bySet[id] || [], card => prices?.get(E.cardKey(card)) || 0);
    const config = configFor(id);
    const ev = E.evaluate(index, config).evBox;
    const concentration = E.chaseConcentration(index, config, 5);
    const modelFits = E.configFit(index, config).ok;
    const coverage = index.all.length ? index.all.filter(entry => entry.price > 0).length / index.all.length : 0;
    const listing = analysis.listing;
    const evWithoutTopFive = ev - concentration.top.reduce((sum, pull) => sum + pull.value, 0);
    let opening = analysis.call === 'Loading…' ? 'Loading…' : 'Insufficient data';
    const today = Math.floor(Date.now() / 86400000);
    const fresh = analysis.day >= today - 3 && analysis.day <= today;
    if (fresh && modelFits && coverage >= .6 && ev > 0 && listing > 0) {
      opening = listing > ev * 100 ? 'Listing above gross EV' :
        listing > evWithoutTopFive * 100 ? 'Gross EV depends on chase cards' : 'Listing below adjusted gross EV';
    }
    $('#set-analysis-body').innerHTML = `
      <section class="price-history">
        <div class="history-toolbar"><h3>Sealed price</h3>
          <strong class="market-call" data-call="${esc(analysis.call)}">${esc(sealedLabels[analysis.call] || analysis.call)}</strong></div>
        <p class="small">${esc(analysis.reason)}</p>
        <dl class="market-evidence">
          <div><dt>Market price</dt><dd>${money(analysis.market)}</dd></div>
          <div><dt>Lowest listing</dt><dd>${money(listing)}</dd></div>
          <div><dt>90-day box median</dt><dd>${money(analysis.median)}</dd></div>
          <div><dt>Listing vs. 90-day median</dt><dd>${listing > 0 && analysis.median > 0 ? trend(listing / analysis.median - 1) : '—'}</dd></div>
          <div><dt>Box trend over 30 days</dt><dd>${trend(analysis.momentum)}</dd></div>
          <div><dt>Median singles trend over 30 days</dt><dd>${trend(analysis.singles)}</dd></div>
          <div><dt>TCGplayer quote date</dt><dd>${analysis.day == null ? '—' : esc(OQ_HISTORY.dateLabel(analysis.day))}</dd></div>
        </dl>
        ${analysis.buyPrice != null ? `<p class="small">The discount rule looks for <b>${money(analysis.buyPrice)}</b> or less when the box trend is down no more than 10% and singles are down no more than 5%. The price caution starts at <b>${money(analysis.passPrice)}</b>. These sealed rules are exploratory and have yet to be backtested.</p>` : ''}
        ${analysis.singlesCount ? `<p class="small muted">Singles trend uses ${analysis.matched} of ${analysis.singlesCount} pullable printings with comparable price history.</p>` : ''}
      </section>
      <section class="price-history">
        <div class="history-toolbar"><h3>Opening value estimate</h3><strong>${opening}</strong></div>
        ${modelFits && ev > 0 ? `<p class="small">Estimated contents average <b>${E.money(ev, 2)}</b> per box before costs, or <b>${E.money(evWithoutTopFive, 2)}</b> excluding the five largest priced contributors. Those five account for ${E.pct(concentration.share, 0)} of expected value from individually priced cards.</p>
        <ul class="small">${concentration.top.filter(pull => pull.value > 0).map(pull =>
          `<li>${esc(pull.entry.card.card_name)} · ${E.money(pull.value, 2)} expected value per box</li>`).join('')}</ul>` : ''}
        <p class="small muted">${!modelFits ? 'The pull-rate model does not fit the catalog. ' : !config.verified ? 'Pull rates for this set are estimated. ' : ''}The model assumes equal odds within each pull slot. Gross value is before selling fees and shipping. ${E.pct(coverage, 0)} of pullable cards have a price on the box quote date. A comparison requires at least 60% and a recent quote.</p>
      </section>`;
    const chartKey = JSON.stringify([box?.id, box?.printing, S.fetchedAt]);
    if (openSealedSet.chartKey === chartKey) return;
    openSealedSet.chartKey = chartKey;
    const chart = $('#set-analysis-chart');
    if (box?.printing != null) showPriceHistory(chart, box.id, [box.printing]);
    else chart.replaceChildren();
  }

  function setRows() {
    return liveSets().map(s => {
      const idx  = indexFor(s.id);
      const cfg  = configFor(s.id);
      const ev   = E.evaluate(idx, cfg);
      const conc = E.chaseConcentration(idx, cfg, 5);
      const box  = boxPrice(s.id);
      return {
        id: s.id, name: s.name, short: s.short,
        box, evBox: ev.evBox, evPack: ev.evPack,
        roi: box > 0 ? ev.evBox / box - 1 : null,
        conc: conc.share,
        // idx.all is sorted by price descending, so [0] IS the most expensive
        // card. This used to read conc.all[0], which is sorted by EV
        // CONTRIBUTION (copies per box x price) — so a cheap card with good
        // odds outranked the real chase and OP-09 reported $120 instead of
        // its $5,500 Gol.D.Roger (Manga).
        best: idx.all.length ? idx.all[0].price : 0,
        bestCard: idx.all.length ? idx.all[0] : null,
        // What one copy of every card at or above the floor would cost you.
        over5: idx.all.reduce((s, e) => e.price >= 5 ? s + e.price : s, 0),
        over5Count: idx.all.reduce((n, e) => e.price >= 5 ? n + 1 : n, 0),
        cards: (S.bySet[s.id] || []).length,
        est: boxIsEstimate(s.id),
        case_: casePrice(s.id),
        unverified: !cfg.verified || !E.configFit(idx, cfg).ok
      };
    });
  }

  function renderSets() {
    loadSealedCalls();
    const tbody = $('#sets-tbl tbody');
    const rows = setRows();
    const { by, dir } = S.sort.sets;
    $('#sets-sort').value = by + ':' + dir;
    $$('#sets-tbl th[data-sort]').forEach(th => th.setAttribute('aria-sort',
      th.dataset.sort === by ? (dir === 1 ? 'ascending' : 'descending') : 'none'));
    rows.sort((a, b) => {
      const av = a[by], bv = b[by];
      if (av == null) return 1;
      if (bv == null) return -1;
      return (typeof av === 'string' ? av.localeCompare(bv) : av - bv) * dir;
    });

    $('#sets-sub').textContent = rows.length + ' sets · ' + S.cards.length.toLocaleString() + ' cards';
    tbody.innerHTML = rows.map(r => `
      <tr class="clickable" data-set="${esc(r.id)}">
        <td><button type="button" class="rowlink" data-set="${esc(r.id)}">
          <b>${esc(r.short)}</b> <span class="muted small">${esc(r.name)}</span></button>
          ${r.unverified ? ' <span class="tag est">? unverified pack structure</span>' : ''}</td>
        <td data-l="Sealed call"><button class="btn small market-call" type="button" data-set-call="${esc(r.id)}"></button></td>
        <td class="num" data-l="Box price"><span>${E.money(r.box)}${r.est ? ' <span class="tag est">EST</span>' : ''}</span></td>
        <td class="num" data-l="Case">${r.case_ == null ? '<span class="muted">—</span>' : E.money(r.case_)}</td>
        <td class="num" data-l="EV / box">${E.money(r.evBox)}</td>
        <td class="num" data-l="EV / pack">${E.money(r.evPack)}</td>
        <td data-l="Return" class="num ${r.roi == null ? '' : r.roi >= 0 ? 'up' : 'down'}">
          <b>${r.roi == null ? '—' : (r.roi >= 0 ? '+' : '') + E.pct(r.roi, 0)}</b></td>
        <td class="num" data-l="Top-5 share">
          <div style="display:flex;align-items:center;gap:8px;justify-content:flex-end">
            <span>${E.pct(r.conc, 0)}</span>
            <span class="bar brass" style="width:52px"><i style="width:${Math.min(100, r.conc * 100).toFixed(0)}%"></i></span>
          </div></td>
        <td class="num" data-l="Biggest hit"><div>${E.money(r.best)}${r.bestCard
          ? `<div class="small muted">${esc(r.bestCard.card.card_name.slice(0, 22))}</div>` : ''}</div></td>
        <td class="num" data-l="Singles ≥$5"><div>${E.money(r.over5)}
          <div class="small muted">${r.over5Count} cards</div></div></td>
        <td class="num muted" data-l="Cards">${r.cards}</td>
      </tr>`).join('');

    /* The whole row stays clickable for the mouse, but the actionable element
       is now a real <button> in the first cell — so it is reachable by Tab,
       activates on Enter/Space for free, and announces as a button with the
       set name rather than being an invisible click target on a <tr>. */
    const openSet = setId => {
      S.ripSet = setId; S.ripCard = null; S.ripSearch = '';
      const q = $('#rip-search'); if (q) q.value = '';
      switchTab('rip');
    };
    $$('#sets-tbl tbody .rowlink').forEach(b =>
      b.addEventListener('click', e => { e.stopPropagation(); openSet(b.dataset.set); }));
    $$('[data-set-call]').forEach(button => button.addEventListener('click', event => {
      event.stopPropagation();
      const id = button.dataset.setCall;
      openSealedSet = { id };
      $('#set-analysis-title').textContent = setName(id);
      const select = $('#set-box-product');
      catalogOptions(select, sealedBoxes(id).map(box => [String(box.id), box.name]));
      select.selectedIndex = 0;
      $('#set-box-picker').hidden = !select.options.length;
      $('#set-analysis-chart').replaceChildren();
      renderSetAnalysis();
      $('#set-analysis-dialog').showModal();
    }));
    $$('#sets-tbl tbody tr').forEach(tr =>
      tr.addEventListener('click', () => openSet(tr.dataset.set)));
    updateSealedCalls();
    if ($('#set-analysis-dialog').open) renderSetAnalysis();
  }

  /* ============================================================ SIGNALS == */

  const scannerPage = 48;
  const signalLabels = {
    'Buy Now': 'Buy',
    'Sell Now': 'Sell',
    Hold: 'Hold',
    'Insufficient data': 'No signal'
  };
  const scannerOrder = OQ_DASHBOARD.calls;
  let scannerLimit = scannerPage;
  let scannerRun;
  let scannerView = 'signals';

  function scannerCurrent(run) {
    return scannerRun === run && run.cards === S.cards && run.feed === S.catalogFeed;
  }

  function renderSignals() {
    const today = Math.floor(Date.now() / 86400000);
    if (scannerRun?.cards !== S.cards || scannerRun.today !== today || scannerRun.feed !== S.catalogFeed) {
      scannerRun = { cards: S.cards, today, feed: S.catalogFeed };
      const selected = scannerState();
      const badges = S.cards.map(card => E.rarityBadge(card));
      const choices = values => [...new Set(values.filter(Boolean))].sort().map(value => [value, value]);
      $('#sig-choices').innerHTML =
        filterGroup('variant', 'Artwork', choices(badges.map((badge,i) => NAV.treatment(badge, S.cards[i]))), selected.variant) +
        filterGroup('rarity', 'Rarity', choices(badges.map(b => b.text)), selected.rarity);
      scanSignals(scannerRun);
    }
    renderScannerResults();
  }

  async function scanSignals(run) {
    try {
      const summary = await loadMarketSummary(run.today);
      if (!scannerCurrent(run)) return;
      const groups = new Map(NAV.libraryRows(run.cards, S.catalogGroups, S.products).map(group => [group.key, group]));
      const entries = [...new Map(run.cards.flatMap(card => {
        const printings = new Set([card.printing, card.alt_printing?.printing].filter(value => value != null));
        if (!printings.size) printings.add(null);
        return [...printings].map(printing => {
          const group = groups.get(NAV.groupKey(card));
          const source = group ? group.code + ' · ' + group.name + (group.saved ? ' (saved grouping)' : '') : card.set_name || setName(card.set_id);
          const badge = E.rarityBadge(card), rarity = badge.label;
          const id = JSON.stringify([String(card.id), printing]);
          return { card, printing, key: E.cardKey(card), rarity, printedRarity: badge.text, variant: NAV.treatment(badge, card), source, id,
            holdingId: holdingKey(E.cardKey(card), printing),
            search: searchWords([card.card_name, card.card_set_id, rarity, printing, source].join(' ')),
            number: searchWords(NAV.printedNumber(card)).replace(/ /g, '') };
        });
      }).map(entry => [entry.id, entry])).values()];
      const pending = [];
      const initial = entries.map(entry => {
        const saved = summary && entry.printing != null ? summaryRow(summary, entry.card, entry.printing) : null;
        const latest = saved?.latest;
        const rarity = E.rarityBadge(entry.card).text;
        const validAnalysis = latest?.[0] >= run.today - 3 && latest[0] <= run.today &&
          (saved?.analysis?.call === 'Insufficient data' && typeof saved.analysis.reason === 'string' ||
            saved?.analysis?.rarity === rarity && saved.analysis.day === latest?.[0] && saved.analysis.market === latest?.[1] &&
            ['Buy Now', 'Sell Now', 'Hold'].includes(saved.analysis.call));
        const movements = OQ_DASHBOARD.cachedMovements(saved?.movements, latest, summary?.movementsVersion, run.today);
        if (entry.printing != null && (!validAnalysis || !movements)) pending.push(entry);
        return { ...entry, latest, movements, analysisPending: !validAnalysis && entry.printing != null,
          analysis: validAnalysis ? saved.analysis : OQ_MARKET.analyze([], run.today, rarity) };
      });
      run.rows = initial;
      run.summaryDay = summary?.day;
      run.movementLoading = pending.length;
      renderScannerResults();
      if (pending.length) {
        await S.historyWrite;
        if (!scannerCurrent(run)) return;
        const progress = (done, total) => {
          if (scannerCurrent(run) && (done % 16 === 0 || done === total)) {
            run.progress = `Loading exact price history (${done} of ${total} groups)…`;
            $('#sig-status').textContent = run.progress;
          }
        };
        const result = await OQ_HISTORY.scan(pending, (entry, points) => {
          const movements = OQ_DASHBOARD.movements(points, run.today);
          return { ...entry, latest: movements.latest, movements, analysisPending: false,
            analysis: OQ_MARKET.analyze(points, run.today, E.rarityBadge(entry.card).text) };
        }, progress);
        if (!scannerCurrent(run)) return;
        const loaded = new Map(result.rows.map(row => [row.id, row]));
        run.rows = initial.map(row => loaded.get(row.id) || row);
        run.unavailable = result.unavailable;
        run.storageUnavailable = result.storageUnavailable;
      }
      if (!scannerCurrent(run)) return;
      run.movementLoading = 0;
      run.complete = true;
      renderScannerResults();
      renderSignalTracking(run);
    } catch (error) {
      if (!scannerCurrent(run)) return;
      run.error = true;
      run.movementLoading = 0;
      if (run.rows) run.rows = run.rows.map(row => row.analysisPending ? { ...row, analysisPending: false,
        analysis: { call: 'Insufficient data', reason: 'Price history could not load. Retry history to check this printing.' } } : row);
      renderScannerResults();
      console.warn('[optcg] market scan failed', error);
    }
  }

  async function renderSignalTracking(run) {
    const host = $('#sig-tracking');
    host.textContent = 'Loading forward results…';
    try {
      const response = await fetch('./signal-performance.json', { cache: 'no-cache' });
      if (!response.ok) throw new Error('Report unavailable');
      const report = await response.json();
      if (report.version !== 2 || report.strategy !== OQ_MARKET.strategy || !Array.isArray(report.results)) throw new Error('Unknown report format');
      if (!scannerCurrent(run)) return;
      if (!report.trackedDays) {
        host.textContent = 'Forward tracking for the historical-gain Sell strategy starts with the next daily snapshot. Earlier strategies are excluded.';
        return;
      }
      const pct = value => value == null ? '—' : E.pct(value, 1);
      const stamp = Math.floor(Date.parse(report.sourceUpdatedAt) / 86400000);
      host.innerHTML = `<p>Current historical-gain Sell strategy · Tracking since ${esc(OQ_HISTORY.dateLabel(report.start))} ·
        ${Number(report.trackedDays)} of ${stamp - Number(report.start) + 1} UTC dates recorded ·
        Report through ${esc(OQ_HISTORY.dateLabel(stamp))}.
        ${Number(report.legacyDays) || 0} earlier-rule dates excluded.</p>` +
        report.results.map(row => `<div class="signal-performance-row">
          <strong>${esc(signalLabels[row.call])} · ${Number(row.horizon)} days</strong>
          <p>${Number(row.total)} flags · ${Number(row.pending)} pending · ${Number(row.missing)} without an exact forward quote</p>
          <p>${Number(row.hits)} of ${Number(row.measured)} moved in the flagged direction across
            ${Number(row.printings)} printings and ${Number(row.signalDays)} dates. Median market move ${pct(row.medianMove)}.</p>
          <p>${row.matched ? `${pct(row.matchedHits / row.matched)} vs. ${pct(row.baseline)} for matched peers (${Number(row.matched)} comparisons).` : 'No matched comparison yet.'}
            </p>
        </div>`).join('');
    } catch {
      if (scannerCurrent(run)) host.textContent = 'The current-rule forward report is unavailable. The daily price job publishes it separately from results under earlier rules.';
    }
  }

  function marketContextMarkup(analysis) {
    const context = analysis?.priceContext;
    if (!context || !['Buy Now', 'Sell Now', 'Hold'].includes(analysis.call)) return '';
    const today = Math.floor(Date.now() / 86400000);
    if (!Number.isInteger(context.day) || context.day > today || context.day < today - 3) return '';
    const signed = value => {
      const rounded = Math.round(value * 1000) / 10;
      return `${rounded < 0 ? '−' : rounded > 0 ? '+' : ''}${Math.abs(rounded).toFixed(1)}%`;
    };
    let reason = '';
    let reference = '';
    if (analysis.call === 'Sell Now') {
      if (analysis.sellPath === 'historical-gain' && Number.isFinite(context.gain)) {
        reason = `${signed(context.gain)} vs 30-day median`;
        reference = 'Market Price is at least 15% above the prior 30-day median and passes both high-reference guards. This historical gain is not profit on your purchase or a prediction of a decline.';
      } else if (analysis.sellPath === 'recent-decline' && Number.isFinite(context.recentHighChange)) {
        reason = Math.abs(context.recentHighChange) < 1e-12 ? 'At 30-day high'
          : `${Math.abs(context.recentHighChange * 100).toFixed(1)}% below 30-day high`;
        reference = 'Market Price is within 0–5% below the highest rolling seven-day median over the last 30 endpoint dates. This is a historical exit-price rule, not a prediction of a decline.';
      } else if (analysis.sellPath === 'percentile') {
        reason = Number.isFinite(context.gain) && context.gain >= .15 - 1e-12 && context.milestone >= 15
          ? `${signed(context.gain)} vs 30-day median` : 'High historical price';
        reference = 'Original percentile Sell. The comparison uses the prior 30-day median, not your purchase price.';
      }
    } else if (analysis.call === 'Hold' && analysis.sellBlockedByLongHigh && Number.isFinite(analysis.earlyExit?.longerHigh?.drop)) {
      reason = `90-day high: ${signed(-analysis.earlyExit.longerHigh.drop)}`;
      reference = 'Market Price is more than 10% below the highest rolling seven-day median over the last 90 endpoint dates, beyond the permitted Sell limit.';
    } else if (analysis.call === 'Hold' && analysis.sellMissingLongHistory) {
      reason = '90-day history needed';
      reference = 'Sell needs 95 elapsed history days and at least 72 quotes in the last 90 days to verify the longer-term high.';
    } else if (analysis.call === 'Hold' && analysis.sellBlockedByWindow && Number.isFinite(context.recentHighChange)) {
      reason = `Past window: ${signed(context.recentHighChange)}`;
      reference = 'Market Price is more than 5% below its recent high reference, beyond the permitted Sell exit window.';
    }
    return reason ? `<span class="signal-price-context" title="${esc(reference)}"><span>${esc(reason)}</span></span>` : '';
  }

  function scannerExplanation(analysis) {
    const guardedHold = analysis.call === 'Hold' && (analysis.sellBlockedByLongHigh || analysis.sellMissingLongHistory || analysis.sellBlockedByWindow);
    const exclusions = analysis.evidence === 'full' && !guardedHold ? [!analysis.buyEligible && analysis.buyReason, !analysis.sellEligible && analysis.sellReason]
      .filter(reason => reason && !analysis.reason.includes(reason) && !(guardedHold && reason === analysis.sellReason)) : [];
    const note = `<span class="small muted">${analysis.evidence === 'limited' ? '<strong>Limited evidence.</strong> ' : ''}${esc(analysis.reason)}</span>` +
      exclusions.map(reason => `<span class="small muted">${esc(reason)}</span>`).join('') +
      (analysis.call === 'Hold' && !guardedHold && analysis.earlyExit?.eligible && !analysis.earlyExit.outsideWindow ? '<span class="small muted">Historical-gain Sell needs at least +15% vs the prior 30-day median, enough history, and both high-reference guards. The near-high path can also qualify at $1+ within 0–5% below the 30-day high reference, with a weekly median rise of at most 2%. Every Sell path requires enough 90-day history and a price within 10% of that high reference.</span>' : '');
    if (guardedHold || !analysis.eligible || analysis.call !== 'Hold') return note;
    const money = cents => E.money(cents / 100, 2);
    const listRange = rule => `${money(rule.minListing)}–${money(rule.maxListing)} at this Market Price`;
    const directions = [
      { name: signalLabels['Buy Now'], rule: analysis.buy, limit: 'or less', trend: '+5% or higher' },
      { name: 'Original Sell path', rule: analysis.sell, limit: 'or more', trend: '−5% or lower' }
    ];
    const nearest = directions.find(({ rule }) => rule?.eligible && [rule.priceMet, rule.trendMet, rule.listingMet].filter(Boolean).length === 2);
    if (!nearest) return note;
    const { name, rule, limit, trend } = nearest;
    const needs = [];
    if (!rule.priceMet) needs.push(`Market Price of ${money(rule.price)} ${limit}`);
    if (!rule.trendMet) needs.push(`30-day trend of ${trend}`);
    if (!rule.listingMet) needs.push(`listing within ${listRange(rule)}`);
    return note + `<span class="small scanner-condition"><strong>${name}</strong> needs ${esc(needs.join(' · '))}</span>`;
  }

  function scannerState() {
    const checked = key => $$('#sig-choices [data-filter="' + key + '"][aria-pressed="true"]').map(button => button.value);
    return { scope: $('#sig-scope').value, call: $('#sig-call').value, variant: checked('variant'),
      rarity: checked('rarity'), min: $('#sig-min').valueAsNumber, max: $('#sig-max').valueAsNumber,
      badPrice: !!($('#sig-min').validity?.badInput || $('#sig-max').validity?.badInput),
      query: searchWords($('#sig-search').value), period: Number($('#sig-period').value),
      sort: $('#sig-sort').value, view: scannerView };
  }

  function renderScannerResults() {
    const run = scannerRun;
    const status = $('#sig-status'), results = $('#sig-results'), counts = $('#sig-counts');
    const state = scannerState();
    const more = $('#sig-more'), retry = $('#sig-retry');
    retry.hidden = !(run?.error || run?.unavailable || run?.storageUnavailable);
    $('#sig-freshness').textContent = catalogDate();
    $('#sig-scope-note').textContent = state.scope === 'owned'
      ? 'Owned finishes · Raw NM prices only'
      : 'All finishes · Raw NM prices';
    const activeFilters = state.rarity.length + state.variant.length + Number(Number.isFinite(state.min)) + Number(Number.isFinite(state.max));
    $('#sig-filter-count').textContent = activeFilters ? '(' + activeFilters + ' active)' : '';
    $$('[data-sig-scope]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sigScope === state.scope)));
    $$('[data-sig-view]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.sigView === state.view)));
    results.setAttribute('aria-busy', String(!run?.complete && !run?.error));
    if (!run?.rows) {
      status.textContent = run?.error ? 'Price history could not load. Retry to check the market.' : 'Loading market recommendations and exact price changes…';
      results.innerHTML = '<div class="market-empty">' + (run?.error ? 'Market data is unavailable.' : 'Checking recorded prices…') + '</div>';
      counts.innerHTML = scannerOrder.map(call => `<button type="button" class="market-count" data-call="${esc(call)}" disabled><span>${esc(signalLabels[call])}</span><strong>—</strong></button>`).join('');
      $('#sig-matches').textContent = 'Checking printings…';
      $('#sig-coverage').textContent = '';
      $('#sig-tracking').textContent = '';
      more.hidden = true;
      return;
    }
    const owned = OQ_DASHBOARD.ownedPrintings(C.livePlaced(S.items, S.cols), item => holdingPrinting(item), holdingKey, C.qtyOf);
    const selected = OQ_DASHBOARD.select(run.rows, state, owned, NAV.matchesGroup);
    if (selected.invalid) {
      status.textContent = selected.invalid;
      $('#sig-matches').textContent = 'Check the price range';
      $('#sig-coverage').textContent = 'Correct the price filters or use Clear all.';
      counts.innerHTML = scannerOrder.map(call => `<button type="button" class="market-count" data-call="${esc(call)}" disabled><span>${esc(signalLabels[call])}</span><strong>—</strong></button>`).join('');
      results.innerHTML = `<div class="market-empty">${esc(selected.invalid)}</div>`;
      more.hidden = true;
      return;
    }
    const checking = selected.base.filter(row => row.analysisPending).length;
    counts.innerHTML = scannerOrder.map(call => `<button type="button" class="market-count" data-call="${esc(call)}" aria-pressed="${call === state.call}" ${checking ? 'disabled' : ''}>
      <span>${esc(signalLabels[call])}</span><strong>${checking ? '—' : selected.counts[call].toLocaleString()}</strong></button>`).join('');
    $('#sig-count-note').textContent = checking ? `Checking ${checking.toLocaleString()} printings…` : '';
    $('#sig-matches').textContent = selected.rows.length.toLocaleString() + (selected.rows.length === 1 ? ' match' : ' matches');
    $('#sig-coverage').textContent = `${state.period}-day price change · ${selected.covered.toLocaleString()} comparable · ${selected.excluded.toLocaleString()} unavailable`;
    const notices = [];
    if (run.movementLoading) notices.push(run.progress || 'Loading exact price comparisons…');
    if (run.summaryDay != null) notices.push('Daily snapshot ' + OQ_HISTORY.dateLabel(run.summaryDay) + '.');
    if (run.error) notices.push('Some history could not load. Retry to complete the dashboard.');
    if (run.unavailable) notices.push(`${run.unavailable} archive groups could not load; results may be partial.`);
    if (run.storageUnavailable) notices.push('Browser price snapshots could not load; shared archive results are shown.');
    const stale = selected.base.filter(row => row.latest && row.latest[0] < run.today - 3).length;
    const future = selected.base.filter(row => row.movements?.future).length;
    if (stale) notices.push(`${stale.toLocaleString()} stale printings excluded from movers.`);
    if (future) notices.push(`${future.toLocaleString()} future-dated series excluded from movers.`);
    status.textContent = notices.join(' ');
    const display = selected.rows.slice(0, scannerLimit);
    const signed = value => (value > 0 ? '+' : value < 0 ? '−' : '') + Math.abs(value * 100).toFixed(1) + '%';
    results.innerHTML = display.map(row => {
      const { card, analysis, latest } = row;
      const period = row.movements?.periods.find(period => period.days === state.period);
      const change = period?.change;
      const title = C.cardTitle(card.card_name, card.card_set_id);
      const variant = [row.rarity, row.printing || 'Finish unknown'].filter(Boolean).join(' · ');
      const quoteDate = latest ? OQ_HISTORY.dateLabel(latest[0]) + (latest[0] < run.today - 3 ? ' · Stale' : '') : 'No recorded quote';
      const changeNote = row.movements?.future ? 'Future-dated series' : row.movements && !row.movements.fresh ? 'Stale or missing quote' : period?.reason || (run.movementLoading ? 'Loading exact comparison…' : 'Exact comparison unavailable');
      const dates = latest && period ? `${period.baseline == null ? 'Target' : 'Baseline'} ${OQ_HISTORY.dateLabel(period.target)} · As of ${OQ_HISTORY.dateLabel(latest[0])}` : '';
      return `<button class="scanner-card market-card" type="button" data-id="${esc(row.id)}">
        <span class="market-art">${cardArt(card)}</span>
        <span class="market-identity"><span class="market-number">${esc(NAV.printedNumber(card) || 'No printed number')}</span><strong>${esc(title)}</strong>
          <span class="market-meta">${esc(variant)}</span><span class="market-source">${esc(row.source)}</span>
          <span class="market-call" data-call="${esc(row.analysisPending ? 'Loading' : analysis.call)}">${esc(row.analysisPending ? 'Checking' : signalLabels[analysis.call] || 'No clear signal')}</span></span>
        <span class="market-prices"><span class="market-price"><span>Market price</span><strong>${latest ? E.money(latest[1] / 100, 2) : 'Unavailable'}</strong><small>${esc(quoteDate)}</small></span>
          ${lastSoldReference(card, row.printing)}
          <span class="market-change" data-direction="${change == null || change === 0 ? 'flat' : change > 0 ? 'up' : 'down'}"><span>${state.period}-day price change</span><strong>${change == null ? '—' : signed(change)}</strong>
            <small>${change == null ? esc(changeNote) : change === 0 ? 'Flat' : ''}</small><small>${esc(dates)}</small></span></span>
        <span class="market-reason">${esc(row.analysisPending ? 'Checking…' : analysis.reason)}</span>
      </button>`;
    }).join('') || `<div class="market-empty"><strong>${run.movementLoading ? 'Still checking exact price changes' : state.scope === 'owned' && !owned.size ? 'No linked collection printings' : 'No printings match this view'}</strong><p>${run.movementLoading ? 'Results will appear when recorded history is ready.' : state.scope === 'owned' && !owned.size ? 'Add cards to a live binder with a known finish, or choose All cards.' : 'Try another period, clear the selected recommendation, or clear your filters.'}</p></div>`;
    more.hidden = selected.rows.length <= scannerLimit;
    more.textContent = `Show more printings (${Math.min(scannerLimit, selected.rows.length)} of ${selected.rows.length.toLocaleString()})`;
  }

  function wireSignals() {
    const reset = () => { scannerLimit = scannerPage; renderSignals(); };
    for (const filter of ['scope', 'call', 'period', 'sort']) on('#sig-' + filter, 'change', reset);
    for (const filter of ['search', 'min', 'max']) on('#sig-' + filter, 'input', reset);
    on('#sig-counts', 'click', event => {
      const button = event.target.closest('[data-call]');
      if (!button) return;
      const select = $('#sig-call');
      select.value = select.value === button.dataset.call ? '' : button.dataset.call;
      reset();
      $('#sig-counts').querySelector(`[data-call="${button.dataset.call}"]`)?.focus({ preventScroll: true });
    });
    on('.market-scope', 'click', event => {
      const button = event.target.closest('[data-sig-scope]');
      if (button) { $('#sig-scope').value = button.dataset.sigScope; reset(); }
    });
    on('#sig-views', 'click', event => {
      const button = event.target.closest('[data-sig-view]');
      if (button) { scannerView = button.dataset.sigView; reset(); }
    });
    on('#sig-choices', 'click', event => {
      const chip = event.target.closest('[data-filter]');
      if (!chip) return;
      chip.setAttribute('aria-pressed', String(chip.getAttribute('aria-pressed') !== 'true'));
      reset();
    });
    const clearFilters = () => {
      for (const chip of $$('#sig-choices [data-filter]')) chip.setAttribute('aria-pressed', 'false');
      $('#sig-min').value = $('#sig-max').value = '';
      reset();
    };
    on('#sig-reset', 'click', clearFilters);
    on('#sig-clear', 'click', () => {
      $('#sig-call').value = $('#sig-search').value = '';
      clearFilters();
    });
    on('#sig-retry', 'click', () => { marketSummary = null; scannerRun = null; renderSignals(); });
    on('#sig-more', 'click', () => {
      const previous = scannerLimit;
      scannerLimit += scannerPage;
      renderScannerResults();
      $('#sig-results').children[previous]?.focus({ preventScroll: true });
    });
    on('#sig-results', 'click', event => {
      const button = event.target.closest('[data-id]');
      if (!button) return;
      const row = scannerRun.rows.find(item => item.id === button.dataset.id);
      if (row) openCatalogCard(row.key, row.printing);
    });
  }

  /* =========================================================== SETTINGS == */

  /* ---- data source ------------------------------------------------------ */

  function renderDataSource() {
    const input = $('#data-url');
    if (!input) return;
    input.value = SRC.configuredBase();
    if (SRC.defaultBase !== './mockapi') input.placeholder = SRC.defaultBase;

    const state = $('#src-state');
    if (!state) return;
    if (SRC.isMock()) {
      state.innerHTML = '<span class="tag est">local snapshot</span>';
      state.title = 'Reading the local development snapshot in mockapi/. Set a Worker URL for live prices.';
    } else {
      state.innerHTML = '<span class="tag">Worker feed</span>';
      state.title = SRC.base();
    }
    const salesStatus = $('#last-sold-feed-status'), source = SRC.base();
    if (salesStatus) {
      salesStatus.textContent = 'Checking last-sold feed configuration…';
      lastSold.status().then(result => {
        if (SRC.base() !== source) return;
        salesStatus.textContent = result.status === 'configured'
          ? 'Last-sold key configured. Live records are verified when a card opens.'
          : result.status === 'not_connected' ? 'Last-sold feed not connected. Add COMPSNIPER_API_KEY as a Worker secret.'
          : result.status === 'unsupported_worker' ? 'Last-sold feed unavailable. Update the Worker before adding its secret.'
          : 'Last-sold feed could not be checked. Cached references remain available.';
      });
    }
  }

  async function testDataSource(url) {
    const msg = $('#data-msg');
    const clean = (url || '').trim().replace(/\/+$/, '');
    if (!clean) { msg.innerHTML = '<span class="down">Enter a URL first.</span>'; return false; }

    msg.textContent = 'Testing…';
    try {
      // /updated is the cheapest endpoint and proves three things at once: the
      // Worker is reachable, its CORS headers are right, and it can talk to
      // TCGCSV. A failure here is why the app would otherwise boot empty.
      const r = await fetch(clean + '/updated', { cache: 'no-store' });
      if (!r.ok) {
        msg.innerHTML = `<span class="down">Worker replied HTTP ${r.status}.</span> ` +
          (r.status === 403 ? 'Its ALLOWED_ORIGINS does not include this site.' :
           r.status === 404 ? 'URL reached something, but not this Worker.' : '');
        return false;
      }
      const stamp = (await r.text()).trim();
      msg.innerHTML = `<span class="up">Connected.</span> ` +
        `<span class="muted">TCGCSV last rebuilt ${esc(stamp)}.</span>`;
      return true;
    } catch (err) {
      // Nearly always CORS or a typo; "Failed to fetch" alone tells you neither.
      msg.innerHTML = `<span class="down">Could not reach it.</span> ` +
        `<span class="muted">${esc(String(err.message || err))} — check the URL is exactly ` +
        `what wrangler printed, and that the Worker is deployed.</span>`;
      return false;
    }
  }

  function renderSettings() {
    renderDataSource();

    // ---- box prices
    $('#box-editor').innerHTML = liveSets().map(s => {
      const est = boxIsEstimate(s.id);
      return `<label class="fld" style="display:flex;align-items:center;gap:10px;margin-bottom:8px">
        <span style="flex:1;margin:0;text-transform:none;letter-spacing:0;font-size:13px;color:var(--ink-2)">
          <b style="color:var(--ink)">${esc(s.short)}</b> ${esc(s.name)}
          ${est ? '<span class="tag est">EST</span>' : ''}
        </span>
        <input type="number" class="box-in" data-set="${esc(s.id)}" min="0" step="1"
               value="${boxPrice(s.id)}" style="width:110px;text-align:right;
               ${est ? '' : 'border-color:var(--brass);color:var(--brass)'}">
        <input type="number" class="case-in" data-set="${esc(s.id)}" min="1" max="48" step="1"
               title="Boxes per sealed case. 12 is standard for OP boosters, but this is not published anywhere, so change it if a product differs."
               value="${boxesPerCase(s.id)}" style="width:62px;text-align:right;
               ${S.perCase[s.id] ? 'border-color:var(--brass);color:var(--brass)' : ''}">
      </label>`;
    }).join('');

    $$('.case-in').forEach(inp => inp.addEventListener('change', () => {
      const v = Math.round(Number(inp.value));
      // Out of range is a typo, not a real product. Put the field back rather
      // than storing a number that would silently distort the case verdict.
      if (!Number.isFinite(v) || v < 1 || v > 48) { renderSettings(); return; }
      if (v === DEFAULT_PER_CASE) delete S.perCase[inp.dataset.set];
      else S.perCase[inp.dataset.set] = v;
      save(KEY.perCase, S.perCase);
      renderSettings(); renderActive();
    }));

    $$('.box-in').forEach(inp => inp.addEventListener('change', () => {
      const v = parseFloat(inp.value);
      if (isNaN(v) || v < 0) { renderSettings(); return; }
      S.boxes[inp.dataset.set] = v;
      save(KEY.boxes, S.boxes);
      renderSettings(); renderActive();
    }));

    // ---- pull rates
    const profSel = $('#pr-profile');
    if (!profSel.dataset.ready) {
      profSel.innerHTML =
        Object.keys(D.PROFILES).map(p =>
          `<option value="profile:${p}">${esc(D.PROFILES[p].label)} — all sets</option>`).join('') +
        `<option disabled>──────────</option>` +
        liveSets().map(s =>
          `<option value="set:${esc(s.id)}">${esc(s.short)} · ${esc(s.name)}${S.setRates[s.id] ? ' ✎' : ''}</option>`).join('');
      profSel.dataset.ready = '1';
      // Rebuilding the options resets the selection, which would bounce you
      // back to the profile every time you edited a per-set rate.
      if (S.rateScope) profSel.value = S.rateScope;
    }

    const scope   = profSel.value || 'profile:STANDARD';
    S.rateScope   = scope;
    const isSet   = scope.indexOf('set:') === 0;
    const scopeId = scope.slice(scope.indexOf(':') + 1);
    const prof    = isSet ? profileOf(scopeId) : scopeId;
    const base    = D.PROFILES[prof];

    // Editing a set shows its effective rates — profile defaults until you
    // change something, at which point only that set diverges.
    const eff    = isSet ? configFor(scopeId)
                         : Object.assign({}, base, S.rates[prof] || {},
                             { perBox: Object.assign({}, base.perBox, (S.rates[prof] || {}).perBox || {}) });
    const perBox = eff.perBox;
    const packs  = eff.packsPerBox;
    const setIdx = isSet ? indexFor(scopeId) : null;

    $('#rate-editor').innerHTML =
      `<label class="fld" style="display:flex;align-items:center;gap:10px;margin-bottom:12px">
        <span style="flex:1;margin:0;text-transform:none;letter-spacing:0;font-size:13px;color:var(--ink-2)">
          <b style="color:var(--ink)">Packs per box</b></span>
        <input type="number" id="pr-packs" min="1" step="1" value="${packs}" style="width:110px;text-align:right">
      </label>` +
      D.SLOTS.map(sl => {
        const inPool = setIdx && setIdx.slots[sl.key] ? setIdx.slots[sl.key].count : null;
        // When editing one set, show how many cards actually sit in each slot.
        // A rate for a slot this set does not have is just noise.
        const note = setIdx
          ? (inPool ? `<span class="small muted">${inPool} cards</span>`
                    : `<span class="small muted" style="opacity:.5">none in set</span>`)
          : '';
        return `
        <label class="fld" style="display:flex;align-items:center;gap:10px;margin-bottom:7px${
          setIdx && !inPool ? ';opacity:.4' : ''}">
          <span style="flex:1;margin:0;text-transform:none;letter-spacing:0;font-size:13px;color:var(--ink-2)">
            <span class="tag slot-${esc(sl.key)}">${esc(sl.label)}</span> ${note}</span>
          <input type="number" class="rate-in" data-slot="${esc(sl.key)}" min="0" step="0.01"
                 value="${perBox[sl.key] || 0}" style="width:110px;text-align:right">
        </label>`; }).join('');

    const total = D.SLOTS.reduce((s, sl) => s + (perBox[sl.key] || 0), 0);
    const should = packs * base.cardsPerPack;
    const off = Math.abs(total - should);
    $('#rate-sum').innerHTML =
      (isSet
        ? `Editing <b>${esc(setShort(scopeId))}</b> only.${eff.customised
             ? ' <span style="color:var(--brass)">Customised — no longer follows the profile.</span>'
             : ' Currently following the profile default; change any number to diverge.'}<br>`
        : `Editing every <b>${esc(base.label)}</b> set. Per-set overrides win over this.<br>`) +
      `Slots total <b class="mono">${total.toFixed(2)}</b> cards per box; the box physically holds
       <b class="mono">${should}</b>. ` +
      (off > 1
        ? `<span class="down">Off by ${off.toFixed(2)} — your EV will be skewed.</span>`
        : `<span class="up">Balanced.</span>`) +
      (isSet && eff.customised
        ? ` <button class="btn ghost small" id="pr-clear-set" style="margin-left:8px">Revert to profile</button>` : '');

    const commit = () => {
      const next = {};
      $$('.rate-in').forEach(i => { next[i.dataset.slot] = Math.max(0, parseFloat(i.value) || 0); });
      const packsPerBox = Math.max(1, parseInt($('#pr-packs').value, 10) || base.packsPerBox);
      if (isSet) {
        S.setRates[scopeId] = { perBox: next, packsPerBox };
        save(KEY.setRates, S.setRates);
        $('#pr-profile').dataset.ready = '';   // refresh the ✎ marker
      } else {
        S.rates[prof] = { perBox: next, packsPerBox };
        save(KEY.rates, S.rates);
      }
      invalidate();
      renderSettings(); renderActive();
    };
    $$('.rate-in').forEach(i => i.addEventListener('change', commit));
    $('#pr-packs').addEventListener('change', commit);
    const clr = $('#pr-clear-set');
    if (clr) clr.addEventListener('click', () => {
      delete S.setRates[scopeId];
      save(KEY.setRates, S.setRates);
      $('#pr-profile').dataset.ready = '';
      invalidate(); renderSettings(); renderActive();
    });

    // ---- data info
    $('#data-info').innerHTML =
      `<b>${S.cards.length.toLocaleString()}</b> cards across <b>${liveSets().length}</b> sets.<br>
       Last fetched: <b>${S.fetchedAt ? new Date(S.fetchedAt).toLocaleString() : 'never'}</b>.<br>
       ${esc(catalogDate())}.<br>
       Source: <a href="https://tcgcsv.com/" target="_blank" rel="noopener">tcgcsv.com</a> — TCGplayer English prices, rebuilt daily.`;

  }

  /* ========================================================== COLLECTION == */

  /**
   * First run gets the two binders that actually change the advice, and they
   * are permanent — the whole app splits on keep vs trade (the supply signal
   * scope, the trade rate, the "you already own this" check), so losing either
   * one would leave features with nowhere to point.
   */
  function ensureCollections() {
    const live = S.cols.filter(c => !c.deleted);
    let changed = false;

    if (!live.length) {
      // Fixed ids, not uid(): two devices creating these before their first
      // sync would otherwise mint four distinct binders and merge would keep
      // all of them. See C.PERMANENT_ID.
      S.cols.push(C.newPermanent('keep'));
      S.cols.push(C.newPermanent('trade'));
      changed = true;
    } else {
      // Migration for binders created before locking existed: the oldest of
      // each kind becomes the permanent one.
      for (const kind of ['keep', 'trade']) {
        const ofKind = live.filter(c => c.kind === kind);
        if (!ofKind.length) {
          S.cols.push(C.newPermanent(kind));
          changed = true;
        } else if (!ofKind.some(c => c.locked)) {
          ofKind.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
          ofKind[0].locked = 1;
          ofKind[0].updatedAt = Date.now();
          changed = true;
        }
      }
    }
    return changed;
  }

  /* Consolidate duplicate permanent binders from older versions. */
  function collapsePermanent(reason) {
    const res = C.dedupePermanent(S.cols, S.items);
    if (!res.mergedBinders) return 0;
    S.cols = res.cols;
    S.items = res.items;
    console.info('[optcg] merged duplicate permanent binders', {
      reason, binders: res.mergedBinders, itemsMoved: res.movedItems });
    S.binderMerge = { at: Date.now(), binders: res.mergedBinders, items: res.movedItems };
    return res.mergedBinders;
  }

  const liveCols = () => S.cols.filter(c => !c.deleted);
  // Older backups can use numeric binder IDs. HTML control values are strings.
  const sameBinder = (first, second) => first != null && second != null && String(first) === String(second);
  const itemsIn = id => C.live(S.items).filter(it => sameBinder(it.colId, id));

  function currentCol() {
    const cols = liveCols();
    if (!cols.length) return null;
    let c = cols.find(x => sameBinder(x.id, S.curCol));
    if (!c) { c = cols.find(col => col.kind === 'keep') || cols[0]; S.curCol = c.id; }
    return c;
  }

  /* The v1 -> v2 key migration, reported rather than assumed.

     A migration that silently half-worked is the worst outcome here, because
     an unmatched row still displays — it just shows no price and no art, and
     you would have to notice that yourself. So: say what happened, name the
     rows that need a human, and stay on screen until dismissed. */
  function renderMigrationReport() {
    const host = $('#mig-report');
    if (!host) return;

    const r = S.migrationReport || load('optcg.migrationReport', null);
    if (!r || (S.migrationDismissed)) { host.innerHTML = ''; return; }

    const stuck = (r.unmatched || 0) + (r.ambiguous || 0);
    if (!r.migrated && !stuck) { host.innerHTML = ''; return; }

    host.innerHTML = `
      <div class="note ${stuck ? 'warn' : ''} small" style="margin-bottom:14px">
        <b>Older binder entries</b>
        ${r.migrated ? `<br>${r.migrated} ${r.migrated === 1 ? 'entry linked' : 'entries linked'} to the current catalog.` : ''}
        ${stuck ? `<br><b>${stuck} row${stuck === 1 ? '' : 's'} could not be matched</b> and
          ${stuck === 1 ? 'was' : 'were'} left exactly as ${stuck === 1 ? 'it was' : 'they were'} —
          nothing was deleted. ${r.ambiguous ? `${r.ambiguous} matched more than one card. ` : ''}
          Re-add ${stuck === 1 ? 'it' : 'them'} by hand and delete the old row.
          ${r.examples && r.examples.length
            ? `<br><span class="mono muted" style="font-size:11px">${
                 r.examples.map(key => {
                   const item = C.legacyIdentity(key);
                   return esc(item ? [item.name, item.number].filter(Boolean).join(' · ') : 'Unlinked card');
                 }).join('<br>')}</span>` : ''}`
          : ' Everything matched.'}
        <br><button class="btn ghost small" id="mig-dismiss" style="margin-top:8px">Dismiss</button>
      </div>`;

    const btn = $('#mig-dismiss');
    if (btn) btn.addEventListener('click', () => {
      S.migrationDismissed = true;
      try { localStorage.removeItem('optcg.migrationReport'); } catch (_) {}
      renderMigrationReport();
    });
  }

  /* Cards stranded on a deleted binder.

     Excluding them from the totals is correct but not sufficient — silently
     dropping value the user entered is its own bug. Surfaced with a one-click
     move into Keeping so they can be recovered rather than merely hidden. */
  function renderStranded(rows) {
    const host = $('#stranded-report');
    if (!host) return;
    if (!rows || !rows.length) { host.innerHTML = ''; return; }

    host.innerHTML = `
      <div class="note warn small" style="margin-bottom:14px">
        <b>${rows.length === 1 ? 'A card' : rows.length + ' cards'} lost
        ${rows.length === 1 ? 'its' : 'their'} binder.</b>
        This happens when one device deletes a binder while another adds to it.
        They are not counted in the totals below, because they are not in any
        binder — but nothing has been deleted.
        <br><button class="btn small" id="stranded-fix" style="margin-top:8px">
          Move ${rows.length === 1 ? 'it' : 'them'} to Keeping</button>
      </div>`;

    const btn = $('#stranded-fix');
    if (btn) btn.addEventListener('click', () => {
      const keep = liveCols().find(c => c.kind === 'keep');
      if (!keep) return;
      for (const it of rows) { it.colId = keep.id; it.updatedAt = Date.now(); }
      persistCollection();
      renderCollection();
    });
  }

  let collectionHistoryRun;

  function renderCollectionHistory(items) {
    const holdings = new Map();
    for (const item of items) {
      const card = S.byKey[item.key];
      const qty = C.qtyOf(item);
      const printing = holdingPrinting(item, card);
      if (!card || !qty || printing == null || C.isGraded(item) || (item.cond && item.cond !== 'NM')) continue;
      const key = holdingKey(card.id, printing);
      const row = holdings.get(key) || { card, printing, qty: 0 };
      row.qty += qty;
      holdings.set(key, row);
    }
    const copies = items.reduce((sum, item) => sum + C.qtyOf(item), 0);
    const day = Math.floor(Date.now() / 86400000);
    const signature = JSON.stringify([day, copies, [...holdings.values()]
      .map(row => [row.card.id, row.printing, row.qty]).sort()]);
    if (collectionHistoryRun?.signature === signature && collectionHistoryRun.catalog === S.byKey) return;

    const run = { signature, catalog: S.byKey };
    collectionHistoryRun = run;
    const chart = $('#col-history');
    const coverage = $('#col-history-coverage');
    coverage.textContent = '';
    const pending = Promise.resolve(S.historyWrite).then(() => OQ_HISTORY.scan([...holdings.values()], (row, points) => ({
      ...row, points, signal: OQ_MARKET.analyze(points, day, E.rarityBadge(row.card).text)
    }), () => {})).then(result => {
      const history = C.holdingHistory(result.rows);
      if (collectionHistoryRun === run) {
        run.signals = new Map(result.rows.map(row => [holdingKey(row.card.id, row.printing), row.signal]));
        run.partial = result.unavailable > 0 || result.storageUnavailable;
        coverage.textContent = copies
          ? `${history.copies.toLocaleString()} of ${copies.toLocaleString()} ${copies === 1 ? "copy" : "copies"} tracked · Current raw NM holdings at historical market prices. Only dates with all tracked finishes included.`
          : '';
        refreshCollectionSignals();
      }
      return {
        ...history, archiveUnavailable: result.unavailable > 0, storageUnavailable: result.storageUnavailable,
        emptyMessage: !copies ? 'Add cards to start tracking your collection.' :
          !history.points.length ? 'No common price dates for your tracked holdings yet.' : ''
      };
    });
    OQ_HISTORY.holdingsChart(chart, pending).catch(() => {
      if (collectionHistoryRun !== run) return;
      run.signals = new Map();
      run.partial = true;
      chart.querySelector('[role="status"]').textContent = 'Could not load collection history.';
      refreshCollectionSignals();
    });
  }

  function baseSrCards(cards) {
    const originals = new Map();
    for (const card of cards) {
      if (!/^(SR|Super Rare)$/i.test(String(card.rarity).trim())) continue;
      const number = NAV.printedNumber(card).toUpperCase();
      const prefix = number.split('-')[0];
      // Combined English releases such as OP14-EB04 contain base cards from both sets.
      const release = String(card.originSet || card.set_id || '').toUpperCase().replace(/([A-Z])-(\d)/g, '$1$2');
      if (!/^(?:[A-Z]+\d{2})(?:-[A-Z]+\d{2})*$/.test(release)) continue;
      const codes = release.split('-');
      if (!prefix || card.productKind === 'promo' || !codes.includes(prefix)) continue;
      if (E.parseVariants(card.card_name).length || NAV.treatment(E.rarityBadge(card),card) !== 'Regular') continue;
      const previous = originals.get(number);
      if (!previous || Number(card.id) < Number(previous.id)) originals.set(number,card);
    }
    return [...originals.values()];
  }

  function srChecklistSets(cards, groups) {
    // Same-day entries follow the collector's preferred checklist order.
    const releases = [
      ['2022-12-02','OP01 ST01 ST02 ST03 ST04'],
      ['2023-02-03','ST05'], ['2023-03-10','OP02 ST06'], ['2023-06-30','OP03 ST07'],
      ['2023-08-11','ST08 ST09'], ['2023-09-22','OP04'], ['2023-11-10','ST10'], ['2023-12-08','OP05'],
      ['2024-02-02','ST11'], ['2024-03-15','OP06 ST12'], ['2024-04-19','ST13'],
      ['2024-05-03','EB01'], ['2024-06-28','OP07'], ['2024-08-16','ST14'], ['2024-09-13','OP08'],
      ['2024-10-25','ST15 ST16 ST17 ST18 ST19 ST20'], ['2024-11-08','PRB01'], ['2024-12-13','OP09'],
      ['2025-03-14','ST21'], ['2025-03-21','OP10'], ['2025-05-09','EB02'],
      ['2025-06-06','OP11 ST23 ST24 ST25 ST26 ST27 ST28'], ['2025-08-22','OP12'],
      ['2025-09-05','ST22'], ['2025-10-03','PRB02'], ['2025-11-07','OP13'],
      ['2026-01-16','OP14 ST29'], ['2026-02-20','EB03'],
      // Group the EB04 numbers from both bundles immediately after OP15.
      ['2026-04-03','OP15 EB04'], ['2026-06-12','OP16 ST30'], ['2026-07-31','ST31 ST32 ST33 ST34 ST35 ST36'],
      ['2026-08-28','OP17'], ['2026-10-30','EB05'], ['2026-11-20','OP18'], ['2026-12-18','ST37 ST38'],
      ['2027-01-29','EB06'], ['2027-03-05','OP19'], ['2027-04-23','PEB01']
    ];
    const timeline = new Map(releases.flatMap(([date,codes]) =>
      codes.split(' ').map((code,index) => [code,{date,index}])));
    const byGroup = new Map(groups.map(group => [String(group.group),group]));
    const sets = new Map();
    for (const card of cards) {
      const prefix = card.card_set_id.split('-')[0].toUpperCase();
      const id = prefix.replace(/(\d+)$/, '-$1');
      if (!sets.has(id)) {
        const group = byGroup.get(String(card.groupId));
        const release = timeline.get(prefix);
        const name = prefix === 'EB04' ? 'Included with OP-14 and OP-15' : (card.set_name || '')
          .replace(new RegExp('^'+id.replace('-','-?')+'\\s*[:–—-]\\s*','i'),'');
        sets.set(id,{id,code:id,name,date:release?.date || group?.publishedOn || '9999',
          index:release?.index ?? 99,cards:[]});
      }
      sets.get(id).cards.push(card);
    }
    for (const set of sets.values()) {
      set.cards.sort((a,b) => a.card_set_id.localeCompare(b.card_set_id,undefined,{numeric:true}));
    }
    return [...sets.values()].sort((a,b) => a.date.localeCompare(b.date) || a.index-b.index ||
      a.code.localeCompare(b.code,undefined,{numeric:true}));
  }

  function renderSrChecklist() {
    if (!$('#sr-master').open) return;
    const cards = baseSrCards(Object.values(S.byKey));
    const marks = new Set(collectionState().srChecklist || []);
    const sets = srChecklistSets(cards,S.catalogGroups);
    const picker = $('#sr-set'), selected = picker.value;
    picker.innerHTML = '<option value="">All sets</option>' + sets.map(set =>
      `<option value="${esc(set.id)}">${esc([set.code,set.name].filter(Boolean).join(' · '))}</option>`).join('');
    if (sets.some(set => set.id === selected)) picker.value = selected;
    const visible = sets.filter(set => !picker.value || set.id === picker.value).flatMap(set => set.cards);
    $('#sr-progress').textContent = visible.length
      ? visible.filter(card=>marks.has(E.cardKey(card))).length + ' of ' + visible.length + ' marked'
      : 'No Super Rares in the loaded catalog.';
    $('#sr-grid').innerHTML = visible.map(card => {
      const id = E.cardKey(card), owned = marks.has(id);
      const number = NAV.printedNumber(card).toUpperCase();
      const fallback = 'https://limitlesstcg.nyc3.cdn.digitaloceanspaces.com/one-piece/' +
        number.split('-')[0] + '/' + number + '_EN.webp';
      return `<button type="button" class="sr-tile" aria-pressed="${owned}" data-sr-key="${esc(id)}">
        <span class="sr-art"><img src="${esc(card.card_image || fallback)}" data-fallback="${card.card_image ? esc(fallback) : ''}" loading="lazy" alt=""><span hidden>Artwork unavailable</span></span>
        <strong>${esc(card.card_name)}</strong><small>${esc(card.card_set_id || '')}</small></button>`;
    }).join('');
  }

  function wireSrChecklist() {
    on('#sr-master','panelopen',renderSrChecklist);
    on('#sr-set','change',renderSrChecklist);
    const grid = $('#sr-grid'), panel = $('#sr-master');
    grid.addEventListener('error', event => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement)) return;
      if (img.dataset.fallback) {
        const fallback = img.dataset.fallback;
        delete img.dataset.fallback;
        img.src = fallback;
      } else {
        img.hidden = true;
        img.nextElementSibling.hidden = false;
      }
    }, true);
    let press;
    function cancelHold() {
      if (!press) return;
      clearTimeout(press.timer);
      press.button.classList.remove('sr-holding');
      press = null;
    }
    function toggle(button) {
      const id = button.dataset.srKey, marks = new Set(collectionState().srChecklist || []);
      if (button.getAttribute('aria-pressed') === 'true') marks.delete(id);
      else marks.add(id);
      if (!saveUserRecords('srChecklist',[...marks])) {
        $('#sr-progress').textContent = 'Could not save this change. Try again.';
        return;
      }
      button.setAttribute('aria-pressed', String(marks.has(id)));
      const tiles = $$('[data-sr-key]', $('#sr-grid'));
      $('#sr-progress').textContent = tiles.filter(tile => tile.getAttribute('aria-pressed') === 'true').length +
        ' of ' + tiles.length + ' marked';
    }
    grid.addEventListener('pointerdown', event => {
      cancelHold();
      const button = event.target.closest('[data-sr-key]');
      if (!button || !event.isPrimary || event.button !== 0) return;
      button.classList.add('sr-holding');
      press = {id:event.pointerId, x:event.clientX, y:event.clientY, button, timer:setTimeout(() => {
        cancelHold();
        if (panel.open && button.isConnected && !document.hidden) toggle(button);
      }, 500)};
    });
    window.addEventListener('pointermove', event => {
      if (press?.id === event.pointerId && Math.hypot(event.clientX-press.x, event.clientY-press.y)>9) cancelHold();
    }, {passive:true});
    window.addEventListener('pointerdown', event => {
      if (press && press.id !== event.pointerId) cancelHold();
    }, true);
    for (const type of ['pointerup','pointercancel','blur']) window.addEventListener(type,cancelHold);
    panel.addEventListener('scroll',cancelHold,true);
    panel.addEventListener('close',cancelHold);
    document.addEventListener('visibilitychange',cancelHold);
    grid.addEventListener('contextmenu', event => event.preventDefault());
    grid.addEventListener('dragstart', event => event.preventDefault());
    grid.addEventListener('click', event => {
      const button = event.target.closest('[data-sr-key]');
      if (button && event.detail === 0 && !event.pointerType) toggle(button);
    });
  }

  function renderCollection() {
    renderSrChecklist();
    const col = currentCol();
    renderBinders();
    renderMigrationReport();

    // ---- headline numbers across every binder
    // Only cards in a binder that still exists. A sync race can strand rows on
    // a deleted binder: invisible in every binder, yet still inflating the
    // headline total, so the number disagreed with everything you could see.
    const placed = C.livePlaced(S.items, S.cols);
    renderStranded(C.orphans(S.items, S.cols));
    const all = C.valueOf(placed, priceForKey);

    // Trade stock valued at what a vendor would actually give for it. Each
    // binder carries its own rate because not every buyer offers the same.
    let tradeAtRate = 0;
    for (const c of liveCols()) {
      if (c.kind !== 'trade') continue;
      tradeAtRate += C.valueOf(itemsIn(c.id), priceForKey).total * (C.rateOf(c) / 100);
    }
    const gain = (all.gain > 0 ? '+' : all.gain < 0 ? '−' : '') + E.money(Math.abs(all.gain), 2);

    $('#col-stats').innerHTML =
      stat('Collection value', all.cards > all.unpriced ? E.money(all.total, 2) : '—',
        `${all.cards.toLocaleString()} ${all.cards === 1 ? "copy" : "copies"}${all.unpriced ? ` · ${all.unpriced.toLocaleString()} unpriced` : ''}`, 'hero') +
      stat('Recorded cost', all.costedCards ? E.money(all.cost, 2) : '—',
        `${all.costedCards.toLocaleString()} of ${all.cards.toLocaleString()} ${all.cards === 1 ? "copy" : "copies"}`) +
      stat('Gain / loss', all.comparableCards ? gain : '—',
        all.comparableCards
          ? `${all.comparableCards.toLocaleString()} of ${all.cards.toLocaleString()} ${all.cards === 1 ? "copy" : "copies"}` +
            (all.gainPct == null ? '' : ` · ${all.gainPct > 0 ? '+' : ''}${E.pct(all.gainPct, 1)}`)
          : 'Needs cost and value', all.gain > 0 ? 'collection-up' : all.gain < 0 ? 'collection-down' : '') +
      stat('Trade estimate', E.money(tradeAtRate, 2), 'At your binder trade rates');

    renderCollectionHistory(placed);
    renderTransactions();
    renderAddGrid();
    renderScoreboard();
    renderColTable(col);
  }

  /* Show the live box price as the cost placeholder for the selected set. */
  function syncOpenCostHint() {
    const sel = $('#op-set'), cost = $('#op-cost');
    if (!sel || !cost) return;
    const boxes = Math.max(1, parseInt(($('#op-boxes') || {}).value, 10) || 1);
    const live = sealedPrice(sel.value, 'box');
    cost.placeholder = live ? Math.round(live * boxes) : '150';
    const hint = $('#op-cost-hint');
    if (hint) {
      hint.textContent = live
        ? `Market · ${E.money(live)}/box` + (boxes > 1 ? ` · ${E.money(live * boxes)} for ${boxes}` : '')
        : 'No live box price';
    }
  }

  /* ---- rip scoreboard ---------------------------------------------------- */
  function renderScoreboard() {
    const sel = $('#op-set');
    if (sel && sel.dataset.filled !== '1') {
      sel.innerHTML = liveSets().map(s =>
        `<option value="${esc(s.id)}">${esc(s.short)} · ${esc(s.name)}</option>`).join('');
      sel.dataset.filled = '1';
      // Prefill the cost from the live box price so logging an opening is two
      // fields instead of three. Only ever a PLACEHOLDER, never a value: what
      // you actually paid is the whole point of this number, and quietly
      // filling in market price would turn the scoreboard into a comparison
      // of market against itself.
      sel.addEventListener('change', syncOpenCostHint);
    }
    syncOpenCostHint();

    const sb = C.scoreboard(S.opens, S.items, priceForKey, setShort,
                            id => !!D.SETS.find(s => s.id === id),
                            key => (S.byKey[key] || {}).set_id || '');
    const body = $('#score-body');
    if (!body) return;

    if (!sb.rows.length) {
      $('#score-sub').textContent = '';
      body.innerHTML = `<div class="small muted">
        Log a box and mark its pulls to compare their value with what you paid.</div>`;
      return;
    }

    const t = sb.total;
    $('#score-sub').innerHTML = `${t.boxes} ${t.boxes === 1 ? "box" : "boxes"} · ${E.money(t.spent)} spent`;

    // Spent money but logged nothing yet is unfinished bookkeeping, not a 100%
    // loss. Showing −100% here would be technically true and completely wrong.
    const pending = t.spent > 0 && t.pulledCards === 0;

    body.innerHTML = `
      <div class="grid g-4" style="gap:10px;margin-bottom:14px">
        ${stat('Spent on sealed', E.money(t.spent), `${t.boxes} ${t.boxes === 1 ? "box" : "boxes"}`)}
        ${stat('Pulled', pending ? '—' : E.money(t.pulledValue),
               pending ? 'nothing logged yet' : `${t.pulledCards} ${t.pulledCards === 1 ? "card" : "cards"} logged`)}
        ${pending
          ? stat('Net', '—', 'log your pulls to see this', 'hero')
          : stat('Net', (t.net >= 0 ? '+' : '−') + E.money(Math.abs(t.net)),
                 t.ret != null ? (t.ret >= 0 ? '+' : '') + E.pct(t.ret, 0) + ' return' : '', 'hero')}
        ${stat('Per box', (pending || !t.boxes) ? '—' : E.money(t.pulledValue / t.boxes), 'average pulled')}
      </div>
      <div class="tbl-scroll" style="max-height:260px">
        <table class="tbl"><thead><tr>
          <th>Set</th><th class="num">Boxes</th><th class="num">Spent</th>
          <th class="num">Pulled</th><th class="num">Net</th><th></th>
        </tr></thead><tbody>
        ${sb.rows.map(r => `<tr>
          <td><b>${esc(r.name)}</b></td>
          <td class="num" data-l="Boxes">${r.boxes || '—'}</td>
          <td class="num" data-l="Spent">${E.money(r.spent)}</td>
          <td class="num" data-l="Pulled value">${E.money(r.pulledValue)}</td>
          <td data-l="Net" class="num ${r.incomplete ? 'muted' : r.net >= 0 ? 'up' : 'down'}">
            <b>${r.incomplete ? '—' : (r.net >= 0 ? '+' : '−') + E.money(Math.abs(r.net))}</b></td>
          <td class="num small muted">${r.incomplete ? 'no pulls logged yet' : ''}</td>
        </tr>`).join('')}
        </tbody></table>
      </div>
      <div class="small muted" style="margin-top:10px">
        Only cards marked <b>pulled</b> count. Change this in Edit holdings.
      </div>`;
  }

  function renderBinders() {
    const cols = liveCols();
    const cur = currentCol();

    $('#col-list').innerHTML = cols.map(c => {
      const v = C.valueOf(itemsIn(c.id), priceForKey);
      const rate = C.rateOf(c);
      const isTrade = c.kind === 'trade';
      return `<button type="button" class="binder" data-col="${esc(c.id)}" aria-pressed="${sameBinder(c.id, S.curCol)}" aria-controls="binder-holdings">
        <span class="bn"><b>${esc(c.name)}${c.locked
            ? '<span class="lockicon" title="Permanent binder">🔒</span>' : ''}</b>
          <span>${(D.COLLECTION_KINDS[c.kind] || {}).label || c.kind} · ${v.cards} ${v.cards === 1 ? 'card' : 'cards'}${
            isTrade && rate !== 100 ? ` · ${rate}% of market` : ''}</span></span>
        <span class="bv">${E.money(isTrade ? v.total * rate / 100 : v.total)}${
          isTrade && rate !== 100
            ? `<span class="small muted" style="display:block;font-weight:400">${E.money(v.total)} mkt</span>` : ''}</span>
      </button>`;
    }).join('')
    + (cur && cur.kind === 'trade' ? `
      <label class="fld" style="margin:12px 0 4px">
        <span>What this buyer pays, as % of market</span>
        <div style="display:flex;align-items:center;gap:8px">
          <input type="range" id="trade-pct" min="10" max="100" step="5" value="${C.rateOf(cur)}">
          <b class="mono" id="trade-pct-v" style="min-width:44px;text-align:right">${C.rateOf(cur)}%</b>
        </div>
      </label>
      <div class="small muted" style="margin-bottom:8px">
        Vendors and traders rarely go 1:1. Set this per binder — a shop offering 60%
        and a friend trading at 90% can be separate binders.
      </div>` : '')
    + (cur && cur.locked
        ? `<div class="small muted" style="margin-top:8px;display:flex;gap:6px;align-items:center">
             <span style="opacity:.7">🔒</span>
             <span>Permanent binder</span>
           </div>`
        : cols.length > 1
          ? `<button class="btn ghost small" id="col-del" style="width:100%;margin-top:6px">Delete this binder</button>`
          : '');

    const pct = $('#trade-pct'), pctV = $('#trade-pct-v');
    if (pct) {
      // Live label while dragging, commit on release — otherwise every step
      // would rewrite the binder and schedule a sheet push.
      pct.addEventListener('input', () => { pctV.textContent = pct.value + '%'; });
      pct.addEventListener('change', () => {
        const c = currentCol();
        if (!c) return;
        c.tradePct = parseInt(pct.value, 10);
        c.updatedAt = Date.now();
        persistCollection();
        renderCollection();
      });
    }

    const del = $('#col-del');
    if (del) del.addEventListener('click', () => {
      const col = currentCol();
      // Belt and braces: the button is not rendered for locked binders, but a
      // delete path should never rely on the UI having hidden it.
      if (!col || col.locked) return;
      const n = itemsIn(col.id).length;
      if (!confirm(`Delete "${col.name}"${n ? ' and its ' + n + ' cards' : ''}?`)) return;
      col.deleted = 1; col.updatedAt = Date.now();
      for (const it of itemsIn(col.id)) { it.deleted = 1; it.updatedAt = Date.now(); }
      S.curCol = null;
      persistCollection();
      renderCollection();
    });
  }

  /* ---- tap-to-add grid --------------------------------------------------- */
  function renderAddGrid() {
    const col = currentCol();
    $('#add-target').textContent = col ? 'adding to ' + col.name : '';
    if (!$('.collection-add').open) return;
    // Collections include everything you can own, not just what you can pull.
    const sets = browseSets();
    if (!S.addSet || !sets.some(s => s.id === S.addSet)) {
      const boosters = liveSets();
      S.addSet = boosters.length ? defaultSetId(boosters) : (sets[0] && sets[0].id);
    }

    const sel = $('#add-set');
    if (sel.dataset.filled !== '1' || sel.value !== S.addSet) {
      const group = (label, list) => list.length
        ? `<optgroup label="${esc(label)}">` + list.map(s =>
            `<option value="${esc(s.id)}"${s.id === S.addSet ? ' selected' : ''}>${esc(s.short)} · ${esc(s.name)}</option>`
          ).join('') + '</optgroup>' : '';
      sel.innerHTML =
        group('Booster sets', sets.filter(s => s.kind === 'booster')) +
        group('Promos & event cards', sets.filter(s => s.kind === 'promo')) +
        group('Starter decks', sets.filter(s => s.kind === 'deck'));
      sel.dataset.filled = '1';
    }

    const min = Number($('#add-min').value) || 0;
    const q = S.addSearch.trim().toLowerCase();

    // Search spans every product; browsing shows the chosen one. A promo you
    // are hunting for is rarely filed where you would guess.
    let pool = q
      ? browseSets().reduce((acc, s) => acc.concat(browsePool(s.id)), [])
      : browsePool(S.addSet);
    pool = pool.filter(e => e.price >= min);
    if (q) pool = pool.filter(e =>
      e.card.card_name.toLowerCase().includes(q) || e.card.card_set_id.toLowerCase().includes(q));
    pool.sort((a, b) => b.price - a.price);
    if (q) {
      // A cross-product search can return thousands; the grid is a picker,
      // not a catalogue.
      pool = pool.slice(0, 200);
    }

    const here = {}, elsewhere = {};
    for (const it of C.livePlaced(S.items, S.cols)) {
      if (sameBinder(it.colId, col?.id)) {
        here[it.key] = (here[it.key] || 0) + C.qtyOf(it);
      } else elsewhere[it.key] = true;
    }

    $('#add-grid').innerHTML = pool.slice(0, 120).map(e => {
      const n = here[e.key] || 0;
      const cls = n ? ' owned' : (elsewhere[e.key] ? ' elsewhere' : '');
      return `
      <div class="pick${cls}" data-key="${esc(e.key)}"
           title="${esc(e.card.card_name)}${n ? ' — in this binder, tap to add another' : elsewhere[e.key] ? ' — in another binder' : ''}">
        ${cardArt(e.card)}
        ${n > 1 ? `<span class="qtybadge">${n}</span>` : ''}
        <div class="pmeta"><span class="pp${e.unpriced ? ' nopx' : ''}">${
          e.unpriced ? 'no price' : E.money(e.price)}</span>${rarityChip(e.card)}</div>
        <div class="pn">${esc(e.card.card_set_id)}</div>
      </div>`; }).join('') || `<div class="small muted">Nothing at that filter.</div>`;

    $$('#add-grid .pick').forEach(el => el.addEventListener('click', () => quickAddCard(el.dataset.key)));
    fitGridRows('#add-grid', 3);
  }

  function quickAddCard(key) {
    const col = currentCol();
    // Non-pullable cards must never count toward ripping profit.
    if (!col || !addHolding(col, key, S.byKey[key]?.printing, 1, isPullable(key) ? 'pull' : 'buy')) return;
    persistCollection();
    renderCollection();
  }

  /* ---- the binder table -------------------------------------------------- */
  function collectionSignal(item) {
    const card = S.byKey[item.key];
    const printing = holdingPrinting(item, card);
    const unavailable = reason => ({ call: 'Unavailable', label: 'Unavailable', reason });
    if (!card) return unavailable('Link this holding to a catalog card to see its market signal.');
    if (!C.qtyOf(item)) return unavailable('A market signal requires at least one held copy.');
    if (C.isGraded(item) || (item.cond && item.cond !== 'NM')) {
      return unavailable('Market signals use raw near-mint prices and do not apply to this holding’s grade or condition.');
    }
    if (printing == null || ![card.printing, card.alt_printing?.printing].filter(value => value != null).includes(printing)) {
      return unavailable('Confirm an available finish in Edit holdings to see its raw near-mint market signal.');
    }
    if (!collectionHistoryRun?.signals) return { call: 'Checking', label: 'Checking', reason: 'Checking this finish’s raw near-mint market history.' };
    const signal = collectionHistoryRun.signals.get(holdingKey(card.id, printing));
    if (!signal) return unavailable('Market history could not be loaded for this exact finish.');
    const labels = { 'Buy Now': 'Buy', 'Sell Now': 'Sell', Hold: 'Hold', 'Insufficient data': 'No clear signal' };
    if (!Object.hasOwn(labels, signal.call)) return unavailable('A market verdict is unavailable for this finish.');
    return { call: signal.call, label: labels[signal.call], analysis: signal,
      reason: `Raw near-mint ${printing} market reference. ${signal.reason || 'Open card details to review the price evidence.'}` };
  }

  function collectionSignalBadge(item, interactive = false) {
    const signal = collectionSignal(item);
    const description = `${signal.label}. ${signal.reason}${interactive ? ' View card details.' : ''}`;
    const attributes = `class="market-call collection-signal${interactive ? ' collection-card-signal' : ''}" data-call="${esc(signal.call)}" data-collection-signal="${esc(item.id)}" title="${esc(signal.reason)}" aria-label="${esc(description)}"`;
    const context = `<span class="collection-price-context" data-collection-context="${esc(item.id)}">${marketContextMarkup(signal.analysis)}</span>`;
    return (interactive ? `<button type="button" ${attributes} data-key="${esc(item.key)}" data-printing="${esc(holdingPrinting(item))}" data-sale-condition="${esc(item.cond || 'NM')}">${esc(signal.label)}</button>`
      : `<span ${attributes} role="img">${esc(signal.label)}</span>`) + context;
  }

  function isSellNow(item) {
    return collectionSignal(item).call === 'Sell Now';
  }

  function renderCollectionSignals(items) {
    const button = $('#col-sell');
    const selling = items.filter(isSellNow);
    const count = new Set(selling.map(item => holdingKey(item.key, holdingPrinting(item)))).size;
    button.textContent = collectionHistoryRun?.signals ? `Sell (${count})` : signalLabels['Sell Now'];
    button.disabled = !collectionHistoryRun?.signals || !items.length;
    $('#col-signal-status').textContent = items.length
      ? collectionHistoryRun?.partial ? 'Some signals are unavailable.' :
        !collectionHistoryRun?.signals ? 'Checking market signals…' : ''
      : '';
    const byId = new Map(items.map(item => [String(item.id), item]));
    $$('[data-collection-signal]', $('#view-collection')).forEach(badge => {
      const item = byId.get(badge.dataset.collectionSignal);
      if (!item) return;
      const signal = collectionSignal(item);
      badge.dataset.call = signal.call;
      badge.textContent = signal.label;
      badge.title = signal.reason;
      badge.setAttribute('aria-label', `${signal.label}. ${signal.reason}${badge.tagName === 'BUTTON' ? ' View card details.' : ''}`);
    });
    $$('[data-collection-context]', $('#view-collection')).forEach(host => {
      const item = byId.get(host.dataset.collectionContext);
      host.innerHTML = item ? marketContextMarkup(collectionSignal(item).analysis) : '';
    });
  }

  function refreshCollectionSignals() {
    if (S.tab !== 'collection') return;
    const col = currentCol();
    if ($('#col-sell').getAttribute('aria-pressed') === 'true') renderColTable(col);
    else renderCollectionSignals(col ? itemsIn(col.id) : []);
  }

  // Display compatible lots together without losing individual costs, notes
  // or acquisition sources in the editor, backups and ripping totals.
  function galleryRows(rows) {
    const grouped = new Map();
    for (const row of rows) {
      const { it } = row;
      const id = JSON.stringify([String(it.colId), String(it.key), holdingPrinting(it), it.cond,
        it.grader || '', String(it.grade ?? ''), C.amount(it.value)]);
      if (grouped.has(id)) {
        grouped.get(id).qty += row.qty;
        grouped.get(id).lots.push(it);
      } else grouped.set(id, { ...row, lots:[it] });
    }
    return [...grouped.values()];
  }

  let exportRows = [];
  function wireCardExport() {
    const panel = $('#card-export'), status = $('#export-status'), links = $('#export-files');
    let snapshot, controller;
    function clear() {
      controller?.abort();
      for (const link of $$('a', links)) URL.revokeObjectURL(link.href);
      links.replaceChildren();
      status.textContent = '';
    }
    panel.addEventListener('close', clear);
    panel.addEventListener('panelopen', () => {
      clear();
      snapshot = OQ_EXPORT.cards(exportRows);
      const copies = snapshot.reduce((total, card) => total + card.qty, 0);
      $('#export-count').textContent = snapshot.length + (snapshot.length === 1 ? ' distinct card' : ' distinct cards') +
        ' · ' + copies + (copies === 1 ? ' copy' : ' copies') +
        ' · ' + (currentCol()?.name || 'Binder') + ' · Current view';
      for (const button of $$('[data-export]',panel)) button.disabled = !snapshot.length;
    });
    panel.addEventListener('click', async event => {
      const format = event.target.closest('[data-export]')?.dataset.export;
      if (!format || !snapshot.length) return;
      clear();
      controller = new AbortController();
      const {signal} = controller;
      const progress = text => { if (!signal.aborted) status.textContent = text; };
      try {
        const {files,missing} = await OQ_EXPORT.generate(snapshot,format,signal,progress);
        if (signal.aborted) return;
        progress(missing ? missing + ' images unavailable. Retry with a connection or download with placeholders.' : 'Ready to save.');
        if (navigator.canShare?.({files})) {
          const share = document.createElement('button');
          share.type = 'button';
          share.className = 'btn primary';
          share.textContent = files.length > 1 ? 'Share all pages' : 'Share file';
          share.onclick = async () => {
            try { await navigator.share({files}); }
            catch (e) { if (e.name !== 'AbortError') progress('Sharing unavailable. Use Download instead.'); }
          };
          links.append(share);
        }
        files.forEach((file,i) => {
          const a = document.createElement('a');
          a.className = 'btn';
          a.href = URL.createObjectURL(file);
          a.download = file.name;
          a.textContent = 'Download ' + format.toUpperCase() + (files.length > 1 ? ' · Page ' + (i+1) : '');
          links.append(a);
        });
      } catch {
        progress('Export failed. Check your connection and try again.');
      }
    });
  }

  let bulkGroups = new Map(), bulkBinder = null;
  const bulkSelected = new Set();

  function paintBulk() {
    const active = bulkBinder != null;
    $('#bulk-actions').hidden = !active;
    $('#bulk-select').hidden = active || !bulkGroups.size;
    $('#bulk-count').textContent = bulkSelected.size + ' selected';
    $('#bulk-move').disabled = !bulkSelected.size || !liveCols().some(col => !sameBinder(col.id, bulkBinder));
    $('#bulk-copy').disabled = $('#bulk-move').disabled;
    $('#bulk-delete').disabled = !bulkSelected.size;
    for (const tile of $$('#binder-gallery [data-bulk-item]')) {
      const selected = bulkSelected.has(tile.dataset.bulkItem);
      tile.classList.toggle('selecting', active);
      tile.classList.toggle('selected', selected);
      const button = tile.querySelector('.binder-art');
      if (active) button.setAttribute('aria-pressed', String(selected));
      else button.removeAttribute('aria-pressed');
    }
  }

  function endBulk() {
    bulkBinder = null;
    bulkSelected.clear();
    paintBulk();
  }

  function wireBulkSelection() {
    const gallery = $('#binder-gallery'), status = $('#bulk-status'), dialog = $('#bulk-destination');
    let press, suppressClick = false;
    function stopPress() {
      clearTimeout(press?.timer);
      press = null;
    }
    function select(id) {
      if (!bulkGroups.has(id)) return;
      bulkBinder = currentCol().id;
      status.textContent = '';
      if (bulkSelected.has(id)) bulkSelected.delete(id);
      else bulkSelected.add(id);
      paintBulk();
    }
    on('#bulk-select', 'click', () => {
      bulkBinder = currentCol().id;
      status.textContent = '';
      paintBulk();
      gallery.querySelector('.binder-art')?.focus({preventScroll:true});
    });
    on('#bulk-cancel', 'click', () => { endBulk(); $('#bulk-select').focus({preventScroll:true}); });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && bulkBinder != null && !document.querySelector('dialog[open]')) {
        endBulk();
        $('#bulk-select').focus({preventScroll:true});
      }
    });
    gallery.addEventListener('pointerdown', event => {
      stopPress();
      suppressClick = false;
      const tile = event.target.closest('[data-bulk-item]');
      if (!tile || !event.isPrimary || event.button !== 0 || bulkBinder != null) return;
      press = { x:event.clientX, y:event.clientY, timer:setTimeout(() => {
        if (tile.isConnected && S.tab === 'collection') {
          select(tile.dataset.bulkItem);
          suppressClick = true;
        }
        stopPress();
      }, 450) };
    });
    window.addEventListener('pointermove', event => {
      if (press && Math.hypot(event.clientX-press.x, event.clientY-press.y)>10) stopPress();
    }, {passive:true});
    for (const type of ['pointerup','pointercancel','blur']) window.addEventListener(type, stopPress);
    gallery.addEventListener('contextmenu', event => {
      if (event.target.closest('[data-bulk-item]') && (press || bulkBinder != null)) event.preventDefault();
    });
    gallery.addEventListener('click', event => {
      const tile = event.target.closest('[data-bulk-item]');
      if (!tile) return;
      if (suppressClick && event.detail) { suppressClick = false; return; }
      const button = tile.querySelector('.binder-art');
      if (bulkBinder != null) select(tile.dataset.bulkItem);
      else if (!button.dataset.key) openUnlinkedHolding(tile.dataset.bulkItem);
      else openCatalogCard(button.dataset.key, button.dataset.printing, button.dataset.saleCondition, button.dataset.item);
    });
    function apply(destination, copy = false) {
      if (!bulkSelected.size || !sameBinder(bulkBinder,currentCol()?.id)) return;
      const lots = [...bulkSelected].flatMap(id=>bulkGroups.get(id) || []);
      const copies = lots.reduce((sum,it)=>sum+C.qtyOf(it),0);
      const count = copies + (copies===1?' copy':' copies');
      if (destination == null && !confirm('Delete '+count+' from '+currentCol().name+'?')) return;
      const disk = collectionState();
      const binders = C.live(disk.rows.cols);
      const target = binders.find(col=>sameBinder(col.id,destination));
      const localItems = itemsIn(bulkBinder);
      const savedItems = C.live(disk.rows.items).filter(it=>sameBinder(it.colId,bulkBinder));
      const saved = new Map(savedItems.map(it=>[it.id,JSON.stringify(it)]));
      if (!binders.some(col=>sameBinder(col.id,bulkBinder)) ||
          (destination != null && (!target || sameBinder(destination,bulkBinder))) ||
          localItems.length !== saved.size ||
          localItems.some(it=>JSON.stringify(it)!==saved.get(it.id)) ||
          lots.some(it=>JSON.stringify(it)!==saved.get(it.id))) {
        applyCollection(disk); endBulk(); renderCollection();
        status.textContent = 'Your binder changed. Select the cards again.';
        return;
      }
      const chosen = new Set(lots.map(it=>it.id));
      for (const it of localItems.filter(it=>chosen.has(it.id))) {
        if (copy) {
          S.items.push({ ...it, id:C.uid(), colId:target.id, updatedAt:Date.now() });
          continue;
        }
        if (target) it.colId = target.id;
        else it.deleted = 1;
        it.updatedAt = Math.max(Date.now(), (Number(it.updatedAt)||0)+1);
      }
      const success = persistCollection();
      endBulk(); renderCollection();
      const verb = copy ? 'Copied ' : 'Moved ';
      status.textContent = success ? (target?verb+count+' to '+target.name:'Deleted '+count)+'.' : '';
    }
    on('#bulk-delete', 'click', ()=>apply(null));
    function chooseDestination(action) {
      const label = action === 'copy' ? 'Copy' : 'Move';
      $('#bulk-move-title').textContent = label + ' to binder';
      $('#bulk-confirm-move').textContent = label;
      $('#bulk-confirm-move').value = action;
      $('#bulk-binder').innerHTML = liveCols().filter(col=>!sameBinder(col.id,bulkBinder))
        .map(col=>`<option value="${esc(col.id)}">${esc(col.name)}</option>`).join('');
      dialog.returnValue = '';
      dialog.showModal();
    }
    on('#bulk-move', 'click', ()=>chooseDestination('move'));
    on('#bulk-copy', 'click', ()=>chooseDestination('copy'));
    dialog.addEventListener('close', ()=>{
      if (['move','copy'].includes(dialog.returnValue)) apply($('#bulk-binder').value, dialog.returnValue==='copy');
    });
  }

  function renderColTable(col) {
    exportRows = [];
    const previousGroups = bulkGroups;
    bulkGroups = new Map();
    const gallery = $('#binder-gallery');
    if (!col) { gallery.innerHTML = ''; endBulk(); return; }

    const items = itemsIn(col.id);
    const query = searchWords($('#col-query').value);
    const tokens = query ? query.split(' ') : [];
    const sort = $('#col-sort').value;
    const sellOnly = $('#col-sell').getAttribute('aria-pressed') === 'true';
    const rows = items.filter(item => !sellOnly || isSellNow(item)).map(it => {
      const card = S.byKey[it.key];
      const legacy = card ? null : C.legacyIdentity(it.key);
      const number = card?.card_type === 'DON!!' ? 'DON!!' : card?.card_set_id || legacy?.number || (legacy?.don ? 'DON!!' : '');
      const title = card ? C.cardTitle(card.card_name, number) : legacy?.name || 'Unlinked card';
      return { it, card, title, number, qty: C.qtyOf(it), each: C.unitValue(it, priceForKey) };
    }).filter(({ title, number }) => {
      if (!query) return true;
      const numberKey = searchWords(number).replace(/ /g, '');
      return numberKey.startsWith(tokens.join('')) || tokens.every(token => (searchWords(title) + ' ' + numberKey).includes(token));
    });
    const compare = (a, b) => {
      const byName = () => a.title.localeCompare(b.title);
      if (sort === 'name') return byName();
      if (sort === 'qty') return b.qty - a.qty || byName();
      return (b.each ?? -1) * b.qty - (a.each ?? -1) * a.qty || byName();
    };
    rows.sort(compare);
    exportRows = rows;
    const v = C.valueOf(items, priceForKey);

    const rate = C.rateOf(col);
    const traded = col.kind === 'trade' && rate !== 100;

    $('#col-title').textContent = col.name;
    $('#col-sub').innerHTML =
      `${v.cards} ${v.cards === 1 ? 'card' : 'cards'} · ${traded ? '' : '<b>'}${E.money(v.total)}${traded ? ' reference' : '</b>'}` +
      (traded ? ` · <b style="color:var(--brass)">${E.money(v.total * rate / 100)} at ${rate}%</b>` : '') +
      (v.unpriced ? ` · <span class="muted">${v.unpriced} unpriced</span>` : '');
    $('#col-price-source').textContent = ['Raw market unless manually priced.',
      catalogDate()].filter(Boolean).join(' ');

    gallery.innerHTML = galleryRows(rows).sort(compare).map(({ it, lots, card, title, number, each, qty }) => {
      bulkGroups.set(String(it.id), lots);
      const state = C.isGraded(it) ? [it.grader, it.grade].join(' ') : it.cond;
      const printing = holdingPrinting(it, card);
      const finishLabel = printing == null && card?.alt_printing
        ? 'Confirm finish in Edit' : printing || (card ? 'Finish unavailable' : 'Catalog match needed');
      return `<article class="binder-card" data-bulk-item="${esc(it.id)}">
        ${card ? `<button class="binder-art" type="button" data-item="${esc(it.id)}" data-key="${esc(it.key)}" data-printing="${esc(printing)}" data-sale-condition="${esc(it.cond || 'NM')}" aria-label="View ${esc(title)}">${cardArt(card)}</button>`
          : '<button type="button" class="binder-art noart" aria-label="Edit unlinked holding"><span>Artwork unavailable</span></button>'}
        <div class="binder-card-info"><span class="binder-number">${esc(number)}</span><strong>${esc(title)}</strong>
          <span class="small muted">${esc(finishLabel)} · ${esc(state || 'Raw')}</span>
          <span class="holding-quantity" data-quantity="${qty}">${qty} ${qty === 1 ? 'copy' : 'copies'}</span>
          <div class="binder-values"><b>${(each == null ? 'Unpriced' : E.money(each * qty, 2)) + (qty > 1 ? ' <small>total</small>' : '')}</b>
          ${qty > 1 ? `<span class="small muted">${each == null ? 'Unpriced' : E.money(each, 2)} each</span>` : ''}</div>
          <span class="holding-value-source${each != null && C.amount(it.value) == null && !C.isGraded(it) ? ' standard-value' : ''}">${C.amount(it.value) != null ? 'Manual value' : C.isGraded(it) ? 'Enter a graded value in Edit' : each == null ? 'Market reference unavailable' : 'Raw market reference'}</span>
          ${lastSoldReference(card, printing, it.cond || 'NM', C.isGraded(it))}
          ${collectionSignalBadge(it)}
        </div>
      </article>`;
    }).join('') || '<p class="catalog-empty">' + (items.length ? 'No cards match these filters.' : 'This binder is empty. Find cards to start your collection.') + '</p>';

    if (!sameBinder(bulkBinder, col.id) || [...bulkSelected].some(id =>
      JSON.stringify(previousGroups.get(id)) !== JSON.stringify(bulkGroups.get(id)))) endBulk();
    else paintBulk();
    renderCollectionSignals(items);
  }

  /* ---- persistence and backup -------------------------------------------- */
  function persistCollection() {
    const disk = collectionState();
    const rows = {};
    for (const key of collectionFields) {
      const before = new Map(committedCollection.rows[key].map(row => [row.id, JSON.stringify(row)]));
      const changed = S[key].filter(row => before.get(row.id) !== JSON.stringify(row));
      rows[key] = C.mergeRows(changed, disk.rows[key]);
    }
    const next = { ...disk, rows, watch: userRecords(disk, 'watch'), comps: userRecords(disk, 'comps') };
    if (!writeCollection(next)) {
      applyCollection(disk);
      alert(collectionStorageError || 'Your collection change could not be saved. Free up browser storage and try again.');
      return false;
    }
    applyCollection(next);
    return true;
  }

  function writeCollection(snapshot) {
    if (!prepareCollectionStorage()) return false;
    snapshot.backupId = collectionState().backupId || C.uid();
    if (!save(KEY.collection, snapshot)) {
      try { localStorage.removeItem(KEY.cards); } catch (_) {}
      if (!save(KEY.collection, snapshot)) return false;
    }
    // The original keys remain readable until the replacement is durable.
    for (const key of [...collectionFields, 'watch', 'comps']) {
      if (KEY[key]) try { localStorage.removeItem(KEY[key]); } catch (_) {}
    }
    backup.change();
    return true;
  }

  function applyCollection(snapshot) {
    committedCollection = normalizeCollection(snapshot);
    Object.assign(S, structuredClone(committedCollection.rows));
  }

  function saveUserRecords(name, rows) {
    const disk = collectionState();
    return writeCollection({ ...disk, rows: disk.rows, watch: userRecords(disk, 'watch'),
      comps: userRecords(disk, 'comps'), [name]: rows });
  }

  function renderBackupStatus({ state, message, last, filename }) {
    $('#backup-status').textContent = filename ? message + ' ' + filename : message;
    const detail = $('#backup-last');
    detail.hidden = !last;
    if (last) detail.textContent = 'Last backed up ' + new Date(last).toLocaleString();
    const connect = $('#backup-connect');
    connect.hidden = !backup.supported || state === 'saving';
    connect.textContent = filename ? 'Choose backup file' : 'Enable automatic backup';
    $('#backup-reconnect').hidden = state !== 'permission' || !filename;
    $('#backup-download').hidden = false;
    const chip = $('#backup-chip');
    const labels = { ready: 'Backup on', saving: 'Backing up', permission: 'Backup paused', error: 'Backup paused' };
    const dot = { ready: 'on', saving: 'busy', permission: 'err', error: 'err' };
    chip.hidden = !labels[state];
    chip.innerHTML = labels[state] ? `<span class="sync-dot ${dot[state]}"></span><span>${labels[state]}</span>` : '';
  }

  let backupWired = false;
  function wireBackup() {
    if (backupWired) return;
    backupWired = true;
    const input = $('#backup-file');
    const preview = $('#backup-preview');
    const status = $('#backup-restore-status');
    let selection = 0;
    let candidate;
    function clearPreview() {
      selection++;
      candidate = null;
      preview.hidden = true;
      status.textContent = '';
    }
    on('#backup-connect', 'click', backup.connect);
    on('#tab-collection', 'click', event => {
      if (event.isTrusted && collectionStorageReady) backup.onCollectionOpen();
    });
    const resumeBackup = () => {
      if (!document.hidden && collectionStorageReady) backup.refresh();
    };
    document.addEventListener('visibilitychange', resumeBackup);
    window.addEventListener('pageshow', event => { if (event.persisted) resumeBackup(); });
    on('#backup-reconnect', 'click', backup.reconnect);
    on('#backup-download', 'click', backup.download);
    on('#backup-restore', 'click', () => input.click());
    on('#backup-cancel', 'click', () => {
      clearPreview();
      $('#backup-restore').focus();
    });
    on(input, 'change', async () => {
      const file = input.files[0];
      input.value = '';
      clearPreview();
      if (!file) return;
      const attempt = selection;
      try {
        const data = await OQ_BACKUP.readFile(file);
        if (attempt !== selection) return;
        candidate = data;
        const copies = C.live(data.items).reduce((sum, item) => sum + C.qtyOf(item), 0);
        $('#backup-preview-text').textContent = `Replace this device’s saved data with ${C.live(data.cols).length} binders, ` +
          `${copies.toLocaleString()} card copies, ${C.live(data.opens).length} opening entries, ${C.live(data.transactions).length} transaction entries, ` +
          `${data.watch.length} watched printings, ${data.comps.length} eBay sales, and ${data.srChecklist?.length || 0} marked SR cards?`;
        preview.hidden = false;
        $('#backup-cancel').focus();
      } catch (error) {
        if (attempt === selection) status.textContent = error instanceof SyntaxError
          ? 'This is not a readable JSON backup.' : error.message;
      }
    });
    on('#backup-apply', 'click', () => {
      if (!candidate) return;
      const { watch, comps, srChecklist = [], ...rows } = candidate;
      const next = { rows, watch, comps, srChecklist, watchAlertEpoch: C.uid() };
      if (!writeCollection(next)) {
        status.textContent = 'Restore could not be saved. Free up browser storage and try again.';
        return;
      }
      applyCollection(next);
      watchRun = null;
      updateWatchAlerts(() => OQ_WATCHLIST.empty());
      refreshWatchlist();
      runKeyMigration();
      S.curCol = null;
      transactionUndo = null;
      clearPreview();
      status.textContent = 'Backup restored on this device.';
      $('#backup-restore').focus();
    });
  }

  /* ========================================================= COLLAPSING ==
     A phone shows roughly one panel per screen, so a tab with six panels is
     six screens of scrolling to reach anything. Panels marked data-collapse
     get a tappable header and remember their state.

       data-collapse="key"             collapsible, state saved under key
       data-collapse-mobile           starts closed on a narrow screen only
       data-collapse-default-closed   starts closed everywhere
     ====================================================================== */

  const MOBILE = () => window.matchMedia('(max-width: 760px)').matches;

  function wireCollapsibles() {
    const state = load(KEY.collapse, {});

    $$('[data-collapse]').forEach(panel => {
      const key = panel.getAttribute('data-collapse');
      if (panel.dataset.collapseWired) return;
      panel.dataset.collapseWired = '1';

      let closed;
      if (Object.prototype.hasOwnProperty.call(state, key)) {
        closed = !!state[key];                       // your choice always wins
      } else {
        closed = panel.hasAttribute('data-collapse-default-closed') ||
                 (panel.hasAttribute('data-collapse-mobile') && MOBILE());
      }
      panel.classList.toggle('collapsed', closed);

      const head = panel.querySelector('.panel-h');
      if (!head) return;
      head.classList.add('collapsible');
      head.setAttribute('role', 'button');
      head.setAttribute('tabindex', '0');

      const toggle = () => {
        const nowClosed = !panel.classList.contains('collapsed');
        panel.classList.toggle('collapsed', nowClosed);
        const s = load(KEY.collapse, {});
        s[key] = nowClosed;
        save(KEY.collapse, s);
      };
      head.addEventListener('click', e => {
        // Let the controls inside a header keep working.
        if (e.target.closest('button, select, input, a')) return;
        toggle();
      });
      head.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
      });
    });
  }

  /* ============================================================= CATALOG == */

  const CATALOG_PAGE = 48;

  let catalogLimit = CATALOG_PAGE;
  let catalogCardKey = null;
  let catalogHistoryKey = null;
  let catalogHistoryRequest = 0;
  let catalogPrinting;
  let catalogSaleCondition = 'NM';
  let catalogSaleRequest = 0;
  let compsKey;
  let watchEditorKey;
  let watchRun;

  const printingKey = (id, printing) => JSON.stringify([String(id), printing]);
  const watchMoney = cents => cents == null ? '—' :
    (cents < 0 ? '−' : '') + E.money(Math.abs(cents) / 100, 2);

  function watchedCards() {
    return userRecords(collectionState(), 'watch');
  }

  function watchedPrinting(id, printing, preferredKey) {
    const rows = watchedCards().filter(row => OQ_WATCHLIST.samePrinting(row, id, printing));
    return rows.find(row => String(row.key) === String(preferredKey)) || rows[0];
  }

  const watchAlertKey = 'oq.watchAlerts.v1';
  let watchAlertError = '';
  let watchRefreshPending, watchRefreshNotice = '';
  function watchEpoch() {
    const disk = collectionState();
    return disk.watchAlertEpoch || disk.backupId || 'device';
  }

  function readWatchAlerts() {
    const raw = localStorage.getItem(watchAlertKey);
    const saved = raw ? JSON.parse(raw) : OQ_WATCHLIST.empty();
    return saved.epoch === watchEpoch() ? OQ_WATCHLIST.cleanState(saved, watchedCards()) : OQ_WATCHLIST.empty();
  }

  function updateWatchAlerts(update) {
    try {
      // No await between the latest read and write: overlapping scans never commit captured state.
      const before = localStorage.getItem(watchAlertKey);
      const parsed = before ? JSON.parse(before) : OQ_WATCHLIST.empty();
      const current = parsed.epoch === watchEpoch() ? parsed : OQ_WATCHLIST.empty();
      const next = { ...update(current), epoch: watchEpoch() };
      if (JSON.stringify(next) !== before && !save(watchAlertKey, next)) throw new Error('storage');
      watchAlertError = '';
      return true;
    } catch (_) {
      watchAlertError = 'Alerts could not be saved on this device. Free browser storage and tap Refresh to retry.';
      return false;
    }
  }

  function renderWatchEditor(card, reset = false) {
    const editor = $('#watch-editor');
    editor.hidden = catalogPrinting == null;
    const saved = editor.hidden ? null : watchedPrinting(card.id, catalogPrinting, watchEditorKey);
    const key = editor.hidden ? null : saved?.key ?? printingKey(card.id, catalogPrinting);
    if (!reset && key === watchEditorKey) return;
    watchEditorKey = key;
    if (editor.hidden) return;
    const legacy = saved && OQ_WATCHLIST.mode(saved) === 'legacy';
    const form = $('#watch-form');
    form.elements.mode.value = legacy ? 'legacy' : 'market';
    form.elements.mode.disabled = !legacy;
    form.elements.buy.value = OQ_WATCHLIST.inputMoney(OQ_WATCHLIST.target(saved || { targetMode: 'market' }, 'buy'));
    form.elements.sell.value = OQ_WATCHLIST.inputMoney(OQ_WATCHLIST.target(saved || { targetMode: 'market' }, 'sell'));
    form.elements.shipping.value = OQ_WATCHLIST.inputMoney(saved?.shipping ?? OQ_MARKET.defaultShipping);
    $('#watch-editor-title').textContent = saved ? 'Edit optional targets' : 'Save optional targets';
    $('#watch-printing').textContent = catalogPrinting || 'Default finish';
    $('#watch-editor-status').textContent = '';
    $('#watch-remove').hidden = !saved;
    renderWatchTargetMode(legacy);
  }

  function renderWatchTargetMode(legacy) {
    $('#watch-buy-label').textContent = legacy ? 'Legacy buy: lowest listing max ($)' : 'Buy: Market Price max ($)';
    $('#watch-sell-label').textContent = legacy ? 'Legacy sell: estimated net min ($)' : 'Sell: Market Price min ($)';
    $('#watch-shipping-field').hidden = !legacy;
    $('#watch-mode-note').textContent = legacy
      ? 'Legacy targets are preserved: buy uses the lowest listing before shipping and tax; sell uses Market Price after fees and your shipping cost. Choose Market Price to convert explicitly; enter new amounts.'
      : 'Optional targets compare this exact finish’s Market Price, before fees. Leave both blank to save the card without targets. Alerts are checked while the app is open.';
  }

  function refreshWatchlist(force = false) {
    const rows = watchedCards(), today = Math.floor(Date.now() / 86400000);
    const signature = JSON.stringify([today, rows, S.fetchedAt, watchEpoch()]);
    if (!force && watchRun?.signature === signature && watchRun.catalog === S.byKey && watchRun.historyWrite === S.historyWrite) {
      renderWatchlist();
      return watchRun.pending;
    }
    const entries = rows.map(row => ({ ...row, card: S.byKey[row.id], status: OQ_WATCHLIST.targets(row, null, today) }));
    const run = { signature, catalog: S.byKey, historyWrite: S.historyWrite, entries };
    watchRun = run;
    const available = entries.filter(row => OQ_WATCHLIST.valid(row) && row.card &&
      [row.card.printing, row.card.alt_printing?.printing].includes(row.printing));
    run.loading = available.length > 0;
    updateWatchAlerts(raw => OQ_WATCHLIST.cleanState(raw, rows));
    renderWatchlist();
    if (!run.loading) return;
    const current = () => watchRun === run && run.catalog === S.byKey && run.historyWrite === S.historyWrite &&
      signature === JSON.stringify([Math.floor(Date.now() / 86400000), watchedCards(), S.fetchedAt, watchEpoch()]);
    run.pending = Promise.resolve(S.historyWrite).then(() => OQ_HISTORY.scan(available, (row, points) => {
      const movements = OQ_DASHBOARD.movements(points, today);
      const quote = movements.future ? points.at(-1) : movements.latest;
      const analysis = movements.future ? { call: 'Insufficient data', reason: 'Future-dated quote; wait for a valid current quote.' }
        : OQ_MARKET.analyze(points, today, E.rarityBadge(row.card).text);
      return { ...row, quote, movements, analysis, status: OQ_WATCHLIST.targets(row, quote, today) };
    }, () => {})).then(result => {
      if (!current()) return;
      const quotes = new Map(result.rows.map(row => [row.key, row]));
      run.entries = entries.map(row => quotes.get(row.key) || row);
      run.partial = result.unavailable > 0 || result.storageUnavailable;
      updateWatchAlerts(raw => OQ_WATCHLIST.observe(raw, watchedCards(), run.entries.map(row => ({
        key: row.key, signature: OQ_WATCHLIST.signature(row), quote: row.quote,
        call: row.analysis?.call, unavailable: !row.analysis || row.movements?.future
      })), today, OQ_MARKET.strategy));
    }).catch(() => { if (current()) run.partial = true; }).finally(() => {
      run.loading = false;
      if (current()) renderWatchlist();
    });
    return run.pending;
  }

  function refreshWatchedPrices() {
    if (watchRefreshPending) return watchRefreshPending;
    const button = $('#watch-refresh');
    button.disabled = true; button.textContent = 'Refreshing…';
    watchRefreshNotice = 'Checking upstream prices…';
    $('#watch-status').textContent = watchRefreshNotice;
    watchRun = null; // Retire any scan started before this upstream check.
    watchRefreshPending = Promise.resolve().then(async () => {
      try {
        const result = await refreshCachedCards();
        runKeyMigration(); invalidate(); renderSettings();
        watchRefreshNotice = result?.fromCache || S.catalogFeed?.stale
          ? 'Refresh unavailable; using saved prices. Try again when connected.'
          : S.catalogFeed?.partial || S.loadFailures?.length
            ? 'Some groups could not refresh; their saved prices are still shown.'
            : 'Upstream prices checked.';
      } catch (error) {
        watchRefreshNotice = 'Refresh failed; using available saved prices. ' + (error.message || 'Try again.');
      }
      const checking = refreshWatchlist(true); // Waits for the refreshed feed’s new history write.
      renderActive();
      await checking;
    }).finally(() => {
      watchRefreshPending = null;
      button.disabled = false; button.textContent = 'Refresh';
      renderWatchlist();
    });
    return watchRefreshPending;
  }

  function renderWatchAlerts() {
    let state;
    try { state = readWatchAlerts(); } catch (_) { state = OQ_WATCHLIST.empty(); watchAlertError = 'Alerts could not be read. Tap Refresh to retry.'; }
    const unread = state.events.filter(event => !event.read).length;
    const badge = $('#nav-watch-unread'), description = $('#nav-watch-unread-description');
    if (badge) { badge.hidden = unread === 0; badge.textContent = unread ? String(unread) : ''; }
    if (description) description.textContent = unread ? `${unread} unread Watchlist alert${unread === 1 ? '' : 's'}` : '';
    $('#watch-alert-count').textContent = unread ? ` · ${unread} unread alert${unread === 1 ? '' : 's'}` : '';
    $('#watch-alert-summary').textContent = `Recent alerts${unread ? ' · ' + unread + ' unread' : ''}`;
    $('#watch-alerts').innerHTML = state.events.slice(0, 20).map(event => {
      const row = watchedCards().find(row => row.key === event.key);
      const label = event.kind === 'call' ? `Signal changed to ${signalLabels[event.detail] || event.detail}` :
        `${event.kind === 'buy' ? 'Buy' : 'Sell'} target met · ${event.detail === 'legacy' ? 'legacy ' + (event.kind === 'buy' ? 'lowest listing' : 'estimated net') : 'Market Price'}`;
      return `<article class="watch-alert${event.read ? '' : ' is-unread'}"><div><strong>${esc(label)}</strong><p>${esc(C.cardTitle(row?.name || event.name, row?.number))} · ${esc(event.printing || 'Default finish')}</p>
        <small>Noticed ${esc(OQ_HISTORY.dateLabel(event.day))} · Quote ${esc(OQ_HISTORY.dateLabel(event.quoteDay))}</small></div>
        <div class="watch-alert-actions"><button class="btn small" type="button" data-alert-view="${esc(event.id)}">View</button>
        ${event.read ? '' : `<button class="btn ghost small" type="button" data-alert-read="${esc(event.id)}">Mark read</button>`}<button class="btn ghost small" type="button" data-alert-dismiss="${esc(event.id)}" aria-label="Dismiss ${esc(label)}">Dismiss</button></div></article>`;
    }).join('') || '<p class="small muted">No recent alerts. The first valid signal starts a baseline; a current target hit can alert once.</p>';
    $('#watch-alert-status').textContent = watchAlertError;
  }

  function renderWatchlist() {
    if (!watchRun) return;
    const { entries, loading, partial } = watchRun;
    const hit = row => row.status.buyHit || row.status.sellHit;
    const hits = entries.filter(hit).length;
    $('#watch-tab-count').textContent = entries.length ? ` (${entries.length})` : '';
    renderWatchAlerts();
    if (S.tab !== 'watchlist') return;
    $('#watch-results').setAttribute('aria-busy', String(loading));
    $('#watch-status').textContent = entries.length
      ? (loading ? `Checking ${entries.length} saved printing${entries.length === 1 ? '' : 's'}…` :
        `${entries.length} saved · ${hits} at target${partial ? ' · Some history could not load; available quotes are shown.' : ''}`)
      : 'Save cards from Search or Sets.';
    if (watchRefreshNotice) $('#watch-status').textContent += ' ' + watchRefreshNotice;
    $('#watch-results').innerHTML = entries.slice().sort((a, b) => Number(hit(b)) - Number(hit(a))).map(row => {
      const { card, quote, status, analysis, movements } = row;
      const available = card && [card.printing, card.alt_printing?.printing].includes(row.printing);
      const label = !available ? 'Exact printing unavailable in the current catalog' : quote
        ? OQ_HISTORY.dateLabel(quote[0]) + (movements?.future ? ' · Future quote; alerts paused' : status.fresh ? ' · Fresh' : ' · Stale; alerts paused')
        : loading ? 'Checking recorded prices…' : 'Recorded quote unavailable; alerts paused';
      const targetLabel = (side, reached) => !status[side + 'Known'] ? 'Awaiting usable fresh quote' : reached ? 'Target met' : 'Waiting';
      const legacy = OQ_WATCHLIST.mode(row) === 'legacy';
      const buy = OQ_WATCHLIST.target(row, 'buy'), sell = OQ_WATCHLIST.target(row, 'sell');
      const changes = (movements?.periods || [7, 30, 90].map(days => ({ days, change: null, reason: 'Recorded history unavailable.' }))).map(period =>
        `<div title="${esc(period.reason || 'Exact observed baseline: ' + OQ_HISTORY.dateLabel(period.target))}"><dt>${period.days}d</dt><dd${period.change == null ? '' : ` class="${period.change >= 0 ? 'watch-up' : 'watch-down'}"`}>${period.change == null ? '—' : (period.change > 0 ? '+' : '') + (period.change * 100).toFixed(1) + '%'}</dd></div>`).join('');
      return `<article class="watch-card"><div class="watch-art">${card ? cardArt(card, 'catalog-art') : '<span>Artwork unavailable</span>'}</div><div class="watch-card-content">
        <div class="watch-card-heading"><div><h2>${esc(C.cardTitle(card?.card_name || row.name, row.number))}</h2><p class="small muted">${esc([row.number, card?.set_name || row.set, row.printing || 'Default finish'].filter(Boolean).join(' · '))}</p></div>
        <strong class="market-call" data-call="${esc(analysis?.call || 'Loading')}">${esc(analysis ? signalLabels[analysis.call] || 'Unavailable' : loading && available ? 'Checking' : 'Unavailable')}</strong></div>
        <div class="watch-price-line"><strong>${watchMoney(quote?.[1])}</strong><span class="small muted">Market Price · ${esc(label)}</span></div>
        ${lastSoldReference(card || { id: row.id }, row.printing)}
        <dl class="watch-changes" aria-label="Exact Market Price changes">${changes}</dl>
        <p class="small watch-reason">${esc(analysis?.reason || (available ? 'This exact finish needs recorded history for a market signal.' : 'Refresh the catalog or remove this saved printing.'))}</p>
        <div class="watch-targets"><span class="small muted">${legacy ? 'Legacy targets · lowest listing buy / net sell' : 'Optional Market Price targets'}</span>
        ${buy == null && sell == null ? '<p class="small">No price targets set</p>' : ''}
        ${buy == null ? '' : `<p class="small">Buy ≤ ${watchMoney(buy)} · <span${status.buyHit ? ' data-hit' : ''}>${targetLabel('buy', status.buyHit)}</span>${legacy ? ` · Lowest listing ${watchMoney(quote?.[2])}` : ''}</p>`}
        ${sell == null ? '' : `<p class="small">Sell ${legacy ? 'net ' : ''}≥ ${watchMoney(sell)} · <span${status.sellHit ? ' data-hit' : ''}>${targetLabel('sell', status.sellHit)}</span>${legacy ? ` · Est. net ${watchMoney(status.net)} after ${watchMoney(row.shipping)} shipping` : ''}</p>`}</div>
        <div class="watch-card-actions">${available ? `<button class="btn small" type="button" data-watch-edit="${esc(row.key)}">View card / targets</button>` : ''}<button class="btn ghost small" type="button" data-watch-remove="${esc(row.key)}">Remove</button></div>
      </div></article>`;
    }).join('') || '<div class="watch-empty"><span aria-hidden="true">☆</span><h2>Keep an eye on your next card</h2><p>Save a card to see its Market Price, exact changes, and current signal here.</p></div>';
  }

  function removeWatchTarget(key) {
    if (!saveUserRecords('watch', watchedCards().filter(row => String(row.key) !== String(key)))) return false;
    watchRun = null;
    updateWatchAlerts(raw => OQ_WATCHLIST.cleanState(raw, watchedCards()));
    refreshWatchlist();
    return true;
  }

  function wireWatchlist() {
    const status = $('#watch-editor-status');
    on('#watch-target-mode', 'change', event => {
      const legacy = event.target.value === 'legacy';
      const form = $('#watch-form');
      // Values from the other basis are never presented as an equivalent target.
      form.elements.buy.value = ''; form.elements.sell.value = '';
      renderWatchTargetMode(legacy);
    });
    on('#watch-form', 'submit', event => {
      event.preventDefault();
      const card = S.byKey[catalogCardKey];
      if (!card || catalogPrinting == null) return;
      const fields = event.currentTarget.elements;
      const saved = watchedPrinting(card.id, catalogPrinting, watchEditorKey);
      const legacy = !!saved && OQ_WATCHLIST.mode(saved) === 'legacy' && fields.mode.value === 'legacy';
      const key = legacy ? saved.key : printingKey(card.id, catalogPrinting);
      let buy, sell, shipping;
      try { buy = OQ_WATCHLIST.parseMoney(fields.buy.value); sell = OQ_WATCHLIST.parseMoney(fields.sell.value);
        shipping = legacy ? OQ_WATCHLIST.parseMoney(fields.shipping.value) ?? OQ_MARKET.defaultShipping : null; }
      catch (error) { status.textContent = error.message; return; }
      const row = { key, id: String(card.id), name: card.card_name, number: card.card_set_id,
        set: card.set_name, printing: catalogPrinting, targetMode: legacy ? 'legacy' : 'market',
        buy: legacy ? buy : null, sell: legacy ? sell : null, shipping,
        marketBuy: legacy ? null : buy, marketSell: legacy ? null : sell, addedAt: saved?.addedAt ?? Date.now() };
      if (!legacy && watchedCards().some(other => other.key === key && String(other.key) !== String(saved?.key))) {
        status.textContent = 'This finish already has a saved watch. Open that watch or remove the duplicate before converting.'; return;
      }
      if (!saveUserRecords('watch', [...watchedCards().filter(other =>
        String(other.key) !== String(saved?.key ?? key)), row])) {
        status.textContent = 'Could not save the Watchlist change. Free up browser storage and try again.'; return;
      }
      watchEditorKey = row.key;
      updateWatchAlerts(raw => OQ_WATCHLIST.cleanState(raw, watchedCards()));
      renderWatchEditor(card, true); refreshWatchlist();
      status.textContent = 'Saved to Watchlist.';
    });
    on('#watch-remove', 'click', () => {
      if (!removeWatchTarget(watchEditorKey)) { status.textContent = 'Could not remove this watch. Try again.'; return; }
      renderWatchEditor(S.byKey[catalogCardKey], true); $('#watch-editor-title').focus(); status.textContent = 'Removed from Watchlist.';
    });
    on('#watch-search', 'click', openCatalogSearch);
    on('#watch-refresh', 'click', refreshWatchedPrices);
    on('#watch-results', 'click', event => {
      const button = event.target.closest('[data-watch-edit], [data-watch-remove]');
      if (!button) return;
      if (button.dataset.watchRemove) {
        if (!removeWatchTarget(button.dataset.watchRemove)) $('#watch-status').textContent = 'Could not remove this watch. Try again.';
        else $('#watch-search').focus();
        return;
      }
      const row = watchedCards().find(row => String(row.key) === button.dataset.watchEdit);
      if (row) { openCatalogCard(row.id, row.printing); watchEditorKey = row.key; renderWatchEditor(S.byKey[row.id], true); showCardSection('watch'); $('#watch-editor-title').focus(); }
    });
    on('#watch-alerts', 'click', event => {
      const button = event.target.closest('[data-alert-view], [data-alert-read], [data-alert-dismiss]');
      if (!button) return;
      const id = button.dataset.alertView || button.dataset.alertRead || button.dataset.alertDismiss;
      let selected;
      const ok = updateWatchAlerts(raw => {
        const next = OQ_WATCHLIST.cleanState(raw, watchedCards());
        selected = next.events.find(row => row.id === id);
        next.events = next.events.filter(row => !button.dataset.alertDismiss || row.id !== id).map(row => row.id === id ? { ...row, read: true } : row);
        return next;
      });
      renderWatchAlerts();
      if (ok && button.dataset.alertView && selected) {
        const row = watchedCards().find(row => row.key === selected.key);
        if (row && S.byKey[row.id]) openCatalogCard(row.id, row.printing);
      }
    });
    on('#watch-alert-read-all', 'click', () => {
      updateWatchAlerts(raw => { const next = OQ_WATCHLIST.cleanState(raw, watchedCards()); next.events = next.events.map(row => ({ ...row, read: true })); return next; });
      renderWatchAlerts();
    });
  }

  const compConditions = D.CONDITIONS.map(({ code, label }) => [code, label]);
  const todayLocal = () => {
    const now = new Date();
    return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  };

  function compSales() {
    return userRecords(collectionState(), 'comps');
  }

  function compGroup(sale) {
    return sale.condition === 'graded' ? sale.grader + ' ' + sale.grade : sale.condition;
  }

  function renderCompGroups(selected = $('#comps-group').value) {
    const grades = [...new Set(compSales().filter(sale => sale.key === compsKey && sale.condition === 'graded')
      .map(compGroup))].sort();
    const select = $('#comps-group');
    catalogOptions(select, [...compConditions, ...grades.map(grade => [grade, grade])]);
    select.value = [...select.options].some(option => option.value === selected) ? selected : 'NM';
  }

  function renderCompSummary(card, sales = compSales()) {
    const group = $('#comps-group').value;
    const matching = sales.filter(sale => sale.key === compsKey && compGroup(sale) === group)
      .sort((a, b) => b.sold.localeCompare(a.sold));
    const { count, median, latest, age } = OQ_MARKET.summarizeComps(matching, todayLocal());
    const alt = card.alt_printing?.printing === catalogPrinting ? card.alt_printing : null;
    const market = alt ? alt.market : card.market_price;
    const money = cents => E.money(cents / 100, 2);
    $('#comps-summary').innerHTML = `
      <div><dt>eBay median · last 90 days</dt><dd>${median == null ? '—' : money(median)}</dd>
        <span class="small muted">${count} logged ${count === 1 ? 'sale' : 'sales'} · shipping included${latest ? ' · Latest ' + esc(latest) : ''}
          ${count > 0 && count < 3 ? ' · Small sample' : ''}${age > 30 ? ' · No sale in the last 30 days' : ''}</span></div>
      <div><dt>TCGplayer Market Price</dt><dd>${catalogPrice(market)}</dd>
        <span class="small muted">Printing-level quote. This feed has no condition or grade breakdown.</span></div>`;
    $('#comps-sales').innerHTML = matching.map(sale => `<li class="small">
      <strong>${money(sale.price + sale.shipping)}</strong>
      <span class="muted">${esc(sale.sold)} · ${money(sale.price)} + ${money(sale.shipping)} shipping</span>
      ${/^\d{9,15}$/.test(sale.itemId || '') ? `<a href="https://www.ebay.com/itm/${sale.itemId}" target="_blank" rel="noopener noreferrer">Listing ↗</a>` : ''}
      <button type="button" class="btn ghost small" data-comp-remove="${esc(sale.id)}">Remove</button>
    </li>`).join('');
    const nearMint = OQ_MARKET.summarizeComps(sales.filter(sale => sale.key === compsKey && sale.condition === 'NM'), todayLocal());
    const evidence = $('#catalog-comp-evidence');
    evidence.textContent = nearMint.count
      ? `eBay Near Mint · ${nearMint.count} logged ${nearMint.count === 1 ? 'sale' : 'sales'} in 90 days · Latest ${nearMint.latest}` +
        (nearMint.count < 3 ? ' · Small sample' : '') + (nearMint.age > 30 ? ' · No sale in the last 30 days' : '')
      : 'eBay Near Mint · No logged sales in the last 90 days.';
  }

  function syncCompGrade() {
    const fields = $('#comps-add').elements;
    const graded = fields.condition.value === 'graded';
    for (const field of [fields.grader, fields.grade]) {
      field.closest('label').hidden = field.disabled = !graded;
      field.required = graded;
    }
  }

  function renderCatalogComps(card) {
    const host = $('#catalog-comps');
    host.hidden = catalogPrinting == null;
    if (host.hidden) {
      compsKey = null;
      $('#catalog-comp-evidence').textContent = '';
      return;
    }
    const key = printingKey(card.id, catalogPrinting);
    if (key !== compsKey) {
      compsKey = key;
      const form = $('#comps-add');
      form.reset();
      form.elements.sold.max = form.elements.sold.value = todayLocal();
      form.elements.condition.value = 'NM';
      $('#comps-entry').open = false;
      $('#comps-status').textContent = '';
      syncCompGrade();
      renderCompGroups('NM');
    }
    $('#comps-printing').textContent = [card.card_set_id, card.set_name, catalogPrinting || 'Default printing']
      .filter(Boolean).join(' · ') + ' · Saved on this browser';
    $('#comps-search').href = OQ_MARKET.ebaySoldSearch(card, catalogPrinting);
    renderCompSummary(card);
  }

  function wireCatalogComps() {
    const form = $('#comps-add');
    const { sold, price, shipping, condition, grader, grade, listing } = form.elements;
    catalogOptions(condition, [...compConditions, ['graded', 'Graded']]);
    catalogOptions(grader, [['', 'Choose grader'], ...D.GRADERS.map(name => [name, name])]);
    const status = $('#comps-status');
    on('#comps-entry', 'toggle', () => { sold.max = todayLocal(); });
    on('#comps-group', 'change', () => {
      status.textContent = '';
      renderCompSummary(S.byKey[catalogCardKey]);
    });
    condition.addEventListener('change', syncCompGrade);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const card = S.byKey[catalogCardKey];
      if (!card || !compsKey || !form.reportValidity()) return;
      if (sold.value > todayLocal()) {
        status.textContent = 'Enter a sale date up to today.';
        return;
      }
      const link = listing.value.trim();
      const itemId = link ? OQ_MARKET.ebayItemId(link) : null;
      if (link && !itemId) {
        status.textContent = 'Enter an ebay.com item URL or leave the field blank.';
        return;
      }
      const sales = compSales();
      if (itemId && sales.some(sale => sale.key === compsKey && sale.itemId === itemId)) {
        status.textContent = 'That listing is already saved for this printing.';
        return;
      }
      const sale = {
        id: C.uid(), key: compsKey, sold: sold.value, condition: condition.value,
        price: Math.round(price.valueAsNumber * 100), shipping: Math.round(shipping.valueAsNumber * 100), itemId
      };
      if (sale.condition === 'graded') Object.assign(sale, { grader: grader.value, grade: grade.valueAsNumber });
      if (!saveUserRecords('comps', [...sales, sale])) {
        status.textContent = 'Could not save the sale. Free up browser storage and try again.';
        return;
      }
      price.value = shipping.value = listing.value = '';
      sold.value = todayLocal();
      renderCompGroups(compGroup(sale));
      renderCompSummary(card);
      status.textContent = 'Sale saved.';
    });
    on('#comps-sales', 'click', event => {
      const button = event.target.closest('[data-comp-remove]');
      const card = S.byKey[catalogCardKey];
      if (!button || !card || !compsKey) return;
      const remaining = compSales().filter(sale => sale.key !== compsKey || sale.id !== button.dataset.compRemove);
      if (!saveUserRecords('comps', remaining)) {
        status.textContent = 'Could not remove the sale. Try again.';
        return;
      }
      renderCompGroups();
      renderCompSummary(card, remaining);
      $('#comps-group').focus();
      status.textContent = 'Sale removed.';
    });
  }

  function showPriceHistory(container, id, printings, onPrintingChange, initialPrinting) {
    const pending = S.historyWrite || Promise.resolve();
    // Let an in-flight snapshot commit before reading the latest day.
    const loading = document.createElement('p');
    loading.className = 'small muted';
    loading.textContent = 'Loading prices…';
    container.replaceChildren(loading);
    return pending.then(() => {
      if (loading.parentElement === container) {
        return OQ_HISTORY.chart(container, id, [...new Set(printings)], onPrintingChange, initialPrinting);
      }
    });
  }

  const searchWords = value => String(value || '').normalize('NFKD').toLowerCase()
    .replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const catalogPrice = value => value > 0 ? E.money(value) : 'Unavailable';

  function catalogDate() {
    const feed = S.catalogFeed;
    if (!feed) return '';
    const date = new Date(feed.updated || NaN);
    const label = feed.mock ? 'Local sample · TCGplayer' : 'TCGplayer via TCGCSV';
    const status = (feed.partial ? ' · Partial update; some sets may use saved prices' : '') +
      (feed.stale ? ' · Refresh unavailable; using saved data' : '');
    if (!Number.isFinite(date.getTime())) return label + ' · Snapshot date unavailable' + status;
    return label + ' · ' + date.toLocaleDateString(undefined, {
      timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric'
    }) + (Date.now() - date.getTime() > 36 * 3600000 ? ' · Update overdue' : '') + status;
  }

  function catalogOptions(select, options) {
    const value = select.value;
    select.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
    if (options.some(([id]) => String(id) === value)) select.value = value;
  }

  function completionSnapshot() {
    return OQ_COMPLETION.build(S.cards, C.livePlaced(S.items, S.cols), item => S.byKey[item.key], C.qtyOf, NAV.groupKey);
  }

  const transactionLabels = { buy: 'Purchase', sell: 'Sale', trade: 'Trade' };
  let transactionEditing = null, transactionUndo = null, transactionReturn = null;
  const transactionTime = row => Math.max(Date.now(), (row?.updatedAt || 0) + 1);

  function saveTransactionRow(row) {
    const index = S.transactions.findIndex(entry => String(entry.id) === String(row.id));
    if (index < 0) S.transactions.push(row);
    else S.transactions[index] = row;
    return persistCollection();
  }

  function renderTransactions() {
    const rows = OQ_TRANSACTIONS.entries(S.transactions, { type: $('#transaction-type-filter').value, query: $('#transaction-query').value });
    const count = OQ_TRANSACTIONS.entries(S.transactions).length;
    $('#col-transactions-summary').textContent = `${count} ${count === 1 ? 'entry' : 'entries'}`;
    $('#transaction-list').innerHTML = rows.map(row => {
      const card = S.byKey[row.key], title = card ? C.cardTitle(card.card_name, card.card_set_id) : row.name || 'Unlinked card';
      return `<article class="transaction-row"><div><span class="transaction-kind">${transactionLabels[row.type]} · ${esc(row.date)}</span>
        <strong>${card ? `<button class="collection-card-link" type="button" data-transaction-card="${esc(row.key)}" data-printing="${esc(row.printing)}">${esc(title)}</button>` : esc(title)}</strong>
        <span class="small muted">${esc(row.number || NAV.printedNumber(card || {}))}${row.printing ? ' · '+esc(row.printing) : ' · Finish unspecified'} · ${row.qty} ${row.qty === 1 ? 'copy' : 'copies'}</span>
        ${row.note ? `<p>${esc(row.note)}</p>` : ''}</div><div class="transaction-row-value"><strong>${row.total == null ? 'Amount unrecorded' : E.money(row.total / 100, 2)}</strong>
        ${row.total == null ? '' : `<span class="small muted">${row.type === 'buy' ? 'total paid' : row.type === 'sell' ? 'total received' : 'recorded trade value'}</span>`}
        <div><button class="btn small" type="button" data-transaction-edit="${esc(row.id)}">Edit</button><button class="btn small ghost" type="button" data-transaction-remove="${esc(row.id)}">Remove</button></div></div></article>`;
    }).join('') || `<p class="small muted">${count ? 'No transactions match these filters.' : 'No transactions recorded. Log a purchase, sale or trade to start your history.'}</p>`;
    $('#transaction-undo').hidden = !transactionUndo;
  }

  function transactionCardOptions(key = '', saved = null) {
    ensureCatalogIndex();
    const query = $('#transaction-card-query').value;
    const matches = query ? NAV.browseRows(S.catalogIndex || [], { query, sort: 'match' }) : [];
    const cards = matches.slice(0, 30).map(({row}) => row.card);
    const selected = S.byKey[key];
    if (selected && !cards.some(card => E.cardKey(card) === key)) cards.unshift(selected);
    const options = [['', query ? 'Select the exact listing' : 'Search for a card above'], ...cards.map(card => [E.cardKey(card),
      [NAV.printedNumber(card), C.cardTitle(card.card_name, card.card_set_id), card.set_name || card.originSet || card.set_id, E.rarityBadge(card).label].filter(Boolean).join(' · ')])];
    if (key && !selected && saved) options.push([key, (saved.number ? saved.number+' · ' : '')+(saved.name || 'Saved catalog listing')+' · unavailable in loaded catalog']);
    catalogOptions($('#transaction-card'), options);
    $('#transaction-card').value = key;
    $('#transaction-card-status').textContent = matches.length > 30 ? 'Showing 30 matches. Refine the name or number to find the exact artwork.' : query && !matches.length ? 'No loaded catalog matches.' : 'Choose the exact artwork and catalog group.';
  }

  function transactionFinishOptions(printing = null) {
    const card = S.byKey[$('#transaction-card').value];
    $('#transaction-card-preview').innerHTML = card ? `${cardArt(card)}<span>Confirm this artwork and catalog group before saving.<strong>${esc(card.set_name || card.originSet || card.set_id || '')}</strong></span>` : '';
    const finishes = [...new Set([card?.printing, card?.alt_printing?.printing].filter(value => value != null && value !== ''))];
    if (printing && !finishes.includes(printing)) finishes.push(printing);
    catalogOptions($('#transaction-printing'), [['','Unspecified'], ...finishes.map(value => [value,value])]);
    $('#transaction-printing').value = printing || '';
  }

  function transactionAmountLabel() {
    $('#transaction-total-label').textContent = $('#transaction-type').value === 'buy' ? 'Total paid ($, optional)' : $('#transaction-type').value === 'sell' ? 'Total received ($, optional)' : 'Trade value ($, optional)';
  }

  function openTransaction(row = null, key = '', printing = null) {
    transactionReturn = document.activeElement;
    $('#catalog-transaction-status').textContent = '';
    transactionEditing = row;
    $('#transaction-form').reset();
    $('#transaction-title').textContent = row ? 'Edit transaction' : 'Log transaction';
    $('#transaction-card-query').value = '';
    transactionCardOptions(row?.key || key, row);
    transactionFinishOptions(row?.printing || printing);
    $('#transaction-type').value = row?.type || 'buy';
    $('#transaction-qty').value = row?.qty || 1;
    const now = new Date();
    $('#transaction-date').value = row?.date || `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
    $('#transaction-total').value = row?.total == null ? '' : (row.total / 100).toFixed(2);
    $('#transaction-note').value = row?.note || '';
    $('#transaction-form-status').textContent = '';
    transactionAmountLabel();
    $('#transaction-dialog').showModal();
    $(row?.key || key ? '#transaction-type' : '#transaction-card-query').focus();
  }

  function wireTransactions() {
    on('#transaction-new', 'click', () => openTransaction());
    on('#catalog-log-transaction', 'click', () => openTransaction(null, catalogCardKey, catalogPrinting));
    on('#transaction-close', 'click', () => $('#transaction-dialog').close());
    on('#transaction-dialog', 'close', () => { transactionReturn?.focus({ preventScroll: true }); });
    on('#transaction-card-query', 'input', () => { transactionCardOptions(); transactionFinishOptions(); });
    on('#transaction-card', 'change', () => transactionFinishOptions());
    on('#transaction-type', 'change', transactionAmountLabel);
    on('#transaction-type-filter', 'change', renderTransactions);
    on('#transaction-query', 'input', renderTransactions);
    on('#transaction-form', 'submit', event => {
      event.preventDefault();
      const key = $('#transaction-card').value, card = S.byKey[key];
      try {
        const row = OQ_TRANSACTIONS.make({ key, printing: $('#transaction-printing').value || null,
          type: $('#transaction-type').value, qty: $('#transaction-qty').valueAsNumber, date: $('#transaction-date').value,
          total: OQ_TRANSACTIONS.parseTotal($('#transaction-total').value), note: $('#transaction-note').value,
          name: card ? C.cardTitle(card.card_name, card.card_set_id) : transactionEditing?.name || '',
          number: card ? NAV.printedNumber(card) : transactionEditing?.number || '' },
        transactionEditing?.id || C.uid(), transactionTime(transactionEditing));
        if (!saveTransactionRow(row)) { $('#transaction-form-status').textContent = 'Could not save this transaction. Try again after freeing browser storage.'; return; }
        $('#transaction-dialog').close();
        renderTransactions();
        $('#transaction-status').textContent = 'Transaction saved on this device. Binder quantities are unchanged.';
        if ($('#catalog-dialog').open) {
          const status = $('#catalog-transaction-status');
          status.dataset.identity = JSON.stringify([catalogCardKey, catalogPrinting]);
          status.textContent = `${transactionLabels[row.type]} saved for ${row.name || row.number || 'this card'}. Binder quantities are unchanged.`;
        }
      } catch (error) { $('#transaction-form-status').textContent = error.message; }
    });
    on('#transaction-list', 'click', event => {
      const card = event.target.closest('[data-transaction-card]');
      if (card) { openCatalogCard(card.dataset.transactionCard, card.dataset.printing); return; }
      const edit = event.target.closest('[data-transaction-edit]'), remove = event.target.closest('[data-transaction-remove]');
      const row = S.transactions.find(entry => String(entry.id) === (edit?.dataset.transactionEdit || remove?.dataset.transactionRemove));
      if (!row || row.deleted) return;
      if (edit) { openTransaction(row); return; }
      if (remove && saveTransactionRow({ ...row, deleted: 1, updatedAt: transactionTime(row) })) {
        transactionUndo = row;
        renderTransactions();
        $('#transaction-status').textContent = 'Transaction removed. You can undo this removal.';
        $('#transaction-undo').focus();
      } else if (remove) $('#transaction-status').textContent = 'Could not remove this transaction. It is still saved.';
    });
    on('#transaction-undo', 'click', () => {
      if (!transactionUndo) return;
      const current = S.transactions.find(row => String(row.id) === String(transactionUndo.id));
      if (!current?.deleted) { transactionUndo = null; renderTransactions(); $('#transaction-status').textContent = 'This transaction was already changed in another tab.'; return; }
      if (saveTransactionRow({ ...transactionUndo, deleted: 0, updatedAt: transactionTime(current) })) {
        transactionUndo = null;
        renderTransactions();
        $('#transaction-status').textContent = 'Transaction restored. Binder quantities are unchanged.';
      } else $('#transaction-status').textContent = 'Could not restore this transaction. Try again after freeing browser storage.';
    });
  }

  function renderLibrary() {
    const rows = NAV.libraryRows(S.cards, S.catalogGroups, S.products);
    const category = NAV.categories.includes(S.libraryCategory) ? S.libraryCategory : 'Main';
    $$('#library-categories button').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.category === category)));
    const shown = rows.filter(row => row.category === category);
    $('#library-status').textContent = `${shown.length} ${shown.length === 1 ? 'set' : 'sets'}`;
    $('#library-list').innerHTML = shown.map(row => {
      const status = row.failed ? row.cardCount ? 'Saved cards · Refresh unavailable' : 'Card listings unavailable' : row.saved ? 'Saved grouping' : '';
      return `<button class="library-row" type="button" data-library-group="${esc(row.key)}"${row.cardCount || row.productCount ? '' : ' disabled'}>
        <span class="library-code" aria-hidden="true">${esc(row.code)}</span>
        <span class="library-row-body"><strong>${esc(row.name)}</strong>
        <small>${esc([status,!row.failed && !row.cardCount && row.productCount ? "Sealed products only" : ""].filter(Boolean).join(" · "))}</small></span>
        <span class="library-chevron" aria-hidden="true">${row.cardCount || row.productCount ? '›' : '—'}</span></button>`;
    }).join('') || '<p class="library-empty">No sets in this category are available in the loaded catalog.</p>';
    $('#library-note').textContent = (rows.some(row => row.saved)
      ? 'Saved groupings are shown while exact catalog groups refresh. Your cards and collection remain available in Search.'
      : S.catalogFeed?.partial ? 'Some sets could not refresh. Saved listings are marked.'
      : S.catalogFeed?.stale ? 'Using saved catalog data. Refresh is currently unavailable.' : '');
  }

  function openLibraryGroup(key) {
    const row = NAV.libraryRows(S.cards, S.catalogGroups, S.products).find(row => row.key === key);
    if (!row || !(row.cardCount || row.productCount)) return;
    saveRouteEntry();
    if (S.setBrowse.key !== key) {
      S.setBrowse = {key,info:row,kind:row.cardCount ? 'cards':'sealed',query:'',rarity:'',type:'',color:'',sort:'number',limit:CATALOG_PAGE};
      S.routeScroll.set = 0;
    }
    switchTab('set');
  }

  function openCatalogSearch() {
    saveRouteEntry();
    S.catalogReturn = S.tab === 'catalog' ? S.catalogReturn : S.tab;
    switchTab('catalog');
    $('#catalog-query').focus({ preventScroll: true });
  }

  function ensureCatalogIndex() {
    if (S.catalogIndex) return;
    const codes=new Map(S.catalogGroups.map(group=>[String(group.group),group.abbreviation || group.short || group.name]));
    S.catalogIndex = S.cards.map(card => ({card,badge:E.rarityBadge(card),name:searchWords(card.card_name),
      sourceCode:codes.get(String(card.groupId)) || card.originSet || card.set_id,
      number:searchWords(NAV.printedNumber(card)).replace(/ /g,''),title:C.cardTitle(card.card_name,card.card_set_id),
      terms:searchWords([card.card_name,card.card_set_id,card.rulesText,card.subtypes,card.attribute].join(' '))}));
  }

  function filterGroup(key, title, options, selected = []) {
    // Keep the most-used artwork choices on the last row, near Show results.
    if (key === 'variant') {
      const common = ['Alternate', 'Manga', 'Event Manga'];
      options.sort(([a],[b]) => common.indexOf(a) - common.indexOf(b));
    }
    if (key === 'rarity') {
      const order = ['DON','PR','TR','L','C','UC','R','SEC','SR','SP'];
      const rank = code => order.includes(code) ? order.indexOf(code) : order.length;
      options.sort(([a],[b]) => rank(a) - rank(b));
    }
    if (!options.length) return '';
    return `<fieldset class="chip-group"><legend>${esc(title)}</legend><div class="chip-options">${options.map(([value,label,hint]) =>
      `<button type="button" class="filter-chip" data-filter="${esc(key)}" value="${esc(value)}" aria-pressed="${selected.includes(value)}"${hint ? ` title="${esc(hint)}" aria-label="${esc(hint)}"` : ''}>${esc(label)}</button>`).join('')}</div></fieldset>`;
  }

  function browseOptions(prefix, rows) {
    const state = prefix === 'set' ? S.setBrowse : S.searchBrowse;
    const distinct = values => [...new Set(values.filter(Boolean))].sort().map(value => [value,value]);
    const group = (key,title,options) => {
      const selected = NAV.selected(state[key]);
      // Wait for catalog data before discarding an obsolete filter.
      if (rows.length && selected.length) {
        const available = new Set(options.map(([value]) => value));
        state[key] = selected.filter(value => available.has(value));
      }
      return filterGroup(key,title,options,NAV.selected(state[key]));
    };
    $('#'+prefix+'-choices').innerHTML =
      group('attribute','Attribute',distinct(rows.flatMap(row=>NAV.attributes(row.card)))) +
      group('type','Card type',distinct(rows.map(row=>row.card.card_type))) +
      group('color','Color',distinct(rows.flatMap(row=>(row.card.card_color || '').split(/[,;/ ]+/)))) +
      group('variant','Artwork',distinct(rows.map(row=>NAV.treatment(row.badge, row.card)))) +
      group('rarity','Rarity',distinct(rows.map(row=>row.badge.text)));
  }

  function restoreBrowseControls(prefix, state) {
    for (const key of ['query','sort']) $('#'+prefix+'-'+key).value = state[key] || '';
    if (prefix === 'catalog') $('#catalog-text').checked=!!state.includeText;
  }

  function readBrowseControls(prefix, state) {
    for (const key of ['query','sort']) state[key] = $('#'+prefix+'-'+key).value;
    if (prefix === 'catalog') state.includeText=$('#catalog-text').checked;
  }

  function renderCatalog() {
    ensureCatalogIndex();
    delete S.searchBrowse.group; // Ignore filters retained in pre-4.9.3 history entries.
    browseOptions('catalog',S.catalogIndex);
    restoreBrowseControls('catalog',S.searchBrowse);
    catalogLimit=S.searchBrowse.limit;
    $('#catalog-date').textContent=catalogDate();
    renderCatalogResults();
    if ($('#catalog-dialog').open) renderCatalogCard();
  }

  function browseCardTile(row, textOnly=false, showSource=false, copies=null) {
    const {card}=row;
    return `<article class="catalog-watch-tile"><button class="catalog-tile" type="button" data-key="${esc(E.cardKey(card))}">
      <span class="catalog-frame">${cardArt(card,'catalog-art')}</span><span class="catalog-tile-body">
      <span class="catalog-tile-number">${esc(NAV.printedNumber(card) || (card.rarity==='DON' ? 'DON!!':'No printed number'))}</span><strong>${esc(row.title)}</strong>
      ${showSource ? `<span class="browse-source">${esc(row.sourceCode || card.originSet || card.set_id)}</span>`:''}
      ${textOnly ? '<span class="browse-text-match">Rules / attribute match</span>':''}
      ${copies ? `<span class="browse-owned is-owned">Owned · ${copies} ${copies === 1 ? "copy" : "copies"}</span>` : ''}
      <span class="catalog-tile-price">${card.market_price>0 ? E.money(card.market_price):'Unpriced'}</span></span></button>
      ${lastSoldReference(card, card.printing)}
      </article>`;
  }

  function renderBrowseGrid(prefix, matches, limit, append=false, copies=null) {
    $('#'+prefix+'-count').textContent=matches.length && prefix === 'set' ? '' : matches.length ? `${Math.min(limit,matches.length).toLocaleString()} of ${matches.length.toLocaleString()} listings`:'No matching listings';
    const grid=$('#'+prefix+'-grid'), start=append ? grid.children.length:0;
    const markup=matches.slice(start,limit).map(item=>browseCardTile(item.row,item.textOnly,prefix==='catalog',copies ? copies.get(String(item.row.card.id)) || 0 : null)).join('');
    if (append) { grid.insertAdjacentHTML('beforeend',markup); grid.children[start]?.querySelector('button[data-key]')?.focus(); }
    else grid.innerHTML=markup || '<p class="catalog-empty">No matches. Try another name, number, or filter.</p>';
    $('#'+prefix+'-more').hidden=matches.length<=limit;
  }

  function renderCatalogResults(append=false) {
    const state=S.searchBrowse;
    readBrowseControls('catalog',state);state.limit=catalogLimit;
    const matches=NAV.browseRows(S.catalogIndex || [],state);
    const count=$$('#catalog-choices [aria-pressed="true"]').length;
    $('#catalog-filter-count').textContent=count ? '('+count+')':'';
    $('#catalog-results-title').textContent=state.query ? 'Search results':'Cards';
    renderBrowseGrid('catalog',matches,state.limit,append);
  }

  function renderSet() {
    ensureCatalogIndex();
    const state=S.setBrowse;
    const row=NAV.libraryRows(S.cards,S.catalogGroups,S.products).find(row=>row.key===state.key) || state.info;
    $('#set-title').textContent=row?.name || 'Set unavailable';
    $('#set-code').textContent=row?.code || '';
    $('#shell-title').textContent=row?.code || 'Set';
    $('#set-note').textContent=row?.failed ? 'Refresh unavailable. Showing saved listings.' : row?.saved ? 'Saved grouping; exact catalog metadata is unavailable.' : '';
    const cards=(S.catalogIndex || []).filter(row=>NAV.matchesGroup(row.card,state.key || ''));
    $$('#set-tabs button').forEach(button=>button.setAttribute('aria-pressed',String(button.dataset.kind===state.kind)));
    if(state.kind==='sealed' && state.sort==='number')state.sort='name';
    browseOptions('set',cards);restoreBrowseControls('set',state);
    $('#set-filters').hidden=state.kind==='sealed';
    $('#set-sort option[value="number"]').hidden=state.kind==='sealed';
    $('#set-sort option[value="number"]').disabled=state.kind==='sealed';
    $('#set-sort option[value="name"]').textContent=state.kind==='sealed' ? 'Product name':'Name';
    $('#set-date').textContent=catalogDate();
    renderSetResults();
  }

  function renderSetResults(append=false) {
    const state=S.setBrowse;readBrowseControls('set',state);
    $('#set-filter-count').textContent=$$('#set-choices [aria-pressed="true"]').length || '';
    const baseCards=(S.catalogIndex || []).filter(row=>NAV.matchesGroup(row.card,state.key || ''));
    const baseProducts=S.products.filter(product=>NAV.matchesGroup(product,state.key || ''));
    if (!(state.kind==='sealed' ? baseProducts:baseCards).length) {
      const group=NAV.libraryRows(S.cards,S.catalogGroups,S.products).find(row=>row.key===state.key) || state.info;
      const noun=state.kind==='sealed' ? 'sealed product':'card';
      const message=group?.failed ? `${state.kind==='sealed' ? 'Sealed product':'Card'} listings unavailable. This group could not refresh.`
        : `No ${noun} listings available for this group.`;
      const other=state.kind==='sealed' ? baseCards.length ? ' Browse the Cards tab for card listings.':''
        : baseProducts.length ? ' Browse the Sealed tab for sealed products.':'';
      $('#set-count').textContent=message;
      $('#set-grid').innerHTML=`<p class="catalog-empty">${message}${other}</p>`;
      $('#set-more').hidden=true;
      return;
    }
    if (state.kind!=='sealed') {
      const copies = completionSnapshot().copies;
      const matches = NAV.browseRows(baseCards,state);
      renderBrowseGrid('set',matches,state.limit,append,copies);
      return;
    }
    const rows=S.products.filter(product=>NAV.matchesGroup(product,state.key || '')).map(product=>({card:{...product,card_name:product.name},
      name:searchWords(product.name),number:'',terms:'',badge:{label:''}}));
    const matches=NAV.browseRows(rows,{query:state.query,sort:state.sort});
    $('#set-count').textContent=matches.length ? '':'No matching sealed products';
    const grid=$('#set-grid'),start=append ? grid.children.length:0;
    const markup=matches.slice(start,state.limit).map(({row:{card:p}})=>`<article class="catalog-tile sealed-tile">
      <span class="catalog-frame">${p.image ? `<img src="${esc(p.image)}" alt="${esc(p.name)}" loading="lazy">`:'<span class="noart">No product image</span>'}</span>
      <div class="catalog-tile-body"><strong>${esc(p.name)}</strong><span class="catalog-tile-price">${p.market_price>0 ? E.money(p.market_price):'Unpriced'}</span>
      <button class="btn small" type="button" data-sealed-browse="${esc(p.id)}">Price history</button>
      ${/^https?:\/\//i.test(p.buy_url || '') ? `<a href="${esc(p.buy_url)}" target="_blank" rel="noopener noreferrer">View product ↗</a>`:''}</div></article>`).join('');
    if (append) grid.insertAdjacentHTML('beforeend',markup);
    else grid.innerHTML=markup || '<p class="catalog-empty">No sealed products match this search.</p>';
    $('#set-more').hidden=matches.length<=state.limit;
  }

  function renderCatalogCard() {
    const card = S.byKey[catalogCardKey];
    if (!card) {
      $('#catalog-dialog').close();
      return;
    }
    const badge = E.rarityBadge(card);
    const number = String(card.card_set_id || '').toUpperCase();
    const reprints = /^([A-Z]+\d{2})-\d{3}$/.test(number)
      ? [...new Set(S.cards.filter(other => ['PRB-01', 'PRB-02'].includes(other.set_id) &&
          other.set_id !== card.set_id && other.card_set_id?.toUpperCase() === number).map(other => other.set_id))]
      : [];
    const printings = card.printing == null ? null :
      [card.printing, ...(card.alt_printing ? [card.alt_printing.printing] : [])];
    if (!printings?.includes(catalogPrinting)) catalogPrinting = card.printing;
    $('#catalog-finish-field').hidden = !printings || printings.length < 2;
    catalogOptions($('#catalog-finish'), (printings || []).map(finish => [finish, finish || 'Default finish']));
    $('#catalog-finish').value = catalogPrinting ?? '';
    const artwork = cardArt(card, 'catalog-art');
    $('#catalog-preview').innerHTML = card.card_image && artFlag(card)?.kind !== 0
      ? `<button class="artwork-preview" type="button" data-enlarge-artwork
          aria-label="Enlarge artwork for ${esc(C.cardTitle(card.card_name, card.card_set_id))}">
          ${artwork}<span>View larger</span></button>` : artwork;
    const variant = E.classify(card).variantLabel;
    const identityNumber = NAV.printedNumber(card) || (card.rarity === 'DON' ? 'DON!!' : 'No printed number');
    const heading = $('#catalog-heading');
    if (heading) heading.textContent = identityNumber + ' · ' + C.cardTitle(card.card_name, card.card_set_id);
    const showRarity = searchWords(badge.text) !== searchWords(identityNumber);
    const showVariant = variant && ![identityNumber, badge.text].some(value => searchWords(value) === searchWords(variant));
    $('#catalog-card').innerHTML = `<div class="card-identity">
        <div class="card-identity-tags"><span>${esc(identityNumber)}</span>
          ${showRarity ? `<span aria-label="Printed rarity ${esc(badge.text)}">${esc(badge.text)}</span>` : ''}${showVariant ? `<span>${esc(variant)}</span>` : ''}</div>
        <h2 id="catalog-card-title">${esc(C.cardTitle(card.card_name, card.card_set_id))}</h2>
        <p class="card-identity-set">${esc(card.set_name || setName(card.set_id))}</p>
        <p class="card-identity-finish">${esc(catalogPrinting == null ? 'Finish unavailable' : catalogPrinting || 'Default finish')}</p>
        ${reprints.length ? `<details class="card-reprints"><summary>Other printings</summary><p>Same card number also in ${esc(reprints.join(', '))}. Compare the exact artwork and finish before using a price.</p></details>` : ''}
    </div>`;
    $('#catalog-prices').innerHTML = `<dl class="catalog-quotes">
          <div class="catalog-current-price"><dt>Market price</dt><dd id="catalog-detail-market"></dd></div>
          <div class="catalog-last-sold"><dt>Last sold</dt><dd id="catalog-detail-last-sold"></dd></div>
        </dl>
        <details class="sale-info"><summary>Sale details &amp; condition</summary>
        <p id="catalog-last-sold-status" class="small muted" role="status" aria-live="polite"></p>
        <label class="fld catalog-sale-condition"><span>Sale condition</span><select id="catalog-sale-condition">
          ${Object.entries(OQ_LAST_SOLD.CONDITIONS).map(([code, label]) => `<option value="${code}"${code === catalogSaleCondition ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
        </details>
        <details id="catalog-recent-sales" class="catalog-recent-sales">
          <summary id="catalog-recent-sales-summary">Recent sales</summary>
          <div id="catalog-recent-sales-content"></div>
          <button type="button" class="btn" id="catalog-recent-sales-check" hidden>Check recent sales</button>
        </details>
        <p class="catalog-low-price small muted">Lowest listing <b id="catalog-detail-low"></b></p>
        <p class="small muted catalog-quote-source">${esc(catalogDate())}</p>
        <div class="catalog-quote-actions">
        ${card.buy_url ? `<a href="${esc(card.buy_url)}" target="_blank" rel="noopener noreferrer">View on TCGplayer</a>` : ''}
        ${isPullable(catalogCardKey) ? '<button class="btn" id="catalog-rip" type="button">Rip vs Buy</button>' : ''}
        </div>`;
    renderCatalogQuotes(card);
    renderCatalogLastSold(card);
    $('#catalog-sale-condition').addEventListener('change', event => {
      catalogSaleCondition = event.currentTarget.value;
      renderCatalogLastSold(card);
    });
    $('#catalog-recent-sales-check').addEventListener('click', () => renderCatalogLastSold(card, true));
    renderGameplay(card);
    renderCatalogComps(card);
    renderWatchEditor(card);
    const historyKey = JSON.stringify([catalogCardKey, catalogPrinting, S.fetchedAt]);
    if (catalogHistoryKey !== historyKey) {
      catalogHistoryKey = historyKey;
      const request = ++catalogHistoryRequest;
      const key = catalogCardKey, printing = catalogPrinting;
      const current = () => request === catalogHistoryRequest && catalogHistoryKey === historyKey &&
        catalogCardKey === key && catalogPrinting === printing;
      let received = false;
      const unavailable = () => {
        if (!current()) return;
        renderCatalogMarketState('Unavailable', 'Market history could not be loaded for this finish. Try reopening the card.');
        $('#catalog-market').textContent = '';
        $('#catalog-history').textContent = 'Price history is unavailable. Try reopening the card.';
      };
      renderCatalogMarketState(printings ? 'Loading' : 'Unavailable', printings
        ? 'Checking this finish’s Market Price history…' : 'Refresh card data to identify a finish for market analysis.');
      $('#catalog-market').textContent = '';
      if (printings) {
        Promise.resolve(showPriceHistory($('#catalog-history'), card.id, [printing], result => {
          if (!current() || result.printing !== printing) return;
          received = true;
          renderCardMarket(result);
        }, printing)).then(() => { if (!received) unavailable(); }).catch(unavailable);
      } else $('#catalog-history').textContent = 'Refresh card data to identify the printing for this chart.';
    }
    catalogOptions($('#catalog-binder'), C.live(S.cols).map(col => [col.id, col.name]));
    const rip = $('#catalog-rip');
    if (rip) rip.addEventListener('click', () => {
      S.ripSet = card.set_id;
      S.ripCard = catalogCardKey;
      S.ripSearch = '';
      S.ripRarity = S.ripColor = 'all';
      $('#rip-search').value = '';
      $('#catalog-dialog').close();
      if ($('#scan-dialog').open) $('#scan-dialog').close();
      const replaceScan = window.history?.state?.oqScanDetail;
      switchTab('rip', !replaceScan);
      if (replaceScan) window.history.replaceState(routeSnapshot(), '', location.href);
    });
    renderCatalogOwnership();
    const transactionStatus = $('#catalog-transaction-status');
    if (transactionStatus && transactionStatus.dataset.identity !== JSON.stringify([catalogCardKey, catalogPrinting])) transactionStatus.textContent = '';
  }

  function renderCatalogQuotes(card) {
    const alt = catalogPrinting === card.alt_printing?.printing ? card.alt_printing : null;
    $('#catalog-detail-market').textContent = catalogPrice(catalogPrinting == null ? null : alt ? alt.market : card.market_price);
    $('#catalog-detail-low').textContent = catalogPrice(catalogPrinting == null ? null : alt ? alt.low : card.inventory_price);
  }

  function saleDate(value, time = false) {
    return new Date(value).toLocaleString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric',
      ...(time ? { hour: 'numeric', minute: '2-digit' } : {}) }) + (time ? ' UTC' : '');
  }

  function saleStateText(result) {
    if (result.status === 'unavailable') {
      if (result.reason === 'invalid_response') return 'Sale data could not be verified';
      if (result.reason === 'upstream_http') return 'Sale provider temporarily unavailable';
      if (result.reason === 'request_failed') return 'Sale lookup failed or timed out';
    }
    return { not_checked: 'Open card', not_connected: 'Feed not connected', unsupported_worker: 'Worker update needed',
      rate_limited: 'Feed request limit reached', no_product: 'Product unavailable', unsupported: 'Exact finish unavailable',
      unavailable: 'Feed unavailable', loading: 'Checking…', no_sale: 'No matching recorded sale' }[result.status] || 'Feed unavailable';
  }

  function lastSoldReference(card, printing, condition = 'NM', graded = false) {
    if (graded) return '<span class="last-sold-reference" title="TCGplayer sale references cover raw cards. Graded sale prices are not supported yet.">Last sold · Raw sales only</span>';
    const id = OQ_LAST_SOLD.identity(card?.id, printing, condition), result = lastSold.peek(id);
    const text = result.sale ? E.money(result.sale.priceCents / 100, 2) + ` · ${condition} · ${printing} · Sold ${saleDate(result.sale.soldAt)}` + (result.stale ? ' · Stale check' : '')
        + (result.refreshStatus ? ' · ' + saleStateText({ ...result, status: result.refreshStatus }) : '')
      : saleStateText(result) + (result.stale ? ' · Stale check' : '');
    return `<span class="last-sold-reference" data-sale="${result.sale ? esc(E.money(result.sale.priceCents / 100, 2) + (result.stale ? ' stale' : '')) : ''}"${id ? ` data-last-sold="${esc(JSON.stringify([id.productId, id.printing, id.condition]))}"` : ''}
      title="${esc('TCGplayer via CompSniper · Latest recorded sale, per copy excluding shipping' + (result.checkedAt ? ' · Checked ' + saleDate(result.checkedAt, true) : '') + (result.retryAt ? ' · Retry after ' + saleDate(result.retryAt, true) : ''))}">Last sold · ${esc(text)}</span>`;
  }

  function refreshLastSoldReferences() {
    $$('[data-last-sold]').forEach(node => {
      try {
        const [productId, printing, condition] = JSON.parse(node.dataset.lastSold);
        const wrapper = document.createElement('span');
        wrapper.innerHTML = lastSoldReference({ id: productId }, printing, condition);
        const reference = wrapper.firstElementChild;
        node.textContent = reference.textContent; node.title = reference.title; node.dataset.sale = reference.dataset.sale;
      } catch (_) { /* An obsolete list node cannot affect the selected card. */ }
    });
  }

  function renderCatalogLastSold(card, recent = false) {
    const id = OQ_LAST_SOLD.identity(card.id, catalogPrinting, catalogSaleCondition);
    const request = ++catalogSaleRequest, key = catalogCardKey, printing = catalogPrinting, condition = catalogSaleCondition;
    const current = () => request === catalogSaleRequest && key === catalogCardKey && printing === catalogPrinting && condition === catalogSaleCondition;
    $('#catalog-recent-sales').open = false;
    $('#catalog-recent-sales-check').disabled = true;
    const render = result => {
      if (!current()) return;
      const price = $('#catalog-detail-last-sold'), status = $('#catalog-last-sold-status');
      price.textContent = result.sale ? E.money(result.sale.priceCents / 100, 2) : saleStateText(result);
      price.dataset.available = String(!!result.sale);
      const saleInfo = status.closest?.('.sale-info');
      if (saleInfo) {
        const age = result.sale ? ' · ' + saleDate(result.sale.soldAt) : '';
        const oldSale = result.sale && Date.now() - Date.parse(result.sale.soldAt) > 30 * 86400000;
        const warning = result.stale || result.refreshStatus ? ' · Stale' : oldSale ? ' · Over 30 days old' : '';
        saleInfo.querySelector('summary').textContent = 'Sale details · ' + condition + age + warning;
      }
      const identity = `${OQ_LAST_SOLD.CONDITIONS[condition]} · ${printing || 'Finish unavailable'} · English`;
      status.textContent = result.checkedAt
        ? `${identity}. TCGplayer via CompSniper · Per copy, no shipping. ` +
          (result.sale ? `Sold ${saleDate(result.sale.soldAt, true)}${Date.now() - Date.parse(result.sale.soldAt) > 30 * 86400000 ? ' · Sale over 30 days old' : ''}. ` : 'No exact match in the provider’s recent records. ') +
          `Checked ${saleDate(result.checkedAt, true)}${result.stale ? ' · Stale check' : ''}.` +
          (result.refreshStatus ? ` ${saleStateText({ ...result, status: result.refreshStatus })}; showing cached reference.` : '') +
          (result.persisted === false ? ' This reference could not be saved on this device.' : '')
        : `${identity}. TCGplayer via CompSniper.` +
          (result.status === 'not_connected' ? ' Configure the server-side feed in Settings.' : '');
      if (result.retryAt) status.textContent += ` Reopen the card after ${saleDate(result.retryAt, true)} to retry.`;
      renderRecentSales(result, condition, printing);
    };
    const cached = lastSold.peek(id);
    render(cached.checkedAt ? cached : { status: id ? 'loading' : 'unsupported' });
    lastSold.lookup(id, { recent }).then(result => {
      render(result);
      if (current()) $('#catalog-recent-sales-check').disabled = false;
      refreshLastSoldReferences();
    });
  }

  function renderRecentSales(result, condition, printing) {
    const summary = $('#catalog-recent-sales-summary'), content = $('#catalog-recent-sales-content');
    const median = OQ_LAST_SOLD.recentMedian(result);
    $('#catalog-recent-sales-check').hidden = !result.checkedAt || Object.hasOwn(result, 'recentSales');
    summary.textContent = median ? `Recent sales · Median ${E.money(Math.round(median.medianCents) / 100, 2)}` : 'Recent sales';
    if (!median) {
      content.textContent = result.checkedAt && !Object.hasOwn(result, 'recentSales')
        ? 'This saved reference contains only the latest sale. Choose Check recent sales to request the sample now, or wait for its next regular refresh.'
        : result.status === 'no_sale' ? 'No matching sales in the provider’s recent records.' : saleStateText(result) + '.';
      return;
    }
    const identity = `${OQ_LAST_SOLD.CONDITIONS[condition]} · ${printing} · English`;
    content.innerHTML = `<p class="small muted">Median of ${median.count} displayed recorded sale${median.count === 1 ? '' : 's'}, per copy excluding shipping. Each sale counts once regardless of quantity; rounded to the nearest cent. This sample is not a 30-day or full-market median.${result.stale ? ' The check is stale.' : ''}${result.refreshStatus ? ' Refresh failed; showing the saved sample.' : ''}</p>
      <ol class="recent-sales-list">${result.recentSales.map(sale => `<li><div><time datetime="${esc(sale.soldAt)}">${esc(saleDate(sale.soldAt, true))}</time><span class="small muted">${esc(identity)} · ${sale.quantity} ${sale.quantity === 1 ? 'copy' : 'copies'}</span></div><strong>${E.money(sale.priceCents / 100, 2)}</strong></li>`).join('')}</ol>`;
  }

  function renderGameplay(card) {
    const fields = [
      ['Type', card.card_type], ['Color', card.card_color], ['Cost', card.cost], ['Life', card.life],
      ['Power', card.power], ['Counter', card.counter], ['Attribute', card.attribute], ['Traits', card.subtypes]
    ].filter(([, value]) => value);
    const bandai = 'https://en.onepiece-cardgame.com';
    $('#catalog-gameplay').innerHTML = `
      ${fields.length ? `<dl class="market-evidence">${fields.map(([label, value]) =>
        `<div><dt>${label}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>` : ''}
      ${card.rulesText ? `<h3>Card text</h3><p class="card-effect">${esc(card.rulesText)}</p>
        <p class="small muted">Text via TCGplayer. Check Bandai’s English reference for official wording and updates.</p>`
        : '<p class="small muted">Card text is unavailable in the catalog feed.</p>'}
      <h3>Bandai’s English reference</h3>
      <ul class="gameplay-links">
        <li><a href="${bandai}/cardlist/" target="_blank" rel="noopener noreferrer">Official card list</a></li>
        <li><a href="${bandai}/rules/" target="_blank" rel="noopener noreferrer">Rules and card rulings</a></li>
        <li><a href="${bandai}/rules/errata_card/" target="_blank" rel="noopener noreferrer">Card errata</a></li>
        <li><a href="${bandai}/news/restriction.html" target="_blank" rel="noopener noreferrer">Banned and restricted cards</a></li>
        <li><a href="${bandai}/products/" target="_blank" rel="noopener noreferrer">Product releases</a></li>
        <li><a href="${bandai}/events/" target="_blank" rel="noopener noreferrer">Organized play events</a></li>
      </ul>`;
  }

  let preferredHolding;
  function openCatalogCard(key, printing, condition = 'NM', itemId) {
    preferredHolding = itemId;
    $('#holding-editor').hidden = true;
    $('#catalog-add').hidden = $('#catalog-ownership').hidden = false;
    if (!S.byKey[key]) return;
    catalogCardKey = key;
    catalogPrinting = printing;
    catalogSaleCondition = Object.hasOwn(OQ_LAST_SOLD.CONDITIONS, condition) ? condition : 'NM';
    watchEditorKey = null;
    showCardSection('market');
    catalogHistoryKey = null;
    clearCatalogFeedback();
    $('#catalog-quantity').value = '1';
    renderCatalogCard();
    $('#catalog-dialog').showModal();
    const body = $('.catalog-dialog-body');
    if (body) body.scrollTop = 0;
  }

  function showCardSection(section) {
    $$('#card-sections button').forEach(button => {
      button.setAttribute('aria-pressed', String(button.dataset.cardSection === section));
    });
    $$('[data-card-pane]', $('#catalog-dialog')).forEach(pane => {
      pane.hidden = pane.dataset.cardPane !== section;
    });
    $('#watch-editor').open = section === 'watch';
  }

  function renderCatalogMarketState(label, reason, date = '') {
    const badge = $('#catalog-call');
    if (!badge) return; // An older cached shell can still open card details.
    badge.dataset.call = label;
    badge.textContent = label;
    $('#catalog-reason').textContent = reason;
    $('#catalog-analysis-date').textContent = date;
  }

  function renderCardMarket({ printing, points }) {
    const host = $('#catalog-market');
    const today = Math.floor(Date.now() / 86400000);
    const card = S.byKey[catalogCardKey];
    const call = OQ_MARKET.analyze(points, today, card ? E.rarityBadge(card).text : null);
    const money = cents => E.money(cents / 100, 2);
    const last = points.findLast(([day, price]) => Number.isInteger(day) && day <= today && Number.isFinite(price) && price > 0);
    const date = last ? OQ_HISTORY.dateLabel(last[0]) : '';
    const label = { 'Buy Now': 'Buy', 'Sell Now': 'Sell', Hold: 'Hold' }[call.call] || 'Unavailable';
    renderCatalogMarketState(label, call.reason, date
      ? `Raw near-mint · ${printing || 'Default finish'} · ${label === 'Unavailable' ? 'Latest recorded' : 'Analyzed'} ${E.money(last[1] / 100, 2)} on ${date}${last[0] < today - 3 ? ' · Stale quote' : ''}`
      : 'No recorded Market Price history for this finish.');
    const range = values => values.map(money).join(' – ');
    const pct = value => (value > 0 ? '+' : '') + E.pct(value, 2);
    // Analysis always receives the complete exact-finish history. A stale or
    // short series may have descriptive references without a current call.
    const historicalExit = call.earlyExit || (last && OQ_MARKET.recentExit?.(points, last[0],
      OQ_MARKET.eligibility?.(last[1], card ? E.rarityBadge(card).text : null) || {}));
    const context = call.priceContext || (last && OQ_MARKET.priceContext?.(points, last[0], last[1], historicalExit));
    const high90 = historicalExit?.longerHigh;
    const reference = (ready, value) => ready && value > 0 ? money(value) : 'Not enough history';
    host.innerHTML = `
      ${!$('#catalog-call') ? `<div class="history-toolbar"><h3>Market analysis</h3><strong class="market-call" data-call="${esc(call.call)}">${esc(label)}</strong></div><p class="small">${esc(call.reason)}</p>` : ''}
      ${last ? `<div class="catalog-chart-call"><strong class="market-call" data-call="${esc(call.call)}">${esc(label)}</strong><span>${context?.gain != null ? pct(context.gain) + ' vs prior 30-day median' : '30-day median unavailable'}</span></div>` : ''}
      <button class="insight-link" type="button" aria-haspopup="dialog">Signal &amp; sell references</button>
      <dialog class="insight-sheet" aria-label="Signal details and sell references">
      <div><h3>Signal details</h3>
      <div class="insight-options" role="group" aria-label="Market information">
        <button type="button" data-insight="summary" aria-pressed="true">Summary</button>
        ${last ? '<button type="button" data-insight="rules" aria-pressed="false">Rules</button>' : ''}
        ${call.market ? '<button type="button" data-insight="data" aria-pressed="false">Data</button>' : ''}
        ${last ? '<button type="button" data-insight="net" aria-pressed="false">Fees</button>' : ''}
      </div></div>
      <div class="insight-content">
      <div data-insight-page="summary">
      <p>${esc(call.reason)}</p>
      ${last ? `<section class="catalog-price-position" aria-label="Price position and Sell references">
        <h3>Price position</h3>
        <p>${context?.gain != null ? `${pct(context.gain)} vs. the prior 30-day median` : 'Prior 30-day comparison needs at least 24 recorded quotes.'}</p>
        <p class="small muted">TCGplayer Market Price · ${esc(printing || 'Default finish')} · ${money(last[1])} as of ${esc(date)}${last[0] < today - 3 ? ' · Stale quote; these are historical references.' : ''}</p>
        <h4>Sell references</h4>
        <dl class="catalog-reference-grid">
          <div><dt>30-day high reference</dt><dd>${reference(historicalExit?.ready, historicalExit?.reference)}</dd></div>
          <div><dt>90-day high reference</dt><dd>${reference(high90?.ready, high90?.reference)}</dd></div>
          <div><dt>Prior 30-day median</dt><dd>${reference(context?.median != null, context?.median)}</dd></div>
        </dl>
        <p class="small muted">High references use rolling 7-day medians, not the chart’s observed range high. Full recorded history is used regardless of the chart range.</p>
      </section>` : ''}
      </div>
      ${last ? `
        <section data-insight-page="rules" hidden><h4>Reference definitions and coverage</h4>
          <p>The 30-day and 90-day high references are the highest rolling seven-day medians ending within their calendar windows. Each usable median needs at least four recorded quotes. The 30-day reference needs 35 elapsed history days and 24 quotes in the last 30 days. The 90-day reference needs 95 elapsed days and 72 quotes in the last 90 days.</p>
          <p>The prior 30-day median excludes the analyzed date and needs 24 distinct prior quotes. Historical-gain Sell starts at +15% with both high-reference guards; +20% is a stronger milestone. ${context?.median > 0 ? `+15% floor / +20% milestone: ${money(context.price15)} / ${money(context.price20)}.` : ''} Cent targets round up.</p>
          ${historicalExit ? `<p>Recorded coverage: ${historicalExit.quotes30} / 24 recent quotes, ${historicalExit.elapsedDays} / 35 elapsed days for the 30-day reference.${high90 ? ` ${high90.quotes90} / 72 recent quotes, ${high90.elapsedDays} / 95 elapsed days for the 90-day reference.` : ''} ${context ? `${context.priorQuotes} / 24 prior quotes for the prior median.` : ''}</p>` : ''}
          <p>References describe this exact finish as of ${esc(date)}. Quote freshness and sufficient history are separate checks. A current signal needs a quote from the last four UTC dates. Historical gain compares with the median, not your purchase price.</p>
        </section>` : ''}
      ${call.market ? `
        <section data-insight-page="data" hidden><h4>Advanced analysis evidence</h4>
        ${marketContextMarkup(call)}
        <dl class="market-evidence">
          <div><dt>Analyzed Market Price</dt><dd>${money(call.market)}</dd></div>
          <div><dt>Analyzed lowest listing</dt><dd>${call.low > 0 ? money(call.low) : 'Unavailable'}</dd></div>
          <div><dt>${call.horizon}-day momentum</dt><dd>${pct(call.momentum)}</dd></div>
          ${call.priceContext?.median > 0 ? `
          <div><dt>Prior 30-day median</dt><dd>${money(call.priceContext.median)}</dd></div>
          <div><dt>15% gain floor / 20% milestone</dt><dd>${money(call.priceContext.price15)} / ${money(call.priceContext.price20)}</dd></div>` : ''}
          ${call.earlyExit?.ready ? `
          <div><dt>Recent high reference (7-day median)</dt><dd>${money(call.earlyExit.reference)}</dd></div>
          <div><dt>Market Price vs. reference</dt><dd>${pct(-call.earlyExit.drop)}</dd></div>
          <div><dt>Latest / previous 7-day median</dt><dd>${money(call.earlyExit.currentMedian)} / ${money(call.earlyExit.priorMedian)}</dd></div>
          <div><dt>Weekly median change</dt><dd>${pct(call.earlyExit.weekMomentum)}</dd></div>` : ''}
          ${call.earlyExit?.longerHigh ? `
          <div><dt>90-day high coverage</dt><dd>${call.earlyExit.longerHigh.quotes90} / 72 quotes · ${call.earlyExit.longerHigh.elapsedDays} / 95 elapsed days</dd></div>
          ${call.earlyExit.longerHigh.ready ? `
          <div><dt>90-day high reference (7-day median)</dt><dd>${money(call.earlyExit.longerHigh.reference)}</dd></div>
          <div><dt>Market Price vs. 90-day high</dt><dd>${pct(-call.earlyExit.longerHigh.drop)}</dd></div>
          <div><dt>Minimum price for 90-day Sell guard</dt><dd>${money(Math.ceil(call.earlyExit.longerHigh.reference * .90 - 1e-9))}</dd></div>` : ''}` : ''}
          ${call.low > 0 ? `<div><dt>Lowest listing vs. market</dt><dd>${pct(call.low / call.market - 1)}</dd></div>` : ''}
          ${call.evidence === 'full' ? `
          <div><dt>Typical 90-day range</dt><dd>${range(call.recentRange)}</dd></div>
          <div><dt>Typical one-year range</dt><dd>${range(call.year)}</dd></div>` : ''}
        </dl>
        <p class="muted">The prior 30-day median excludes the analyzed date and needs at least 24 distinct prior quotes. The 30-day and 90-day high references are the highest rolling seven-day medians whose endpoints fall in their respective calendar windows. Each usable median needs at least four quotes. Historical-gain Sell requires the rounded-up 15% floor and both high-reference guards; 20% marks a stronger historical gain.</p></section>` : ''}
      ${call.evidence === 'full' ? `
        <section data-insight-page="rules" hidden><h4>What would change the call?</h4>
          <p><strong>Historical-gain Sell:</strong> ${call.priceContext?.price15 > 0 ? `Market Price of ${money(call.priceContext.price15)} or more, ` : 'At least 15% above the prior 30-day median, '}with enough history and no more than 5% below the 30-day high reference or 10% below the 90-day high reference. Prices above either reference qualify. Rise speed and the lowest listing do not affect this path.</p>
          <p><strong>Buy:</strong> ${esc(call.buyReason)} ${call.buyEligible ? `Buy at a Market Price of ${money(call.buy.price)} or less with momentum of +5% or higher. The qualifying listing range is ${range([call.buy.minListing, call.buy.maxListing])} at the latest Market Price.` : ''}</p>
          <p><strong>Original Sell path:</strong> ${esc(call.originalSellReason)} ${call.sell?.eligible ? `Sell at a Market Price of ${money(call.sell.price)} or more with momentum of −5% or lower. The qualifying listing range is ${range([call.sell.minListing, call.sell.maxListing])} at the latest Market Price.` : ''}</p>
          <p class="muted">Original Buy and Sell eligibility excludes C and UC; R requires $1 or more; other known printed rarities qualify at any positive price. All Sell paths also require a valid 30-day high reference with no more than a 5% decline, plus a valid 90-day high reference with no more than a 10% decline. Alternate-art stars do not change rarity eligibility. The percentile paths keep their distinct thresholds, trend, history, and listing checks.</p>
        </section>` : ''}
      ${call.earlyExit ? `<section data-insight-page="rules" hidden><h4>Historical-gain and near-high Sell rules</h4>
        <p>Historical-gain Sell qualifies at least 15% above the prior 30-calendar-day median, which excludes the analyzed date and needs 24 distinct prior quotes. It uses the printed-rarity eligibility below, including positive sub-$1 prices for eligible rarities other than R. It needs valid 30-day and 90-day high references and Market Price at least 95% and 90% of those references, respectively. Prices above the references qualify. This path ignores rise speed and the lowest listing, including a missing listing. The 20% milestone is a stronger gain, not a separate call.</p>
        <p>Sell also qualifies when Market Price is at least $1 and within 0–5% below the highest rolling seven-day median over the last 30 calendar dates, including both boundaries. A price above that reference does not qualify for this path. The latest seven-day median may be flat, falling, or up to 2% above the previous week’s median. It needs 35 elapsed history days, at least 24 quotes in the last 30 days, and at least four quotes in each usable seven-day window. Every Sell path additionally needs 95 elapsed history days, at least 72 actual quotes in the last 90 days, and Market Price no more than 10% below the highest rolling seven-day median over those 90 endpoint dates. Missing 90-day coverage cannot pass this guard. One qualifying snapshot confirms the signal; it remains Sell only while the conditions hold.</p>
        <p>These rules reflect a preference for taking a historical gain or selling near historical highs. Sell does not predict an imminent decline, and gain versus the median is not profit on your purchase.</p>
        <p>Both paths exclude C and UC; R requires $1 or more; SR, SEC, SP, TR, L, PR, and DON qualify at any positive price (the near-high path also requires $1). They need a quote from the last four UTC dates and do not use acquisition cost, vendor offers, or fees. Historical-gain Sell takes priority, followed by near-high Sell, then the existing percentile rules. ${call.earlyExit.ready ? '' : 'This finish does not yet have enough recent history for these paths.'}</p></section>` : ''}
      ${last ? `
        <section data-insight-page="net" hidden><h4>Online sale proceeds (optional)</h4>
          <div class="market-evidence">
            <label class="fld"><span>Sale price ($)</span><input data-sale type="number" min="0.01" step="0.01" value="${(last[1] / 100).toFixed(2)}"></label>
            <label class="fld"><span>Your shipping cost ($)</span><input data-shipping type="number" min="0" step="0.01" value="${(OQ_MARKET.defaultShipping / 100).toFixed(2)}"></label>
          </div>
          <p>Estimated net <strong data-net aria-live="polite"></strong></p>
          <p class="muted">One US Marketplace Level 1–4 sale with seller-paid shipping, before buyer tax. <a href="https://help.tcgplayer.com/hc/en-us/articles/201357836-TCGplayer-Fees" target="_blank" rel="noopener noreferrer">TCGplayer fee schedule</a></p>
        </section>` : ''}
      <section data-insight-page="rules" hidden><h4>About this signal</h4><p class="muted">Buy, Sell, and Hold use Market Price history and do not guarantee a future price. Being past the exit window does not predict a recovery. Sales volume, condition-specific quotes, and time to sell are unavailable. <a href="MARKET-BACKTEST.md" target="_blank" rel="noopener noreferrer">Earlier research</a> used different rules and does not independently validate this guarded exit window.</p></section>
      </div>
      <button class="btn primary insight-done" type="button">Done</button>
      </dialog>`;
    if (!last) return;
    const sale = host.querySelector('[data-sale]');
    const shipping = host.querySelector('[data-shipping]');
    const net = host.querySelector('[data-net]');
    const update = () => {
      const price = sale.valueAsNumber;
      const cost = shipping.valueAsNumber;
      net.textContent = Number.isFinite(price) && price > 0 && Number.isFinite(cost) && cost >= 0
        ? money(OQ_MARKET.saleProceeds(Math.round(price * 100), Math.round(cost * 100))) : '—';
    };
    sale.addEventListener('input', update);
    shipping.addEventListener('input', update);
    update();
  }

  let catalogFeedbackTimer;
  let catalogFeedbackKey;
  const catalogFeedbackIdentity = () => JSON.stringify([
    catalogCardKey, catalogPrinting ?? S.byKey[catalogCardKey]?.printing,
    $('#catalog-binder').value, $('#catalog-quantity').valueAsNumber
  ]);
  function clearCatalogFeedback() {
    clearTimeout(catalogFeedbackTimer);
    catalogFeedbackKey = null;
    const button = $('#catalog-add button[type="submit"]');
    button.textContent = 'Add to Collection';
    delete button.dataset.saved;
    const next = $('#scan-add-next');
    if (next) next.textContent = 'Add & scan next';
    const status = $('#catalog-add-status');
    if (status) {
      status.textContent = '';
      delete status.dataset.state;
    }
  }

  function showCatalogFeedback(message, saved) {
    clearCatalogFeedback();
    catalogFeedbackKey = catalogFeedbackIdentity();
    const status = $('#catalog-add-status');
    if (status) {
      status.dataset.state = saved ? 'success' : 'error';
      status.textContent = message;
    } else {
      // A cached older page may load a newer script after its cache expires.
      $('#catalog-ownership').textContent = message;
    }
    if (!saved) return;
    const button = $('#catalog-add button[type="submit"]');
    button.textContent = '✓ Added to Collection';
    button.dataset.saved = 'true';
    button.disabled = true;
    const next = $('#scan-add-next');
    if (next) next.textContent = 'Scan next';
    catalogFeedbackTimer = setTimeout(() => {
      button.textContent = 'Add to Collection';
      delete button.dataset.saved;
      const card = S.byKey[catalogCardKey];
      button.disabled = !$('#catalog-binder').value || (catalogPrinting ?? card?.printing) == null;
    }, 2200);
  }

  function holdingsFor(key, rows = S) {
    return C.livePlaced(rows.items, rows.cols).filter(it => String(it.key) === String(key));
  }

  function addHolding(binder, key, printing, qty, src) {
    const existing = holdingsFor(key);
    const owned = existing.reduce((sum, it) => sum + C.qtyOf(it), 0);
    if (owned && !confirm(`You already own ${owned} ${owned === 1 ? 'copy' : 'copies'} of ${S.byKey[key].card_name} across your collection.\n\nAdd ${qty} more${printing ? ' (' + printing + ')' : ''} to ${binder.name}?`)) return false;

    // A second tab may change quantities while the confirmation is open.
    const disk = collectionState().rows;
    if (!C.live(disk.cols).some(col => sameBinder(col.id, binder.id)) ||
        JSON.stringify(holdingsFor(key, disk)) !== JSON.stringify(existing)) {
      alert('This card or binder changed elsewhere. Reload before adding another copy.');
      return false;
    }
    const lots = existing.filter(it => sameBinder(it.colId, binder.id) && printing != null &&
      holdingPrinting(it) === printing && it.cond === 'NM' && !it.grader && !it.grade &&
      it.src === src && it.paid == null && it.value == null && !it.note);
    const total = lots.reduce((sum, it) => sum + C.qtyOf(it), qty);
    if (lots.length && total <= 9999) {
      const [first, ...rest] = lots;
      // The timestamp merge must accept every row together even after clock drift.
      const updatedAt = lots.reduce((time, it) => Math.max(time, Number(it.updatedAt) || 0), Date.now());
      Object.assign(first, { qty: total, printing, updatedAt });
      for (const it of rest) Object.assign(it, { deleted: 1, updatedAt });
    } else {
      // Quantities over the per-lot limit would otherwise be silently clipped.
      S.items.push(C.newItem(binder.id, key, { qty, printing, src }));
    }
    return true;
  }

  function catalogHoldings() {
    return holdingsFor(catalogCardKey);
  }

  function renderCatalogOwnership(message = '') {
    $('#holding-edit').hidden = !$('#holding-editor').hidden || !catalogHoldings().length;
    if (catalogFeedbackKey !== catalogFeedbackIdentity()) clearCatalogFeedback();
    const card = S.byKey[catalogCardKey];
    const printing = catalogPrinting ?? card?.printing;
    const label = printing == null ? 'Finish unavailable' : printing || 'Default finish';
    const binder = $('#catalog-binder').value;
    const button = $('#catalog-add button[type="submit"]');
    button.disabled = !binder || printing == null || button.dataset.saved === 'true';
    const next = $('#scan-add-next');
    if (next) next.disabled = !binder || printing == null;
    const count = itemsIn(binder).filter(item => String(item.key) === catalogCardKey &&
        holdingPrinting(item, card) === printing)
      .reduce((total, item) => total + Number(item.qty || 0), 0);
    if (catalogFeedbackKey && !$('#catalog-add-status') && !message) return;
    $('#catalog-ownership').textContent = message || (!binder ? 'Choose a binder to add this card.'
      : printing == null ? 'Refresh card data to identify an available finish before adding.'
      : count ? `${label} · ${count} in this binder · Raw near-mint copies`
      : `${label} · Adds raw near-mint copies.`);
  }

  function editableHolding(holdings, lotId, original, disk, binder) {
    const it = holdings.find(item => String(item.id) === lotId);
    if (!it || !binder || JSON.stringify(it) !== original ||
        JSON.stringify(disk.items.find(item => item.id === it.id)) !== original ||
        !C.live(disk.cols).some(col => sameBinder(col.id, binder.id))) return null;
    return it;
  }

  let openUnlinkedHolding;
  function wireHoldingEditor() {
    const field = name => $('#holding-' + name);
    const lot = field('lot'), form = field('editor');
    const options = values => [...new Set(values)].map(value => [value, value]);
    let original, legacyKey = null;
    const legacyDialog = $('#unlinked-holding');
    const editorLots = () => legacyKey == null ? catalogHoldings() : holdingsFor(legacyKey);
    legacyDialog.addEventListener('close', () => {
      legacyKey = null;
      form.hidden = true;
      field('edit').after(form);
    });

    function updateGrade() {
      const graded = !!field('grader').value;
      field('grade').parentElement.hidden = !graded;
      field('condition').parentElement.hidden = graded;
      field('value').placeholder = graded ? 'Unpriced' : 'Market price';
    }

    function loadLot() {
      const it = editorLots().find(item => String(item.id) === lot.value);
      if (!it) return finish('Holding unavailable.');
      original = JSON.stringify(it);
      const card = S.byKey[it.key], printing = holdingPrinting(it) || '';
      catalogOptions(field('binder'), liveCols().map(col => [col.id, col.name]));
      catalogOptions(field('finish'), [...new Set([printing,card?.printing,card?.alt_printing?.printing])]
        .filter(value => value != null).map(value => [value, value || 'Unspecified']));
      catalogOptions(field('grader'), [['','Raw'], ...options([...D.GRADERS, it.grader].filter(Boolean))]);
      catalogOptions(field('grade'), options([10,9.5,9,8.5,8,7,6,5,4,3,2,1,it.grade].filter(Boolean).map(String)));
      catalogOptions(field('condition'), options([...D.CONDITIONS.map(c => c.code), it.cond].filter(Boolean)));
      const values = {binder:it.colId, finish:printing, qty:C.qtyOf(it), src:it.src || 'pull',
        grader:it.grader || '', grade:it.grade || 10, condition:it.cond || 'NM',
        paid:C.amount(it.paid) ?? '', value:C.amount(it.value) ?? ''};
      for (const [key,value] of Object.entries(values)) field(key).value = value;
      updateGrade();
    }

    function finish(message = '') {
      if (legacyKey != null) {
        legacyDialog.close();
        $('#bulk-status').textContent = message;
        return;
      }
      form.hidden = true;
      $('#catalog-add').hidden = $('#catalog-ownership').hidden = false;
      renderCatalogOwnership(message);
      if (!field('edit').hidden) field('edit').focus({preventScroll:true});
    }

    function save(remove) {
      const disk = collectionState().rows;
      const binder = liveCols().find(col => sameBinder(col.id, field('binder').value));
      const it = editableHolding(editorLots(), lot.value, original, disk, binder);
      if (!it) {
        finish('Holding or binder changed. Reopen the editor to try again.');
        return;
      }
      if (remove) {
        const source = liveCols().find(col => sameBinder(col.id, it.colId));
        if (!confirm('Remove ' + C.qtyOf(it) + (C.qtyOf(it) === 1 ? ' copy' : ' copies') + ' from ' + source.name + '?')) return;
        it.deleted = 1;
      } else {
        Object.assign(it, {colId:binder.id, qty:field('qty').valueAsNumber,
          printing:field('finish').value || null, src:field('src').value,
          grader:field('grader').value, grade:field('grader').value ? field('grade').value : '',
          cond:field('condition').value, paid:C.amount(field('paid').value), value:C.amount(field('value').value)});
      }
      it.updatedAt = Date.now();
      if (!persistCollection()) return finish('Changes could not be saved.');
      if (legacyKey != null) {
        renderCollection();
        finish(remove ? 'Holding removed.' : 'Saved in ' + binder.name + ' · ×' + it.qty);
        return;
      }
      preferredHolding = remove ? null : lot.value;
      clearCatalogFeedback();
      if (!remove) {
        $('#catalog-binder').value = binder.id;
        catalogPrinting = holdingPrinting(it);
        catalogSaleCondition = it.cond;
      }
      if (['collection','set','catalog','signals'].includes(S.tab)) renderActive();
      renderCatalogCard();
      finish(remove ? 'Holding removed.' : 'Saved in ' + binder.name + ' · ×' + it.qty);
    }

    function openEditor(preferred) {
      const rows = editorLots();
      const selected = rows.find(it => String(it.id) === preferred) ||
        rows.find(it => sameBinder(it.colId, $('#catalog-binder').value) && holdingPrinting(it) === catalogPrinting) ||
        rows.find(it => holdingPrinting(it) === catalogPrinting) || rows[0];
      if (!selected) return finish('Holding unavailable.');
      catalogOptions(lot, rows.map((it,i) => [it.id, [
        (i+1) + '. ' + liveCols().find(col => sameBinder(col.id,it.colId)).name,
        holdingPrinting(it), C.isGraded(it) ? it.grader + ' ' + it.grade : it.cond, '×' + C.qtyOf(it),
        it.src === 'pull' ? 'Pulled' : it.src === 'buy' ? 'Bought' : '',
        C.amount(it.paid) == null ? '' : E.money(it.paid,2) + ' paid'
      ].filter(Boolean).join(' · ')]));
      lot.value = selected.id;
      if (legacyKey == null) field('edit').hidden = $('#catalog-add').hidden = $('#catalog-ownership').hidden = true;
      form.hidden = false;
      loadLot();
      form.scrollIntoView({block:'nearest'});
    }
    field('edit').addEventListener('click', () => openEditor(preferredHolding));
    openUnlinkedHolding = id => {
      const item = itemsIn(S.curCol).find(it => String(it.id) === id);
      if (!item) return;
      legacyKey = item.key;
      $('#unlinked-title').textContent = C.legacyIdentity(item.key)?.name || 'Edit unlinked holding';
      legacyDialog.append(form);
      legacyDialog.showModal();
      openEditor(id);
      lot.focus();
    };
    lot.addEventListener('change', loadLot);
    field('grader').addEventListener('change', updateGrade);
    field('cancel').addEventListener('click', () => finish());
    field('remove').addEventListener('click', () => save(true));
    form.addEventListener('submit', event => { event.preventDefault(); save(false); });
  }

  function wireArtworkViewer() {
    const dialog = $('#artwork-dialog');
    const viewport = $('#artwork-viewport');
    const image = $('#artwork-image');
    const status = $('#artwork-status');
    const zoomOut = $('#artwork-zoom-out');
    const zoomIn = $('#artwork-zoom-in');
    const fit = $('#artwork-fit');
    let zoom = 1;
    let ready = false;
    let returnFocus;

    function sizeImage() {
      zoomOut.disabled = !ready || zoom <= 1;
      zoomIn.disabled = !ready || zoom >= 3;
      fit.disabled = !ready;
      $('#artwork-zoom-level').textContent = zoom === 1 ? 'Fit' : `${zoom}×`;
      if (!ready) return;
      const ratio = image.naturalWidth / image.naturalHeight;
      const width = Math.min(Math.max(1, viewport.clientWidth - 32), Math.max(1, viewport.clientHeight - 32) * ratio);
      image.style.width = `${width * zoom}px`;
    }

    function changeZoom(next) {
      const old = zoom;
      const centerX = (viewport.scrollLeft + viewport.clientWidth / 2) / Math.max(1, viewport.scrollWidth);
      const centerY = (viewport.scrollTop + viewport.clientHeight / 2) / Math.max(1, viewport.scrollHeight);
      zoom = Math.max(1, Math.min(3, next));
      sizeImage();
      if (zoom === 1) viewport.scrollTo(0, 0);
      else if (zoom !== old) viewport.scrollTo(centerX * viewport.scrollWidth - viewport.clientWidth / 2,
        centerY * viewport.scrollHeight - viewport.clientHeight / 2);
    }

    on('#catalog-preview', 'click', event => {
      const trigger = event.target.closest('[data-enlarge-artwork]');
      const card = S.byKey[catalogCardKey];
      if (!trigger || !card?.card_image) return;
      returnFocus = trigger;
      ready = false;
      zoom = 1;
      image.hidden = true;
      image.removeAttribute('src');
      image.style.width = '';
      status.hidden = false;
      status.textContent = 'Loading artwork…';
      $('#artwork-title').textContent = C.cardTitle(card.card_name, card.card_set_id);
      const number = NAV.printedNumber(card) || (card.rarity === 'DON' ? 'DON!!' : 'No printed number');
      $('#artwork-number').textContent = [number, card.set_name || setName(card.set_id)].join(' · ');
      image.alt = `${C.cardTitle(card.card_name, card.card_set_id)} · ${number}`;
      sizeImage();
      dialog.showModal();
      viewport.scrollTo(0, 0);
      image.src = card.card_image;
    });
    image.addEventListener('load', () => {
      if (!dialog.open || !image.naturalWidth) return;
      ready = true;
      image.hidden = false;
      status.hidden = true;
      sizeImage();
    });
    image.addEventListener('error', () => {
      if (!dialog.open || !image.hasAttribute('src')) return;
      ready = false;
      image.hidden = true;
      status.hidden = false;
      status.textContent = 'Artwork could not load. Close this view and try again when connected.';
      sizeImage();
    });
    zoomOut.addEventListener('click', () => changeZoom(zoom - .5));
    zoomIn.addEventListener('click', () => changeZoom(zoom + .5));
    fit.addEventListener('click', () => changeZoom(1));
    on('#artwork-close', 'click', () => dialog.close());
    // Only a gesture that starts and ends on the backdrop dismisses the view.
    let backdropPress = false;
    dialog.addEventListener('pointerdown', event => { backdropPress = event.target === dialog; });
    dialog.addEventListener('click', event => {
      if (backdropPress && event.target === dialog) dialog.close();
      backdropPress = false;
    });
    dialog.addEventListener('close', () => {
      ready = false;
      zoom = 1;
      image.removeAttribute('src');
      image.hidden = true;
      viewport.scrollTo(0, 0);
      if ($('#catalog-dialog').open) {
        const trigger = returnFocus?.isConnected ? returnFocus : $('#catalog-preview [data-enlarge-artwork]');
        trigger?.focus({ preventScroll: true });
      }
      returnFocus = null;
    });
    $('#catalog-dialog').addEventListener('close', () => { if (dialog.open) dialog.close(); });
    window.addEventListener('resize', () => { if (dialog.open) sizeImage(); });
  }

  function wireCardScan() {
    const dialog = $('#scan-dialog'), video = $('#scan-video');
    const viewfinder = $('#scan-viewfinder'), entry = $('#scan-entry');
    const options = $('#scan-options'), controls = $('#scan-controls');
    const capture = $('#scan-capture'), camera = $('#scan-camera'), file = $('#scan-file');
    const number = $('#scan-number'), star = $('#scan-star');
    const status = $('#scan-status'), results = $('#scan-results'), more = $('#scan-more');
    const quality = $('#scan-quality'), automatic = $('#scan-auto'), shot = $('#scan-shot');
    let matchLimit = 24, recognized = null, stream, cameraRequest, previewTimer, job;
    let cameraSession = 0, analysisTask, lastVideoTime, lastFrameAt = 0, previewStartedAt = 0;
    let lastAnalysisAt = -Infinity, readySince = null, goodFrames = 0, bestFrame, bestQuality = 0;
    let retryAfter = 0, visionFailures = 0;

    function showQuality(message, state = 'searching') {
      if (quality.textContent !== message) quality.textContent = message;
      quality.dataset.state = state;
    }
    function discardBest() {
      if (bestFrame) bestFrame.width = bestFrame.height = 0;
      bestFrame = null; bestQuality = 0; readySince = null; goodFrames = 0;
    }
    function cameraMode(active) {
      dialog.classList.toggle('camera-active', active);
      entry.hidden = options.hidden = active;
      viewfinder.hidden = controls.hidden = quality.hidden = !active;
      capture.disabled = true;
    }
    function stopCamera() {
      cameraSession++;
      clearTimeout(previewTimer); previewTimer = null;
      analysisTask?.controller.abort(); analysisTask = null;
      discardBest(); lastVideoTime = undefined;
      cameraRequest = null;
      stream?.getTracks().forEach(track => track.stop()); stream = null; video.srcObject = null;
      camera.disabled = false;
      shot.hidden = true; shot.width = shot.height = 0;
      cameraMode(false);
    }
    function frameAvailable() {
      return video.videoWidth > 0 && video.videoHeight > 0 && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    }
    function fullFrame() {
      return OQ_SCAN.picture(video, { width: video.videoWidth, height: video.videoHeight }, [0, 0, 1, 1],
        Math.min(1, 2400 / Math.max(video.videoWidth, video.videoHeight)));
    }
    function prepareVision(onProgress = () => {}, signal) {
      return OQ_VISION.preload({ onProgress, signal });
    }

    function showMatches(evidence) {
      const keys = new Set((evidence.visual ? [] : evidence.numbers).map(OQ_SCAN.normalize));
      const ids = new Set((evidence.candidates || []).map(candidate => String(candidate.id)));
      const ranking = new Map((evidence.candidates || []).map((candidate, i) => [String(candidate.id), i]));
      let matches = S.cards.filter(card => keys.size ? keys.has(OQ_SCAN.normalize(card.card_set_id)) : ids.has(String(card.id)))
        .map(card => ({ card, badge: E.rarityBadge(card) }));
      if (star.checked) matches = matches.filter(match => match.badge.star);
      matches.sort((a, b) => (ranking.get(String(a.card.id)) ?? 0) - (ranking.get(String(b.card.id)) ?? 0));
      results.innerHTML = matches.slice(0, matchLimit).map(({ card, badge }) => `
        <button class="catalog-tile" type="button" data-key="${esc(E.cardKey(card))}">
          ${cardArt(card, 'catalog-art')}
          <span class="catalog-tile-body"><strong>${esc(C.cardTitle(card.card_name, card.card_set_id))}</strong>
            <span class="small muted">${esc(card.card_set_id)} · ${esc(badge.label)}</span>
            <span class="catalog-tile-meta">${esc(card.set_name)}</span></span>
        </button>`).join('');
      const basis = evidence.visual ? 'Artwork' : keys.size ? (evidence.recoveredNumbers?.length ? 'Estimated number' : 'Card number') : 'Name only';
      const starNote = star.checked ? ' · Starred only' : '';
      const unknown = !keys.size && evidence.readNumbers?.length
        ? ` Read ${evidence.readNumbers.join(', ')}, which is not in the loaded catalog.` : '';
      more.hidden = matches.length <= matchLimit;
      status.textContent = matches.length
        ? `${matches.length > matchLimit ? 'Showing ' + matchLimit + ' of ' + matches.length : matches.length} possible ${matches.length === 1 ? 'printing' : 'printings'} · ${basis}${starNote}. Check artwork and number.${unknown}`
        : star.checked ? 'No starred printing is marked for these matches. Clear Star present to review all possible printings.'
          : evidence.readNumbers?.length
          ? `Read ${evidence.readNumbers.join(', ')}, but no matching card is in the loaded catalog. Check the number or refresh card data.`
          : 'No card identified yet. Try a closer, steadier view or enter the card number below.';
    }
    function acceptEvidence(evidence) {
      recognized = evidence;
      matchLimit = 24;
      number.value = evidence.numbers[0] || evidence.readNumbers?.[0] || '';
      star.checked = evidence.starred === true;
      showMatches(evidence);
    }

    function validTask(task, session) {
      return job === task && !task.signal.aborted && dialog.open && !document.hidden &&
        (session == null || session === cameraSession && !!stream);
    }
    async function scan(makeFrame, { auto = false, session = null } = {}) {
      job?.abort();
      const task = job = new AbortController();
      let frame;
      recognized = null; results.replaceChildren(); more.hidden = true; number.value = ''; star.checked = false;
      const progress = message => {
        if (!validTask(task, session)) return;
        if (auto) showQuality(message, 'matching'); else status.textContent = message;
      };
      try {
        frame = await makeFrame();
        if (!validTask(task, session)) return;
        if (auto) {
          shot.width = frame.width; shot.height = frame.height;
          shot.getContext('2d').drawImage(frame, 0, 0); shot.hidden = false;
        }
        progress('Photo captured. You can lower the card while it matches…');
        let evidence;
        try {
          await prepareVision(stage => progress(stage === 'runtime' ? 'Photo captured. You can lower the card while the matcher prepares…'
            : stage === 'index' ? 'Photo captured. You can lower the card while matching data loads…' : 'Photo captured. Matching the artwork…'), task.signal);
          if (!validTask(task, session)) return;
          evidence = await OQ_VISION.match(frame, { signal: task.signal });
          const loadedIds = new Set(S.cards.map(card => String(card.id)));
          evidence = { ...evidence, visual: true, numbers: [], readNumbers: [], starred: null,
            candidates: evidence.confident ? (evidence.candidates || []).filter(candidate => loadedIds.has(String(candidate.id))) : [] };
          evidence.totalCandidates = evidence.candidates.length;
        } catch (error) {
          if (task.signal.aborted) return;
          if (auto) {
            visionFailures++; retryAfter = performance.now() + Math.min(15000, 2000 * 2 ** Math.min(visionFailures, 3));
            progress('Artwork matching could not load. Reading the captured card text…');
          }
        }
        if (!validTask(task, session)) return;
        if (!evidence?.candidates.length) {
          progress('No artwork match yet. Reading the card text…');
          const textJob = new AbortController(), abortText = () => textJob.abort();
          task.signal.addEventListener('abort', abortText, { once: true });
          const deadline = setTimeout(abortText, auto ? 8000 : 12000);
          const reader = OQ_SCAN.createRecognizer(textJob.signal, () => {}, { cards: S.cards, isStarred: card => E.rarityBadge(card).star });
          try {
            const textEvidence = await reader.recognize(frame, { probe: true, enhanced: true, confirm: true });
            if (!auto || textEvidence.numbers.length || textEvidence.strongName) evidence = textEvidence;
          } catch (error) { if (task.signal.aborted) return; }
          finally { clearTimeout(deadline); task.signal.removeEventListener('abort', abortText); reader.close(); }
        }
        if (!validTask(task, session)) return;
        if (evidence?.candidates.length) {
          if (stream) stopCamera();
          acceptEvidence(evidence); status.focus({ preventScroll: true });
        } else if (auto) {
          retryAfter = performance.now() + 2500;
          showQuality('Photo captured, but no reliable match yet. Try another angle; Auto capture is still on.', 'searching');
        } else acceptEvidence(evidence || { numbers: [], readNumbers: [], candidates: [] });
      } catch (_) {
        if (validTask(task, session)) {
          if (auto) {
            retryAfter = performance.now() + 2500;
            showQuality('Could not match that photo. Auto capture is still on; try another angle.', 'searching');
          } else status.textContent = 'Could not scan this photo. Try again or enter the card number below.';
        }
      } finally {
        if (frame) frame.width = frame.height = 0;
        if (job === task) {
          job = null;
          if (stream) { shot.hidden = true; shot.width = shot.height = 0; discardBest(); }
        }
      }
    }
    async function analyze(session) {
      const task = analysisTask = { controller: new AbortController() };
      let sample, candidateFrame;
      try {
        candidateFrame = fullFrame();
        sample = OQ_SCAN.picture(candidateFrame, candidateFrame, [0, 0, 1, 1],
          Math.min(1, 720 / Math.max(candidateFrame.width, candidateFrame.height)));
        const result = await OQ_VISION.analyze(sample, { signal: task.controller.signal });
        if (analysisTask !== task || session !== cameraSession || !automatic.checked || job || document.hidden || !dialog.open) return;
        visionFailures = 0;
        if (!result.ready) { discardBest(); showQuality(result.message || 'Show one whole card anywhere in view.'); return; }
        goodFrames++;
        if (readySince == null) readySince = performance.now();
        if (!bestFrame || result.quality > bestQuality) {
          if (bestFrame) bestFrame.width = bestFrame.height = 0;
          bestFrame = candidateFrame; candidateFrame = null; bestQuality = result.quality;
        }
        showQuality('Card visible. Taking a photo…', 'confirming');
        if (goodFrames >= 2 && performance.now() - readySince >= 400) {
          const captured = bestFrame; bestFrame = null;
          discardBest(); scan(() => captured, { auto: true, session });
        }
      } catch (_) {
        if (analysisTask === task && !task.controller.signal.aborted && session === cameraSession) {
          visionFailures++; retryAfter = performance.now() + Math.min(15000, 2000 * 2 ** Math.min(visionFailures, 3));
          showQuality('Automatic detection could not load. Retrying automatically; Scan card is available.', 'manual');
        }
      } finally {
        if (sample) sample.width = sample.height = 0;
        if (candidateFrame) candidateFrame.width = candidateFrame.height = 0;
        if (analysisTask === task) analysisTask = null;
      }
    }
    function preview(session) {
      if (session !== cameraSession || !stream || !dialog.open || document.hidden) return;
      const now = performance.now(); capture.disabled = !frameAvailable() || !!job;
      if (!job) {
        if (!frameAvailable()) showQuality(now - previewStartedAt < 3000 ? 'Starting camera preview…'
          : 'No camera frames yet. Reopen the camera or choose a photo.', 'warming');
        else if (lastVideoTime === video.currentTime) {
          if (now - lastFrameAt > 1500) { discardBest(); showQuality('Camera preview paused. Reopen the camera or choose a photo.', 'warming'); }
        } else {
          lastVideoTime = video.currentTime; lastFrameAt = now;
          if (!automatic.checked) showQuality('Auto capture off · Tap Scan card when ready', 'manual');
          else if (!analysisTask && now >= retryAfter && now - lastAnalysisAt >= 240) {
            lastAnalysisAt = now; analyze(session);
          }
        }
      }
      previewTimer = setTimeout(() => preview(session), 160);
    }
    const openScanner = preserve => {
      if (dialog.open) return;
      if (!preserve) {
        job?.abort(); stopCamera();
        recognized = null; matchLimit = 24; more.hidden = true;
        number.value = status.textContent = ''; star.checked = false; results.replaceChildren();
      }
      $('.scan-content', dialog).scrollTop = 0; dialog.showModal();
      if (preserve && recognized) return;
      const opening = cameraSession;
      const updatePreparation = message => {
        if (dialog.open && cameraSession === opening && !stream && !job) status.textContent = message;
      };
      prepareVision(stage => updatePreparation(stage === 'index' ? 'Preparing artwork matching for this device. This is cached after the first download…'
        : 'Preparing the image matcher…')).then(() => updatePreparation('Image matcher ready. Use the camera or choose a photo.'))
        .catch(() => updatePreparation('Image matching could not load. Try a photo or enter the card number.'));
    };
    on('#scan-open', 'click', () => openScanner(false));
    on('#nav-scan', 'click', () => openScanner(true));
    function closeScanner() { job?.abort(); stopCamera(); file.value = ''; dialog.close(); }
    on('#scan-close', 'click', closeScanner);
    dialog.addEventListener('cancel', event => { event.preventDefault(); closeScanner(); });
    camera.addEventListener('click', async () => {
      job?.abort(); stopCamera(); visionFailures = 0; retryAfter = 0; lastAnalysisAt = -Infinity;
      const request = cameraRequest = {}; camera.disabled = true; status.textContent = 'Waiting for camera access…';
      try {
        const next = await navigator.mediaDevices.getUserMedia({ video: {
          facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
        if (!dialog.open || document.hidden || cameraRequest !== request) { next.getTracks().forEach(track => track.stop()); return; }
        stream = next; video.srcObject = stream;
        next.getVideoTracks()[0]?.addEventListener('ended', () => {
          if (stream !== next) return;
          job?.abort(); stopCamera(); status.textContent = 'Camera disconnected. Reopen it or choose a photo.'; status.focus();
        }, { once: true });
        cameraMode(true); previewStartedAt = lastFrameAt = performance.now();
        showQuality('Preparing automatic card detection…', 'warming'); $('#scan-cancel-camera').focus({ preventScroll: true });
        try {
          Promise.resolve(video.play()).catch(() => {
            if (stream !== next || !dialog.open || cameraRequest !== request) return;
            job?.abort(); stopCamera(); status.textContent = 'Camera preview could not start. Tap Use camera to retry or choose a photo.';
          });
        } catch (_) { stopCamera(); status.textContent = 'Camera preview could not start. Tap Use camera to retry or choose a photo.'; return; }
        preview(cameraSession);
      } catch (_) {
        if (dialog.open && cameraRequest === request) { camera.disabled = false; status.textContent = 'Camera unavailable. Choose a photo or enter a card number.'; }
      }
    });
    on('#scan-cancel-camera', 'click', () => { job?.abort(); stopCamera(); status.textContent = ''; camera.focus(); });
    capture.addEventListener('click', () => {
      if (job || !stream || !dialog.open || document.hidden || !frameAvailable()) return;
      let frame;
      try { frame = fullFrame(); } catch (_) { showQuality('Could not capture this frame. Try again.'); return; }
      stopCamera(); scan(() => frame); status.focus({ preventScroll: true });
    });
    automatic.addEventListener('change', () => {
      discardBest(); analysisTask?.controller.abort(); analysisTask = null;
      if (job && stream) { job.abort(); job = null; shot.hidden = true; shot.width = shot.height = 0; }
      retryAfter = 0;
      if (!automatic.checked) showQuality('Auto capture off · Tap Scan card when ready', 'manual');
    });
    function suspendScanner() {
      const active = job || stream || cameraRequest;
      job?.abort(); stopCamera();
      if (active) status.textContent = 'Camera paused. Tap Use camera to resume.';
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) suspendScanner(); });
    window.addEventListener('pagehide', suspendScanner);
    dialog.addEventListener('close', () => { job?.abort(); stopCamera(); });
    file.addEventListener('change', () => {
      const photo = file.files[0]; file.value = ''; if (!photo) return;
      stopCamera(); scan(async () => {
        const bitmap = await createImageBitmap(photo);
        try { return OQ_SCAN.picture(bitmap, bitmap, [0, 0, 1, 1], Math.min(1, 2800 / Math.max(bitmap.width, bitmap.height))); }
        finally { bitmap.close(); }
      });
    });
    on('#scan-lookup', 'submit', event => {
      event.preventDefault(); job?.abort(); stopCamera(); matchLimit = 24;
      recognized = { numbers: [number.value], readNumbers: [number.value], candidates: [], starred: star.checked };
      showMatches(recognized);
    });
    star.addEventListener('change', () => { if (recognized) showMatches(recognized); });
    more.addEventListener('click', () => { if (recognized) { matchLimit += 24; showMatches(recognized); } });
    // Keep the results mounted beneath the native details dialog. Some Android
    // browsers dismiss the dialog directly, others navigate browser history.
    const details = $('#catalog-dialog'), next = $('#scan-add-next');
    const content = $('.scan-content', dialog);
    let selected, resultScroll, returning = false, noticeTimer;
    function scanActions(active) {
      const anchor = active ? $('#catalog-card') : $('.catalog-market-summary');
      anchor?.after($('#catalog-add'), $('#catalog-ownership'));
      if (next) next.hidden = !active;
      if ($('#scan-back')) $('#scan-back').hidden = !active;
      if ($('#catalog-heading')) $('#catalog-heading').hidden = active;
    }
    results.addEventListener('click', event => {
      const match = event.target.closest('[data-key]');
      if (!match || returning || !S.byKey[match.dataset.key]) return;
      job?.abort(); stopCamera();
      selected = match;
      resultScroll = content.scrollTop;
      scanActions(true);
      openCatalogCard(match.dataset.key);
      if (window.history?.state?.oqRoute) {
        window.history.pushState({ ...window.history.state, oqScanDetail: true }, '', location.href);
      }
    });
    on('#scan-back', 'click', () => details.close());
    function handleScanBack(event) {
      if (!returning && !(selected && details.open)) return;
      event.stopImmediatePropagation();
      const overlay = [$('#artwork-dialog'), $('#transaction-dialog')].find(el => el?.open);
      if (!returning && overlay) {
        overlay.close();
        window.history.pushState({ ...window.history.state, oqScanDetail: true }, '', location.href);
        return;
      }
      returning = false;
      if (details.open) details.close();
    }
    window.addEventListener('popstate', handleScanBack, true);
    details.addEventListener('close', () => {
      if (!selected) return;
      scanActions(false);
      if (dialog.open && selected.isConnected) {
        selected.focus({ preventScroll: true });
        content.scrollTop = resultScroll;
      }
      selected = null;
      if (window.history?.state?.oqScanDetail) {
        returning = true;
        window.history.back();
      }
    });
    return function scanNext(qty) {
      if (!selected || !details.open || !dialog.open) return;
      details.close();
      recognized = null; matchLimit = 24; more.hidden = true;
      number.value = ''; star.checked = false; results.replaceChildren();
      content.scrollTop = 0;
      const title = $('#scan-title');
      clearTimeout(noticeTimer);
      title.textContent = `✓ Added ${qty} · Scan next`;
      noticeTimer = setTimeout(() => { title.textContent = 'Scan Card'; }, 3000);
      camera.click();
    };
  }


  function wireCatalog() {
    wireArtworkViewer();
    const scanNext = wireCardScan();
    wireCatalogComps();
    wireWatchlist();
    on('#catalog-chart-jump', 'click', () => {
      showCardSection('market');
      const history = $('#catalog-history');
      history.focus({ preventScroll: true });
      history.scrollIntoView({ block: 'start' });
    });
    on('#card-sections', 'click', event => {
      const button = event.target.closest('[data-card-section]');
      if (button) showCardSection(button.dataset.cardSection);
    });

    const reset = () => {
      catalogLimit = CATALOG_PAGE;
      renderCatalogResults();saveRouteEntry();
    };
    on('#catalog-query', 'input', reset);
    on('#catalog-text','change',reset);
    function wireFilters(prefix, refresh) {
      const choices='#'+prefix+'-choices';
      on('#'+prefix+'-sort','change',refresh);
      on(choices,'click',event=>{
        const button=event.target.closest('[data-filter]');
        if (!button) return;
        const state=prefix==='set' ? S.setBrowse : S.searchBrowse;
        const key=button.dataset.filter;
        const values=new Set(NAV.selected(state[key]));
        if (!values.delete(button.value)) values.add(button.value);
        button.setAttribute('aria-pressed',String(values.has(button.value)));
        state[key]=[...values];
        refresh();
      });
      on('#'+prefix+'-clear','click',()=>{
        const state=prefix==='set' ? S.setBrowse : S.searchBrowse;
        for (const key of ['rarity','variant','type','color','attribute']) state[key]=[];
        for (const button of $$(choices+' [aria-pressed="true"]')) button.setAttribute('aria-pressed','false');
        refresh();
      });
    }
    wireFilters('catalog',reset);
    on('#catalog-more', 'click', () => {
      catalogLimit += CATALOG_PAGE;
      renderCatalogResults(true);saveRouteEntry();
    });
    on('#catalog-grid', 'click', event => {
      const tile = event.target.closest('button[data-key]');
      if (!tile) return;
      openCatalogCard(tile.dataset.key);
    });
    const resetSet=()=>{ S.setBrowse.limit=CATALOG_PAGE;renderSetResults();saveRouteEntry(); };
    on('#set-query','input',resetSet);
    wireFilters('set',resetSet);
    on('#set-tabs','click',event=>{
      const button=event.target.closest('[data-kind]');
      if(!button || !['cards','sealed'].includes(button.dataset.kind))return;
      readBrowseControls('set',S.setBrowse);S.setBrowse.kind=button.dataset.kind;S.setBrowse.limit=CATALOG_PAGE;renderSet();saveRouteEntry();
    });
    on('#set-more','click',()=>{S.setBrowse.limit+=CATALOG_PAGE;renderSetResults(true);saveRouteEntry();});
    on('#set-grid','click',event=>{
      const card=event.target.closest('button[data-key]');
      if(card) {openCatalogCard(card.dataset.key);return;}
      const sealed=event.target.closest('[data-sealed-browse]');
      const product=sealed && S.products.find(p=>String(p.id)===sealed.dataset.sealedBrowse && NAV.matchesGroup(p,S.setBrowse.key));
      if(!product)return;
      $('#sealed-history-title').textContent=product.name;
      $('#sealed-history-dialog').showModal();
      const chart=$('#sealed-history-chart');
      if(product.printing==null)chart.textContent='Refresh card data to identify this product for the chart.';
      else showPriceHistory(chart,product.id,[product.printing]);
    });
    on('#catalog-close', 'click', () => $('#catalog-dialog').close());
    on('#catalog-dialog', 'close', () => { catalogHistoryRequest++; catalogHistoryKey = null; catalogSaleRequest++; });
    on('#sealed-history-close', 'click', () => $('#sealed-history-dialog').close());
    on('#catalog-binder', 'change', () => { clearCatalogFeedback(); renderCatalogOwnership(); });
    on('#catalog-quantity', 'input', () => { clearCatalogFeedback(); renderCatalogOwnership(); });
    on('#catalog-finish', 'change', event => {
      clearCatalogFeedback();
      catalogPrinting = event.currentTarget.value;
      renderCatalogCard();
    });
    on('#catalog-add', 'submit', event => {
      event.preventDefault();
      const resume = event.submitter?.id === 'scan-add-next' && !event.submitter.hidden;
      // A normal add may already have saved this exact quantity and finish.
      if (resume && catalogFeedbackKey === catalogFeedbackIdentity() && $('#catalog-add-status')?.dataset.state === 'success') {
        scanNext($('#catalog-quantity').valueAsNumber);
        return;
      }
      if ($('#catalog-add button[type="submit"]').dataset.saved === 'true') return;
      const binder = liveCols().find(col => sameBinder(col.id, $('#catalog-binder').value));
      const qty = $('#catalog-quantity').valueAsNumber;
      const card = S.byKey[catalogCardKey];
      const printing = catalogPrinting ?? card?.printing;
      if (!binder || !card || printing == null || (printing !== card.printing && printing !== card.alt_printing?.printing) ||
          !Number.isInteger(qty) || qty < 1 || qty > 9999) return;
      if (!addHolding(binder, catalogCardKey, printing, qty, 'buy')) return;
      if (!persistCollection()) {
        renderCatalogOwnership();
        showCatalogFeedback('Could not save. Free up browser storage and try again.', false);
        return;
      }
      S.curCol = binder.id;
      if (['collection','set','library','catalog'].includes(S.tab)) renderActive();
      renderCatalogOwnership();
      showCatalogFeedback(`Added ${qty} ${qty === 1 ? 'copy' : 'copies'} to ${binder.name}. Saved on this device.`, true);
      if (resume) scanNext(qty);
      if (S.tab === 'signals' && $('#sig-scope').value === 'owned') renderScannerResults();
    });
  }

  /* =============================================================== SHELL == */

  function routeSnapshot() {
    return {oqRoute:S.tab,oqReturn:S.catalogReturn,oqSet:{...S.setBrowse},oqSearch:{...S.searchBrowse},
      oqCategory:S.libraryCategory,oqScroll:window.scrollY || 0};
  }

  // Charts also appear inside other dialogs. Back must only dismiss the top sheet.
  function wireInsights() {
    let current = null;
    document.addEventListener('click', event => {
      const trigger = event.target.closest('.insight-link');
      if (trigger && !current) {
        const sheet = trigger.nextElementSibling;
        current = sheet;
        sheet.showModal();
        $('.insight-content', sheet).scrollTop = 0;
        window.history.pushState({ ...window.history.state, oqInsight: true }, '', location.href);
        sheet.addEventListener('close', () => {
          if (current === sheet && !sheet.open) window.history.back();
        }, { once: true });
        return;
      }
      if (!current) return;
      if (event.target.closest('.insight-done')) current.close();
      const option = event.target.closest('[data-insight]');
      if (!option) return;
      for (const button of $$('[data-insight]', current)) button.setAttribute('aria-pressed', String(button === option));
      for (const item of $$('[data-insight-page]', current)) item.hidden = item.dataset.insightPage !== option.dataset.insight;
      $('.insight-content', current).scrollTop = 0;
    });
    window.addEventListener('popstate', event => {
      if (!current) return;
      event.stopImmediatePropagation();
      current.close();
      current = null;
    }, true);
  }

  function wireSlidePanels() {
    let current = null;
    function closePanel() {
      const panel = current;
      current = null;
      panel.close();
    }
    function pushPanel(panel) {
      window.history.pushState({ ...routeSnapshot(), oqPanel: panel.id }, '', location.href);
    }
    function showPanel(panel) {
      current = panel;
      panel.showModal();
      $('.panel-b', panel).scrollTop = 0;
      panel.dispatchEvent(new Event('panelopen'));
    }
    for (const trigger of $$('[data-panel]')) {
      const panel = document.getElementById(trigger.dataset.panel);
      trigger.addEventListener('click', () => {
        if (current || !panel) return;
        saveRouteEntry();
        pushPanel(panel);
        showPanel(panel);
      });
    }
    for (const panel of $$('.slide-panel')) {
      for (const button of $$('[data-panel-close]', panel)) {
        button.addEventListener('click', () => panel.close());
      }
      panel.addEventListener('close', () => {
        if (current === panel && !panel.open) {
          // Escape, Android native dialog dismissal or the panel Back button.
          if (window.history.state?.oqPanel) window.history.back();
          else current = null;
        }
      });
    }
    window.addEventListener('popstate', event => {
      if (!current) {
        // Forward reopens a panel over the live page, retaining its filters.
        if (!event.state?.oqPanel || event.state.oqRoute !== S.tab) return;
        const panel = document.getElementById(event.state.oqPanel);
        if (!panel?.matches('.slide-panel') || panel.closest('.view')?.dataset.view !== S.tab) return;
        event.stopImmediatePropagation();
        showPanel(panel);
        return;
      }
      event.stopImmediatePropagation();
      // Back may arrive through browser history before native dialog dismissal.
      const nested = [$('#artwork-dialog'), $('#transaction-dialog'), $('#catalog-dialog')].find(el => el?.open);
      if (nested) {
        nested.close();
        pushPanel(current);
        return;
      }
      closePanel();
      saveRouteEntry(); // Keep filters changed inside the panel.
    }, true);
  }

  function saveRouteEntry() {
    if (['catalog','set'].includes(S.tab)) readBrowseControls(S.tab==='set' ? 'set':'catalog',S.tab==='set' ? S.setBrowse:S.searchBrowse);
    S.routeScroll[S.tab]=window.scrollY || 0;
    if (window.history?.state?.oqPanel || window.history?.state?.oqInsight) return;
    if (window.history?.state?.oqRoute && !(window.history.state.oqScanDetail && $('#scan-dialog').open)) window.history.replaceState(routeSnapshot(),'',location.href);
  }

  function switchTab(tab, remember = true) {
    if (bulkBinder != null && tab !== 'collection') endBulk();
    tab = Object.hasOwn(NAV.routes, tab) ? tab : 'library';
    const leavingPanel = window.history?.state?.oqPanel;
    if (leavingPanel) $('.slide-panel[open]')?.close();
    if (remember) saveRouteEntry();
    const previous=S.tab;
    S.tab = tab;
    const primary = NAV.primaryRoute(tab);
    $$('#tabs button').forEach(button => {
      if (button.dataset.tab === primary) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    });
    $$('.view').forEach(v => v.classList.toggle('hidden', v.dataset.view !== tab));
    document.body.dataset.page = tab;
    $('#shell-title').textContent = NAV.routes[tab];
    const back = $('#shell-back');
    back.hidden = !['catalog','set','more','watchlist','rip','sets','settings'].includes(tab);
    const destination = tab === 'catalog' ? S.catalogReturn || 'library' : tab === 'set' || tab === 'more' ? 'library' : 'more';
    back.setAttribute('aria-label', 'Back to ' + NAV.routes[destination]);
    const history=window.history;
    if (history && (!history.state?.oqRoute || remember && (previous!==tab || tab==='set'))) {
      const method=history.state?.oqRoute && !leavingPanel ? 'pushState':'replaceState';
      history[method]({...routeSnapshot(),oqScroll:S.routeScroll[tab] || 0},'',location.href);
    }
    renderActive();wireCollapsibles();
    window.scrollTo({top:S.routeScroll[tab] || 0,behavior:'instant'});
  }

  /**
   * Renders are wrapped because a single bad card record should not blank the
   * whole tab with nothing but a console error the user will never open.
   * Failing visibly beats failing silently.
   */
  function renderActive() {
    const fns = {
      library: renderLibrary,
      catalog: renderCatalog, set: renderSet,
      watchlist: refreshWatchlist,
      rip: renderRip, collection: renderCollection,
      sets: renderSets, signals: renderSignals, settings: renderSettings
    };
    const fn = fns[S.tab];
    if (!fn) return;
    const banner = $('#render-error');
    try {
      fn();
      if (S.tab !== 'watchlist') refreshWatchlist();
      if (banner) banner.classList.add('hidden');
    } catch (err) {
      /* NEVER overwrite the view's markup here.

         This used to do `view.innerHTML = '<error panel>'`, which destroyed
         #rip-set, #rip-grid and every other element wire() had bound a
         listener to. The tab could then never render again — not after the
         cause was fixed, not after reloading the data — because the elements
         it renders INTO no longer existed. A page reload was the only way
         back, and nothing on screen said so.

         The error goes in a separate banner instead. The view keeps its
         markup and its listeners, so the next successful render just works. */
      if (banner) {
        banner.classList.remove('hidden');
        banner.innerHTML = `
          <div class="note warn small">
            <b>The ${esc(S.tab)} tab could not be drawn.</b>
            ${esc(err && err.message ? err.message : String(err))}
            <br><span class="muted">Your collection is not affected. This usually clears once
            the card data loads — check Settings → Data source.</span>
          </div>`;
      }
      if (window.console) console.error('[optcg-quant] render failed:', S.tab, err);
    }
  }

  /* Bind a handler by selector, tolerating a missing element.

     Every listener in wire() used to be `$('#id').addEventListener(...)`. If
     one id was absent — a half-finished upload, a stale cached index.html, an
     element renamed in markup but not here — that line threw, wire() aborted,
     and EVERY control below it silently went dead. The symptom is a UI that
     looks fine and does nothing, which is the worst kind to diagnose.

     Now a missing element is reported once and the rest still binds. */
  function on(sel, ev, fn, opts) {
    const el = typeof sel === 'string' ? $(sel) : sel;
    if (!el) { console.warn('[optcg] cannot bind ' + ev + ' — no element for ' + sel); return null; }
    el.addEventListener(ev, fn, opts);
    return el;
  }

  function wireSelectLabels() {
    if (!CSS.supports('appearance', 'base-select') || !CSS.supports('selector(::picker(select))')) return;
    function addLabel(select) {
      if (select.multiple || select.size > 1 || select.firstElementChild?.matches('button')) return;
      const button = document.createElement('button');
      button.type = 'button';
      button.append(document.createElement('selectedcontent'));
      select.prepend(button);
    }
    $$('select').forEach(addLabel);
    // Several views replace their options or render new selects after a data refresh.
    new MutationObserver(records => {
      for (const { target, addedNodes } of records) {
        if (target instanceof HTMLSelectElement) addLabel(target);
        else for (const node of addedNodes) {
          if (node instanceof HTMLSelectElement) addLabel(node);
          else if (node instanceof HTMLElement) $$('select', node).forEach(addLabel);
        }
      }
    }).observe($('#app'), { childList: true, subtree: true });
  }

  function wire() {
    wireSelectLabels();
    wireCardExport();
    wireSrChecklist();
    wireInsights();
    wireSlidePanels(); // Handle modal Back before restoring the previous page.
    const tabs = $$('#tabs button');
    tabs.forEach(button => { if (button.dataset.tab) button.addEventListener('click', () => switchTab(button.dataset.tab)); });
    on('#nav-search', 'click', openCatalogSearch);
    on('#shell-back', 'click', () => {
      const destination = S.tab === 'catalog' ? S.catalogReturn || 'library' : ['set','more'].includes(S.tab) ? 'library' : 'more';
      switchTab(destination);
      $('#tabs [aria-current="page"]')?.focus({ preventScroll: true });
    });
    on('#more-links', 'click', event => { const button = event.target.closest('[data-route]'); if (button) switchTab(button.dataset.route); });
    on('#library-categories', 'click', event => {
      const button = event.target.closest('[data-category]');
      if (button && NAV.categories.includes(button.dataset.category)) { S.libraryCategory = button.dataset.category; renderLibrary(); }
    });
    on('#library-list', 'click', event => { const button = event.target.closest('[data-library-group]'); if (button) openLibraryGroup(button.dataset.libraryGroup); });
    let scrollSaveTimer;
    window.addEventListener('scroll',()=>{
      clearTimeout(scrollSaveTimer);
      scrollSaveTimer=setTimeout(()=>{
        if(window.history?.state?.oqRoute===S.tab) saveRouteEntry();
      },100);
    },{passive:true});
    window.addEventListener('popstate', event => {
      const entry=event.state || {};
      // Forward navigation cannot recreate a dismissed camera session.
      if (entry.oqScanDetail || entry.oqPanel || entry.oqInsight) window.history.replaceState({ ...entry, oqScanDetail: false, oqPanel: null, oqInsight: false }, '', location.href);
      S.catalogReturn=entry.oqReturn || 'library';
      if (entry.oqSet) S.setBrowse={...entry.oqSet};
      if (entry.oqSearch) S.searchBrowse={...entry.oqSearch};
      if (entry.oqCategory) S.libraryCategory=entry.oqCategory;
      const route=entry.oqRoute || 'library';
      S.routeScroll[route]=entry.oqScroll || 0;
      switchTab(route,false);
    });
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
      if (['catalog','set','more'].includes(S.tab)) {
        event.preventDefault();
        switchTab(S.tab==='catalog' ? S.catalogReturn || 'library':'library');
        $('#tabs [aria-current="page"]')?.focus({preventScroll:true});
      }
    });
    wireBulkSelection();
    on('#tabs', 'keydown', event => {
      const index = tabs.indexOf(event.target);
      if (index < 0) return;
      const next = { ArrowRight: (index + 1) % tabs.length, ArrowDown: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowUp: (index + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1 }[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      tabs[next].focus();
    });
    on('#brand-home', 'click', () => {
      switchTab('library');
    });
    wireCatalog();
    wireHoldingEditor();
    wireTransactions();

    on('#rip-set', 'change', e => {
      S.ripSet = e.target.value; S.ripCard = null; S.gridLimit = 150; renderRip();
    });
    on('#rip-rarity', 'change', e => {
      S.ripRarity = e.target.value; S.ripCard = null; S.gridLimit = 150; renderRip();
    });
    on('#rip-color', 'change', e => {
      S.ripColor = e.target.value; S.ripCard = null; S.gridLimit = 150; renderRip();
    });
    // Debounced: each keystroke re-picks the top match, which is a different
    // card and therefore a different history lookup. No point chasing every
    // intermediate spelling of "shanks".
    let searchTimer = null;
    on('#rip-search', 'input', e => {
      const v = e.target.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        S.ripSearch = v; S.ripCard = null; S.gridLimit = 150; renderRip();
      }, 180);
    });
    // ---- collection
    on('#col-list', 'click', event => {
      const button = event.target.closest('button[data-col]');
      if (!button) return;
      const binder = liveCols().find(col => sameBinder(col.id, button.dataset.col));
      if (!binder) return;
      if (!sameBinder(S.curCol, binder.id)) {
        S.curCol = binder.id;
        $('#col-query').value = '';
        $('#col-sell').setAttribute('aria-pressed', 'false');
        renderCollection();
      }
      if (MOBILE()) {
        const heading = $('#col-title');
        heading.focus({ preventScroll: true });
        heading.scrollIntoView({ block: 'start' });
      } else {
        $('#col-list .binder[aria-pressed="true"]')?.focus({ preventScroll: true });
      }
    });
    on('.collection-add', 'panelopen', renderAddGrid);
    on('#col-query', 'input', () => renderColTable(currentCol()));
    on('#col-sort', 'change', () => renderColTable(currentCol()));
    on('#col-sell', 'click', e => {
      e.currentTarget.setAttribute('aria-pressed', String(e.currentTarget.getAttribute('aria-pressed') !== 'true'));
      renderColTable(currentCol());
    });
    on('#col-new', 'click', () => {
      const name = prompt('Name this binder', 'New binder');
      if (!name) return;
      const kind = confirm('Is this trade / sell stock?\n\nOK = Trade / Sell, Cancel = Keeping')
        ? 'trade' : 'keep';
      const col = C.newCollection(name.trim(), kind);
      S.cols.push(col); S.curCol = col.id;
      persistCollection(); renderCollection();
    });
    on('#op-add', 'click', () => {
      const setId = $('#op-set').value;
      const boxes = Math.min(Math.max(parseInt($('#op-boxes').value, 10) || 0, 0), 999);
      const cost  = parseFloat($('#op-cost').value);
      if (!setId || boxes < 1) { alert('Enter how many boxes you opened (1–999).'); return; }
      if (isNaN(cost) || cost < 0 || cost > 1000000) {
        alert('Enter what you paid for those boxes.'); return;
      }
      S.opens.push(C.newOpen(setId, boxes, cost));
      if (persistCollection()) $('#op-cost').value = '';
      renderCollection();
    });
    on('#add-set', 'change', e => { S.addSet = e.target.value; renderAddGrid(); });
    on('#add-min', 'change', renderAddGrid);
    let addTimer = null;
    on('#add-search', 'input', e => {
      const v = e.target.value;
      clearTimeout(addTimer);
      addTimer = setTimeout(() => { S.addSearch = v; renderAddGrid(); }, 180);
    });

    wireSignals();

    const setSortHeaders = $$('#sets-tbl th[data-sort]');
    catalogOptions($('#sets-sort'), setSortHeaders.flatMap(th => {
      const by = th.dataset.sort;
      const label = th.textContent.trim();
      return by === 'name' ? [[by + ':1', 'Set name (A–Z)'], [by + ':-1', 'Set name (Z–A)']]
        : [[by + ':-1', label + ' (high to low)'], [by + ':1', label + ' (low to high)']];
    }));
    on('#sets-sort', 'change', event => {
      const [by, dir] = event.currentTarget.value.split(':');
      S.sort.sets = { by, dir: Number(dir) };
      renderSets();
    });
    setSortHeaders.forEach(th => th.addEventListener('click', () => {
      const by = th.dataset.sort;
      S.sort.sets = { by, dir: S.sort.sets.by === by ? -S.sort.sets.dir : -1 };
      renderSets();
    }));
    on('#set-analysis-close', 'click', () => $('#set-analysis-dialog').close());
    on('#set-box-product', 'change', renderSetAnalysis);
    on('#sets-analysis-retry', 'click', () => {
      sealedRun = null;
      renderSets();
    });
    on('#pr-profile', 'change', renderSettings);
    on('#reset-boxes', 'click', () => {
      S.boxes = {}; S.perCase = {};
      save(KEY.boxes, S.boxes); save(KEY.perCase, S.perCase);
      renderSettings(); renderActive();
    });

    on('#data-test', 'click', () => testDataSource($('#data-url').value));

    on('#data-save', 'click', async () => {
      const url = $('#data-url').value.trim().replace(/\/+$/, '');
      const msg = $('#data-msg');

      const candidate = url || SRC.defaultBase;
      if (candidate !== './mockapi' && !(await testDataSource(candidate))) return;

      if (url) localStorage.setItem(SRC.dataUrlKey, url);
      else localStorage.removeItem(SRC.dataUrlKey);
      msg.textContent = 'Saved. Reloading card data…';
      try {
        // The cached rows came from the old source; force a full refetch.
        try { localStorage.removeItem(KEY.cards); } catch (_) {}
        await fetchCards(true);
        runKeyMigration();
        invalidate(); renderDataSource(); renderSettings(); renderActive();
        // The boot banner is stale the moment data arrives.
        $('#boot-error').classList.add('hidden');
        const rerr = $('#render-error');
        if (rerr) rerr.classList.add('hidden');
        msg.innerHTML = `<span class="up">Loaded ${S.cards.length.toLocaleString()} cards ` +
                        `and ${S.products.length} sealed products.</span>`;
      } catch (err) {
        msg.innerHTML = `<span class="down">Saved, but loading failed: ${esc(err.message)}</span>`;
      }
    });
    on('#reset-rates', 'click', () => {
      const v = $('#pr-profile').value || '';
      const id = v.slice(v.indexOf(':') + 1);
      if (v.indexOf('set:') === 0) { delete S.setRates[id]; save(KEY.setRates, S.setRates); }
      else                         { delete S.rates[id];    save(KEY.rates, S.rates); }
      $('#pr-profile').dataset.ready = '';
      invalidate(); renderSettings(); renderActive();
    });
    on('#clear-all', 'click', () => {
      // Deliberately does NOT touch the collection — losing a binder to a
      // settings-reset button would be unforgivable.
      if (!confirm('Reset box prices and pull rates to defaults?\n\nYour collection and cached card data are not touched.')) return;
      S.boxes = {}; S.rates = {}; S.setRates = {}; S.prefs = { friction: 100, advanced: false };
      [KEY.boxes, KEY.rates, KEY.setRates, KEY.prefs].forEach(k => { try { localStorage.removeItem(k); } catch (_) {} });
      $('#pr-profile').dataset.ready = '';
      invalidate(); renderSettings(); renderActive();
    });
    on('#refresh-data', 'click', async () => {
      const btn = $('#refresh-data');
      btn.disabled = true; btn.textContent = 'Refreshing…';
      try { await fetchCards(true); runKeyMigration(); invalidate(); renderSettings(); renderActive(); }
      catch (err) { alert('Refresh failed: ' + err.message); }
      btn.disabled = false; btn.textContent = 'Refresh prices';
    });
    on('#retry', 'click', boot);
  }

  /* ================================================================ BOOT == */

  /* Repoint v1 collection rows onto productIds, once, on the first v2 boot.

     Runs after the cards are loaded because it needs them to match against,
     and before any render, so nothing ever paints a v1 key as a $0 unknown
     card. Rows that cannot be matched are LEFT ALONE and surfaced — a wrong
     match is worse than an unmigrated row, because the row still looks fine
     while pointing at the wrong card.

     The original row ID keeps the holding and its other details intact. */
  function runKeyMigration() {
    if (!S.cards.length || !S.items.some(it => !it.deleted && C.needsKeyMigration(it))) return;

    const res = C.migrateKeys(S.items, S.cards);
    S.items = res.items;
    S.migrationReport = {
      at: Date.now(),
      migrated: res.migrated,
      unmatched: res.unmatched.length,
      ambiguous: res.ambiguous.length,
      examples: res.unmatched.slice(0, 8).map(it => it.key)
    };

    if (res.migrated && !persistCollection()) {
      S.migrationReport = null;
      return;
    }
    save('optcg.migrationReport', S.migrationReport);
    console.info('[optcg] collection key migration:', S.migrationReport);
  }

  /* Build the per-set indexes during idle time instead of on first use.

     Measured: the first visit to Signals cost 67ms because it built all 22 set
     indexes synchronously, then 7ms for every visit after — so it was one-time
     work landing at the worst possible moment, mid-tap. On a phone that is the
     difference between a tab that opens and a tab that hitches.

     One set per idle callback, so a slow device never gets a long task; if
     requestIdleCallback is missing the whole thing is simply skipped and the
     old lazy path still works. */
  function prewarmIndexes() {
    if (typeof requestIdleCallback !== 'function') return;
    const queue = liveSets().map(s => s.id);
    const step = deadline => {
      while (queue.length && (deadline.timeRemaining() > 4 || deadline.didTimeout)) {
        indexFor(queue.shift());
      }
      if (queue.length) requestIdleCallback(step, { timeout: 2000 });
    };
    requestIdleCallback(step, { timeout: 2000 });
  }

  let wired = false;
  async function boot() {
    // Backup availability must not wait for catalog/history requests or the
    // rest of the UI wiring. Manual download stays available while checking.
    try {
      const version = $('#app-version');
      if (version) version.textContent = 'Version ' + APP_VERSION;
      const storageReady = prepareCollectionStorage();
      if (storageReady) applyCollection(collectionState());
      if (!wired) wireBackup();
      if (storageReady) backup.refresh();
    } catch (error) {
      const status = $('#backup-status');
      if (status) status.textContent = 'Backup controls could not start. Reload the app to try again.';
    }
    const sharedUpdate = $('#shared-history-update');
    OQ_HISTORY.sharedStatus().then(stamp => {
      const date = new Date(stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
      const stale = Date.now() - stamp > 36 * 60 * 60 * 1000;
      sharedUpdate.textContent = 'Shared price history updated ' + date + (stale ? ' · Update overdue' : '');
    }).catch(() => {
      sharedUpdate.textContent = 'Shared price history update time unavailable';
    });
    $('#boot').classList.remove('hidden');
    $('#boot-error').classList.add('hidden');
    $('#app').classList.add('hidden');

    /* WIRE FIRST, LOAD SECOND.

       These used to be the other way round, and it produced a dead app that
       looked alive. With no Worker URL configured the data fetch throws, boot
       jumped to the catch, and wire() never ran — so no tab ever got a click
       listener. The tab bar lives in the page header, OUTSIDE #app, so it
       stayed visible and simply did nothing.

       Worse, it was a trap with no way out: the error told you to open
       Settings -> Data source, which is precisely the screen you could not
       reach, because reaching it needed the wiring that never happened.

       Nothing in wire() depends on card data, so there is no reason for it to
       wait on the network. Wire the UI, then load. If loading fails you get a
       usable app with an explanation, and you can go and fix the cause. */
    try {
      if (!wired) {
        wire();
        window.addEventListener('storage', event => {
          if (event.key === watchAlertKey) { renderWatchAlerts(); return; }
          if (event.key !== KEY.collection) return;
          applyCollection(collectionState());
          if (collectionStorageReady) backup.change();
          if (['collection', 'signals', 'watchlist', 'library', 'set', 'catalog'].includes(S.tab)) renderActive();
          if ($('#catalog-dialog').open) { renderCatalogOwnership(); renderWatchEditor(S.byKey[catalogCardKey], true); }
        });
        wired = true;
      }
      if (ensureCollections() || !committedCollection.backupId) persistCollection();
      if (collectionStorageReady) backup.refresh();
    } catch (err) {
      // If even this fails the app is unusable, so say so plainly.
      $('#boot').classList.add('hidden');
      $('#boot-error').classList.remove('hidden');
      $('#boot-error-msg').textContent = 'The app failed to start: ' + (err && err.message || err);
      return;
    }

    try {
      const r = await fetchCards(false);
      if (r.fromCache) {
        // Cache is warm — show it instantly, then quietly freshen in the background.
        refreshCachedCards().then(() => { runKeyMigration(); invalidate(); renderActive(); }).catch(() => {});
      }
      if (collapsePermanent('boot')) persistCollection();
      runKeyMigration();

      $('#boot').classList.add('hidden');
      $('#app').classList.remove('hidden');
      switchTab('library', false);

      prewarmIndexes();
    } catch (err) {
      // Data failed, but the UI is already wired — so land the user ON the
      // settings tab, where the fix is, instead of on a dead end.
      $('#boot').classList.add('hidden');
      $('#app').classList.remove('hidden');
      $('#boot-error').classList.remove('hidden');
      switchTab('settings');

      const noSource = SRC.isMock();
      $('#boot-error-msg').innerHTML = noSource
        ? 'The local sample could not load. Start the local server or enter a Worker URL in Settings.'
        : esc(err.message) + '<br><span class="small muted">Data source: ' +
          esc(SRC.base()) + '</span>';
    }
  }

  document.addEventListener('DOMContentLoaded', boot);
})(OQ_DATA, OQ_ENGINE, OQ_COLLECTION);
