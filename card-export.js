/* A shareable snapshot of the displayed binder. No private holding fields. */
const OQ_EXPORT = (() => {
  const width = 1200, height = 1650, perPage = 9;

  function cards(rows) {
    const products = new Map();
    for (const { it, card, title, number, qty } of rows) {
      const key = String(card?.id ?? it.key);
      if (!products.has(key)) {
        const image = card?.card_image || '';
        products.set(key, { image: /^https:\/\//i.test(image) ? image : '', title, number, qty:0 });
      }
      products.get(key).qty += qty;
    }
    return [...products.values()];
  }

  function csv(entries) {
    const quote = value => {
      if (Number.isSafeInteger(value)) return String(value);
      const text = String(value ?? '');
      const safe = /^\s*[=+@-]/.test(text) ? "'" + text : text;
      return '"' + safe.replaceAll('"', '""') + '"';
    };
    const rows = [['Card image','Name','Card number','Quantity'],
      ...entries.map(c => [c.image,c.title,c.number,c.qty])];
    return '\uFEFF' + rows.map(row => row.map(quote).join(',')).join('\r\n') + '\r\n';
  }

  // Each page is a single JPEG. Byte offsets include the binary image streams.
  function pdf(pages) {
    const parts = [], offsets = [0];
    let length = 0;
    function append(data) {
      parts.push(data);
      length += typeof data === 'string' ? data.length : data.size;
    }
    function object(id, body, stream) {
      offsets[id] = length;
      append(id + ' 0 obj\n<< ' + body);
      if (stream) {
        append(' /Length ' + stream.size + ' >>\nstream\n');
        append(stream);
        append('\nendstream');
      } else append(' >>');
      append('\nendobj\n');
    }
    append('%PDF-1.4\n');
    object(1, '/Type /Catalog /Pages 2 0 R');
    object(2, '/Type /Pages /Count ' + pages.length + ' /Kids [' + pages.map((_,i)=> (4+i*2)+' 0 R').join(' ') + ']');
    object(3, '', new Blob(['q 576 0 0 792 0 0 cm /Art Do Q']));
    pages.forEach((jpeg,i) => {
      const id = 4+i*2;
      object(id, '/Type /Page /Parent 2 0 R /MediaBox [0 0 576 792] /Contents 3 0 R /Resources << /XObject << /Art '+(id+1)+' 0 R >> >>');
      object(id+1, '/Type /XObject /Subtype /Image /Width '+width+' /Height '+height+' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode', jpeg);
    });
    const start = length;
    append('xref\n0 '+offsets.length+'\n0000000000 65535 f \n');
    for (const offset of offsets.slice(1)) append(String(offset).padStart(10,'0')+' 00000 n \n');
    append('trailer\n<< /Size '+offsets.length+' /Root 1 0 R >>\nstartxref\n'+start+'\n%%EOF\n');
    return new Blob(parts, {type:'application/pdf'});
  }

  function artworkUrl(image) {
    // Chrome may reuse the gallery's opaque <img> response for a canvas
    // request. Keep a separate, stable cache entry for CORS-enabled artwork.
    const url = new URL(image);
    if (url.hostname === 'tcgplayer-cdn.tcgplayer.com') url.searchParams.set('export','1');
    return url.href;
  }

  async function artwork(image, signal) {
    const response = await fetch(artworkUrl(image), {
      mode:'cors', credentials:'omit', signal:AbortSignal.any([signal,AbortSignal.timeout(15000)])
    });
    if (!response.ok) throw Error('Artwork unavailable');
    return createImageBitmap(await response.blob());
  }

  async function thumbnail(card, signal) {
    let bitmap;
    try {
      bitmap = await artwork(card.image, signal);
      const canvas = document.createElement('canvas');
      canvas.width=240; canvas.height=336;
      const ctx=canvas.getContext('2d');
      ctx.fillStyle='white'; ctx.fillRect(0,0,240,336);
      const scale=Math.min(240/bitmap.width,336/bitmap.height);
      const w=bitmap.width*scale, h=bitmap.height*scale;
      ctx.drawImage(bitmap,(240-w)/2,(336-h)/2,w,h);
      return await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.9));
    } catch {
      signal.throwIfAborted();
      return null;
    } finally {
      bitmap?.close();
    }
  }

  async function workbook(entries, signal, progress) {
    const rows=[];
    for (let i=0;i<entries.length;i+=perPage) {
      signal.throwIfAborted();
      progress('Preparing images '+Math.min(i+perPage,entries.length)+' of '+entries.length+'…');
      const batch=entries.slice(i,i+perPage);
      rows.push(...await Promise.all(batch.map(async card=>({...card,image:await thumbnail(card,signal)}))));
    }
    signal.throwIfAborted();
    const book=await OQ_EXCEL.build(rows);
    return {files:[new File([book],'cards.xlsx',{type:book.type})],missing:rows.filter(row=>!row.image).length};
  }

  async function draw(ctx, card, i, signal) {
    const x = (i%3)*400+200, y = Math.floor(i/3)*550+18;
    let missing = false;
    try {
      const bitmap = await artwork(card.image, signal);
      const scale = Math.min(350/bitmap.width,414/bitmap.height);
      const w = bitmap.width*scale, h = bitmap.height*scale;
      ctx.drawImage(bitmap,x-w/2,y+(414-h)/2,w,h);
      bitmap.close();
    } catch {
      signal.throwIfAborted();
      missing = true;
      ctx.fillStyle='#e8ecf4'; ctx.fillRect(x-148,y,296,414);
      ctx.font='22px sans-serif'; ctx.fillStyle='#49566c';
      ctx.fillText('Image unavailable',x,y+210);
    }
    ctx.fillStyle='#17223b';
    const lines = [];
    for (let size=24;size>=16;size-=2) {
      ctx.font='bold '+size+'px sans-serif';
      lines.length=0;
      let line='';
      for (const word of card.title.split(/\s+/)) {
        if (line && ctx.measureText(line+' '+word).width>366) {lines.push(line);line='';}
        line += (line?' ':'')+word;
      }
      lines.push(line);
      if (lines.length<=2) break;
    }
    if (lines.length>3) lines.splice(2,lines.length-2,lines.slice(2).join(' '));
    lines.forEach((line,j)=>ctx.fillText(line,x,y+456+(j-(lines.length-1)/2)*23,366));
    ctx.fillStyle='#415474'; ctx.font='bold 21px sans-serif';
    ctx.fillText([card.number,'Qty '+card.qty].filter(Boolean).join('  ·  '),x,y+509,366);
    return missing;
  }

  async function generate(entries, format, signal, progress) {
    if (format==='xlsx') return workbook(entries,signal,progress);
    if (format==='csv') return {files:[new File([csv(entries)],'cards.csv',{type:'text/csv;charset=utf-8'})], missing:0};
    const canvas = document.createElement('canvas');
    canvas.width=width; canvas.height=height;
    const ctx=canvas.getContext('2d');
    ctx.textAlign='center';
    const pages=[];
    let missing=0;
    for (let i=0;i<entries.length;i+=perPage) {
      signal.throwIfAborted();
      progress('Preparing page '+(pages.length+1)+' of '+Math.ceil(entries.length/perPage)+'…');
      ctx.fillStyle='white'; ctx.fillRect(0,0,width,height);
      const results=await Promise.all(entries.slice(i,i+perPage).map((card,j)=>draw(ctx,card,j,signal)));
      missing+=results.filter(Boolean).length;
      const page=await new Promise(resolve=>canvas.toBlob(resolve,format==='pdf'?'image/jpeg':'image/png',.91));
      if (!page) throw Error('Unable to encode gallery');
      pages.push(page);
    }
    canvas.width=0;
    const files=format==='pdf' ? [new File([pdf(pages)],'cards.pdf',{type:'application/pdf'})]
      : pages.map((page,i)=>new File([page],'cards-'+String(i+1).padStart(2,'0')+'.png',{type:'image/png'}));
    return {files,missing};
  }
  return {cards,csv,pdf,generate,artworkUrl};
})();
if (typeof module !== 'undefined') module.exports = OQ_EXPORT;
