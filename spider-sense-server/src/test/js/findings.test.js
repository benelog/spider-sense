// pages/findings.js: the impact column, the evidence numbers and the cut list (pages.adoc#findings).
import './browser-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { document } from './fake-dom.js';
import { impactText, numberText, evidence, windowName } from '../../main/resources/public/assets/js/pages/findings.js';
import { state } from '../../main/resources/public/assets/js/api.js';
import { bothTimes } from '../../main/resources/public/assets/js/format.js';
import * as router from '../../main/resources/public/assets/js/router.js';

test('an empty state names the window the page shows, under a mark too (pages.adoc#findings)', () => {
  try {
    assert.equal(windowName(), 'in the last 15 min');
    state.range = 'all';
    assert.equal(windowName(), 'in all the data');
    state.marks = [{ id: 2, at: 2, name: 'before', service: null }, { id: 1, at: 1, name: 'start', service: 'orders' }];
    state.range = 'start';
    assert.equal(windowName(), 'since start');
    state.range = 'mark:before';
    assert.equal(windowName(), 'since before');
    state.range = 'mark:gone';
    assert.equal(windowName(), 'in the last 15 min', 'the window a mark that is gone falls back to');
  } finally {
    Object.assign(state, { range: '15m', marks: [] });
  }
});

test('each kind is ranked by its own number, with its unit in words in the title', () => {
  assert.deepEqual(impactText({ kind: 'error', numbers: { count: 1234 } }), { text: '1,234 times', cls: 'bad', title: '1,234 occurrences' });
  assert.deepEqual(impactText({ kind: 'log-error', numbers: { count: 3 } }), { text: '3 times', cls: 'bad', title: '3 error logs' });
  assert.deepEqual(impactText({ kind: 'error', numbers: { count: 1 } }), { text: '1 time', cls: 'bad', title: '1 occurrence' });
  assert.deepEqual(impactText({ kind: 'n-plus-one', numbers: { medianRepeats: 12, affected: 3 } }),
    { text: '12 × 3', title: '12 repeats (the median) × 3 affected requests' });
  assert.deepEqual(impactText({ kind: 'pool-exhausted', numbers: { pendingMax: 1 } }),
    { text: '1 pending', title: '1 request waiting for a connection at the peak' });
  assert.deepEqual(impactText({ kind: 'gc-pause', numbers: { worstMs: 312.4 } }), { text: '312 ms', title: '312 ms, the longest pause' });
  assert.deepEqual(impactText({ kind: 'heap-pressure', numbers: { ratioMax: 0.62 } }), { text: '62.0%', title: '62.0% of the heap limit at the peak' });
  assert.deepEqual(impactText({ kind: 'thread-growth', numbers: { first: 20, last: 32 } }), { text: '+12 threads', title: '+12 threads over the window' });
  assert.deepEqual(impactText({ kind: 'slow-query', numbers: { totalMs: 1500 } }), { text: '1,500 ms', title: '1,500 ms in total' });
});

test('a regression is ranked by the number of the kind it was', () => {
  assert.deepEqual(impactText({ kind: 'regression', numbers: { originalKind: 'error', count: 2 } }), { text: '2 times', cls: 'bad', title: '2 occurrences' });
});

test('usedMax is bytes on a heap-pressure and connections on a pool-exhausted', () => {
  assert.deepEqual(numberText('usedMax', 512 * 1024 * 1024, 'heap-pressure'), { text: '512 MiB' });
  assert.deepEqual(numberText('usedMax', 10, 'pool-exhausted'), { text: '10' });
});

test('a number takes the unit its key says', () => {
  assert.deepEqual(numberText('p95Ms', 312.4, 'slow-request'), { text: '312 ms' });
  assert.deepEqual(numberText('dbMsPerRequest', 1500, 'slow-request'), { text: '1,500 ms' });
  assert.deepEqual(numberText('dbCallsPerRequest', 2.5, 'slow-request'), { text: '2.50' });
  assert.deepEqual(numberText('dbShare', 0.62, 'slow-request'), { text: '62.0%' });
  assert.deepEqual(numberText('apdex', 0.9, 'slow-request'), { text: '0.90' });
  assert.deepEqual(numberText('max', 1234, 'thread-growth'), { text: '1,234' });
});

test('an absent value is a muted dash, a string is monospaced, a moment carries both times', () => {
  assert.deepEqual(numberText('p95Ms', null, 'slow-request'), { text: '-', cls: 'muted' });
  assert.deepEqual(numberText('gc', 'G1 Young Generation', 'gc-pause'), { text: 'G1 Young Generation', cls: 'mono' });
  assert.equal(numberText('lastSeen', 1_700_000_000_000, 'error').title, bothTimes(1_700_000_000_000));
});

test('an open finding\'s evidence follows a refresh, and a resolved one that came back says so (pages.adoc#findings)', async () => {
  const JS = '../../main/resources/public/assets/js/';
  const resolved = {
    id: 'error:edc69249b67c', kind: 'error', severity: 'low', state: 'new', service: 'web', title: 'error from GET /x in GET /a',
    why: '1 occurrence from GET /x in GET /a; boom', numbers: { count: 1 }, subject: { errorId: 'edc69249b67c' },
    traces: ['a'.repeat(32)], resolution: { at: Date.now() - 60_000, note: null },
  };
  const answer = { findings: [resolved], total: 1, requests: 10 };
  globalThis.fetch = async () => new Response(JSON.stringify(answer), { status: 200 });
  const api = await import(JS + 'api.js');
  const page = await import(JS + 'pages/findings.js');
  api.state.service = '';
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, { params: {}, initialQuery: {}, query: () => ({}), setTitle() {}, navigate() {} });
  await new Promise((r) => setTimeout(r, 30));
  root.querySelector('tbody tr').click();
  const part = (cls) => root.querySelector('tr.f-detail .' + cls);
  assert.match(part('f-ack').textContent, /^Resolved, not back since /);
  const links = part('f-links');
  answer.findings = [{
    ...resolved, kind: 'regression', severity: 'high', state: 'regressed',
    why: 'came back after it was resolved; 1 occurrence from GET /x in GET /a; boom', numbers: { originalKind: 'error', count: 1 },
  }];
  instance.refresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.match(part('f-ack').textContent, /^Resolved \d\d:\d\d:\d\d/, 'no longer "not back since"');
  assert.match(part('f-why').textContent, /^came back after it was resolved; /);
  assert.equal(part('f-links'), links, 'a part that did not change stays');
  instance.destroy();
});

test('a name in an evidence list has the whole of it in the title, since the list cuts it (ui.adoc#narrow-screens)', () => {
  const node = evidence({ id: 'f', kind: 'error', subject: {}, numbers: { endpoints: [{ name: 'GET /api/orders/{id}/enriched', count: 96 }] } }, () => {}, () => null);
  const name = node.querySelector('.f-list-name');
  assert.equal(name.textContent, 'GET /api/orders/{id}/enriched');
  assert.equal(name.getAttribute('title'), 'GET /api/orders/{id}/enriched');
});

test('a list the limit cut says how many findings there are', async () => {
  const JS = '../../main/resources/public/assets/js/';
  const answer = { findings: [], total: 0, requests: 10 };
  globalThis.fetch = async () => new Response(JSON.stringify(answer), { status: 200 });
  const api = await import(JS + 'api.js');
  const page = await import(JS + 'pages/findings.js');
  api.state.service = '';
  answer.findings = Array.from({ length: 100 }, (_, i) => ({
    id: 'f' + i, kind: 'slow-query', severity: 'warn', state: 'new', service: 'orders', title: 'Slow query ' + i, numbers: { totalMs: 100 },
  }));
  answer.total = 154;
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, { params: {}, initialQuery: {}, query: () => ({}), setTitle() {}, navigate() {} });
  await new Promise((r) => setTimeout(r, 30));
  const note = root.querySelector('.panel-note');
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, '100 of 154 findings; a service or a shorter range shows the rest. The counts are over these 100.');
  answer.total = 100;
  instance.refresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(note.hidden, true, 'a whole list says nothing');
  instance.destroy();
});

// --- the filters -----------------------------------------------------------

const finding = (id, severity, kind, state, extra = {}) => ({
  id, severity, kind, state, service: 'orders', title: 'Finding ' + id, numbers: { totalMs: 100 }, ...extra,
});

/** A ranked list with a bit of everything, the two set aside last as the API ranks them. */
const LIST = [
  finding('a', 'high', 'regression', 'regressed', { resolution: { at: 1, note: null }, numbers: { originalKind: 'error', count: 2 } }),
  finding('b', 'high', 'n-plus-one', 'new', { numbers: { medianRepeats: 5, affected: 1 } }),
  finding('c', 'medium', 'slow-query', 'new'),
  finding('d', 'medium', 'n-plus-one', 'ongoing', { numbers: { medianRepeats: 5, affected: 2 } }),
  finding('e', 'medium', 'slow-query', 'ongoing', { ack: { at: 1, note: null } }),
  finding('f', 'low', 'slow-query', 'ongoing', { resolution: { at: 1, note: null } }),
];

const settle = () => new Promise((r) => setTimeout(r, 30));
let onScreen = null;
let routerStarted = false;

/** The page at `#/findings` with `query`, run by the real router as the shell runs it: a change of the query refreshes it. */
async function openFindings(query = {}, answer = { findings: LIST, total: LIST.length, requests: 10 }) {
  const api = await import('../../main/resources/public/assets/js/api.js');
  const page = await import('../../main/resources/public/assets/js/pages/findings.js');
  const calls = [];
  globalThis.fetch = async (url) => { calls.push(String(url)); return new Response(JSON.stringify(answer), { status: 200 }); };
  api.state.service = '';
  if (!routerStarted) {
    routerStarted = true;
    router.register('/findings');
    router.start(() => { if (onScreen) onScreen.refresh(); });
  }
  onScreen = null;
  router.replace('/findings', query);
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  onScreen = page.render(root, { params: {}, initialQuery: query, query: () => router.currentRoute().query || {}, setTitle() {}, navigate() {} });
  await settle();
  return { root, calls, answer, instance: onScreen };
}

const chipNamed = (root, text) => root.querySelectorAll('.f-chip').find((c) => c.textContent.startsWith(text));
const rowsOf = (root) => root.querySelectorAll('tbody tr').filter((tr) => !tr.classList.contains('f-detail'));
/** The `#` and the title of each row listed. */
const listed = (root) => rowsOf(root).map((tr) => tr.children[0].textContent + ' ' + tr.children[5].textContent);

test('the chips count the rows the page holds, and a press filters them there and then (pages.adoc#findings)', async () => {
  const { root, calls, instance } = await openFindings();
  assert.deepEqual(root.querySelectorAll('.f-facet').map((g) => g.getAttribute('aria-label')), ['Severity', 'State', 'Kind']);
  assert.deepEqual(root.querySelectorAll('.f-chip').map((c) => c.textContent), [
    'high2', 'medium3', 'low1', 'regressed1', 'new2', 'ongoing3', 'Hide acknowledged and resolved2',
    'regression1', 'n+12', 'slow query3',
  ]);
  const chip = chipNamed(root, 'n+1');
  assert.equal(chip.tagName, 'BUTTON', 'a button, so the keyboard reaches it');
  assert.equal(chip.getAttribute('aria-pressed'), 'false');
  chip.click();
  assert.equal(chipNamed(root, 'n+1'), chip, 'the chip stays, and the focus with it');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(listed(root), ['2 Finding b', '4 Finding d'], 'the rows keep their rank in the full list');
  assert.equal(router.currentRoute().query.kind, 'n-plus-one');
  assert.match(location.hash, /^#\/findings\?kind=n-plus-one$/);
  assert.equal(chipNamed(root, 'high').textContent, 'high2', 'the counts stay what they were');
  assert.equal(calls.length, 1, 'a press asks the server for nothing');
  chip.click();
  assert.equal(rowsOf(root).length, LIST.length);
  assert.equal(router.currentRoute().query.kind, undefined, 'a list with nothing pressed names nothing');
  instance.destroy();
});

test('a shared link opens filtered: any pressed value of a group, in every group with one (pages.adoc#findings)', async () => {
  const { root, instance } = await openFindings({ kind: 'n-plus-one,slow-query', state: 'new' });
  assert.deepEqual(listed(root), ['2 Finding b', '3 Finding c']);
  assert.equal(chipNamed(root, 'slow query').getAttribute('aria-pressed'), 'true');
  assert.equal(chipNamed(root, 'new').getAttribute('aria-pressed'), 'true');
  assert.equal(chipNamed(root, 'high').getAttribute('aria-pressed'), 'false');
  instance.destroy();
});

test('a value no row holds is a pressed chip at 0, so a link naming it can be released (pages.adoc#findings)', async () => {
  const { root, instance } = await openFindings({ kind: 'pool-exhausted' });
  const chip = chipNamed(root, 'pool');
  assert.equal(chip.textContent, 'pool0');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  chip.click();
  assert.equal(rowsOf(root).length, LIST.length);
  assert.equal(chipNamed(root, 'pool'), undefined, 'released, it goes');
  instance.destroy();
});

test('the toggle leaves out the acknowledged and the resolved, and a regression stays (pages.adoc#findings)', async () => {
  const { root, instance } = await openFindings();
  assert.equal(rowsOf(root).length, 6, 'they are listed unless the toggle says otherwise');
  const toggle = chipNamed(root, 'Hide');
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(listed(root), ['1 Finding a', '2 Finding b', '3 Finding c', '4 Finding d']);
  assert.equal(router.currentRoute().query.hideAcked, '1');
  assert.equal(chipNamed(root, 'medium').textContent, 'medium3', 'the count stays over the rows the page holds');
  instance.destroy();
});

test('an open row stays open across a filter that hides it and a Live refresh, by its id (pages.adoc#findings)', async () => {
  const { root, answer, instance } = await openFindings();
  rowsOf(root)[2].click();
  assert.equal(root.querySelectorAll('tr.f-detail').length, 1);
  const n1 = chipNamed(root, 'n+1');
  n1.click();
  assert.equal(root.querySelectorAll('tr.f-detail').length, 0, 'the filter hides it');
  answer.findings = [finding('z', 'high', 'error', 'new', { numbers: { count: 1 } }), ...LIST];
  instance.refresh();
  await settle();
  assert.deepEqual(listed(root), ['3 Finding b', '5 Finding d'], 'the filter holds across the refresh');
  n1.click();
  assert.equal(root.querySelectorAll('tr.f-detail').length, 1, 'back, and still open');
  assert.equal(rowsOf(root)[3].children[5].textContent, 'Finding c');
  assert.equal(rowsOf(root)[3].querySelector('button').getAttribute('aria-expanded'), 'true', 'the same finding, by its id, at its new place');
  instance.destroy();
});

test('a filter that hides everything leaves one row saying so, and a way to clear (pages.adoc#findings)', async () => {
  const { root, instance } = await openFindings({ severity: 'low', state: 'new', hideAcked: '1' });
  const rows = rowsOf(root);
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /^No finding matches these filters\. /);
  rows[0].querySelector('button').click();
  assert.equal(rowsOf(root).length, LIST.length);
  assert.deepEqual(root.querySelectorAll('.f-chip').filter((c) => c.getAttribute('aria-pressed') === 'true'), []);
  assert.equal(location.hash, '#/findings');
  assert.equal(document.activeElement, root.querySelector('.f-chip'), 'the focus does not go with the button');
  instance.destroy();
});

test('an empty window still says it is empty, with no chip to press', async () => {
  const { root, instance } = await openFindings({ kind: 'error' }, { findings: [], total: 0, requests: 10 });
  assert.match(rowsOf(root)[0].textContent, /^Nothing worth fixing /);
  assert.equal(root.querySelector('.f-filters').hidden, true);
  instance.destroy();
});

test('a row is one row at every width, its cells named for the narrow layout to place (pages.adoc#findings)', async () => {
  const { root, instance } = await openFindings();
  assert.equal(root.querySelectorAll('.f-table table').length, 1, 'one table, and no second list beside it');
  assert.deepEqual(rowsOf(root)[1].children.map((td) => td.className.split(' ').find((c) => c.startsWith('f-c-'))),
    ['f-c-rank', 'f-c-severity', 'f-c-state', 'f-c-kind', 'f-c-service', 'f-c-title', 'f-c-impact']);
  instance.destroy();
});

test('the table states its roles, since below 720 px it is not displayed as one (ui.adoc#accessibility)', async () => {
  const { root, instance } = await openFindings();
  const roles = (selector) => [...new Set(root.querySelectorAll(selector).map((n) => n.getAttribute('role')))];
  assert.deepEqual(roles('table'), ['table']);
  assert.deepEqual(roles('thead, tbody'), ['rowgroup']);
  assert.deepEqual(roles('tr'), ['row']);
  assert.deepEqual(roles('th'), ['columnheader']);
  assert.deepEqual(roles('td'), ['cell']);
  assert.equal(root.querySelectorAll('th').length, 7, 'a column header for each of the row\'s cells');
  instance.destroy();
});

test('below 720 px the head leaves the sight and the layout, not the accessibility tree (ui.adoc#accessibility)', () => {
  const css = readFileSync(new URL('../../main/resources/public/assets/app.css', import.meta.url), 'utf8');
  const rule = (selector) => css.slice(css.indexOf(selector + ' {')).match(/\{([^}]*)\}/)[1].trim().split(/\s*;\s*/).filter(Boolean);
  assert.deepEqual(rule('.f-table thead'), rule('.sr-only'), 'the same pattern, for an element .sr-only cannot be set on at one width only');
  assert.ok(rule('.f-table thead').includes('position: absolute'), 'out of the flow, so the rows start where they did');
});

test('a change of the top bar keeps the filters, and no internal link carries them (pages.adoc#findings)', async () => {
  const api = await import('../../main/resources/public/assets/js/api.js');
  const { root, calls, instance } = await openFindings({ kind: 'slow-query', severity: 'medium', state: 'new', hideAcked: '1' });
  assert.deepEqual(listed(root), ['3 Finding c']);
  router.setQuery({ service: 'orders', range: '1h' });
  await settle();
  assert.equal(calls.length, 2, 'the top bar asks for the list again');
  assert.deepEqual(router.currentRoute().query, { kind: 'slow-query', severity: 'medium', state: 'new', hideAcked: '1', service: 'orders', range: '1h' });
  assert.deepEqual(listed(root), ['3 Finding c']);
  assert.deepEqual(Object.keys(api.sharedQuery()).filter((k) => ['severity', 'kind', 'state', 'hideAcked'].includes(k)), []);
  assert.doesNotMatch(router.link('/queries').href, /kind|severity|state|hideAcked/);
  instance.destroy();
});
