/* Personal transaction history. Totals are cents; records never change holdings. */
const OQ_TRANSACTIONS = (() => {
  'use strict';

  const types = ['buy', 'sell', 'trade'];
  const bounded = (value, max) => typeof value === 'string' && value.length <= max;
  const key = value => bounded(value, 200) && value !== '' && value === value.trim() &&
    !Object.hasOwn(Object.prototype, value) && value !== 'prototype';
  const count = value => Number.isSafeInteger(value) && value > 0;
  const amount = value => value === null || (Number.isSafeInteger(value) && value >= 0);
  const finish = value => value === null || (bounded(value, 128) && value.trim() !== '');

  function day(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, date] = value.split('-').map(Number);
    if (year < 1 || month < 1 || month > 12) return false;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return date >= 1 && date <= days[month - 1];
  }

  function valid(row) {
    return !!row && typeof row === 'object' && !Array.isArray(row) &&
      key(row.id) && key(row.key) && finish(row.printing) && types.includes(row.type) &&
      count(row.qty) && day(row.date) && amount(row.total) &&
      bounded(row.note, 2000) && bounded(row.name, 300) && bounded(row.number, 80) &&
      typeof row.updatedAt === 'number' && Number.isFinite(row.updatedAt) &&
      (row.deleted === 0 || row.deleted === 1);
  }

  function parseTotal(text) {
    if (text == null || text === '') return null;
    if (typeof text !== 'string') throw new Error('Enter a total in dollars with up to two decimal places.');
    const value = text.trim();
    if (!value) return null;
    if (!/^\$?(?:\d+(?:\.\d{1,2})?|\.\d{1,2})$/.test(value)) {
      throw new Error('Enter a total in dollars with up to two decimal places.');
    }
    const [whole, fraction = ''] = value.replace(/^\$/, '').split('.');
    const cents = Number(whole || 0) * 100 + Number(fraction.padEnd(2, '0'));
    if (!Number.isSafeInteger(cents)) throw new Error('The total is too large.');
    return cents;
  }

  function make(input, id, now = Date.now()) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Enter transaction details.');
    if (!key(id)) throw new Error('The transaction ID is invalid.');
    if (!key(input.key)) throw new Error('Choose a card for this transaction.');
    if (!types.includes(input.type)) throw new Error('Choose Buy, Sell, or Trade.');
    const qty = typeof input.qty === 'string' && /^\d+$/.test(input.qty.trim()) ? Number(input.qty.trim()) : input.qty;
    if (!count(qty)) throw new Error('Quantity must be a positive whole number.');
    if (!day(input.date)) throw new Error('Enter a valid transaction date (YYYY-MM-DD).');
    const total = input.total == null ? null : input.total;
    if (!amount(total)) throw new Error('The total must be a nonnegative whole number of cents.');
    const cleanText = (value, max, label) => {
      if (value == null) return '';
      if (typeof value !== 'string' || value.trim().length > max) throw new Error(label + ' is too long or invalid.');
      return value.trim();
    };
    const printing = cleanText(input.printing, 128, 'Finish') || null;
    const note = cleanText(input.note, 2000, 'Note');
    const name = cleanText(input.name, 300, 'Card name');
    const number = cleanText(input.number, 80, 'Card number');
    if (typeof now !== 'number' || !Number.isFinite(now)) throw new Error('The transaction timestamp is invalid.');
    return { id, key: input.key, printing, type: input.type, qty, date: input.date,
      total, note, name, number, updatedAt: now, deleted: 0 };
  }

  function entries(rows, { type = '', query = '' } = {}) {
    const search = String(query).trim().toLowerCase();
    return (Array.isArray(rows) ? rows : []).filter(row => valid(row) && !row.deleted &&
      (!type || row.type === type) && (!search ||
        [row.name, row.number, row.key, row.printing || '', row.note, row.date].join(' ').toLowerCase().includes(search)))
      .sort((a, b) => a.date !== b.date ? (a.date > b.date ? -1 : 1)
        : a.updatedAt !== b.updatedAt ? (a.updatedAt > b.updatedAt ? -1 : 1)
        : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  }

  return { make, valid, parseTotal, entries };
})();

if (typeof module === 'object' && module.exports) module.exports = OQ_TRANSACTIONS;
