const {test} = require('node:test');
const assert = require('node:assert/strict');
const {crc32} = require('node:zlib');
const {build} = require('./excel-export.js');

// Follow the ZIP central directory as a spreadsheet reader would.
async function parts(entries) {
  const workbook = await build(entries);
  assert.equal(workbook.type,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const bytes = Buffer.from(await workbook.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end),0x06054b50);
  let pos = bytes.readUInt32LE(end+16);
  const files = {};
  for (let i=0; i<bytes.readUInt16LE(end+10); i++) {
    assert.equal(bytes.readUInt32LE(pos),0x02014b50);
    const local = bytes.readUInt32LE(pos+42);
    assert.equal(bytes.readUInt32LE(local),0x04034b50);
    const length = bytes.readUInt16LE(pos+28);
    const path = bytes.toString('utf8',pos+46,pos+46+length);
    const start = local + 30 + length;
    const data = bytes.subarray(start,start+bytes.readUInt32LE(pos+24));
    assert.equal(crc32(data),bytes.readUInt32LE(pos+16));
    files[path] = path.endsWith('.jpg') ? data : data.toString();
    pos += 46 + length;
  }
  assert.equal(pos,end);
  return files;
}

test('Excel embeds artwork against the correct rows even across missing images', async () => {
  const jpeg = Buffer.from([255,216,0,255,217]);
  const image = new Blob([jpeg], {type:'image/jpeg'});
  const files = await parts([
    {image,title:'Kalifa (Alternate Art)',number:'OP18-100',qty:5,rarity:'Secret Rare',paid:999},
    {image:null,title:'=1+2 & <text>',number:'000',qty:12},
    {image,title:'Kuro',number:'OP15-025',qty:1}
  ]);
  assert.deepEqual(files['xl/media/card1.jpg'],jpeg);
  assert.deepEqual(files['xl/media/card2.jpg'],jpeg);
  const drawing = files['xl/drawings/drawing1.xml'];
  assert.deepEqual(drawing.match(/<row>\d+<\/row>/g),['<row>1</row>','<row>3</row>']);
  assert.match(drawing,/r:embed="rId2"/);
  assert.match(files['xl/drawings/_rels/drawing1.xml.rels'],/Id="rId2".*Target="\.\.\/media\/card2.jpg"/);
  const sheet = files['xl/worksheets/sheet1.xml'];
  assert.match(sheet,/Kalifa \(Alternate Art\)/);
  assert.match(sheet,/OP18-100/);
  assert.match(sheet,/<t>Quantity<\/t>/);
  assert.match(sheet,/<c r="D2" t="n"[^>]*><v>5<\/v>/);
  assert.match(sheet,/<c r="D3" t="n"[^>]*><v>12<\/v>/);
  assert.match(sheet,/=1\+2 &amp; &lt;text&gt;/);
  assert.doesNotMatch(sheet,/Rarity|Secret Rare|999|<f>/);
});

test('Excel omits drawing references when no artwork is available', async () => {
  const files = await parts([{image:null,title:'Kuro',number:'OP15-025',qty:1}]);
  assert.doesNotMatch(files['xl/worksheets/sheet1.xml'],/<drawing/);
  assert.doesNotMatch(files['[Content_Types].xml'],/drawing1/);
});
