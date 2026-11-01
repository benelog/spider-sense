// pages/trace.js against traces the test controls: the waterfall, the profile and the span
// drawer read the trace's own numbers (pages.adoc#waterfall, #profile, #span-drawer).
import './browser-env.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const JS = '../../main/resources/public/assets/js/';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let api, router, ui, page;

/** The traces the server holds, by id. */
const traces = new Map();

globalThis.fetch = async (input) => {
  const url = new URL(input, 'http://localhost:4000');
  const id = decodeURIComponent(url.pathname.slice('/api/traces/'.length));
  const body = url.pathname.startsWith('/api/traces/') && traces.has(id) ? traces.get(id) : {};
  return new Response(JSON.stringify(body), { status: 200 });
};

before(async () => {
  api = await import(JS + 'api.js');
  router = await import(JS + 'router.js');
  ui = await import(JS + 'ui.js');
  page = await import(JS + 'pages/trace.js');
  router.register('/traces/:id');
  api.state.status = { thresholds: { slowRequestMs: 500, slowQueryMs: 100 }, counts: { traces: 1 } };
});

// Near the epoch, so a start in nanoseconds is exact in a double and the offsets come out whole.
const T0 = 1_000_000;

/** What the open page last set as its title. */
let pageTitle = '';

/** A span `at` ms into the trace, lasting `ms`. */
function span(spanId, parentSpanId, at, ms, extra = {}) {
  return {
    spanId, parentSpanId, service: 'web', name: spanId, kind: parentSpanId ? 'INTERNAL' : 'SERVER',
    start: T0 + Math.floor(at), startNs: (T0 + at) * 1e6, durationMs: ms, status: 'UNSET', statusMessage: null,
    attributes: {}, events: [], scope: 'io.opentelemetry.test', category: 'internal', summary: spanId,
    slow: false, error: false, ...extra,
  };
}

/** Puts a trace on the server and opens its page. */
async function open(id, durationMs, spans, query = {}, logs = []) {
  traces.set(id, { traceId: id, start: T0, end: T0 + durationMs, durationMs, services: ['web'], spans, logs });
  router.replace('/traces/' + id, query);
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, { params: { id }, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle(text) { pageTitle = text; }, navigate() {} });
  await settle();
  return { root, instance };
}

const textOf = (root, cls) => root.querySelectorAll('span').filter((s) => s.classList.contains(cls)).map((s) => s.textContent);

test('a trace under a millisecond is drawn and measured against its own duration', async () => {
  // Durations a double holds exactly, so the shares come out whole.
  const { root, instance } = await open('short', 0.5, [span('root', null, 0, 0.5), span('child', 'root', 0.125, 0.25)]);
  assert.deepEqual(root.querySelector('.wf-head').children.map((c) => c.textContent), ['Span', 'Timeline', '0.5 ms total']);
  const bars = root.querySelectorAll('span').filter((s) => s.classList.contains('wf-bar'));
  assert.deepEqual(bars.map((b) => b.style.width), ['100%', '50%']);
  assert.deepEqual(bars.map((b) => b.style.left), ['0%', '25%']);

  root.querySelectorAll('button').find((b) => b.textContent === 'Profile').click();
  const shares = root.querySelectorAll('tr.profile-row').map((tr) => tr.children[5].textContent);
  assert.deepEqual(shares, ['50.0', '50.0'], 'each self time is half of 0.5 ms');

  root.querySelector('tr.profile-row').click();
  const drawer = ui.drawerBody().querySelector('dl').children.map((c) => c.textContent);
  assert.equal(drawer[drawer.indexOf('duration') + 1], '0.5 ms · 100.0% of trace');
  assert.equal(drawer[drawer.indexOf('self') + 1], '0.3 ms · 50.0% of trace');
  instance.destroy();
});

test('a sort of the profile keeps the table, the focus on its header and the sideways scroll (ui.adoc#accessibility)', async () => {
  const { root, instance } = await open('sorted', 100, [
    span('root', null, 0, 100), span('slow', 'root', 10, 60), span('quick', 'root', 75, 5),
  ], { view: 'profile' });
  const button = root.querySelectorAll('th button').find((b) => b.textContent.startsWith('Elapsed'));
  const scroller = root.querySelector('.table-scroll');
  const names = () => root.querySelectorAll('tr.profile-row').map((tr) => tr.dataset.key);
  const gaps = () => root.querySelectorAll('tr.profile-row').map((tr) => tr.children[2].textContent);
  assert.deepEqual(names(), ['root', 'slow', 'quick']);
  assert.deepEqual(gaps(), ['-', '10.0 ms', '65.0 ms']);
  button.focus();
  scroller.scrollLeft = 90;
  button.click();
  assert.ok(root.contains(button), 'the button that was pressed is still on the page');
  assert.equal(document.activeElement, button);
  assert.equal(scroller.scrollLeft, 90);
  assert.equal(root.querySelector('.table-scroll'), scroller);
  assert.equal(button.parentNode.getAttribute('aria-sort'), 'descending');
  assert.equal(root.querySelectorAll('th button').find((b) => b.textContent.startsWith('Start')).parentNode.getAttribute('aria-sort'), 'none');
  assert.deepEqual(names(), ['root', 'slow', 'quick'], 'the longest first');
  assert.deepEqual(gaps(), ['-', '-', '-'], 'the gap means nothing out of start order');
  root.querySelectorAll('th button').find((b) => b.textContent.startsWith('Self')).click();
  assert.deepEqual(names(), ['slow', 'root', 'quick'], 'the same table takes the next sort');
  assert.equal(router.currentRoute().query.sort, 'self');
  root.querySelectorAll('button').find((b) => b.textContent === 'Waterfall').click();
  root.querySelectorAll('button').find((b) => b.textContent === 'Profile').click();
  assert.deepEqual(names(), ['slow', 'root', 'quick'], 'a table built anew after the waterfall reads the same');
  assert.equal(root.querySelector('th[aria-sort="descending"]').textContent, 'Self▼');
  instance.destroy();
});

test('a sort of the profile keeps the row of the open span selected', async () => {
  const { root, instance } = await open('selected', 100, [
    span('root', null, 0, 100), span('slow', 'root', 10, 60), span('quick', 'root', 75, 5),
  ], { view: 'profile' });
  const selected = () => root.querySelectorAll('tr.selected').map((tr) => tr.dataset.key);
  root.querySelectorAll('tr.profile-row').find((tr) => tr.dataset.key === 'slow').click();
  assert.deepEqual(selected(), ['slow']);
  root.querySelectorAll('th button').find((b) => b.textContent.startsWith('Self')).click();
  assert.deepEqual(root.querySelectorAll('tr.profile-row').map((tr) => tr.dataset.key), ['slow', 'root', 'quick']);
  assert.deepEqual(selected(), ['slow'], 'the drawer is still open on that span');
  instance.destroy();
});

test('the header counts one span, one error and one log in the singular', async () => {
  const log = { id: 'l1', at: T0 + 1, severity: 'ERROR', logger: 'web.Items', body: 'boom', attributes: {} };
  const { root, instance } = await open('single', 4, [span('root', null, 0, 4, { error: true, status: 'ERROR' })], {}, [log]);
  const counts = root.querySelector('.trace-head').querySelectorAll('span, a').map((e) => e.textContent).filter((t) => /^\d+ \w+$/.test(t));
  assert.deepEqual(counts, ['1 span', '1 error', '1 log']);
  instance.destroy();
});

test('a trace rooted in a client span reads its root\'s summary in the header and the title, not a bare method', async () => {
  const summary = 'GET http://localhost:8083/items/SKU-000058 → 200';
  const { root, instance } = await open('client', 4, [span('root', null, 0, 4, { name: 'GET', kind: 'CLIENT', category: 'http', summary })]);
  assert.equal(root.querySelector('.trace-head').querySelector('b').textContent, summary);
  assert.equal(pageTitle, summary);
  instance.destroy();
});

test('a root span with no summary reads its name, and a trace with no span reads Trace', async () => {
  const { root, instance } = await open('named', 4, [span('root', null, 0, 4, { name: 'nightly', summary: undefined })]);
  assert.equal(root.querySelector('.trace-head').querySelector('b').textContent, 'nightly');
  assert.equal(pageTitle, 'nightly');
  instance.destroy();
  const empty = await open('empty', 0, []);
  assert.equal(empty.root.querySelector('.trace-head').querySelector('b').textContent, 'Trace');
  assert.equal(pageTitle, 'Trace');
  empty.instance.destroy();
});

test('a hot step keeps its slow or error tint, and a slow step has a turtle besides', async () => {
  // POST /items took 1,100 ms, its INSERT 700 ms, and a failed notify 300 ms: all three are hot.
  const { root, instance } = await open('hot', 1100, [
    span('post', null, 0, 1100, { summary: 'POST /items → 201', category: 'http', slow: true }),
    span('insert', 'post', 10, 700, { summary: 'INSERT items', category: 'db', slow: true }),
    span('notify', 'post', 720, 300, { summary: 'notify', error: true, status: 'ERROR' }),
  ], { view: 'profile' });
  const rows = root.querySelectorAll('tr.profile-row');
  const marks = (tr) => tr.className.split(' ').filter((c) => ['hot', 'warn', 'err'].includes(c)).sort().join(' ');
  assert.deepEqual(rows.map(marks), ['hot warn', 'hot warn', 'err hot']);
  const markers = (tr) => tr.querySelectorAll('span').filter((s) => s.classList.contains('marker')).map((s) => s.getAttribute('title'));
  assert.deepEqual(rows.map(markers), [['Slow'], ['Slow'], ['Error']]);
  instance.destroy();

  // With equal specificity the last rule wins, so the hot tint comes before the status tints.
  const css = readFileSync(new URL('../../main/resources/public/assets/app.css', import.meta.url), 'utf8');
  const at = (selector) => css.indexOf('\n' + selector + ' {');
  assert.ok(at('.profile-row.hot td') >= 0);
  assert.ok(at('.profile-row.hot td') < at('.profile-row.warn td'), 'a slow step that is hot too stays --warn');
  assert.ok(at('.profile-row.hot td') < at('.profile-row.err td'), 'a failed step that is hot too stays --err');
});

test('a profile step is slow as the server marks it, so a run of outbound calls the waterfall folds unmarked is unmarked', async () => {
  // Four outbound calls, one over slow.request.ms: a call is no request, so none is slow, and they fold.
  const call = (id, at, ms) => span(id, 'get', at, ms, { kind: 'CLIENT', category: 'http', summary: 'GET http://inventory/stock/{id} → 200' });
  const { root, instance } = await open('calls', 1000, [
    span('get', null, 0, 1000, { summary: 'GET /orders → 200', category: 'http', slow: true }),
    call('c1', 10, 100), call('c2', 120, 100), call('c3', 230, 700), call('c4', 940, 50),
  ], { view: 'profile' });
  const rows = root.querySelectorAll('tr.profile-row');
  assert.equal(rows.length, 2, 'the four calls are one run');
  const markers = (tr) => tr.querySelectorAll('span').filter((s) => s.classList.contains('marker')).map((s) => s.getAttribute('title'));
  assert.deepEqual(rows.map(markers), [['Slow'], []]);
  assert.ok(!rows[1].className.split(' ').includes('warn'), rows[1].className);
  instance.destroy();
});

test('a trace of no length draws its spans at the start and reads them as 0% of it', async () => {
  const { root, instance } = await open('instant', 0, [span('root', null, 0, 0)]);
  assert.equal(root.querySelector('.wf-head').children[2].textContent, '0.0 ms total');
  assert.equal(root.querySelector('span.wf-bar').style.left, '0%');
  root.querySelectorAll('button').find((b) => b.textContent === 'Profile').click();
  assert.equal(root.querySelector('tr.profile-row').children[5].textContent, '0.0');
  instance.destroy();
});

const drawerLinks = () => document.querySelector('.drawer-head').querySelectorAll('a')
  .map((a) => ({ text: a.textContent, ghost: a.classList.contains('btn-ghost'), href: a.getAttribute('href'), title: a.getAttribute('title') }));

test('the drawer\'s head links to the groups the span belongs to, with the top bar\'s query', async () => {
  // Spans as new as the page, which a test near the epoch is not: the window holds them.
  const now = Date.now();
  const recent = (id, parent, ids) => span(id, parent, 0, 4, { start: now - 1000, ...ids });
  api.state.service = 'web';
  api.state.range = '1h';
  const { root, instance } = await open('grouped', 4, [
    recent('entry', null, { endpointId: 'e1', queryId: null, errorId: 'x1' }),
    recent('select', 'entry', { endpointId: null, queryId: 'q1', errorId: 'x2' }),
    recent('plain', 'entry', { endpointId: null, queryId: null, errorId: null }),
  ]);
  const rows = root.querySelectorAll('.wf-row');

  rows[0].click();
  assert.deepEqual(drawerLinks(), [
    { text: 'Endpoint', ghost: true, href: '#/endpoints/e1?service=web&range=1h', title: 'Open the endpoint page' },
    { text: 'Error', ghost: true, href: '#/errors/x1?service=web&range=1h', title: 'Open the error page' },
  ]);

  rows[1].click();
  assert.deepEqual(drawerLinks().map((l) => l.text), ['Query', 'Error']);
  assert.equal(drawerLinks()[0].href, '#/queries/q1?service=web&range=1h');

  rows[2].click();
  assert.deepEqual(drawerLinks(), [], 'a span in no group has no link');
  assert.equal(document.querySelector('.drawer-actions'), null);
  instance.destroy();
  api.state.service = '';
  api.state.range = api.DEFAULT_RANGE;
});

test('a span the top bar\'s window no longer holds links with the narrowest range that does', async () => {
  const now = Date.now();
  const { root, instance } = await open('older', 4, [span('old', null, 0, 4, { start: now - 40 * 60_000, queryId: 'q1' })]);
  root.querySelector('.wf-row').click();
  assert.equal(drawerLinks()[0].href, '#/queries/q1?range=1h');
  instance.destroy();
});

test('a span from a recording made before the groups has no link, and the head reads as it did', async () => {
  const { root, instance } = await open('recorded', 4, [span('root', null, 0, 4)]);
  root.querySelector('.wf-row').click();
  assert.deepEqual(drawerLinks(), []);
  assert.equal(document.querySelector('.drawer-actions'), null);
  instance.destroy();
});

test('the span drawer gives the scope name last, after the attributes and the events', async () => {
  const failed = span('root', null, 0, 4, {
    error: true, status: 'ERROR', attributes: { 'http.route': '/items' },
    events: [{ name: 'exception', time: T0 + 2, attributes: { 'exception.type': 'java.lang.IllegalStateException' } }],
  });
  const { root, instance } = await open('scoped', 4, [failed]);
  root.querySelector('.wf-row').click();
  const blocks = ui.drawerBody().children;
  assert.ok(!blocks[0].textContent.includes('scope'), 'the first block holds the timing and the status, not the scope');
  assert.equal(blocks[blocks.length - 2].querySelector('.sub-head').textContent, 'Events');
  assert.equal(blocks[blocks.length - 1].textContent, 'scopeio.opentelemetry.test');
  instance.destroy();
});
