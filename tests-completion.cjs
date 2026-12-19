/* Loaded catalog ownership and atomic collection persistence. No network or local fixtures. */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const NAV=require('./navigation');
const P=require('./collection-progress');
const T=require('./transactions');
const source=fs.readFileSync(require.resolve('./app.js'),'utf8');
const model=vm.createContext({OQ_DATA:{},OQ_ENGINE:{},console,Date,Math});
vm.runInContext(fs.readFileSync(require.resolve('./collection.js'),'utf8')+';this.C=OQ_COLLECTION;',model);
const C=model.C;
const card=(id,groupId='regular')=>({id,groupId,card_set_id:'ST01-001',card_name:'Luffy'});
const cards=[card('one'),card('alt'),card('pre','pre'),card('reprint','reprint')];
const cols=[{id:'keep',kind:'keep'},{id:'trade',kind:'trade'},{id:'gone',deleted:1}];
let itemSequence=0;
const item=(key,qty=1,extra={})=>({id:key+(++itemSequence),key,colId:'keep',qty,...extra});
const build=(rows,catalog=cards)=>P.build(catalog,C.livePlaced(rows,cols),row=>catalog.find(card=>String(card.id)===row.key),C.qtyOf,NAV.groupKey);

test('copies and finishes aggregate by exact catalog product across all live binders',()=>{
  const rows=[item('one',2,{printing:'Foil'}),item('one',1,{printing:'Normal',colId:'trade'}),
    item('alt',1,{grader:'PSA',grade:10}),item('pre',1,{printing:null}),item('reprint',1,{cond:'DMG'})];
  const result=build(rows);
  assert.deepEqual(result.all,{total:4,owned:4,duplicates:1,copies:6,missing:0,percent:100});
  assert.equal(result.copies.get('one'),3);assert.equal(result.groups.get('group:regular').owned,2);
  assert.equal(result.groups.get('group:pre').owned,1);assert.equal(result.groups.get('group:reprint').owned,1);
  assert.equal(result.copies.has('ST01-001'),false);
  assert.deepEqual([0,1,2,3].filter(qty=>P.matches(qty,'duplicates')),[2,3]);
  assert.deepEqual([0,1,2].filter(qty=>P.matches(qty,'missing')),[0]);
  assert.deepEqual([0,1,2].filter(qty=>P.matches(qty,'owned')),[1,2]);
});

test('deleted, stranded, zero and unresolved holdings never enter loaded catalog coverage',()=>{
  const rows=[item('one',8,{deleted:1}),item('alt',4,{colId:'gone'}),item('pre',5,{colId:'unknown'}),
    item('reprint',0),item('unknown',10),item('one',NaN),item('one',1,{colId:'trade'})];
  const before=JSON.stringify(rows),result=build(rows);
  assert.equal(result.all.owned,1);assert.equal(result.all.copies,1);assert.equal(result.all.duplicates,0);
  assert.equal(JSON.stringify(rows),before);
});

test('catalog duplicates count once; empty coverage and incomplete catalog statuses remain honest',()=>{
  assert.equal(build([],cards.concat(cards[0])).all.total,4);
  assert.deepEqual(build([]).all,{total:4,owned:0,duplicates:0,copies:0,missing:4,percent:0});
  assert.equal(build([],[]).all.percent,null);
  const near=Array.from({length:200},(_,id)=>card(String(id)));
  const result=build(near.slice(0,199).map(card=>item(card.id)),near);
  assert.equal(result.all.missing,1);assert.equal(result.all.percent,99);
  assert.match(P.coverage({cardCount:4,failed:true}),/Saved listings/);
  assert.match(P.coverage({cardCount:4,saved:true}),/unverified/);
  assert.match(P.coverage({cardCount:4},{partial:true}),/Partial/);
  assert.match(P.coverage({cardCount:4},{stale:true}),/refresh unavailable/);
  assert.match(P.coverage({cardCount:0,productCount:2}),/No loaded card/);
  assert.match(P.coverage({cardCount:0,failed:true}),/unavailable/);
});

function storageHarness(initial,{legacySnapshot=null,failLegacy=false,failCurrent=false,failCurrentOnce=false}={}) {
  let disk=structuredClone(initial),legacyDisk=structuredClone(legacySnapshot),failure=false,backupChanges=0;
  const S={},removed=[],alerts=[];
  const KEY={collection:'state',legacyCollection:'old-state',cols:'old-cols',items:'old-items',opens:'old-opens',watch:'watch',comps:'comps',cards:'cache'};
  const context=vm.createContext({S,KEY,C:{...C,uid:()=> 'new-backup-id'},structuredClone,console,$:()=>null,
    load:(key,fallback)=>key==='state' ? structuredClone(disk) || fallback : key==='old-state' ? structuredClone(legacyDisk) || fallback : fallback,
    save:(key,value)=>{if(key==='state' && failCurrentOnce){failCurrentOnce=false;return false;}
      if(failure || key==='state' && failCurrent || key==='old-state' && failLegacy)return false;
      if(key==='old-state')legacyDisk=structuredClone(value);else disk=structuredClone(value);return true;},
    localStorage:{removeItem:key=>removed.push(key)},backup:{change(){backupChanges++;}},alert:message=>alerts.push(message)});
  const state=source.slice(source.indexOf('  const collectionFields'),source.indexOf('  function userRecords('));
  const records=source.slice(source.indexOf('  function userRecords('),source.indexOf('  function backupData('));
  const persistence=source.slice(source.indexOf('  function persistCollection('),source.indexOf('  function renderBackupStatus('));
  vm.runInContext(state+records+persistence+';Object.assign(S,structuredClone(committedCollection.rows));this.api={persistCollection,applyCollection,collectionState,prepareCollectionStorage,ready:()=>collectionStorageReady,error:()=>collectionStorageError,saveTransactionRow:null};',context);
  vm.runInContext(source.slice(source.indexOf('  function saveTransactionRow('),source.indexOf('  function renderTransactions('))+';this.api.saveTransactionRow=saveTransactionRow;',context);
  return {S,api:context.api,removed,alerts,disk:()=>disk,legacy:()=>legacyDisk,backupChanges:()=>backupChanges,
    setDisk:value=>{disk=structuredClone(value);},fail:()=>{failure=true;},allowLegacy:()=>{failLegacy=false;}};
}
const legacy=()=>({rows:{cols:[{id:'keep',updatedAt:1}],items:[{id:'held',qty:1,updatedAt:1}],opens:[]},watch:[],comps:[]});
const tx=(id='tx',extra={})=>T.make({key:'one',type:'buy',qty:2,date:'2026-12-12',total:null,...extra},id,10);

test('legacy snapshots normalize transaction rows before state, apply and unrelated edits',()=>{
  const h=storageHarness(legacy());assert.equal(h.S.transactions.length,0);
  h.S.items[0].qty=2;h.S.items[0].updatedAt=2;assert.equal(h.api.persistCollection(),true);
  assert.equal(h.disk().rows.transactions.length,0);assert.equal(h.removed.includes(undefined),false);
  const restored=legacy();h.api.applyCollection(restored);assert.equal(h.S.transactions.length,0);
});

test('single snapshot merges cross-tab transactions with unrelated holding changes',()=>{
  const original=legacy();original.rows.transactions=[tx()];const h=storageHarness(original);
  const other=structuredClone(original);other.rows.transactions.push(tx('other'));h.setDisk(other);
  h.S.items[0].qty=3;h.S.items[0].updatedAt=20;assert.equal(h.api.persistCollection(),true);
  assert.deepEqual(h.disk().rows.transactions.map(row=>row.id).sort(),['other','tx']);
  assert.equal(h.disk().rows.items[0].qty,3);assert.equal(h.S.transactions.length,2);
});

test('transaction add, edit, remove and undo change history only and survive apply/reload',()=>{
  const h=storageHarness(legacy()),before=JSON.stringify(h.S.items);
  assert.equal(h.api.saveTransactionRow(tx()),true);
  assert.equal(h.api.saveTransactionRow({...tx(),qty:4,total:0,updatedAt:20}),true);
  assert.equal(h.S.transactions[0].qty,4);assert.equal(h.S.transactions[0].total,0);
  assert.equal(h.api.saveTransactionRow({...h.S.transactions[0],deleted:1,updatedAt:21}),true);
  assert.equal(T.entries(h.S.transactions).length,0);
  assert.equal(h.api.saveTransactionRow({...h.S.transactions[0],deleted:0,updatedAt:22}),true);
  assert.equal(T.entries(h.S.transactions).length,1);assert.equal(JSON.stringify(h.S.items),before);
  h.api.applyCollection(h.disk());assert.equal(h.S.transactions[0].updatedAt,22);
});

test('failed transaction persistence rolls state back with no hidden legacy key or partial inventory write',()=>{
  const h=storageHarness(legacy()),before=JSON.stringify(h.disk());h.fail();
  assert.equal(h.api.saveTransactionRow(tx()),false);assert.equal(h.S.transactions.length,0);
  assert.equal(JSON.stringify(h.disk()),before);assert.equal(h.alerts.length,1);
  assert.deepEqual(h.removed,['cache']);
});

test('v2 imports once into v3 before retiring only its backup identity; later old-tab writes stay isolated',()=>{
  const previous=legacy();previous.backupId='linked-id';previous.rows.transactions=[tx()];
  const before=structuredClone(previous),h=storageHarness(null,{legacySnapshot:previous});
  assert.equal(h.api.prepareCollectionStorage(),true);assert.equal(h.api.ready(),true);
  assert.equal(h.disk().backupId,'linked-id');assert.equal(h.legacy().backupId,null);
  assert.deepEqual({...h.legacy(),backupId:'linked-id'},before);assert.equal(h.backupChanges(),0);
  assert.equal(h.api.saveTransactionRow(tx('new')),true);
  // v4.4 writeCollection writes the v2 key and regenerates a missing backup ID.
  const oldKey={collection:'old-state',cards:'cache',cols:'cols',items:'items',opens:'opens',watch:'watch',comps:'comps'};
  const oldContext=vm.createContext({KEY:oldKey,C:{uid:()=> 'old-tab-new-id'},collectionFields:['cols','items','opens'],
    collectionState:()=>h.legacy(),save:(key,value)=>{assert.equal(key,'old-state');Object.assign(h.legacy(),structuredClone(value));return true;},
    localStorage:{removeItem(){}},backup:{change(){}}});
  // Preserved v4.4 writer, including its narrow rows replacement and ID refresh.
  vm.runInContext(`function writeCollection(snapshot) {
    snapshot.backupId = collectionState().backupId || C.uid();
    if (!save(KEY.collection, snapshot)) {
      try { localStorage.removeItem(KEY.cards); } catch (_) {}
      if (!save(KEY.collection, snapshot)) return false;
    }
    for (const key of [...collectionFields, 'watch', 'comps']) {
      try { localStorage.removeItem(KEY[key]); } catch (_) {}
    }
    backup.change(); return true;
  };this.write=writeCollection;`,oldContext);
  const olderWrite=legacy();oldContext.write(olderWrite);
  assert.equal(h.legacy().backupId,'old-tab-new-id');assert.notEqual(h.legacy().backupId,'linked-id');
  assert.equal(h.disk().rows.transactions.length,2);assert.equal(h.api.collectionState().backupId,'linked-id');
  assert.equal(h.api.prepareCollectionStorage(),true);assert.equal(h.disk().rows.transactions.length,2);
});

test('failed import or legacy identity retirement blocks writes/backup notification and retries without losing original rows',()=>{
  const previous=legacy();previous.backupId='linked-id';
  const importFailure=storageHarness(null,{legacySnapshot:previous,failCurrent:true});
  assert.equal(importFailure.api.prepareCollectionStorage(),false);assert.equal(importFailure.disk(),null);
  assert.deepEqual(importFailure.legacy(),previous);assert.equal(importFailure.api.ready(),false);
  const h=storageHarness(null,{legacySnapshot:previous,failLegacy:true});
  assert.equal(h.api.prepareCollectionStorage(),false);assert.equal(h.api.ready(),false);
  assert.equal(h.disk().backupId,'linked-id');assert.deepEqual(h.legacy(),previous);
  assert.equal(h.api.saveTransactionRow(tx()),false);assert.equal(h.disk().rows.transactions.length,0);
  assert.equal(h.S.transactions.length,0);assert.equal(h.backupChanges(),0);assert.match(h.api.error(),/older backup connection/);
  h.allowLegacy();assert.equal(h.api.saveTransactionRow(tx()),true);
  assert.equal(h.legacy().backupId,null);assert.equal(h.disk().rows.transactions.length,1);assert.equal(h.backupChanges(),1);
});

test('v3 import evicts only the catalog cache and retries before retiring the legacy identity',()=>{
  const previous=legacy();previous.backupId='linked-id';
  const h=storageHarness(null,{legacySnapshot:previous,failCurrentOnce:true});
  assert.equal(h.api.prepareCollectionStorage(),true);
  assert.deepEqual(h.removed,['cache']);
  assert.equal(h.disk().backupId,'linked-id');
  assert.deepEqual(h.disk().rows.items,previous.rows.items);
  assert.equal(h.legacy().backupId,null);
  assert.equal(h.backupChanges(),0);
});

test('set renderer shows all holdings with legacy ownership filters while retaining page limit',()=>{
  const nodes=new Map(),$=selector=>{if(!nodes.has(selector))nodes.set(selector,{textContent:'',innerHTML:'',hidden:false});return nodes.get(selector);};
  const catalog=cards.map(card=>({card,name:'luffy',number:'st01001',terms:'',badge:{label:'Rare'}}));
  const S={setBrowse:{key:'group:regular',kind:'cards',ownership:'duplicates',query:'luffy',sort:'number',limit:96},
    catalogIndex:catalog,cards,catalogGroups:[],products:[]};
  let received;
  const context=vm.createContext({S,$,$$:()=>[],NAV,OQ_COMPLETION:P,completionSnapshot:()=>build([item('one',1),item('one',1,{colId:'trade'})]),
    readBrowseControls(){},renderBrowseGrid:(...args)=>{received=args;}});
  vm.runInContext(source.slice(source.indexOf('  function renderSetResults('),source.indexOf('  function renderCatalogCard('))+';this.render=renderSetResults;',context);
  context.render();assert.equal(received[1].length,2);assert.equal(received[4].get('one'),2);assert.equal(received[2],96);
  S.setBrowse.ownership='missing';context.render();assert.equal(received[1].length,2);
});

test('transaction form closes and confirms only after durable save, including detail feedback and explicit zero',()=>{
  for (const failed of [false,true]) {
    const h=storageHarness(legacy()),nodes=new Map(),handlers=new Map();
    const $=selector=>{if(!nodes.has(selector))nodes.set(selector,{value:'',textContent:'',dataset:{},open:false,closed:0,close(){this.closed++;}});return nodes.get(selector);};
    Object.assign(h.S,{byKey:{one:cards[0]}});
    $('#transaction-card').value='one';$('#transaction-type').value='buy';$('#transaction-qty').valueAsNumber=2;
    $('#transaction-date').value='2026-12-12';$('#transaction-total').value='0';$('#catalog-dialog').open=true;
    if(failed)h.fail();
    const context=vm.createContext({S:h.S,$,C:{...C,uid:()=> 'form-entry'},NAV,OQ_TRANSACTIONS:T,transactionEditing:null,
      catalogCardKey:'one',catalogPrinting:'Foil',transactionLabels:{buy:'Purchase'},
      transactionTime:()=>50,saveTransactionRow:h.api.saveTransactionRow,renderTransactions(){},transactionAmountLabel(){},
      on:(selector,event,handler)=>handlers.set(selector+':'+event,handler)});
    vm.runInContext(source.slice(source.indexOf('  function wireTransactions('),source.indexOf('  function renderLibrary('))+';wireTransactions();',context);
    handlers.get('#transaction-form:submit')({preventDefault(){}});
    if(failed){
      assert.equal($('#transaction-dialog').closed,0);assert.match($('#transaction-form-status').textContent,/Could not save/);
      assert.equal($('#catalog-transaction-status').textContent,'');assert.equal(h.S.transactions.length,0);
    }else{
      assert.equal($('#transaction-dialog').closed,1);assert.equal(h.S.transactions[0].total,0);
      assert.match($('#catalog-transaction-status').textContent,/Purchase saved/);
      assert.match($('#catalog-transaction-status').textContent,/quantities are unchanged/);
    }
  }
});

test('card editor identifies exact lot and refuses stale edits or a deleted destination', () => {
  const context = vm.createContext({C, sameBinder:(a,b) => String(a) === String(b)});
  vm.runInContext(source.slice(source.indexOf('  function editableHolding('), source.indexOf('  function wireHoldingEditor(')), context);
  const rows = [{id:'first', key:'same', qty:1}, {id:'second', key:'same', qty:1}];
  const binder = {id:'sell'};
  const disk = {items: structuredClone(rows), cols: [binder]};
  const original = JSON.stringify(rows[1]);
  const check = id => context.editableHolding(rows, id, original, disk, binder);
  assert.equal(check('second'), rows[1]);
  assert.equal(check('first'), null);
  disk.items[1].qty = 2;
  assert.equal(check('second'), null);
  disk.items[1].qty = 1;
  binder.deleted = 1;
  assert.equal(check('second'), null);
});
