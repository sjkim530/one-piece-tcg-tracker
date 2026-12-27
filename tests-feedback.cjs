/* Card-add feedback must follow durable persistence. Run node tests-feedback.cjs. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const C = vm.runInNewContext(fs.readFileSync(require.resolve('./collection.js'), 'utf8') +
  '\nOQ_COLLECTION', { OQ_DATA: {}, OQ_ENGINE: {} });

function harness({ legacy = false } = {}) {
  const nodes = new Map(), handlers = new Map(), timers = new Map();
  let sequence = 0, saves = 0, failure = false;
  function $(selector) {
    if (legacy && selector === '#catalog-add-status') return null;
    if (!nodes.has(selector)) nodes.set(selector, { textContent: '', dataset: {}, value: '', disabled: false, focus() {} });
    return nodes.get(selector);
  }
  $('#catalog-binder').value = 'keep'; $('#catalog-quantity').valueAsNumber = 2;
  const card = { printing: 'Foil', card_name: 'Kalifa (Alternate Art)' };
  const state = { byKey: { card }, items: [], cols: [{ id: 'keep', name: 'Keeping' }], tab: 'catalog', curCol: null };
  const context = vm.createContext({ $, S: state, console,
    catalogCardKey: 'card', catalogPrinting: 'Foil', catalogFilters: [], CATALOG_PAGE: 48,
    C, confirm: () => true, collectionState: () => ({ rows: state }),
    itemsIn: binder => C.live(state.items).filter(item => item.colId === binder),
    holdingPrinting: item => item.printing, liveCols: () => state.cols,
    currentCol: () => state.cols[0], isPullable: () => true, renderCollection() {},
    sameBinder: (a, b) => a === b,
    persistCollection() { saves++; if (failure) state.items = []; return !failure; },
    on: (selector, type, handler) => handlers.set(selector + ':' + type, handler),
    setTimeout(fn) { timers.set(++sequence, fn); return sequence; }, clearTimeout(id) { timers.delete(id); },
    matchMedia: () => ({ matches: true, addEventListener() {} }),
    wireArtworkViewer() {}, wireCardScan() { return qty => state.resumed = qty; }, wireCatalogComps() {}, wireWatchlist() {},
    showCardSection() {}, renderCatalogResults() {}, openCatalogCard() {}, renderScannerResults() {}, renderActive() {}
  });
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  vm.runInContext(source.slice(source.indexOf('  function quickAddCard('), source.indexOf('  /* ---- the binder table')) +
    source.slice(source.indexOf('  function galleryRows('), source.indexOf('  function renderColTable(')), context);
  const feedback = source.slice(source.indexOf('  let catalogFeedbackTimer;'), source.indexOf('  function wireArtworkViewer()'));
  const wiring = source.slice(source.indexOf('  function wireCatalog()'), source.indexOf('  /* =============================================================== SHELL'));
  vm.runInContext(feedback + '\n' + wiring + '\nfunction renderCatalogCard(){renderCatalogOwnership();}\nwireCatalog();renderCatalogOwnership();', context);
  function emit(selector, type, submitter) { handlers.get(selector + ':' + type)({ preventDefault() {}, currentTarget: $(selector), submitter }); }
  return { $, state, emit, timers, context, fail() { failure = true; }, saves: () => saves };
}

test('duplicate scan cancellation leaves all lots untouched, confirmation combines compatible lots only', () => {
  const h = harness();
  h.state.cols.push({ id: 'trade', name: 'Trade' });
  h.state.items = [{ qty: 2 }, {}, { paid: 3 }, { value: 8 }, { note: 'gift' }, { src: 'pull' },
    { grader: 'PSA', grade: '10' }, { cond: 'LP' }, { printing: 'Normal' }, { colId: 'trade' }]
    .map(patch => C.newItem('keep', 'card', { printing: 'Foil', src: 'buy', ...patch }));
  const before = structuredClone(h.state.items);
  let prompt;
  h.context.confirm = message => { prompt = message; return false; };
  const scan = () => h.emit('#catalog-add', 'submit', { id: 'scan-add-next' });
  scan();
  assert.match(prompt, /11 copies of Kalifa.*\n\nAdd 2 more .*Keeping/);
  assert.equal(h.saves(), 0);
  assert.equal(h.state.resumed, undefined);
  assert.deepEqual(structuredClone(h.state.items), before);
  h.context.confirm = () => true;
  scan();
  assert.equal(h.saves(), 1);
  assert.equal(h.state.resumed, 2);
  assert.equal(h.state.items[0].qty, 5);
  assert.equal(h.state.items[1].deleted, 1);
  assert.deepEqual(structuredClone(h.state.items.slice(2)), before.slice(2));
  const rows = C.live(h.state.items).map(it => ({ it, qty: C.qtyOf(it) }));
  const gallery = h.context.galleryRows(rows);
  assert.equal(gallery.length, 6);
  assert.equal(gallery[0].qty, 8);
  assert.equal(rows[0].qty, 5);
});

test('quick add confirms repeats, never removes a copy, and preserves totals over the lot limit', () => {
  const h = harness();
  let prompts = 0;
  h.context.confirm = () => ++prompts > 1;
  const add = () => h.context.quickAddCard('card');
  add();
  assert.equal(prompts, 0);
  add();
  assert.equal(h.saves(), 1);
  assert.equal(C.live(h.state.items).length, 1);
  add();
  assert.equal(h.state.items[0].qty, 2);
  assert.equal(h.state.items[0].src, 'pull');
  h.state.items[0].qty = 9999;
  add();
  assert.equal(h.state.items.length, 2);
  assert.equal(h.context.galleryRows(h.state.items.map(it => ({ it, qty: it.qty })))[0].qty, 10000);
});

test('a concurrent quantity change during confirmation cannot be overwritten', () => {
  const h = harness();
  h.context.quickAddCard('card');
  const disk = structuredClone(h.state);
  h.context.collectionState = () => ({ rows: disk });
  h.context.confirm = () => { disk.items[0].qty++; return true; };
  let message;
  h.context.alert = text => { message = text; };
  h.context.quickAddCard('card');
  assert.match(message, /changed elsewhere/);
  assert.equal(h.saves(), 1);
  assert.equal(h.state.items[0].qty, 1);
});

test('successful durable add shows adjacent confirmation and prevents a rapid duplicate submit', () => {
  const h = harness(); h.emit('#catalog-add', 'submit');
  assert.equal(h.saves(), 1); assert.equal(h.state.items[0].qty, 2);
  assert.match(h.$('#catalog-add-status').textContent, /Added 2 copies to Keeping. Saved on this device/);
  assert.equal(h.$('#catalog-add-status').dataset.state, 'success');
  const button = h.$('#catalog-add button[type="submit"]');
  assert.match(button.textContent, /Added to Collection/); assert.equal(button.disabled, true);
  h.emit('#catalog-add', 'submit'); assert.equal(h.saves(), 1);
  for (const callback of h.timers.values()) callback();
  assert.equal(button.textContent, 'Add to Collection'); assert.equal(button.disabled, false);
});

test('scan next only resumes after a successful save and respects a previous normal save', () => {
  for (const normalFirst of [true, false]) {
    const h = harness();
    if (normalFirst) {
      h.emit('#catalog-add', 'submit');
      assert.equal(h.$('#scan-add-next').textContent, 'Scan next');
      for (const callback of h.timers.values()) callback();
    }
    h.emit('#catalog-add', 'submit', { id: 'scan-add-next' });
    assert.equal(h.saves(), 1);
    assert.equal(h.state.resumed, 2);
  }
  const h = harness(); h.fail();
  h.emit('#catalog-add', 'submit', { id: 'scan-add-next' });
  assert.equal(h.state.resumed, undefined);
  assert.equal(h.$('#catalog-add-status').dataset.state, 'error');
});

test('failed add never produces success feedback or the added button label', () => {
  const h = harness(); h.fail(); h.emit('#catalog-add', 'submit');
  assert.equal(h.saves(), 1); assert.equal(h.state.items.length, 0); assert.equal(h.state.curCol, null);
  assert.equal(h.$('#catalog-add-status').dataset.state, 'error');
  assert.match(h.$('#catalog-add-status').textContent, /Could not save/);
  assert.equal(h.$('#catalog-add button[type="submit"]').textContent, 'Add to Collection');
  assert.equal(h.timers.size, 0);
});

test('failure after a successful add clears its old green status and reset timer', () => {
  const h = harness(); h.emit('#catalog-add', 'submit');
  h.emit('#catalog-quantity', 'input'); h.fail(); h.emit('#catalog-add', 'submit');
  assert.equal(h.saves(), 2); assert.equal(h.timers.size, 0);
  assert.equal(h.$('#catalog-add-status').dataset.state, 'error');
  assert.doesNotMatch(h.$('#catalog-add-status').textContent, /Saved on this device/);
  assert.equal(h.$('#catalog-add button[type="submit"]').dataset.saved, undefined);
});

test('quantity, binder, finish and card changes clear stale confirmation', () => {
  for (const change of [
    h => h.emit('#catalog-quantity', 'input'), h => h.emit('#catalog-binder', 'change'),
    h => { h.$('#catalog-finish').value = 'Foil'; h.emit('#catalog-finish', 'change'); },
    h => { h.state.byKey.other = { printing: 'Foil' }; h.context.catalogCardKey = 'other'; vm.runInContext('renderCatalogOwnership()', h.context); }
  ]) {
    const h = harness(); h.emit('#catalog-add', 'submit'); change(h);
    assert.equal(h.$('#catalog-add-status').textContent, '');
    assert.equal(h.$('#catalog-add-status').dataset.state, undefined); assert.equal(h.timers.size, 0);
    assert.equal(h.$('#catalog-add button[type="submit"]').disabled, false);
  }
});

test('same-card rerenders preserve durable confirmation and the rapid-submit lock', () => {
  const h = harness(); h.emit('#catalog-add', 'submit');
  vm.runInContext('renderCatalogOwnership()', h.context);
  assert.match(h.$('#catalog-add-status').textContent, /Saved on this device/);
  assert.equal(h.$('#catalog-add button[type="submit"]').disabled, true);
  h.emit('#catalog-add', 'submit'); assert.equal(h.saves(), 1);
  for (const callback of h.timers.values()) callback();
  vm.runInContext('renderCatalogOwnership()', h.context);
  assert.match(h.$('#catalog-add-status').textContent, /Saved on this device/);
  assert.equal(h.$('#catalog-add button[type="submit"]').disabled, false);
});

test('cached older markup can still add and display confirmation without the new status node', () => {
  const h = harness({ legacy: true }); h.emit('#catalog-add', 'submit');
  assert.equal(h.saves(), 1);
  assert.match(h.$('#catalog-ownership').textContent, /Saved on this device/);
  vm.runInContext('renderCatalogOwnership()', h.context);
  assert.match(h.$('#catalog-ownership').textContent, /Saved on this device/);
  assert.match(h.$('#catalog-add button[type="submit"]').textContent, /Added to Collection/);
  h.emit('#catalog-quantity', 'input'); h.fail(); h.emit('#catalog-add', 'submit');
  assert.match(h.$('#catalog-ownership').textContent, /Could not save/);
});

test('early settings initialization tolerates old markup and contains a backup wiring failure', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const start = source.indexOf('  async function boot()');
  const initialization = source.slice(start, source.indexOf('    const sharedUpdate', start));
  for (const failing of [false, true]) {
    const status = { textContent: '' }; let refreshed = false;
    const context = vm.createContext({
      $: selector => selector === '#backup-status' ? status : null, APP_VERSION: 'old-executed-build', wired: false,
      wireBackup() { if (failing) throw Error('Unavailable'); }, backup: { refresh() { refreshed = true; } }
      ,prepareCollectionStorage:()=>true,applyCollection(){},collectionState:()=>({})
    });
    await vm.runInContext(initialization + '\n}\nboot();', context);
    assert.equal(refreshed, !failing);
    if (failing) assert.match(status.textContent, /Reload the app/);
  }
});

function bulkFixture() {
  const h = harness();
  const c = h.context;
  const items = [
    {id:'one',colId:'keep',key:'a',qty:1,paid:10,note:'gift'},
    {id:'two',colId:'keep',key:'a',qty:2,paid:20},
    {id:'three',colId:'keep',key:'b',qty:4}
  ];
  h.state.items = items;
  h.state.cols.push({id:'sell',name:'Sell'});
  const disk = structuredClone(h.state);
  const listeners = new Map();
  for (const name of ['#bulk-destination','#binder-gallery']) {
    h.$(name).addEventListener = (event,fn)=>listeners.set(name+event,fn);
  }
  Object.assign(c,{collectionState:()=>({rows:disk}),applyCollection() {},$$:()=>[],
    document:{addEventListener(){}},window:{addEventListener(){}}});
  vm.runInContext("wireBulkSelection(); bulkGroups.set('one',S.items.slice(0,2)); bulkSelected.add('one'); bulkBinder='keep';",c);
  return {h,c,items,disk,move(action='move') {
    h.$('#bulk-destination').returnValue=action;
    h.$('#bulk-binder').value='sell';
    listeners.get('#bulk-destinationclose')();
  }};
}

test('bulk move keeps grouped lots, metadata and quantities intact and saves once', () => {
  const {h,items,move}=bulkFixture();
  move();
  assert.deepEqual(items.map(it=>it.colId),['sell','sell','keep']);
  assert.deepEqual(items.map(it=>it.qty),[1,2,4]);
  assert.equal(items[0].note,'gift');
  assert.equal(items[1].paid,20);
  assert.equal(h.saves(),1);
});

test('copying grouped lots retains the originals and gives destination lots independent IDs', () => {
  const {h,items,move}=bulkFixture();
  const originals=structuredClone(items);
  move('copy');
  assert.deepEqual(items.slice(0,3),originals);
  assert.equal(items.length,5);
  assert.equal(new Set(items.map(it=>it.id)).size,5);
  for (const [index,copy] of items.slice(3).entries()) {
    assert.equal(copy.colId,'sell');
    for (const [field,value] of Object.entries(originals[index])) {
      if (field!=='id' && field!=='colId') assert.equal(copy[field],value);
    }
  }
  assert.equal(h.saves(),1);
});

test('bulk delete honors cancellation and refuses to overwrite concurrent binder changes', () => {
  const {h,c,items,disk}=bulkFixture();
  c.confirm=()=>false;
  h.emit('#bulk-delete','click');
  assert.equal(h.saves(),0);
  c.confirm=()=>true;
  disk.items[0].qty++;
  h.emit('#bulk-delete','click');
  assert.equal(h.saves(),0);
  assert.ok(items.every(it=>!it.deleted));
});

test('confirmed bulk delete marks every selected lot and preserves other holdings', () => {
  const {h,items}=bulkFixture();
  h.emit('#bulk-delete','click');
  assert.deepEqual(items.map(it=>!!it.deleted),[true,true,false]);
  assert.equal(h.saves(),1);
});
