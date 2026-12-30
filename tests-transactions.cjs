/* Transaction records and portable backup compatibility. Run node tests-transactions.cjs. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const T = require('./transactions.js');

const input = patch => ({ key: '00123', printing: 'Foil', type: 'buy', qty: 2,
  date: '2026-12-12', total: 1234, note: 'First purchase', name: 'Monkey.D.Luffy', number: 'OP01-003', ...patch });
const row = (patch = {}, id = 't1', time = 100) => T.make(input(patch), id, time);
const empty = () => ({ cols: [], items: [], opens: [], watch: [], comps: [], transactions: [] });
const context = vm.createContext({ OQ_TRANSACTIONS: T });
vm.runInContext(fs.readFileSync(path.join(__dirname, 'backup.js'), 'utf8'), context);
const B = vm.runInContext('OQ_BACKUP', context);
const decode = raw => JSON.parse(JSON.stringify(B.decode(raw)));
const file = (data, version = 2) => JSON.stringify({ format: 'grand-line-vault', version, data });

test('make creates only the record schema and keeps product identity and cents exact', () => {
  const source = input({ qty: ' 2 ', note: '  receipt  ', name: ' Luffy ', number: ' OP01-003 ', ignored: { data: true } });
  const record = T.make(source, 't1', 100);
  assert.deepEqual(record, { id: 't1', key: '00123', printing: 'Foil', type: 'buy', qty: 2,
    date: '2026-12-12', total: 1234, note: 'receipt', name: 'Luffy', number: 'OP01-003', updatedAt: 100, deleted: 0 });
  assert.equal(source.note, '  receipt  ');
  assert.ok(T.valid(record));
});

test('unknown finish and blank total remain distinct from zero; trade notes need no binder', () => {
  const record = row({ type: 'trade', printing: '', total: null, note: 'Received two cards from a friend' });
  assert.equal(record.printing, null);
  assert.equal(record.total, null);
  assert.ok(T.valid(record));
  assert.equal(row({ total: T.parseTotal('0') }).total, 0);
  assert.equal(row({ total: T.parseTotal('') }).total, null);
  assert.equal(row({ printing: undefined, total: undefined }).printing, null);
});

test('parseTotal accepts ordinary dollar text without losing a cent', () => {
  for (const [text, cents] of [['0', 0], ['0.00', 0], ['12', 1200], ['12.3', 1230], ['12.34', 1234],
    ['.05', 5], [' $12.34 ', 1234], ['001.09', 109], ['90071992547409.91', Number.MAX_SAFE_INTEGER]]) {
    assert.equal(T.parseTotal(text), cents, text);
  }
  for (const text of ['', '  ', null, undefined]) assert.equal(T.parseTotal(text), null);
});

test('parseTotal rejects negatives, fractions of a cent, coercion, exponent notation, and unsafe totals', () => {
  for (const value of ['-1', '-0', '+1', '1.001', '1.', '1e2', '1,000', '$', 'Infinity', 'NaN',
    '0x10', '1 2', '90071992547409.92', '9999999999999999999999', 1, false, {}]) {
    assert.throws(() => T.parseTotal(value), Error, String(value));
  }
});

test('calendar validation rejects rollover and accepts real leap dates', () => {
  for (const date of ['2024-02-29', '2000-02-29', '0001-01-01', '9999-12-31']) assert.ok(T.valid(row({ date })), date);
  for (const date of ['2026-02-29', '1900-02-29', '2026-04-31', '2026-13-01', '2026-00-01',
    '2026-01-00', '2026-12-32', '0000-01-01', '26-01-01', '2026-1-01', '2026-12-12T00:00:00Z']) {
    assert.throws(() => row({ date }), /date/, date);
    assert.equal(T.valid({ ...row(), date }), false, date);
  }
});

test('quantity and cents must be safe integers and do not silently round', () => {
  for (const qty of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '', '1.0', '1e2', null]) {
    assert.throws(() => row({ qty }), /Quantity/);
    assert.equal(T.valid({ ...row(), qty }), false);
  }
  assert.equal(row({ qty: Number.MAX_SAFE_INTEGER }).qty, Number.MAX_SAFE_INTEGER);
  for (const total of [-1, 0.1, NaN, Infinity, '1234', Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => row({ total }), /total/);
    assert.equal(T.valid({ ...row(), total }), false);
  }
});

test('identity, type, timestamp, tombstone, and text bounds are validated', () => {
  for (const key of ['', ' key ', '__proto__', 'constructor', 'prototype', 'toString', 123, 'x'.repeat(201)]) {
    assert.throws(() => row({ key }), /card/);
    assert.throws(() => T.make(input(), key, 100), /ID/);
    assert.equal(T.valid({ ...row(), key }), false);
    assert.equal(T.valid({ ...row(), id: key }), false);
  }
  for (const type of ['Buy', 'gift', '', null]) assert.throws(() => row({ type }), /Buy, Sell, or Trade/);
  for (const time of [null, '100', NaN, Infinity]) assert.throws(() => T.make(input(), 't1', time), /timestamp/);
  for (const [field, limit] of [['note', 2000], ['name', 300], ['number', 80], ['printing', 128]]) {
    assert.ok(T.valid(row({ [field]: 'x'.repeat(limit) })));
    assert.throws(() => row({ [field]: 'x'.repeat(limit + 1) }), /long/);
    assert.equal(T.valid({ ...row(), [field]: 'x'.repeat(limit + 1) }), false);
  }
  assert.ok(T.valid({ ...row(), deleted: 1 }));
  for (const deleted of [true, false, '1', 2, null]) assert.equal(T.valid({ ...row(), deleted }), false);
  for (const malformed of [null, [], {}, { ...row(), printing: undefined }, { ...row(), total: undefined }]) {
    assert.equal(T.valid(malformed), false);
  }
});

test('entries orders by date, timestamp, then stable ID without changing input', () => {
  const rows = [row({}, 'z', 100), row({}, 'b', 200), row({ date: '2026-12-13' }, 'new', 1), row({}, 'a', 200)];
  assert.deepEqual(T.entries(rows).map(r => r.id), ['new', 'a', 'b', 'z']);
  assert.deepEqual(rows.map(r => r.id), ['z', 'b', 'new', 'a']);
});

test('entries filters live valid rows by type and case-insensitive card, finish, number, or note search', () => {
  const rows = [row(), row({ type: 'sell', note: 'Sold locally' }, 'sell'), row({ type: 'trade', printing: null }, 'trade'),
    { ...row({}, 'gone'), deleted: 1 }, { ...row({}, 'invalid'), qty: 0 }, null];
  assert.equal(T.entries(rows).length, 3);
  assert.deepEqual(T.entries(rows, { type: 'sell', query: ' LOCALLY ' }).map(r => r.id), ['sell']);
  for (const query of ['luffy', 'OP01-003', 'Foil', '00123']) assert.ok(T.entries(rows, { query }).some(r => r.id === 't1'));
  assert.equal(T.entries(rows, { type: 'gift' }).length, 0);
  assert.equal(T.entries(rows, { query: 'missing card' }).length, 0);
  assert.deepEqual(T.entries(null), []);
});

test('backup v3 round-trip retains complete transactions, zero, unknown finish, and tombstones', () => {
  const data = empty();
  data.transactions = [row({ total: 0, printing: null }), { ...row({ type: 'sell', total: null }, 'deleted'), deleted: 1 }];
  const raw = B.encode(data);
  assert.equal(JSON.parse(raw).version, 3);
  assert.deepEqual(decode(raw), data);
});

test('legacy v1 canonicalizes a missing transaction section and matches current empty state', () => {
  const current = empty();
  const legacy = { ...current }; delete legacy.transactions;
  assert.deepEqual(decode(file(legacy, 1)), current);
  assert.equal(JSON.stringify(B.decode(file(legacy, 1))), JSON.stringify(B.decode(B.encode(current))));
});

test('v1 carrying transactions validates and preserves them rather than dropping newer data', () => {
  const data = { ...empty(), transactions: [{ ...row({ printing: null, total: 0 }), deleted: 1 }] };
  assert.deepEqual(decode(file(data, 1)), data);
  for (const transactions of [null, [{ ...row(), qty: 0 }], [row(), row()]]) {
    assert.throws(() => B.decode(file({ ...data, transactions }, 1)));
  }
});

test('v2 requires its transaction section and rejects unsupported versions or invalid and duplicate rows', () => {
  const missing = empty(); delete missing.transactions;
  assert.throws(() => B.decode(file(missing)), /section/);
  for (const transactions of [null, [row(), row()], [{ ...row(), key: '__proto__' }], [{ ...row(), id: 'constructor' }],
    [{ ...row(), date: '2026-02-30' }], [{ ...row(), updatedAt: '100' }], [{ ...row(), total: 0.5 }]]) {
    assert.throws(() => B.decode(file({ ...empty(), transactions })), /section|invalid|duplicate/);
  }
  assert.throws(() => B.decode(file(empty(), 99)), /version/);
});

test('backup primitive allowlist drops unknown data and rejects dangerous own properties', () => {
  const data = { ...empty(), transactions: [{ ...row(), extra: { ignored: true } }] };
  assert.deepEqual(decode(file(data)).transactions, [row()]);
  for (const field of ['__proto__', 'constructor', 'prototype']) {
    const record = JSON.parse(JSON.stringify(row()));
    Object.defineProperty(record, field, { enumerable: true, value: 'unsafe' });
    assert.throws(() => B.decode(file({ ...empty(), transactions: [record] })), /invalid/);
  }
});

test('SR artwork marks round trip independently of holdings and reject ambiguous marks', () => {
  const data={...empty(), srChecklist:['1201','1202']};
  const raw=B.encode(data);
  assert.equal(JSON.parse(raw).version,4);
  assert.deepEqual(decode(raw),data);
  for (const marks of [['1201','1201'],[null],{}]) {
    assert.throws(()=>decode(B.encode({...data,srChecklist:marks})),/checklist/);
  }
});
