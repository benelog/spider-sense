// format.js: the rules of ui.adoc#numbers-and-times.
process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fmt from '../../main/resources/public/assets/js/format.js';

test('count uses thousands separators and rounds', () => {
  assert.equal(fmt.count(0), '0');
  assert.equal(fmt.count(1234567), '1,234,567');
  assert.equal(fmt.count(2.6), '3');
  assert.equal(fmt.count(null), '-');
  assert.equal(fmt.count(NaN), '-');
});

test('counted names one alone in the singular and any other count in the plural', () => {
  assert.equal(fmt.counted(1, 'span'), '1 span');
  assert.equal(fmt.counted(0, 'error'), '0 errors');
  assert.equal(fmt.counted(1234, 'call'), '1,234 calls');
  assert.equal(fmt.counted(2, 'series', 'series'), '2 series');
});

test('dur has one decimal under 100 ms, none above, and seconds from 10 s', () => {
  assert.equal(fmt.dur(0), '0.0 ms');
  assert.equal(fmt.dur(12.34), '12.3 ms');
  assert.equal(fmt.dur(99.94), '99.9 ms');
  assert.equal(fmt.dur(100), '100 ms');
  assert.equal(fmt.dur(1234.5), '1,235 ms');
  assert.equal(fmt.dur(9999), '9,999 ms');
  assert.equal(fmt.dur(10000), '10.0 s');
  assert.equal(fmt.dur(65432), '65.4 s');
  assert.equal(fmt.dur(undefined), '-');
});

test('a duration that rounds onto a unit boundary is printed as the boundary is', () => {
  assert.equal(fmt.dur(99.96), '100 ms');
  assert.equal(fmt.dur(99.94), '99.9 ms');
  assert.equal(fmt.dur(9999.6), '10.0 s');
  assert.equal(fmt.dur(9999.4), '9,999 ms');
  assert.equal(fmt.durBare(99.96), '100');
});

test('durBare drops the unit and stays in milliseconds', () => {
  assert.equal(fmt.durBare(12.34), '12.3');
  assert.equal(fmt.durBare(250), '250');
  assert.equal(fmt.durBare(12000), '12,000');
});

test('num is whole from 100 and has three significant digits below', () => {
  assert.equal(fmt.num(0.25), '0.25');
  assert.equal(fmt.num(0.0031), '0.0031');
  assert.equal(fmt.num(2.666), '2.67');
  assert.equal(fmt.num(42), '42');
  assert.equal(fmt.num(12345.6), '12,346');
  assert.equal(fmt.num(null), '-');
});

test('rate, pct and bytes', () => {
  assert.equal(fmt.rate(1.5), '1.50');
  assert.equal(fmt.pct(0.0125), '1.3%');
  assert.equal(fmt.pct(0), '0.0%');
  assert.equal(fmt.bytes(512), '512 B');
  assert.equal(fmt.bytes(1536), '1.5 KiB');
  assert.equal(fmt.bytes(200 * 1024 * 1024), '200 MiB');
});

test('rel counts back from now in the largest whole unit', () => {
  const now = 1_000_000_000_000;
  assert.equal(fmt.rel(now, now), 'now');
  assert.equal(fmt.rel(now + 5000, now), 'now');
  assert.equal(fmt.rel(now - 12_000, now), '12 s ago');
  assert.equal(fmt.rel(now - 59_000, now), '59 s ago');
  assert.equal(fmt.rel(now - 60_000, now), '1 min ago');
  assert.equal(fmt.rel(now - 3 * 3600_000, now), '3 h ago');
  assert.equal(fmt.rel(now - 3 * 86400_000, now), '3 d ago');
  assert.equal(fmt.rel(null, now), '-');
});

test('time is a clock within the day of now and names the day otherwise', () => {
  const now = Date.UTC(2026, 8, 25, 12, 0, 0);
  assert.equal(fmt.time(Date.UTC(2026, 8, 25, 9, 5, 7), now), '09:05:07');
  assert.equal(fmt.time(Date.UTC(2026, 8, 24, 23, 59, 59), now), 'Sep 24 23:59:59');
  assert.equal(fmt.time(null, now), '-');
  assert.equal(fmt.timeMs(Date.UTC(2026, 8, 25, 9, 5, 7, 42), now), '09:05:07.042');
});

test('a window\'s length reads in its two largest units (ui.adoc#numbers-and-times)', () => {
  assert.equal(fmt.windowLength(7000), '7 s');
  assert.equal(fmt.windowLength(7400), '7 s');
  assert.equal(fmt.windowLength(68000), '1 min 8 s');
  assert.equal(fmt.windowLength(120000), '2 min');
  assert.equal(fmt.windowLength(59600), '1 min', 'the unit is picked on the rounded value');
  assert.equal(fmt.windowLength(2 * 3600000 + 5 * 60000 + 30000), '2 h 5 min');
  assert.equal(fmt.windowLength(3600000), '1 h');
  assert.equal(fmt.windowLength(3 * 86400000 + 4 * 3600000), '3 d 4 h');
  assert.equal(fmt.windowLength(400), '400 ms');
  assert.equal(fmt.windowLength(null), '-');
});

test('full, clock and offset', () => {
  assert.equal(fmt.full(Date.UTC(2026, 0, 2, 3, 4, 5, 6)), 'Jan 2 2026 03:04:05.006');
  assert.equal(fmt.clock(Date.UTC(2026, 0, 2, 3, 4, 5)), '03:04:05');
  assert.equal(fmt.clockShort(Date.UTC(2026, 0, 2, 3, 4, 5)), '03:04');
  assert.equal(fmt.offset(12.34), '+12.3 ms');
  assert.equal(fmt.offset(-5), '-5.0 ms');
});

test('shortId, splitType and truncate', () => {
  assert.equal(fmt.shortId('0123456789abcdef'), '01234567');
  assert.equal(fmt.shortId('abc'), 'abc');
  assert.equal(fmt.shortId(''), '-');
  assert.deepEqual(fmt.splitType('java.lang.IllegalStateException'), { pkg: 'java.lang.', name: 'IllegalStateException' });
  assert.deepEqual(fmt.splitType('Plain'), { pkg: '', name: 'Plain' });
  assert.deepEqual(fmt.splitType(null), { pkg: '', name: '' });
  assert.equal(fmt.truncate('abcdef', 4), 'abc…');
  assert.equal(fmt.truncate('abcd', 4), 'abcd');
  assert.equal(fmt.truncateStart('h2:~/db/spider-sense/bookstore', 22), '…/bookstore');
  assert.equal(fmt.truncateStart('abcdefgh', 4), '…fgh');
  assert.equal(fmt.truncateStart('abcd', 4), 'abcd');
  assert.equal(fmt.truncate(null, 4), '');
});

test('truncateStart on a dot keeps the last whole segments of a dotted name (pages.adoc#logs)', () => {
  const dotted = (s, max) => fmt.truncateStart(s, max, '.');
  assert.equal(dotted('com.acme.orders.service.OrderService', 23), '…service.OrderService');
  assert.equal(dotted('com.acme.Foo', 12), 'com.acme.Foo');
  assert.equal(dotted('com.acme.Foo', 9), '…acme.Foo', 'the cut falls at the start of a segment, so that segment is whole');
  assert.equal(dotted('com.acme.Foo', 8), '…Foo', 'cme is half a segment');
  assert.equal(dotted('com.acme.Foo', 5), '…Foo', 'the cut falls on the dot itself, and no dot follows the ellipsis');
  assert.equal(dotted('org.AbstractAutowireCapableBeanFactory', 12), '…BeanFactory', 'a class longer than the cut keeps its end');
  assert.equal(dotted('aaaaaaaa.', 4), '…aa.', 'a name that ends on a dot is not cut to nothing');
  assert.equal(fmt.truncateStart('a/bcd/ef', 7), '…bcd/ef', 'a path segment the cut starts at stays too');
  assert.equal(fmt.truncateStart('a/bcd/ef', 6), '…/ef');
});

test('truncate and truncateStart never split a surrogate pair, such as an emoji (ui.adoc#narrow-screens)', () => {
  assert.equal(fmt.truncate('ab😀cd', 4), 'ab…', 'the cut would fall between the two halves of the emoji');
  assert.equal(fmt.truncate('a😀cd', 4), 'a😀…', 'a pair before the cut stays whole');
  assert.equal(fmt.truncateStart('ab😀cd', 4), '…cd', 'the tail would start with the second half of the emoji');
  assert.equal(fmt.truncateStart('abc😀d', 4), '…😀d');
  for (let max = 2; max < 20; max++) {
    for (const s of [fmt.truncate('select 😀😀 from t😀', max), fmt.truncateStart('😀x/😀😀/y😀z', max)]) {
      assert.ok(s.isWellFormed(), JSON.stringify(s) + ' at ' + max);
    }
  }
});

test('apdex has two decimals and a dash for no request', () => {
  assert.equal(fmt.apdex(0.934), '0.93');
  assert.equal(fmt.apdex(1), '1.00');
  assert.equal(fmt.apdex(null), '-');
});

test('ifRequests reads - for a row that counted no request (pages.adoc#services)', () => {
  assert.equal(fmt.ifRequests({ requests: 0, rps: 0 }, () => fmt.rate(0)), '-');
  assert.equal(fmt.ifRequests(null, () => 'x'), '-');
  assert.equal(fmt.ifRequests({ requests: 3 }, () => fmt.pct(0)), '0.0%');
});
