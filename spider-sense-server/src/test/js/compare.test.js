// pages/compare.js: the tiles' verdict, by the API's rule (marks-and-compare.adoc#verdicts), and
// the page against answers the test controls.
import './browser-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verdictOf } from '../../main/resources/public/assets/js/pages/compare.js';

const JS = '../../main/resources/public/assets/js/';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

test('a p95 is worse when it grew by more than a fifth and by at least 10 ms', () => {
  assert.equal(verdictOf('p95', 40, 50), 'worse');
  assert.equal(verdictOf('p95', 40, 49.9), 'same');
  assert.equal(verdictOf('p95', 100, 120), 'same');
  assert.equal(verdictOf('p95', 100, 120.1), 'worse');
  assert.equal(verdictOf('p95', 1, 9), 'same');
});

test('a p95 is better when it shrank by more than a fifth of where it was and by at least 10 ms', () => {
  assert.equal(verdictOf('p95', 50, 39.9), 'better');
  assert.equal(verdictOf('p95', 50, 40), 'same', 'exactly a fifth is no change');
  assert.equal(verdictOf('p95', 100, 82), 'same', '18% faster is within the bound');
  assert.equal(verdictOf('p95', 100, 79.9), 'better');
  assert.equal(verdictOf('p95', 30, 20.5), 'same', 'a third faster, but by 9.5 ms');
});

test('errors are worse when they grew and better when they fell', () => {
  assert.equal(verdictOf('errors', 1, 2), 'worse');
  assert.equal(verdictOf('errors', 2, 1), 'better');
  assert.equal(verdictOf('errors', 2, 2), 'same');
});

test('an Apdex is worse when it fell at the two decimals the tile shows', () => {
  assert.equal(verdictOf('apdex', 0.95, 0.9), 'worse');
  assert.equal(verdictOf('apdex', 0.9, 0.95), 'better');
  assert.equal(verdictOf('apdex', 0.95, 0.948), 'same');
  assert.equal(verdictOf('apdex', 0.925, 0.9205), 'worse', '0.93 → 0.92 is a fall');
  assert.equal(verdictOf('apdex', 0.935, 0.9305), 'worse', '0.94 → 0.93 is a fall');
  assert.equal(verdictOf('apdex', 0.9205, 0.925), 'better', '0.92 → 0.93 is a rise');
  assert.equal(verdictOf('apdex', 0.926, 0.934), 'same', '0.93 → 0.93 is no change, though it moved 0.008');
});

test('a side without data has no verdict', () => {
  assert.equal(verdictOf('p95', null, 50), 'same');
  assert.equal(verdictOf('errors', 3, undefined), 'same');
});

// --- the page --------------------------------------------------------------------------

const today = (hours, minutes, seconds) => new Date().setHours(hours, minutes, seconds, 0);
const server = { marks: [], totals: null, asked: [], windows: null, rows: {} };

function answer(url) {
  if (url.pathname === '/api/marks') return { marks: server.marks };
  if (url.pathname === '/api/compare') {
    const service = url.searchParams.get('service');
    server.asked.push({ before: url.searchParams.get('before'), after: url.searchParams.get('after'), ...(service ? { service } : {}) });
    const windows = server.windows || { before: { from: 1000, to: 1999 }, after: { from: 2000, to: 2999 } };
    return { ...windows, totals: server.totals, endpoints: [], queries: [], errors: [], ...server.rows };
  }
  return {};
}

async function openCompare(query = {}) {
  globalThis.fetch = async (input) => new Response(JSON.stringify(answer(new URL(input, 'http://localhost:4000'))), { status: 200 });
  const api = await import(JS + 'api.js');
  const router = await import(JS + 'router.js');
  const page = await import(JS + 'pages/compare.js');
  router.register('/compare');
  router.replace('/compare', query);
  api.state.marks = server.marks;
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const ctx = { params: {}, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle() {}, navigate() {} };
  const instance = page.render(root, ctx);
  await settle();
  return { root, instance };
}

const tileOf = (root, caption) => root.querySelectorAll('.cmp-tile')
  .find((t) => t.querySelector('.stat-caption').textContent.split(' · ')[0] === caption);

const twoMarks = [{ id: 2, at: 2000, name: 'after' }, { id: 1, at: 1000, name: 'before' }];
const someTotals = { requests: 10, errors: 0, p95Ms: 50, apdex: 1 };

// --- the default pair (pages.adoc#compare) ----------------------------------------------

const start = (at, service) => ({ id: at, at, name: 'start', service, note: 'pid ' + at });
const made = (at, name, service = null) => ({ id: at, at, name, service, note: null });

/** What the Before and After selects hold. */
function chosen(root) {
  const [before, after] = root.querySelectorAll('select').map((s) => s.value);
  return { before, after };
}

async function openWithMarks(marks, { service = '', query = {} } = {}) {
  server.marks = marks;
  server.totals = { before: someTotals, after: someTotals };
  server.asked.length = 0;
  const api = await import(JS + 'api.js');
  api.state.service = service;
  const opened = await openCompare(query);
  api.state.service = '';
  return opened;
}

test('two start marks of different services are no comparison: the page shows its guidance', async () => {
  const { root, instance } = await openWithMarks([start(9000, 'load-gen'), start(2000, 'silk-bookstore')]);
  assert.deepEqual(server.asked, [], 'nothing was compared');
  assert.deepEqual(chosen(root), { before: '', after: '' });
  assert.match(root.textContent, /Compare needs two marks/);
  assert.match(root.textContent, /Mark this moment/);
  assert.match(root.textContent, /mark before/);
  instance.destroy();
});

test('the two newest marks somebody made win over newer start marks', async () => {
  const { root, instance } = await openWithMarks([
    start(9000, 'orders'), start(8000, 'orders'), made(5000, 'second'), made(4000, 'first'), made(3000, 'older'),
  ]);
  assert.deepEqual(chosen(root), { before: 'first', after: 'second' });
  assert.deepEqual(server.asked, [{ before: 'first', after: 'second' }]);
  instance.destroy();
});

test('with no two made marks the page takes the two newest start marks of the newest mark\'s service', async () => {
  const { root, instance } = await openWithMarks([
    start(9000, 'orders'), start(8000, 'bookstore'), start(7000, 'orders'), start(6000, 'orders'), start(5000, 'bookstore'),
  ]);
  assert.deepEqual(chosen(root), { before: '7000', after: '9000' });
  instance.destroy();
});

test('the top bar\'s service picks the start marks over the service of the newest mark', async () => {
  const { root, instance } = await openWithMarks([
    start(9000, 'orders'), start(8000, 'bookstore'), start(7000, 'orders'), start(6000, 'bookstore'),
  ], { service: 'bookstore' });
  assert.deepEqual(chosen(root), { before: '6000', after: '8000' });
  instance.destroy();
});

test('a top bar\'s service with one start mark borrows no other service\'s', async () => {
  const { root, instance } = await openWithMarks([
    start(9000, 'orders'), start(8000, 'bookstore'), start(7000, 'orders'),
  ], { service: 'bookstore' });
  assert.deepEqual(server.asked, []);
  assert.match(root.textContent, /Compare needs two marks/);
  instance.destroy();
});

test('one made mark that names no service leaves the start marks to the newest mark that names one', async () => {
  const { root, instance } = await openWithMarks([made(9000, 'before'), start(8000, 'orders'), start(7000, 'orders')]);
  assert.deepEqual(chosen(root), { before: '7000', after: '8000' });
  instance.destroy();
});

test('an explicit before and after are never overridden', async () => {
  const marks = [made(9000, 'newest'), made(8000, 'newer'), made(7000, 'old'), made(6000, 'oldest')];
  const { root, instance } = await openWithMarks(marks, { query: { before: 'oldest', after: 'old' } });
  assert.deepEqual(chosen(root), { before: 'oldest', after: 'old' });
  assert.deepEqual(server.asked, [{ before: 'oldest', after: 'old' }]);
  instance.destroy();
});

// --- the traffic a pair compares (pages.adoc#compare) ------------------------------------

const windowsLine = (root) => root.querySelector('.cmp-windows').textContent;
const hashQuery = async () => (await import(JS + 'router.js')).currentRoute().query;
const twoRuns = [start(9000, 'orders'), start(8000, 'bookstore'), start(7000, 'orders')];

test('a default pair of one service\'s start marks compares that service, and the line says so', async () => {
  const { root, instance } = await openWithMarks(twoRuns);
  assert.deepEqual(server.asked, [{ before: '7000', after: '9000', service: 'orders' }]);
  assert.match(windowsLine(root), /^Traffic of orders · Before /);
  instance.destroy();
});

test('the URL keeps the pair\'s service without naming the top bar\'s, so a Live tick and a reload compare the same traffic', async () => {
  const { instance } = await openWithMarks(twoRuns);
  const query = await hashQuery();
  assert.deepEqual([query.before, query.after, query.scope, query.service], ['7000', '9000', 'orders', undefined]);
  instance.refresh();
  await settle();
  assert.deepEqual(server.asked[1], { before: '7000', after: '9000', service: 'orders' }, 'the tick');
  instance.destroy();
  const reloaded = await openWithMarks(twoRuns, { query });
  assert.deepEqual(server.asked, [{ before: '7000', after: '9000', service: 'orders' }], 'the reload');
  assert.match(windowsLine(reloaded.root), /^Traffic of orders · /);
  reloaded.instance.destroy();
});

test('an explicit before and after compare what the top bar names, even when they are the default pair', async () => {
  const { root, instance } = await openWithMarks(twoRuns, { query: { before: '7000', after: '9000' } });
  assert.deepEqual(server.asked, [{ before: '7000', after: '9000' }]);
  assert.doesNotMatch(windowsLine(root), /Traffic/);
  assert.equal((await hashQuery()).scope, undefined);
  instance.destroy();
});

test('a URL that names one window leaves the page no pair of one service\'s to speak for', async () => {
  const { instance } = await openWithMarks(twoRuns, { query: { before: '7000' } });
  assert.deepEqual(server.asked, [{ before: '7000', after: '9000' }]);
  assert.equal((await hashQuery()).scope, undefined);
  instance.destroy();
});

test('a top bar that names a service is the traffic, and the line has nothing to add', async () => {
  const { root, instance } = await openWithMarks(twoRuns.concat(start(6000, 'bookstore')), { service: 'bookstore' });
  assert.deepEqual(server.asked, [{ before: '6000', after: '8000', service: 'bookstore' }]);
  assert.doesNotMatch(windowsLine(root), /Traffic/);
  assert.equal((await hashQuery()).scope, undefined);
  instance.destroy();
});

test('a service chosen in the top bar wins over the URL\'s pair', async () => {
  const { instance } = await openWithMarks(twoRuns, { service: 'bookstore', query: { before: '7000', after: '9000', scope: 'orders' } });
  assert.deepEqual(server.asked, [{ before: '7000', after: '9000', service: 'bookstore' }]);
  instance.destroy();
});

test('a pair somebody made compares what the top bar names', async () => {
  const { root, instance } = await openWithMarks([made(9000, 'second', 'orders'), made(8000, 'first', 'orders')]);
  assert.deepEqual(server.asked, [{ before: 'first', after: 'second' }]);
  assert.doesNotMatch(windowsLine(root), /Traffic/);
  instance.destroy();
});

test('choosing another mark is an explicit choice, so the pair\'s service goes with the default', async () => {
  const { root, instance } = await openWithMarks([...twoRuns, start(6000, 'orders')]);
  const [before] = root.querySelectorAll('select');
  before.value = '6000';
  before.dispatch('change');
  await settle();
  assert.deepEqual(server.asked.at(-1), { before: '6000', after: '9000' });
  assert.equal((await hashQuery()).scope, undefined);
  assert.doesNotMatch(windowsLine(root), /Traffic/);
  instance.destroy();
});

test('the Compare button and the Until select leave the pair as it is, and its service with it', async () => {
  const { root, instance } = await openWithMarks(twoRuns);
  root.querySelector('.btn-primary').click();
  await settle();
  assert.deepEqual(server.asked.at(-1), { before: '7000', after: '9000', service: 'orders' });
  const until = root.querySelectorAll('select')[2];
  until.value = '8000';
  until.dispatch('change');
  await settle();
  assert.deepEqual(server.asked.at(-1), { before: '7000', after: '9000', service: 'orders' });
  assert.equal((await hashQuery()).scope, 'orders');
  instance.destroy();
});

test('a row\'s link opens the page of that row, and leaves the pair\'s service behind', async () => {
  const row = { endpointId: 'e1', service: 'orders', name: 'GET /orders', verdict: 'same', before: null, after: null };
  server.rows = { endpoints: [row] };
  const { root, instance } = await openWithMarks(twoRuns);
  server.rows = {};
  root.querySelector('tbody tr').click();
  assert.equal(location.hash, '#/endpoints/e1');
  instance.destroy();
});

test('the guidance points at the lists when they hold two marks, and not when they hold fewer', async () => {
  const two = await openWithMarks([start(9000, 'orders'), start(8000, 'bookstore')]);
  assert.match(two.root.textContent, /choose two from the lists/);
  two.instance.destroy();
  const one = await openWithMarks([start(9000, 'orders')]);
  assert.match(one.root.textContent, /Compare needs two marks/);
  assert.doesNotMatch(one.root.textContent, /choose two from the lists/);
  one.instance.destroy();
});

test('a Live tick leaves the mark selects alone when the marks did not change, so an open list stays open', async () => {
  server.marks = twoMarks;
  server.totals = { before: someTotals, after: someTotals };
  const { root, instance } = await openCompare();
  const selects = root.querySelectorAll('select');
  const first = selects.map((s) => s.children.slice());
  instance.refresh();
  await settle();
  selects.forEach((s, i) => assert.ok(s.children.every((o, j) => o === first[i][j]), s.getAttribute('aria-label') + ' kept its options'));
  assert.deepEqual(selects.map((s) => s.value), ['before', 'after', 'now']);
  instance.destroy();
});

test('a before window without a request has no p95, and the tile calls nothing worse', async () => {
  server.marks = twoMarks;
  // the API's totals over no request: no p95 and no Apdex
  server.totals = { before: { requests: 0, errors: 0, p95Ms: null, apdex: null }, after: { requests: 201, errors: 0, p95Ms: 285, apdex: 0.97 } };
  const { root, instance } = await openCompare();
  const tile = tileOf(root, 'p95');
  assert.equal(tile.querySelector('.cmp-before').textContent, '—');
  assert.ok(tile.classList.contains('is-same'), tile.className);
  assert.equal(tileOf(root, 'requests per second').querySelector('.cmp-before').textContent, '—');
  instance.destroy();
});

// --- the two windows (pages.adoc#compare) -------------------------------------------------

/** The API's bounds for `[before, after)` and `[after, until)`: each `to` is one before the moment that ends it. */
const bounds = (before, after, until) => ({ before: { from: before, to: after - 1 }, after: { from: after, to: until - 1 } });

const plenty = { requests: 200, errors: 0, rps: 2, p95Ms: 50, apdex: 1 };

async function openWindows(windows, totals, query) {
  server.marks = twoMarks;
  server.windows = windows;
  server.totals = totals;
  const opened = await openCompare(query);
  return { ...opened, line: () => opened.root.querySelector('.cmp-windows') };
}

test('the line under the bar prints both windows and their lengths', async () => {
  const windows = bounds(today(10, 6, 34), today(10, 6, 41), today(10, 7, 49));
  const { line, instance } = await openWindows(windows, { before: plenty, after: plenty });
  assert.equal(line().textContent, 'Before 10:06:34–10:06:41 (7 s) · After 10:06:41–now (1 min 8 s)');
  instance.destroy();
});

test('a Live tick moves the printed After window with the clock, and the Before window stays', async () => {
  const before = today(10, 6, 34), after = today(10, 6, 41);
  const { line, instance } = await openWindows(bounds(before, after, today(10, 7, 49)), { before: plenty, after: plenty });
  server.windows = bounds(before, after, today(10, 8, 1));
  instance.refresh();
  await settle();
  assert.equal(line().textContent, 'Before 10:06:34–10:06:41 (7 s) · After 10:06:41–now (1 min 20 s)');
  instance.destroy();
});

test('an until that is a mark ends the After window at that mark, not at now', async () => {
  const windows = bounds(today(10, 6, 34), today(10, 6, 41), today(10, 6, 51));
  const { line, instance } = await openWindows(windows, { before: plenty, after: plenty }, { before: 'before', after: 'after', until: 'later' });
  assert.equal(line().textContent, 'Before 10:06:34–10:06:41 (7 s) · After 10:06:41–10:06:51 (10 s)');
  instance.destroy();
});

test('a window of another day names the day', async () => {
  const yesterday = new Date(today(10, 6, 34) - 86400000);
  const label = yesterday.toLocaleString('en-US', { month: 'short', day: 'numeric' });
  const { line, instance } = await openWindows(bounds(+yesterday, +yesterday + 7000, Date.now()), { before: plenty, after: plenty });
  assert.match(line().textContent, new RegExp(`^Before ${label} 10:06:34–${label} 10:06:41 \\(7 s\\) · After ${label} 10:06:41–now`));
  instance.destroy();
});

test('the line goes when the page falls back to its guidance', async () => {
  const { line, instance } = await openWindows(bounds(1000, 2000, 3000), { before: plenty, after: plenty });
  assert.equal(line().hidden, false);
  server.marks = [];
  const api = await import(JS + 'api.js');
  const router = await import(JS + 'router.js');
  api.state.marks = [];
  router.replace('/compare', {});
  instance.refresh();
  await settle();
  assert.equal(line().hidden, true);
  instance.destroy();
});

test('a rate stands beside the requests, so windows of different lengths can be read together', async () => {
  const { root, instance } = await openWindows(bounds(1000, 2000, 3000), {
    before: { ...plenty, requests: 4, rps: 0.57 }, after: { ...plenty, requests: 162, rps: 2.38 },
  });
  const captions = root.querySelectorAll('.cmp-tile').map((t) => t.querySelector('.stat-caption').textContent.split(' · ')[0]);
  assert.deepEqual(captions, ['requests', 'requests per second', 'errors', 'p95', 'apdex']);
  const tile = tileOf(root, 'requests per second');
  assert.equal(tile.querySelector('.cmp-before').textContent, '0.57/s');
  assert.equal(tile.querySelector('.cmp-after').textContent, '2.38/s');
  assert.ok(tile.classList.contains('is-same'), tile.className);
  instance.destroy();
});

test('a side under 20 requests is marked with its count, and the p95 and the Apdex give no verdict', async () => {
  const windows = bounds(today(10, 6, 34), today(10, 6, 41), today(10, 7, 49));
  const { root, line, instance } = await openWindows(windows, {
    before: { requests: 4, errors: 0, rps: 0.57, p95Ms: 123, apdex: 1 },
    after: { requests: 162, errors: 9, rps: 2.38, p95Ms: 505, apdex: 0.91 },
  });
  assert.equal(line().textContent, 'Before 10:06:34–10:06:41 (7 s, 4 requests: too few to judge) · After 10:06:41–now (1 min 8 s)');
  for (const caption of ['p95', 'apdex']) {
    const tile = tileOf(root, caption);
    assert.ok(tile.classList.contains('is-same'), caption + ': ' + tile.className);
    assert.equal(tile.querySelector('.stat-caption').textContent, caption + ' · too few to judge');
    assert.notEqual(tile.querySelector('.cmp-before').textContent, '—', 'the number still prints');
  }
  assert.ok(tileOf(root, 'errors').classList.contains('is-worse'), 'an error is a count and no estimate');
  instance.destroy();
});

test('the after side is marked as the before side is, and one request takes the singular', async () => {
  const { line, instance } = await openWindows(bounds(today(10, 0, 0), today(10, 1, 0), today(10, 2, 0)), {
    before: plenty, after: { ...plenty, requests: 1 },
  });
  assert.match(line().textContent, /After .*\(1 min, 1 request: too few to judge\)$/);
  assert.doesNotMatch(line().textContent, /Before [^·]*too few/);
  instance.destroy();
});

test('20 requests on a side are enough to judge, and 19 are not', async () => {
  const worse = { ...plenty, p95Ms: 500 };
  const at = (requests) => openWindows(bounds(1000, 2000, 3000), { before: { ...plenty, requests }, after: { ...worse, requests: 200 } });
  const enough = await at(20);
  assert.ok(tileOf(enough.root, 'p95').classList.contains('is-worse'));
  assert.doesNotMatch(enough.line().textContent, /too few/);
  enough.instance.destroy();
  const short = await at(19);
  assert.ok(tileOf(short.root, 'p95').classList.contains('is-same'));
  assert.match(short.line().textContent, /19 requests: too few to judge/);
  short.instance.destroy();
});

// --- a row with one side (pages.adoc#compare) -----------------------------------------------

const endpointSide = { calls: 67, errors: 4, p50Ms: 12.8, p95Ms: 20, maxMs: 30, dbCallsPerRequest: 1.5, dbMsPerRequest: 2 };
const endpointRow = (id, verdict, before, after) => ({ endpointId: id, service: 's', name: 'GET /' + id, verdict, before, after });
const querySide = { calls: 8, callsPerRequest: 0.5, p95Ms: 3, totalMs: 40 };
const queryRow = (id, verdict, before, after) => ({ queryId: id, service: 's', statement: 'SELECT ' + id, statementCut: false, verdict, before, after });
const errorRow = (id, verdict, before, after) => ({ errorId: id, service: 's', type: 'E', message: id, verdict, before, after });

/** The `before → after` cells of the row that shows `name`, as they read. */
function cellsOf(root, name) {
  const row = root.querySelectorAll('tbody tr').find((tr) => tr.textContent.includes(name));
  return row.querySelectorAll('.ba').map((cell) => cell.textContent);
}

async function openRows(rows) {
  server.rows = rows;
  const opened = await openWindows(bounds(1000, 2000, 3000), { before: plenty, after: plenty });
  server.rows = {};
  return opened;
}

test('a new row prints its after side alone, in every cell and with no arrow', async () => {
  const { root, instance } = await openRows({ endpoints: [endpointRow('a', 'new', null, endpointSide)] });
  assert.deepEqual(cellsOf(root, 'GET /a'), ['67', '4', '12.8 ms', '20.0 ms', '30.0 ms', '1.50', '2.0 ms']);
  assert.equal(root.querySelector('tbody tr .ba-arrow'), null);
  instance.destroy();
});

test('a gone row prints its before side alone', async () => {
  const { root, instance } = await openRows({ queries: [queryRow('q', 'gone', querySide, null)] });
  assert.deepEqual(cellsOf(root, 'SELECT q'), ['8', '0.50', '3.0 ms', '40.0 ms']);
  assert.ok(root.querySelector('tbody tr .ba-before'));
  assert.equal(root.querySelector('tbody tr .ba-after'), null);
  instance.destroy();
});

test('a new or gone error prints its one count, the API\'s 0 of the other side left out', async () => {
  const { root, instance } = await openRows({ errors: [errorRow('fresh', 'new', 0, 3), errorRow('fixed', 'gone', 5, 0)] });
  assert.deepEqual(cellsOf(root, 'fresh'), ['3']);
  assert.deepEqual(cellsOf(root, 'fixed'), ['5']);
  instance.destroy();
});

test('an error with no message names the call that failed, whole in the title, and a message wins', async () => {
  const call = 'GET localhost:8081/api/flaky';
  const { root, instance } = await openRows({
    errors: [
      { ...errorRow('', 'new', 0, 3), errorId: 'c', type: '500', target: call },
      { ...errorRow('its message', 'new', 0, 2), errorId: 'm', target: call + '/other' },
    ],
  });
  const [named, messaged] = root.querySelectorAll('tbody tr').slice(-2).map((tr) => tr.querySelectorAll('.cell-ellipsis').at(-1));
  assert.equal(named.textContent, call);
  assert.equal(named.getAttribute('title'), call);
  assert.equal(messaged.textContent, 'its message');
  instance.destroy();
});

test('an error row recorded before the target has an empty cell, and no word for the lack of one', async () => {
  const { root, instance } = await openRows({ errors: [{ ...errorRow('', 'new', 0, 3), errorId: 'c', type: '500' }] });
  assert.ok(!root.textContent.includes('undefined'), root.textContent);
  instance.destroy();
});

test('a row with two sides keeps the pair, and a dash for a value one side lacks', async () => {
  const { root, instance } = await openRows({
    endpoints: [endpointRow('a', 'same', endpointSide, { ...endpointSide, calls: 70 })],
    queries: [queryRow('q', 'same', { ...querySide, callsPerRequest: null }, querySide)],
    errors: [errorRow('kept', 'worse', 1, 2)],
  });
  assert.equal(cellsOf(root, 'GET /a')[0], '67→70');
  assert.equal(cellsOf(root, 'SELECT q')[1], '—→0.50');
  assert.deepEqual(cellsOf(root, 'kept'), ['1→2']);
  instance.destroy();
});

test('a new row whose one side has no value reads a dash alone', async () => {
  const { root, instance } = await openRows({ queries: [queryRow('q', 'new', null, { ...querySide, callsPerRequest: null })] });
  assert.equal(cellsOf(root, 'SELECT q')[1], '—');
  instance.destroy();
});

test('the tables keep the API\'s verdicts, whatever the size of a side', async () => {
  const side = { calls: 4, errors: 0, p50Ms: 1, p95Ms: 2, maxMs: 3, dbCallsPerRequest: 1, dbMsPerRequest: 1 };
  server.rows = { endpoints: [{ endpointId: 'e1', service: 's', name: 'GET /a', verdict: 'worse', before: side, after: { ...side, errors: 1 } }] };
  const few = { ...plenty, requests: 4 };
  const { root, instance } = await openWindows(bounds(1000, 2000, 3000), { before: few, after: few });
  server.rows = {};
  assert.ok(root.querySelector('.verdict-worse'), 'the chip reads the API');
  instance.destroy();
});
