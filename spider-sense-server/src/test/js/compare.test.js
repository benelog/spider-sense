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

const server = { marks: [], totals: null, asked: [] };

function answer(url) {
  if (url.pathname === '/api/marks') return { marks: server.marks };
  if (url.pathname === '/api/compare') {
    server.asked.push({ before: url.searchParams.get('before'), after: url.searchParams.get('after') });
    return { totals: server.totals, endpoints: [], queries: [], errors: [] };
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
  const tile = root.querySelectorAll('.cmp-tile').find((t) => t.querySelector('.stat-caption').textContent === 'p95');
  assert.equal(tile.querySelector('.cmp-before').textContent, '—');
  assert.ok(tile.classList.contains('is-same'), tile.className);
  instance.destroy();
});
