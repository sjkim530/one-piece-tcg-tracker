/* Deterministic browsing behavior; only tracked source files, no network/fixtures. */
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const NAV=require('./navigation');
const row=(id,number,name,extra={})=>({card:{id,groupId:'prb',card_set_id:number,card_name:name,market_price:2,...extra},
  number:NAV.words(number).replace(/ /g,''),name:NAV.words(name),terms:NAV.words(extra.rulesText || ''),badge:{label:extra.rarity || 'Rare'}});
const fixtures=[row('1','OP09-057','Cross Guild'),row('2','OP09-010','Monkey.D.Luffy'),row('3','OP09-002','Boa Hancock',{rulesText:'Monkey.D.Luffy cannot attack'}),
  row('4','OP09-057','Cross Guild',{groupId:'op09',market_price:0})];

test('name/number search never silently falls back to unrelated rules text',()=>{
  assert.deepEqual(NAV.browseRows(fixtures,{query:'luffy'}).map(x=>x.row.card.id),['2']);
  const optIn=NAV.browseRows(fixtures,{query:'luffy',includeText:true,sort:'match'});
  assert.deepEqual(optIn.map(x=>x.row.card.id),['2','3']);assert.equal(optIn[1].textOnly,true);
  assert.equal(NAV.browseRows(fixtures,{query:'cannot'}).length,0);
  assert.equal(NAV.browseRows(fixtures,{query:'OP09-057'}).length,2);
});

test('group scoping, card filters and natural number order remain independent of printed prefixes',()=>{
  const result=NAV.browseRows(fixtures,{group:'group:prb',sort:'number'});
  assert.deepEqual(result.map(x=>x.row.card.card_set_id),['OP09-002','OP09-010','OP09-057']);
  assert.deepEqual(NAV.browseRows(fixtures,{query:'Cross Guild',group:'group:op09'}).map(x=>x.row.card.id),['4']);
  const colored=[row('r','OP01-001','A',{card_color:'Red/Green',card_type:'Character',rarity:'Super Rare'})];
  assert.equal(NAV.browseRows(colored,{color:'Green',type:'Character',rarity:'Super Rare'}).length,1);
  assert.equal(NAV.browseRows(colored,{rarity:'Rare'}).length,0);
});

test('price sorts put unavailable prices last and never synthesize zero-priced market quotes',()=>{
  const rows=[row('1','OP01-001','A',{market_price:null}),row('2','OP01-002','B',{market_price:7}),row('3','OP01-003','C',{market_price:1})];
  assert.deepEqual(NAV.browseRows(rows,{sort:'price-low'}).map(x=>x.row.card.id),['3','2','1']);
  assert.deepEqual(NAV.browseRows(rows,{sort:'price-high'}).map(x=>x.row.card.id),['2','3','1']);
});

test('sealed renderer only shows the selected exact group and validates outgoing URL schemes',()=>{
  const app=fs.readFileSync(require.resolve('./app.js'),'utf8'),nodes=new Map();
  const $=s=>{if(!nodes.has(s))nodes.set(s,{value:'',textContent:'',innerHTML:'',hidden:false,children:[]});return nodes.get(s);};
  const S={setBrowse:{key:'group:a',kind:'sealed',query:'',sort:'name',limit:48},products:[
    {id:'a',groupId:'a',name:'A Box',market_price:null,buy_url:'javascript:alert(1)'},
    {id:'b',groupId:'b',name:'Other group',market_price:4},
    {id:'c',groupId:'a',name:'C Box',market_price:7,buy_url:'https://www.tcgplayer.com/product/123'}]};
  const context=vm.createContext({NAV,S,$,$$:()=>[],readBrowseControls(){},searchWords:NAV.words,esc:v=>String(v??'').replace(/"/g,'&quot;'),E:{money:v=>'$'+v}});
  vm.runInContext(app.slice(app.indexOf('  function renderSetResults('),app.indexOf('  function renderCatalogCard('))+';this.render=renderSetResults;',context);
  context.render();const html=$('#set-grid').innerHTML;
  assert.match(html,/A Box/);assert.match(html,/Unpriced/);assert.match(html,/C Box/);
  assert.doesNotMatch(html,/Other group|javascript:|\$0/);assert.match(html,/rel="noopener noreferrer"/);
  assert.equal($('#set-count').textContent,'');
});

test('Search and set page expose separate controls while preserving existing details and scanner entry points',()=>{
  const html=fs.readFileSync(require.resolve('./index.html'),'utf8');
  assert.match(html,/data-view="set"/);assert.match(html,/id="catalog-text"/);
  assert.doesNotMatch(html,/Explore the|id="featured-cards"/);
  for(const id of ['set-query','catalog-query','set-grid','catalog-grid','catalog-dialog','scan-open','nav-scan']) {
    assert.ok(html.includes('id="'+id+'"'),id);
  }
});


test('unnumbered DON products sort after numbered cards without displaying internal product IDs',()=>{
  const rows=[row('456059','456059','DON!! Card',{rarity:'DON'}),row('2','OP01-003','Luffy'),row('3','OP01-002','Zoro')];
  assert.deepEqual(NAV.browseRows(rows,{sort:'number'}).map(x=>x.row.card.id),['3','2','456059']);
  assert.equal(NAV.printedNumber(rows[0].card),'');assert.equal(NAV.printedNumber(rows[1].card),'OP01-003');
  const app=fs.readFileSync(require.resolve('./app.js'),'utf8');
  const context=vm.createContext({NAV,E:{cardKey:c=>c.id,money:v=>'$'+v},esc:String,cardArt:()=>'',lastSoldReference:()=>''});
  vm.runInContext(app.slice(app.indexOf('  function browseCardTile('),app.indexOf('  function renderBrowseGrid('))+';this.tile=browseCardTile;',context);
  const don=context.tile({...rows[0],title:'DON!! Card'},false,true);
  assert.match(don,/>DON!!<\/span>/);assert.doesNotMatch(don,/>456059<\/span>/);
  const pre=context.tile({...rows[1],sourceCode:'ST-01 PRE',title:'Luffy'},false,true);
  assert.match(pre,/ST-01 PRE/);assert.doesNotMatch(context.tile({...rows[1],sourceCode:'ST-01 PRE',title:'Luffy'},false,false),/ST-01 PRE/);
});


test('empty set tabs distinguish absent catalog listings, failed groups and filtered-out results',()=>{
  const app=fs.readFileSync(require.resolve('./app.js'),'utf8'),nodes=new Map();
  const $=s=>{if(!nodes.has(s))nodes.set(s,{textContent:'',innerHTML:'',hidden:false});return nodes.get(s);};
  const S={cards:[],catalogIndex:[],catalogGroups:[{group:'a',name:'Collection Sets',abbreviation:'OP-CS'}],
    setBrowse:{key:'group:a',kind:'cards',query:'',sort:'name',limit:48},products:[{id:'box',groupId:'a',name:'A Box'}]};
  const context=vm.createContext({NAV,S,$,$$:()=>[],readBrowseControls(){},searchWords:NAV.words,esc:String,E:{money:String},
    OQ_COMPLETION:require('./collection-progress'),completionSnapshot:()=>({copies:new Map()}),
    renderBrowseGrid(prefix,matches){$('#set-grid').innerHTML=matches.length ? 'Cards':'Filtered-out matches';}});
  vm.runInContext(app.slice(app.indexOf('  function renderSetResults('),app.indexOf('  function renderCatalogCard('))+';this.render=renderSetResults;',context);
  context.render();assert.match($('#set-grid').innerHTML,/No card listings available/);assert.match($('#set-grid').innerHTML,/Sealed tab/);
  S.catalogGroups[0].failed=true;context.render();assert.match($('#set-grid').innerHTML,/could not refresh/);
  S.catalogGroups[0].failed=false;S.cards=[{id:'card',groupId:'a'}];S.catalogIndex=[row('card','OP01-001','Luffy',{groupId:'a'})];S.products=[];
  S.setBrowse.kind='sealed';context.render();assert.match($('#set-grid').innerHTML,/No sealed product listings available/);assert.match($('#set-grid').innerHTML,/Cards tab/);
  S.setBrowse.kind='cards';S.setBrowse.query='Zoro';context.render();assert.equal($('#set-grid').innerHTML,'Filtered-out matches');
});

test('printed rarities and sets combine within groups and intersect across traits', () => {
  const cards = ['SR','SP','R','SR'].map((text,i)=>({
    ...row(i,'OP01-001','Example',{groupId:i?'a':'b',card_color:i===3?'Green':'Red/Blue',attribute:'Strike/Slash'}),
    badge:{text,star:i===0,label:i===0?'Alternate Art':'Regular'}
  }));
  const filters={group:['group:a','group:b'],rarity:['SR','SP'],color:['Red','Yellow'],attribute:['Slash']};
  assert.deepEqual(NAV.browseRows(cards,filters).map(x=>x.row.card.id),[0,1]);
  assert.deepEqual(NAV.browseRows(cards,{...filters,variant:['Alternate']}).map(x=>x.row.card.id),[0]);
  assert.equal(NAV.browseRows(cards,{rarity:[],color:[],group:[]}).length,4);
});

test('catalog refresh keeps active choices visible and removes obsolete filters once data loads', () => {
  const app = fs.readFileSync(require.resolve('./app.js'), 'utf8');
  const state = {rarity: ['SP'], query: ''};
  const panel = {};
  const context = vm.createContext({NAV, S: {setBrowse:state}, $:()=>panel, esc:String});
  vm.runInContext(app.slice(app.indexOf('  function filterGroup('),app.indexOf('  function restoreBrowseControls(')),context);
  context.browseOptions('set', []);
  assert.deepEqual(state.rarity, ['SP']);
  const cards = [{...fixtures[0], badge:{text:'SR'}}];
  context.browseOptions('set', cards);
  assert.equal(state.rarity.length, 0);
  assert.doesNotMatch(panel.innerHTML, /aria-pressed="true"/);
  assert.equal(NAV.browseRows(cards,state).length, 1);
  state.rarity = ['SR','SP'];
  context.browseOptions('set', cards);
  assert.deepEqual([...state.rarity], ['SR']);
  assert.match(panel.innerHTML, /value="SR" aria-pressed="true"/);
});

test('Event Manga distinguishes specific alternate and parallel prints from regulars and other Event art',()=>{
  const events=[653834,634303,617054,685430,734013].map((id,i)=>({
    ...row(id,['OP09-057','OP09-057','OP10-019','OP15-078','OP18-096'][i],
      i===1?'Cross Guild (Reprint)':'Card (Alternate Art)', {card_type:'Event'}),
    badge:{text:'R',star:i!==1}
  }));
  const hits=NAV.browseRows(events,{variant:['Event Manga']});
  assert.deepEqual(hits.map(x=>x.row.card.id),[653834,617054,734013]);
  assert.equal(NAV.browseRows(events,{variant:['Event Manga','Alternate']}).length,4);
});
