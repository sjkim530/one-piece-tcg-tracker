const {test} = require('node:test');
const assert = require('node:assert/strict');
const gallery = require('./card-export.js');

test('artwork uses a separate stable cache entry from the gallery image', () => {
  const src='https://tcgplayer-cdn.tcgplayer.com/product/733596_400w.jpg';
  assert.equal(gallery.artworkUrl(src),src+'?export=1');
  assert.equal(gallery.artworkUrl(src+'?export=1'),src+'?export=1');
  assert.equal(gallery.artworkUrl('https://example.org/image.jpg'),'https://example.org/image.jpg');
});

test('export keeps distinct artwork and strips private holdings', () => {
  const row = {it:{key:'a',price:300},card:{id:1,card_image:'https://example.org/a.jpg'},title:'Kalifa (Alternate Art)',number:'OP18-100'};
  const entries = gallery.cards([row,row,{...row,card:{id:2},title:'Kalifa'}]);
  assert.deepEqual(entries,[
    {image:'https://example.org/a.jpg',title:row.title,number:row.number},
    {image:'',title:'Kalifa',number:row.number}
  ]);
});

test('Excel CSV quotes fields and protects against formula interpretation', () => {
  assert.equal(gallery.csv([{image:'',title:'=a,"b"',rarity:'R',number:'OP18-100'}]),
    '\uFEFF"Card image","Name","Card number"\r\n"","\'=a,""b""","OP18-100"\r\n');
});

test('PDF cross references point to each object across binary page streams', async () => {
  const jpeg = new Blob([Uint8Array.of(255,216,0,255,217)]);
  const raw = Buffer.from(await gallery.pdf([jpeg,jpeg]).arrayBuffer()).toString('latin1');
  assert.match(raw,/\/Count 2 \/Kids \[4 0 R 6 0 R\]/);
  const lines = raw.slice(Number(/startxref\n(\d+)/.exec(raw)[1])).split('\n');
  assert.equal(lines[0],'xref');
  for(let id=1;id<=7;id++){
    const offset = Number(lines[id+2].slice(0,10));
    assert.equal(raw.slice(offset,offset+7),id+' 0 obj');
  }
});
