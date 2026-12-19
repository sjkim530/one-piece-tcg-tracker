/* Daily TCGplayer Market Price, keyed by product ID and printing subtype. */
const OQ_HISTORY = (() => {
  'use strict';

  const DAY = 86400000;
  const BUCKETS = 256;
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC'
  });
  const moneyFormat = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD' });
  const ranges = ['7D', '30D', '90D', '6M', '1Y', 'All'];
  const bucketCache = new Map();
  const observers = new WeakMap();
  let database;

  async function sharedStatus() {
    const response = await fetch('./price-history/status.json', { cache: 'no-store' });
    if (!response.ok) throw new Error('Shared history status is unavailable');
    const { sourceUpdatedAt } = await response.json();
    const stamp = Date.parse(sourceUpdatedAt);
    if (!Number.isFinite(stamp)) throw new Error('Invalid shared history timestamp');
    return stamp;
  }

  function openDatabase() {
    if (database) return database;
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('optcg-price-history', 2);
      request.onupgradeneeded = event => {
        const db = request.result;
        if (event.oldVersion < 1) db.createObjectStore('daily', { keyPath: ['bucket', 'day'] });
        db.createObjectStore('market-calls', { keyPath: ['id', 'day'] });
      };
      request.onblocked = () => reject(new Error('Another tab is blocking the history database'));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          database = null;
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    }).catch(error => {
      database = null;
      throw error;
    });
    return database;
  }

  const keyFor = (id, printing) => id + ':' + printing;

  function feedDay(timestamp) {
    if (!timestamp) return null;
    const ms = Date.parse(timestamp);
    return Number.isFinite(ms) ? Math.floor(ms / DAY) : null;
  }

  async function record(feed, cards, products) {
    const day = feedDay(feed?.updated);
    if (day === null || feed.mock) return;
    const db = await openDatabase();
    const saved = await new Promise((resolve, reject) => {
      const request = db.transaction('daily').objectStore('daily').get([-1, day]);
      request.onsuccess = () => resolve(Boolean(request.result));
      request.onerror = () => reject(request.error);
    });
    if (saved) return;
    const buckets = Array.from({ length: BUCKETS }, () => ({}));
    function add(id, printing, market, low) {
      const product = Number(id);
      if (!Number.isSafeInteger(product) || product <= 0 || !Number.isFinite(market) || market <= 0) return;
      const marketCents = Math.round(market * 100);
      if (!marketCents) return;
      buckets[product % BUCKETS][keyFor(product, printing || '')] = [
        marketCents, low > 0 ? Math.round(low * 100) || null : null
      ];
    }
    for (const card of cards) {
      if (card.printing != null) add(card.id, card.printing, card.market_price, card.inventory_price);
      const alt = card.alt_printing;
      if (alt?.printing != null) add(card.id, alt.printing, alt.market, alt.low);
    }
    for (const product of products) {
      if (product.printing != null) add(product.id, product.printing, product.market_price, product.low_price);
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction('daily', 'readwrite');
      const store = tx.objectStore('daily');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      buckets.forEach((quotes, bucket) => {
        if (Object.keys(quotes).length) store.put({ bucket, day, quotes });
      });
      store.put({ bucket: -1, day });
    });
  }

  function archiveBucket(bucket) {
    if (bucketCache.has(bucket)) return bucketCache.get(bucket);
    const pending = fetch('./price-history/' + bucket + '.json').then(response => {
      if (!response.ok) throw new Error('Archive returned HTTP ' + response.status);
      return response.json();
    }).then(bucketPrices => {
      if (!bucketPrices || typeof bucketPrices !== 'object' || Array.isArray(bucketPrices)) {
        throw new Error('Unexpected archive response');
      }
      return bucketPrices;
    });
    bucketCache.set(bucket, pending);
    if (bucketCache.size > 12) bucketCache.delete(bucketCache.keys().next().value);
    pending.catch(() => { if (bucketCache.get(bucket) === pending) bucketCache.delete(bucket); });
    return pending;
  }

  async function localBucket(bucket, keys) {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const store = db.transaction('daily').objectStore('daily');
      const request = store.openCursor(IDBKeyRange.bound([bucket, 0], [bucket, Number.MAX_SAFE_INTEGER]));
      const series = [];
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return resolve(series);
        for (const key of keys) {
          const quote = cursor.value.quotes[key];
          if (quote) series.push([key, cursor.value.day, ...quote]);
        }
        cursor.continue();
      };
      request.onerror = () => reject(request.error);
    });
  }

  async function load(id, printings) {
    const product = Number(id);
    const bucket = product % BUCKETS;
    const keys = printings.map(printing => keyFor(product, printing));
    const result = await loadBucket(bucket, keys);
    return {
      series: printings.map((printing, index) => ({ printing, points: result.series.get(keys[index]) })),
      archiveUnavailable: result.archiveUnavailable,
      storageUnavailable: result.storageUnavailable
    };
  }

  async function loadBucket(bucket, keys) {
    const [archive, local] = await Promise.allSettled([archiveBucket(bucket), localBucket(bucket, keys)]);
    const byKey = new Map(keys.map(key => [key, new Map()]));
    for (const [key, days] of byKey) {
      const flat = archive.value?.[key] || [];
      for (let i = 0; i < flat.length; i += 3) days.set(flat[i], [flat[i], flat[i + 1], flat[i + 2]]);
    }
    for (const [key, day, market, low] of local.value || []) {
      const days = byKey.get(key);
      if (!days.has(day)) days.set(day, [day, market, low]);
    }
    return {
      series: new Map([...byKey].map(([key, days]) =>
        [key, [...days.values()].sort((a, b) => a[0] - b[0])])),
      archiveUnavailable: archive.status === 'rejected',
      storageUnavailable: local.status === 'rejected'
    };
  }

  async function scan(printings, analyze, progress) {
    const buckets = new Map();
    for (const printing of printings) {
      const bucket = Number(printing.card.id) % BUCKETS;
      if (!buckets.has(bucket)) buckets.set(bucket, []);
      buckets.get(bucket).push(printing);
    }
    const queue = [...buckets];
    const rows = [];
    let completed = 0;
    let unavailable = 0;
    let storageUnavailable = false;
    async function readNext() {
      for (let entry = queue.pop(); entry; entry = queue.pop()) {
        const [bucket, group] = entry;
        const keys = group.map(row => keyFor(row.card.id, row.printing));
        const result = await loadBucket(bucket, keys);
        if (result.archiveUnavailable) unavailable++;
        storageUnavailable ||= result.storageUnavailable;
        group.forEach((row, index) => rows.push(analyze(row, result.series.get(keys[index]))));
        progress(++completed, buckets.size);
      }
    }
    await Promise.all(Array.from({ length: 8 }, readNext));
    return { rows, unavailable, storageUnavailable };
  }

  async function trackedCalls() {
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const request = db.transaction('market-calls').objectStore('market-calls').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function saveTrackedCalls(rows) {
    if (!rows.length) return;
    const db = await openDatabase();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('market-calls', 'readwrite');
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      const store = tx.objectStore('market-calls');
      for (const row of rows) {
        const request = store.get([row.id, row.day]);
        request.onsuccess = () => {
          const previous = request.result;
          if (!previous) store.put(row);
          else store.put({ ...previous, outcomes: { ...row.outcomes, ...previous.outcomes } });
        };
      }
    });
  }

  function rangeBounds(range, now = Date.now()) {
    const end = Math.floor(now / DAY);
    if (range === 'All') return { start: null, end };
    let start = end - 29;
    if (range === '7D') start = end - 6;
    if (range === '90D') start = end - 89;
    if (range === '6M' || range === '1Y') {
      const date = new Date(end * DAY);
      const day = date.getUTCDate();
      date.setUTCDate(1);
      date.setUTCMonth(date.getUTCMonth() - (range === '6M' ? 6 : 12));
      const monthEnd = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      date.setUTCDate(Math.min(day, monthEnd));
      start = Math.floor(date.getTime() / DAY);
    }
    return { start, end };
  }

  function selectRange(points, range, now = Date.now()) {
    const { start, end } = rangeBounds(range, now);
    return points.filter(([day]) => (start == null || day >= start) && day <= end);
  }

  const dateLabel = day => dateFormat.format(day * DAY);
  const dollars = cents => moneyFormat.format(cents / 100);

  // A quote is an observation, never a filled-in calendar day. Keep zero values
  // safe for holdings charts; market-rule eligibility is handled separately.
  function cleanPoints(points, today = Math.floor(Date.now() / DAY)) {
    const days = new Map();
    for (const point of points || []) {
      if (Array.isArray(point) && Number.isInteger(point[0]) && point[0] <= today &&
          Number.isFinite(point[1]) && point[1] >= 0) {
        days.set(point[0], [point[0], point[1], Number.isFinite(point[2]) && point[2] > 0 ? point[2] : null]);
      }
    }
    return [...days.values()].sort((a, b) => a[0] - b[0]);
  }

  function rangeSummary(points) {
    if (!points.length) return null;
    const first = points[0], last = points.at(-1);
    const prices = points.map(point => point[1]);
    return { first, last, low: Math.min(...prices), high: Math.max(...prices),
      missing: last[0] - first[0] + 1 - points.length,
      change: points.length > 1 && first[1] > 0 ? last[1] / first[1] - 1 : null };
  }

  function comparisons(points) {
    const last = points.at(-1);
    const byDay = new Map(points.map(point => [point[0], point]));
    return [7, 30, 90, 365].map(days => {
      const target = last ? last[0] - days : null;
      const baseline = byDay.get(target);
      return { days, target, baseline, last,
        quotes: last ? points.filter(point => point[0] >= target && point[0] <= last[0]).length : 0,
        change: baseline?.[1] > 0 ? last[1] / baseline[1] - 1 : null,
        reason: !last ? 'No recorded prices.' : !baseline ?
          (points[0][0] > target ? 'History starts after the baseline date.' : 'No quote on the baseline date.') :
          baseline[1] === 0 ? 'Baseline is zero; percentage is unavailable.' : '' };
    });
  }

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b), middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function weekWindow(points, end) {
    const values = points.filter(point => point[0] >= end - 6 && point[0] <= end).map(point => point[1]);
    return { count: values.length, median: values.length >= 4 ? median(values) : null };
  }

  function weeklyTrend(points) {
    const end = points.at(-1)?.[0];
    if (end == null) return null;
    const current = weekWindow(points, end), prior = weekWindow(points, end - 7);
    return { end, current, prior,
      change: current.median != null && prior.median > 0 ? current.median / prior.median - 1 : null };
  }

  function rollingMedians(points) {
    return points.flatMap(([day]) => {
      const value = weekWindow(points, day).median;
      return value == null ? [] : [[day, value]];
    });
  }

  function nearestIndex(points, day) {
    if (!points.length) return -1;
    return points.reduce((best, point, index) =>
      Math.abs(point[0] - day) < Math.abs(points[best][0] - day) ? index : best, 0);
  }

  function keyboardIndex(points, index, key) {
    if (!points.length) return -1;
    if (key === 'Home') return 0;
    if (key === 'End') return points.length - 1;
    const direction = { ArrowLeft: -1, ArrowRight: 1 }[key];
    return direction ? Math.max(0, Math.min(points.length - 1, index < 0 ? points.length - 1 : index + direction)) : index;
  }

  const percent = value => (value > 0 ? '+' : '') + (value * 100).toFixed(1) + '%';

  function draw(canvas, points, selectedDay, mode, medianPoints) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height || !points.length) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d'); ctx.scale(ratio, ratio);
    const base = points[0][1];
    const value = price => mode === 'percent' && base > 0 ? price / base - 1 : price;
    const label = price => mode === 'percent' ? percent(price) : dollars(Math.round(price));
    const prices = [...points, ...medianPoints].map(point => value(point[1]));
    const min = Math.min(...prices), max = Math.max(...prices);
    const pad = Math.max((max - min) * .1, Math.abs(max) * .015, mode === 'percent' ? .005 : 1);
    const bottom = mode === 'percent' ? min - pad : Math.max(0, min - pad), top = max + pad;
    const firstDay = points[0][0], lastDay = points.at(-1)[0];
    ctx.font = '12px system-ui';
    const left = Math.ceil(Math.max(ctx.measureText(label(top)).width, ctx.measureText(label(bottom)).width)) + 10;
    const right = Math.max(left + 1, width - 10);
    const x = day => firstDay === lastDay ? (left + right) / 2 : left + (day - firstDay) / (lastDay - firstDay) * (right - left);
    const y = price => 14 + (top - value(price)) / (top - bottom) * (height - 32);
    const colors = getComputedStyle(canvas), ink = colors.getPropertyValue('--ink-2').trim();
    ctx.fillStyle = ink; ctx.strokeStyle = colors.getPropertyValue('--line').trim(); ctx.textBaseline = 'middle';
    for (let i = 0; i < 4; i++) {
      const atValue = bottom + (top - bottom) * i / 3;
      const at = 14 + (top - atValue) / (top - bottom) * (height - 32);
      ctx.fillText(label(atValue), 0, at);
      ctx.beginPath(); ctx.moveTo(left, at); ctx.lineTo(right, at); ctx.stroke();
    }
    function line(series, color, dashed) {
      ctx.strokeStyle = ctx.fillStyle = color; ctx.lineWidth = dashed ? 1.75 : 2; ctx.setLineDash(dashed ? [5, 4] : []);
      ctx.beginPath();
      series.forEach(([day, price], index) => {
        if (index && day === series[index - 1][0] + 1) ctx.lineTo(x(day), y(price));
        else ctx.moveTo(x(day), y(price));
      });
      ctx.stroke(); ctx.setLineDash([]);
      series.forEach(([day, price], index) => {
        if (series[index - 1]?.[0] === day - 1 || series[index + 1]?.[0] === day + 1) return;
        ctx.beginPath(); ctx.arc(x(day), y(price), dashed ? 2 : 3, 0, Math.PI * 2); ctx.fill();
      });
    }
    line(medianPoints, colors.getPropertyValue('--sea').trim(), true);
    line(points, colors.getPropertyValue('--brass').trim(), false);
    const selected = points.find(([day]) => day === selectedDay);
    if (selected) {
      ctx.strokeStyle = ink; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x(selectedDay), 10); ctx.lineTo(x(selectedDay), height - 14); ctx.stroke();
      ctx.beginPath(); ctx.arc(x(selectedDay), y(selected[1]), 4, 0, Math.PI * 2); ctx.fill();
    }
    return { left, right };
  }

  function chart(container, productId, printings, onPrintingChange, initialPrinting) {
    return renderChart(container, load(productId, printings), {
      title: 'TCGplayer price history', label: 'Market price', onPrintingChange, initialPrinting
    });
  }

  function holdingsChart(container, pending) {
    return renderChart(container, pending.then(result => ({
      ...result, series: [{ points: result.points }]
    })), { title: 'Current holdings over time', label: 'Estimated value', currencyLabel: 'Value', trendDescription: 'historical estimated values' });
  }

  function renderChart(container, pending, options) {
    observers.get(container)?.disconnect();
    const root = document.createElement('div'); root.className = 'history-view';
    root.innerHTML = `
      <div class="history-toolbar"><h3>${options.title}</h3></div>
      <p class="history-status small muted" role="status">Loading prices…</p>
      <div class="history-ranges" role="group" aria-label="Chart date range">
        ${ranges.map(range => '<button type="button" data-range="' + range + '" aria-pressed="false" disabled>' + range + '</button>').join('')}
      </div>
      <div class="history-display">
        <div class="history-mode" role="group" aria-label="Chart value display">
          <button type="button" data-mode="price" aria-pressed="true">${options.currencyLabel || 'Price'}</button>
          <button type="button" data-mode="percent" aria-label="Percent change" aria-pressed="false">%</button>
        </div>
        <label class="history-median-toggle"><input type="checkbox"> 7-day median</label>
      </div>
      <div class="history-point" role="status" aria-live="polite" aria-atomic="true" hidden></div>
      <canvas class="history-chart" tabindex="0" role="img" aria-label="${options.title}" hidden></canvas>
      <div class="history-dates small muted" aria-hidden="true" hidden><span></span><span></span></div>
      <div class="history-stats" hidden></div>
      <p class="history-week small" hidden></p>
      <button class="history-more insight-link" type="button" aria-haspopup="dialog" hidden>Compare periods</button>
      <dialog class="insight-sheet" aria-label="Compare periods and chart details">
        <h3>Compare periods</h3>
        <div class="insight-content">
        <section class="history-comparison" aria-label="Historical price comparisons" hidden></section>
        <p class="history-trend small" hidden></p>
        <p class="history-hint small muted" hidden>Tap or drag sideways to inspect. Keyboard: ← →, Home, End.</p>
        <p class="history-legend small muted" hidden></p>
        </div>
        <button class="btn primary insight-done" type="button">Done</button>
      </dialog>`;
    container.replaceChildren(root);
    const status = root.querySelector('.history-status'), canvas = root.querySelector('canvas');
    const dates = root.querySelector('.history-dates'), stats = root.querySelector('.history-stats');
    const pointLabel = root.querySelector('.history-point'), comparison = root.querySelector('.history-comparison');
    const trendLabel = root.querySelector('.history-trend'), hint = root.querySelector('.history-hint');
    const week = root.querySelector('.history-week'), more = root.querySelector('.history-more');
    const legend = root.querySelector('.history-legend'), medianToggle = root.querySelector('input');
    const rangeButtons = [...root.querySelectorAll('[data-range]')], modeButtons = [...root.querySelectorAll('[data-mode]')];
    let range = '6M', mode = 'price';
    rangeButtons.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.range === range)));
    return pending.then(result => {
      if (root.parentElement !== container) return;
      const printing = document.createElement('select'); printing.setAttribute('aria-label', 'Printing');
      result.series.forEach(({ printing: label }, index) => printing.add(new Option(label || 'Default', index)));
      const initialIndex = result.series.findIndex(series => series.printing === options.initialPrinting);
      if (initialIndex >= 0) printing.value = String(initialIndex);
      if (result.series.length > 1) root.querySelector('.history-toolbar').append(printing);
      rangeButtons.forEach(button => button.disabled = false);
      let fullPoints = [], points = [], fullMedians = [], medianPoints = [], geometry, selectedDay;
      let selectedIndex = -1, gesture;
      const redraw = () => { geometry = draw(canvas, points, selectedDay, mode, medianToggle.checked ? medianPoints : []); };
      function select(index) {
        selectedIndex = index;
        const quote = points[index]; selectedDay = quote?.[0]; pointLabel.replaceChildren();
        if (quote) {
          const date = document.createElement('span'), price = document.createElement('strong'), extra = document.createElement('span');
          date.textContent = dateLabel(quote[0]); price.textContent = options.label + ' ' + dollars(quote[1]); extra.className = 'small muted';
          const change = points[0][1] > 0 ? percent(quote[1] / points[0][1] - 1) + ' from start' : 'No % from zero';
          extra.textContent = change + (quote[2] == null ? '' : ' · Lowest listing ' + dollars(quote[2]));
          pointLabel.append(date, price, extra);
        }
        redraw();
      }
      function renderComparisons() {
        comparison.replaceChildren(); more.hidden = comparison.hidden = trendLabel.hidden = week.hidden = !fullPoints.length;
        if (!fullPoints.length) return;
        const heading = document.createElement('h4'), note = document.createElement('p'), grid = document.createElement('div');
        heading.textContent = 'Historical comparisons'; note.className = 'small muted';
        note.textContent = 'As of ' + dateLabel(fullPoints.at(-1)[0]) + ' · Full recorded history · Exact baseline dates only';
        grid.className = 'history-periods';
        for (const row of comparisons(fullPoints)) {
          const cell = document.createElement('div'), title = document.createElement('span'), value = document.createElement('strong'), detail = document.createElement('small');
          title.textContent = row.days === 365 ? '1Y change' : row.days + 'D change'; value.textContent = row.change == null ? '—' : percent(row.change);
          detail.textContent = row.baseline ? dateLabel(row.target) + ' · ' + dollars(row.baseline[1]) + ' baseline. ' : dateLabel(row.target) + ' · ';
          detail.textContent += row.reason || row.quotes + '/' + (row.days + 1) + ' recorded dates; gaps are not filled.';
          cell.append(title, value, detail); grid.append(cell);
        }
        comparison.append(heading, note, grid);
        const trend = weeklyTrend(fullPoints), counts = trend.current.count + '/7 recent quotes; ' + trend.prior.count + '/7 prior quotes.';
        week.textContent = trend.change == null ? 'Weekly trend unavailable' :
          '7-day median ' + dollars(trend.current.median) + ' · ' + percent(trend.change) + ' vs prior week';
        trendLabel.textContent = trend.change == null
          ? 'Weekly median comparison unavailable. Each seven-day window needs at least four recorded quotes and a positive prior median. ' + counts
          : '7-day median ' + percent(trend.change) + ' vs. the prior seven days (' + dollars(trend.current.median) + ' vs. ' + dollars(trend.prior.median) + '). ' + counts + ' Describes ' + (options.trendDescription || 'recorded prices') + '; not a forecast.';
      }
      function render(reset = false) {
        points = selectRange(fullPoints, range);
        medianPoints = fullMedians.filter(point => points.length && point[0] >= points[0][0] && point[0] <= points.at(-1)[0]);
        const summary = rangeSummary(points);
        for (const element of [canvas, dates, stats, pointLabel, hint, legend]) element.hidden = !summary;
        const notes = [];
        if (result.archiveUnavailable) notes.push('Some archived prices could not load.');
        if (result.storageUnavailable) notes.push('Browser snapshots are unavailable.');
        if (!summary) {
          const latest = fullPoints.at(-1), age = latest ? Math.floor(Date.now() / DAY) - latest[0] : null;
          status.textContent = [result.emptyMessage || 'No recorded prices for this range.',
            latest ? 'Latest recorded ' + dateLabel(latest[0]) + (age > 3 ? ' · Stale: ' + age + ' days old.' : '.') : '', ...notes].filter(Boolean).join(' ');
          modeButtons.forEach(button => button.disabled = true); medianToggle.disabled = true;
          geometry = null; selectedIndex = -1; selectedDay = undefined; return;
        }
        const { first, last, missing, low, high, change } = summary, latest = fullPoints.at(-1);
        if (mode === 'percent' && first[1] === 0) mode = 'price';
        modeButtons.forEach(button => {
          button.disabled = button.dataset.mode === 'percent' && first[1] === 0;
          button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
        });
        medianToggle.disabled = false;
        const age = Math.floor(Date.now() / DAY) - latest[0];
        const bounds = rangeBounds(range), expected = bounds.end - (bounds.start ?? first[0]) + 1;
        status.textContent = [
          points.length + '/' + expected + ' days recorded',
          age > 3 ? 'Stale: ' + age + ' days old' : '',
          missing ? missing + ' missing within coverage' : '', ...notes
        ].filter(Boolean).join(' · ');
        dates.firstElementChild.textContent = dateLabel(first[0]); dates.lastElementChild.textContent = first === last ? '' : dateLabel(last[0]);
        stats.innerHTML = [['Latest', dollars(last[1])], ['Low', dollars(low)], ['High', dollars(high)],
          ['Change', change == null ? '—' : percent(change)]].map(([label, value]) => '<div><span>' + label + '</span><strong>' + value + '</strong></div>').join('');
        legend.textContent = 'Solid: observed ' + options.label.toLowerCase() + (medianToggle.checked ? ' · Dashed: rolling 7-day median (at least 4 quotes)' : '') +
          (mode === 'percent' ? ' · 0% = first recorded price in this range: ' + dollars(first[1]) + ' on ' + dateLabel(first[0]) + '.' : ' · Missing dates stay disconnected.') +
          ' Change compares the first and last observed dates in this UTC range.';
        canvas.setAttribute('aria-label', options.label + ' chart, ' + dateLabel(first[0]) + ' to ' + dateLabel(last[0]) + '. Low ' + dollars(low) + ', high ' + dollars(high) + '. Use Left, Right, Home or End to inspect recorded dates.');
        select(reset || selectedDay == null ? points.length - 1 : nearestIndex(points, selectedDay));
      }
      function nearestDay(clientX) {
        if (!geometry || !points.length) return -1;
        const x = clientX - canvas.getBoundingClientRect().left;
        const day = points[0][0] + (points.at(-1)[0] - points[0][0]) * (x - geometry.left) / Math.max(1, geometry.right - geometry.left);
        return nearestIndex(points, day);
      }
      canvas.addEventListener('pointerdown', event => {
        if (event.button != null && event.button !== 0) return;
        gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, dragging: false };
        if (event.pointerType === 'mouse') select(nearestDay(event.clientX));
      });
      canvas.addEventListener('pointermove', event => {
        if (!geometry || !points.length) return;
        if (event.pointerType === 'mouse') { select(nearestDay(event.clientX)); return; }
        if (!gesture || event.pointerId !== gesture.id) return;
        const dx = Math.abs(event.clientX - gesture.x), dy = Math.abs(event.clientY - gesture.y);
        if (!gesture.dragging && dx > 6 && dx > dy) { gesture.dragging = true; canvas.setPointerCapture?.(event.pointerId); }
        if (gesture.dragging) select(nearestDay(event.clientX));
      });
      canvas.addEventListener('pointerup', event => {
        if (gesture?.id !== event.pointerId) return;
        if (gesture.dragging || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 8) select(nearestDay(event.clientX));
        gesture = null;
      });
      canvas.addEventListener('pointercancel', () => { gesture = null; });
      canvas.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || !points.length) return;
        event.preventDefault(); select(keyboardIndex(points, selectedIndex, event.key));
      });
      rangeButtons.forEach(button => button.addEventListener('click', () => {
        range = button.dataset.range; rangeButtons.forEach(item => item.setAttribute('aria-pressed', String(item === button))); render();
        if (window.matchMedia?.('(max-width: 700px)').matches) {
          root.scrollIntoView({ block: 'start' });
        }
      }));
      modeButtons.forEach(button => button.addEventListener('click', () => { mode = button.dataset.mode; render(); }));
      medianToggle.addEventListener('change', () => render());
      function selectPrinting() {
        fullPoints = cleanPoints(result.series[Number(printing.value)]?.points);
        fullMedians = rollingMedians(fullPoints);
        render(true); renderComparisons(); options.onPrintingChange?.(result.series[Number(printing.value)]);
      }
      printing.addEventListener('change', selectPrinting);
      const observer = new ResizeObserver(() => { if (points.length && !canvas.hidden) redraw(); });
      observer.observe(canvas); observers.set(container, observer); selectPrinting();
    });
  }

  return { record, load, scan, selectRange, chart, holdingsChart, dateLabel, trackedCalls, saveTrackedCalls, sharedStatus,
    cleanPoints, rangeBounds, rangeSummary, comparisons, weeklyTrend, rollingMedians, nearestIndex, keyboardIndex };
})();

if (typeof module === 'object' && module.exports) module.exports = OQ_HISTORY;
