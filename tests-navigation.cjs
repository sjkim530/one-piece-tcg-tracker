/* Routing and source-group identity using compact representative feed fixtures; no browser/network. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const NAV = require('./navigation');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const app = read('app.js');
// Representative real-schema identities, deliberately independent of untracked mockapi/.
const fixtureGroups=[
  [24305,'PRB-02','Premium Booster 2'],[24637,'OP15-EB04','Carrying On His Will'],
  [24545,'EB-03-04','Extra Booster'],[24708,'SD01','Starter Deck Set'],[24306,'LT-01','Learn Together Deck Set'],
  [17659,'ST01 PRE','Straw Hat Crew Prerelease'],[3189,'ST01','Straw Hat Crew'],[24834,'OP18 RE','OP18 Release Event']
].map(([groupId,abbreviation,name])=>({groupId,abbreviation,name,publishedOn:'2026-01-01T00:00:00'}));
const csvHead='productId,name,extNumber,extRarity,extCardType,subTypeName,marketPrice';
const fixtureRows={24305:'653834,Cross Guild (Alternate Art),OP09-057,R,Event,Foil,278.32',
  3189:'288228,Monkey.D.Luffy,ST01-001,L,Leader,Normal,1',
  17659:'412113,Monkey.D.Luffy (Prerelease),ST01-001,L,Leader,Foil,2'};
function sourceHarness() {
  const context = vm.createContext({ location: new URL('http://localhost/'), localStorage: { getItem: () => null },
    fetch: async url => {
      const id=String(url).split('/').at(-1);
      if(id==='groups')return new Response(JSON.stringify({results:fixtureGroups}));
      if(!fixtureRows[id])throw new Error('Unexpected fixture request '+url);
      return new Response(csvHead+'\n'+fixtureRows[id]);
    } });
  context.window = context;
  vm.runInContext(read('data.js') + '\n' + read('source.js'), context);
  return { SRC: context.SRC, sets: vm.runInContext('OQ_DATA.SETS', context) };
}
function node(extra = {}) {
  return { value: '', textContent: '', innerHTML: '', dataset: {}, attrs: {}, children: [], hidden: false,
    setAttribute(k,v) { this.attrs[k]=v; }, removeAttribute(k) { delete this.attrs[k]; }, focus() {},
    classList: { toggle(k,v) { this[k]=v; } }, ...extra };
}
function routesHarness() {
  const nodes = new Map(), renders = [], entries = [], listeners = {}, scrolls = [];
  const $ = selector => { if (!nodes.has(selector)) nodes.set(selector,node()); return nodes.get(selector); };
  const tabs = ['library','collection','signals','more'].map(route => node({dataset:{tab:route}}));
  tabs.splice(2,0,node({dataset:{action:'scan'}}));
  const views = Object.keys(NAV.routes).map(route => node({dataset:{view:route}}));
  const state = {tab:'library',cards:[],catalogGroups:[],products:[],catalogScope:null,catalogReturn:'library'};
  const history = { state:null, pushState(value) { this.state=value;entries.push(value); }, replaceState(value) { this.state=value;entries.push(value); } };
  const context = vm.createContext({ NAV, S:state, $, $$:selector => selector==='#tabs button'?tabs:views,
    document:{body:{dataset:{}}}, window:{history,scrollY:0,scrollTo(options){scrolls.push(options.top);},addEventListener(type,fn){listeners[type]=fn;}}, location:{href:'http://localhost/'},
    renderActive:()=>renders.push(state.tab),wireCollapsibles(){},renderCatalogResults(){},catalogFilters:['set','rarity','type','color'],CATALOG_PAGE:48 });
  const start=app.indexOf('  function switchTab('),end=app.indexOf('  function renderActive(',start);
  const open=app.slice(app.indexOf('  function openLibraryGroup('),app.indexOf('  function renderCatalog()'));
  const pop=app.slice(app.indexOf("    window.addEventListener('popstate'"),app.indexOf("    document.addEventListener('keydown'",app.indexOf("    window.addEventListener('popstate'")));
  vm.runInContext('let catalogLimit=48;\n'+app.slice(start,end)+'\n'+open+'\n'+pop+'\nthis.api={switchTab,openLibraryGroup,openCatalogSearch};',context);
  return { ...context.api,S:state,$,tabs,views,history,entries,renders,scrolls,pop:entry=>{history.state=entry;listeners.popstate({state:entry});},context };
}

test('display categories preserve actual catalog group membership, including mixed boosters and deck sets', async () => {
  const {SRC,sets}=sourceHarness();
  const groups=await SRC.buildSets(sets);
  const byId=id=>groups.find(g=>String(g.group)===String(id));
  for(const[id,expected]of [[24305,'Special'],[24637,'Main'],[24545,'Main'],[24708,'Starter'],[24306,'Starter'],[17659,'Starter'],[24834,'Promo']]) {
    const group=byId(id);assert.ok(group,'fixture group '+id);
    assert.equal(NAV.category({...group,name:group.catalogName}),expected,group.catalogName);
  }
  assert.equal(NAV.category({abbreviation:'XY99',name:'Unannounced new group',kind:'promo'}),'Special');
  assert.equal(NAV.category({abbreviation:'OP-CS',name:'Collection Sets',kind:'promo'}),'Special');
});

test('PRB reprints and regular/prerelease starter cards retain product IDs, numbers, finishes and exact source groups', async () => {
  const {SRC,sets}=sourceHarness(),groups=await SRC.buildSets(sets);
  const load=async id=>SRC.loadSet(groups.find(g=>String(g.group)===String(id)));
  const prb=await load(24305),regular=await load(3189),pre=await load(17659);
  const cross=prb.cards.find(c=>String(c.id)==='653834');
  assert.equal(cross.card_set_id,'OP09-057');assert.equal(cross.groupId,'24305');assert.equal(cross.set_id,'PRB-02');
  assert.equal(NAV.matchesGroup(cross,'group:24305'),true);assert.equal(NAV.matchesGroup(cross,'group:23589'),false);
  const a=regular.cards.find(c=>String(c.id)==='288228'),b=pre.cards.find(c=>String(c.id)==='412113');
  assert.ok(a&&b);assert.equal(a.card_set_id,b.card_set_id);assert.equal(a.set_id,b.set_id);
  assert.notEqual(NAV.groupKey(a),NAV.groupKey(b));assert.equal(a.id,'288228');assert.equal(b.id,'412113');
  assert.equal(typeof a.printing,'string');assert.equal(typeof b.printing,'string');
});

test('library counts unique card products and sealed listings separately without synthesizing release dates or groups', () => {
  const groups=[{group:'a',name:'Promo A',abbreviation:'OP-PR',kind:'promo'},{group:'b',name:'Promo B',abbreviation:'OP18 RE',kind:'promo'},
    {group:'c',name:'Collection Sets',abbreviation:'OP-CS',kind:'promo'},{group:'d',name:'Unknown',abbreviation:'XY',failed:true}];
  const cards=[{id:1,set_id:'PROMO',groupId:'a',printing:'Foil'},{id:1,set_id:'PROMO',groupId:'a',printing:'Foil'},
    {id:2,set_id:'PROMO',groupId:'b',printing:'Normal',alt_printing:{printing:'Foil'}}];
  const products=[{id:3,set_id:'PROMO',groupId:'c',name:'Gift bundle'},{id:4,set_id:'PROMO',name:'Unattributed old gift'}];
  const before=JSON.stringify({cards,products,groups});
  const rows=NAV.libraryRows(cards,groups,products),get=key=>rows.find(r=>r.key===key);
  assert.equal(get('group:a').cardCount,1);assert.equal(get('group:b').cardCount,1);
  assert.equal(get('group:c').cardCount,0);assert.equal(get('group:c').productCount,1);assert.equal(get('group:d').failed,true);
  assert.equal(rows.length,4);assert.ok(rows.every(r=>!Object.hasOwn(r,'releaseDate')));
  assert.equal(JSON.stringify({cards,products,groups}),before,'grouping cannot mutate holdings/catalog inputs');
});

test('old cached promo provenance stays separate and still matches after numeric group metadata arrives', () => {
  const a={id:1,set_id:'PROMO',originSet:'OP-PR',set_name:'Promotion Cards'},b={id:2,set_id:'PROMO',originSet:'OP18 RE',set_name:'Release Event'};
  const rows=NAV.libraryRows([a,b]);assert.equal(rows.length,2);assert.ok(rows.every(r=>r.saved&&r.groupId===null));
  assert.equal(NAV.matchesGroup({...a,groupId:'new'},NAV.groupKey(a)),true);
  assert.equal(NAV.matchesGroup(b,NAV.groupKey(a)),false);
});

test('primary routing keeps the new Sets library distinct from Opening Analysis and every legacy tool reachable', () => {
  const h=routesHarness();
  h.switchTab('library');assert.equal(h.$('#shell-title').textContent,'Sets');
  assert.equal(h.tabs.filter(b=>b.attrs['aria-current']==='page').length,1);
  h.switchTab('sets');assert.equal(h.S.tab,'sets');assert.equal(h.$('#shell-title').textContent,'Opening Analysis');
  assert.equal(h.tabs.find(b=>b.dataset.tab==='more').attrs['aria-current'],'page');
  for(const route of ['watchlist','rip','settings','collection','signals']){h.switchTab(route);assert.equal(h.renders.at(-1),route);}
  h.switchTab('unknown');assert.equal(h.S.tab,'library');
  const html=read('index.html');
  for(const route of ['watchlist','rip','sets','settings'])assert.match(html,new RegExp('data-route="'+route+'"'));
  assert.match(html,/id="nav-scan"[^>]*data-action="scan"/);assert.doesNotMatch(html,/id="nav-toggle"/);
});

test('exact-group entry clears only catalog filters and browser Back restores its own return destination', () => {
  const h=routesHarness(),oldGroups=h.S.catalogGroups,collections=[{id:'keep',name:'Keeping'}];h.S.cols=collections;
  h.S.cards=[{id:1,groupId:'a',set_id:'PROMO',set_name:'Promo A'}];h.S.catalogGroups=[{group:'a',name:'Promo A',abbreviation:'OP-PR'}];
  h.switchTab('collection');h.openCatalogSearch();const fromCollection=h.history.state;
  assert.equal(fromCollection.oqReturn,'collection');
  h.switchTab('library');h.context.window.scrollY=540;h.$('#catalog-query').value='unrelated';h.openLibraryGroup('group:a');const fromSets=h.history.state;
  assert.equal(h.$('#catalog-query').value,'');assert.equal(h.$('#catalog-set').value,'scope:group:a');assert.equal(fromSets.oqReturn,'library');
  h.pop(fromCollection);assert.equal(h.S.tab,'catalog');assert.equal(h.$('#shell-back').attrs['aria-label'],'Back to Collection');
  h.pop(fromSets);assert.equal(h.S.catalogScope,'group:a');assert.equal(h.$('#shell-back').attrs['aria-label'],'Back to Sets');
  h.context.window.scrollY=0;h.switchTab('library');assert.equal(h.scrolls.at(-1),540,'return restores Sets scroll');
  assert.equal(h.S.cols,collections);assert.equal(collections[0].name,'Keeping');assert.equal(oldGroups.length,0);
});

test('actual catalog renderer applies source-group filters rather than shared PROMO IDs or printed-number prefixes', () => {
  const nodes=new Map(),$=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
  const cards=[{id:'prb',groupId:'24305',set_id:'PRB-02',card_set_id:'OP09-057',card_name:'Cross Guild',market_price:3},
    {id:'regular',groupId:'23589',set_id:'OP-09',card_set_id:'OP09-057',card_name:'Cross Guild',market_price:1}];
  const context=vm.createContext({NAV,$,S:{catalogIndex:cards.map(card=>({card,badge:{label:'Rare'},name:'cross guild',number:'OP09057',title:card.card_name}))},
    catalogFilters:['set','rarity','type','color'],catalogLimit:48,searchWords:v=>String(v||'').toLowerCase(),hasColor:()=>true,
    esc:v=>String(v??''),E:{cardKey:c=>c.id},cardArt:()=>'',rarityChip:()=>'',catalogPrice:v=>String(v),setName:v=>v});
  vm.runInContext(app.slice(app.indexOf('  function renderCatalogResults('),app.indexOf('  function renderCatalogCard('))+'\nthis.render=renderCatalogResults;',context);
  $('#catalog-set').value='scope:group:24305';$('#catalog-sort').value='name';context.render();
  assert.match($('#catalog-grid').innerHTML,/data-key="prb"/);assert.doesNotMatch($('#catalog-grid').innerHTML,/data-key="regular"/);
});

test('library renders failed metadata as unavailable and sealed-only groups without fake completion', () => {
  const nodes=new Map(),$=selector=>{if(!nodes.has(selector))nodes.set(selector,node());return nodes.get(selector);};
  const S={cards:[],products:[{id:1,groupId:'sealed'}],libraryCategory:'Special',catalogFeed:{partial:true},catalogGroups:[
    {group:'failed',name:'New group',abbreviation:'XY',failed:true},{group:'sealed',name:'Collection Sets',abbreviation:'OP-CS'}]};
  const context=vm.createContext({NAV,S,$,$$:()=>[],esc:v=>String(v??'')});
  vm.runInContext(app.slice(app.indexOf('  function renderLibrary('),app.indexOf('  function openLibraryGroup('))+'\nthis.render=renderLibrary;',context);context.render();
  assert.match($('#library-list').innerHTML,/Card listings unavailable/);assert.match($('#library-list').innerHTML,/1 sealed listings/);assert.match($('#library-list').innerHTML,/Sealed products only; no cards to browse/);
  assert.doesNotMatch($('#library-list').innerHTML,/0%|0\/0|Released|release date/);
});
