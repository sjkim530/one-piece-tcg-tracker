/* One self-contained worksheet. Images are embedded JPEGs, never external URLs. */
const OQ_EXCEL = (() => {
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const ns = 'http://schemas.openxmlformats.org';
  const sheet = ns + '/spreadsheetml/2006/main';
  const rel = ns + '/officeDocument/2006/relationships';
  const utf8 = new TextEncoder();

  // JPEGs are already compressed. Use ZIP's stored mode and keep image Blobs
  // intact so large binders only need one extra image in memory for CRC-32.
  const crcTable = Uint32Array.from({length:256}, (_, n) => {
    for (let bit=0; bit<8; bit++) n = (n >>> 1) ^ (n & 1 ? 0xedb88320 : 0);
    return n;
  });

  async function zip(files) {
    const parts = [], directory = [];
    let offset = 0, size = 0;
    if (files.length >= 65535) throw Error('Too many images');
    for (const [path, content] of files) {
      const name = utf8.encode(path);
      const blob = typeof content === 'string' ? new Blob([content]) : content;
      let crc = -1;
      for (const byte of new Uint8Array(await blob.arrayBuffer())) {
        crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
      }
      // Local file header and central directory share the same 26-byte fields.
      const header = new DataView(new ArrayBuffer(30));
      header.setUint32(0,0x04034b50,true);
      header.setUint16(4,20,true);
      header.setUint16(12,33,true); // DOS 1980-01-01
      header.setUint32(14,~crc,true);
      header.setUint32(18,blob.size,true);
      header.setUint32(22,blob.size,true);
      header.setUint16(26,name.length,true);
      parts.push(header,name,blob);
      const record = new DataView(new ArrayBuffer(46));
      record.setUint32(0,0x02014b50,true);
      record.setUint16(4,20,true);
      new Uint8Array(record.buffer).set(new Uint8Array(header.buffer,4),6);
      record.setUint32(42,offset,true);
      directory.push(record,name);
      size += 46 + name.length;
      offset += 30 + name.length + blob.size;
      if (offset + size >= 0xffffffff) throw Error('Workbook too large');
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0,0x06054b50,true);
    end.setUint16(8,files.length,true);
    end.setUint16(10,files.length,true);
    end.setUint32(12,size,true);
    end.setUint32(16,offset,true);
    return new Blob([...parts,...directory,end], {type:mime});
  }

  function relationships(links) {
    return `<Relationships xmlns="${ns}/package/2006/relationships">` +
      links.map(([type,target],i) =>
        `<Relationship Id="rId${i+1}" Type="${rel}/${type}" Target="${target}"/>`).join('') +
      '</Relationships>';
  }

  function row(n, values) {
    const cells = values.map((value,i) => {
      if (i===3 && Number.isSafeInteger(value)) return `<c r="D${n}" t="n" s="2"><v>${value}</v></c>`;
      // Inline strings preserve card codes and prevent formula evaluation.
      const text = String(value ?? '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g,'')
        .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
      return `<c r="${'ABCD'[i]}${n}" t="inlineStr" s="${n===1?1:2}"><is><t>${text}</t></is></c>`;
    });
    return `<row r="${n}" ht="${n===1?24:110}" customHeight="1">${cells.join('')}</row>`;
  }

  function picture(id, rowIndex) {
    // Offsets and dimensions in EMUs, 9,525 per pixel at 96 dpi.
    return `<oneCellAnchor>
      <from><col>0</col><colOff>95250</colOff><row>${rowIndex}</row><rowOff>57150</rowOff></from>
      <ext cx="914400" cy="1276350"/>
      <pic>
        <nvPicPr><cNvPr id="${id}" name="Card ${id}"/><cNvPicPr/></nvPicPr>
        <blipFill><a:blip r:embed="rId${id}"/><a:stretch><a:fillRect/></a:stretch></blipFill>
        <spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></spPr>
      </pic><clientData/>
    </oneCellAnchor>`;
  }

  function build(entries) {
    const files = [], anchors = [], images = [];
    const rows = [row(1,['Card image','Name','Card number','Quantity'])];
    entries.forEach(({image,title,number,qty},i) => {
      rows.push(row(i+2,[image?'':'Image unavailable',title,number,qty]));
      if (!image) return;
      const id = images.length + 1;
      const path = 'media/card' + id + '.jpg';
      files.push(['xl/' + path,image]);
      images.push(['image','../' + path]);
      anchors.push(picture(id,i+1));
    });
    const drawing = images.length > 0;
    files.push(['[Content_Types].xml',`<Types xmlns="${ns}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Default Extension="jpg" ContentType="image/jpeg"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.main+xml"/>
      <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
      ${drawing?'<Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>':''}
    </Types>`]);
    files.push(['_rels/.rels',relationships([['officeDocument','xl/workbook.xml']])]);
    files.push(['xl/workbook.xml',`<workbook xmlns="${sheet}" xmlns:r="${rel}">
      <sheets><sheet name="Cards" sheetId="1" r:id="rId1"/></sheets></workbook>`]);
    files.push(['xl/_rels/workbook.xml.rels',relationships([['worksheet','worksheets/sheet1.xml'],['styles','styles.xml']])]);
    files.push(['xl/styles.xml',`<styleSheet xmlns="${sheet}">
      <fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts>
      <fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>
      <borders count="1"><border/></borders>
      <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="3">
        <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
        <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment vertical="center"/></xf>
        <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>
      </cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
    </styleSheet>`]);
    files.push(['xl/worksheets/sheet1.xml',`<worksheet xmlns="${sheet}" xmlns:r="${rel}">
      <sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>
      <cols><col min="1" max="1" width="17" customWidth="1"/><col min="2" max="2" width="28" customWidth="1"/><col min="3" max="4" width="16" customWidth="1"/></cols>
      <sheetData>${rows.join('')}</sheetData>
      ${drawing?'<drawing r:id="rId1"/>':''}
    </worksheet>`]);
    if (drawing) {
      files.push(['xl/worksheets/_rels/sheet1.xml.rels',relationships([['drawing','../drawings/drawing1.xml']])]);
      files.push(['xl/drawings/drawing1.xml',`<wsDr xmlns="${ns}/drawingml/2006/spreadsheetDrawing" xmlns:a="${ns}/drawingml/2006/main" xmlns:r="${rel}">${anchors.join('')}</wsDr>`]);
      files.push(['xl/drawings/_rels/drawing1.xml.rels',relationships(images)]);
    }
    return zip(files);
  }
  return {build};
})();
if (typeof module !== 'undefined') module.exports = OQ_EXCEL;
