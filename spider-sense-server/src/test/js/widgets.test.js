// widgets.js: where a finding points (pages.adoc#findings).
import './browser-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingTarget, queryTarget, traceTable } from '../../main/resources/public/assets/js/widgets.js';

const shared = { service: 'orders', range: '1h' };

test('a finding points at its subject page, the id encoded', () => {
  assert.deepEqual(findingTarget({ subject: { endpointId: 'GET /a/{id}' } }, shared), { path: '/endpoints/GET%20%2Fa%2F%7Bid%7D', query: shared, label: 'Endpoint' });
  assert.deepEqual(findingTarget({ subject: { queryId: 'q1' } }, shared), { path: '/queries/q1', query: shared, label: 'Query' });
  assert.deepEqual(findingTarget({ subject: { errorId: 'e1' } }, shared), { path: '/errors/e1', query: shared, label: 'Error' });
});

test('an N+1 points at its endpoint, and its statement is a second place to go', () => {
  const finding = { kind: 'n-plus-one', subject: { endpointId: 'e', queryId: 'q1' } };
  assert.equal(findingTarget(finding, shared).label, 'Endpoint');
  assert.deepEqual(queryTarget(finding, shared), { path: '/queries/q1', query: shared, label: 'Query' });
  assert.equal(queryTarget({ subject: { endpointId: 'e' } }, shared), null);
});

test('a pool or JVM finding points at the JVM page of its service', () => {
  assert.deepEqual(findingTarget({ service: 'books', subject: { pool: 'HikariPool-1' } }, shared),
    { path: '/jvm', query: { service: 'books', range: '1h' }, label: 'JVM' });
  assert.deepEqual(findingTarget({ subject: { jvm: true } }, shared), { path: '/jvm', query: shared, label: 'JVM' });
});

test('a log-error finding points at the error logs of its logger', () => {
  assert.deepEqual(findingTarget({ service: 'books', subject: { logger: 'com.example.Books' } }, {}),
    { path: '/logs', query: { service: 'books', severity: 'ERROR', q: 'com.example.Books' }, label: 'Logs' });
});

test('a finding with no page of its own points at its first trace, or nowhere', () => {
  assert.deepEqual(findingTarget({ subject: { job: 'nightly' }, traces: ['t1', 't2'] }, {}), { path: '/traces/t1', query: {}, label: 'Trace' });
  assert.equal(findingTarget({ subject: {} }, {}), null);
});

test('a trace row reads the root span\'s summary, one line with its chips and its markers', () => {
  const node = traceTable([{
    traceId: 't1', start: 1_700_000_000_000, rootName: 'GET', rootSummary: 'GET http://localhost:8083/items/SKU-000058 → 200',
    services: ['load-gen', 'warehouse', 'orders', 'billing'], durationMs: 5, spanCount: 2, error: true, slow: true,
  }]);
  const cell = node.querySelector('.trace-root');
  const name = cell.children[0];
  assert.equal(name.tagName, 'B');
  assert.equal(name.textContent, 'GET http://localhost:8083/items/SKU-000058 → 200');
  assert.equal(name.getAttribute('title'), 'GET http://localhost:8083/items/SKU-000058 → 200');
  assert.equal(cell.children.length, 2, 'the chips wrap as one, not one by one');
  assert.equal(cell.children[1].textContent, 'load-genwarehouseorders+1');
  const markers = node.querySelectorAll('span').filter((s) => s.classList.contains('marker')).map((s) => s.getAttribute('title'));
  assert.deepEqual(markers, ['Error', 'Slow request']);
  assert.ok(node.querySelector('tbody tr').classList.contains('is-error'));
  assert.ok(node.classList.contains('table-fit'), 'the column takes what the others leave');
  assert.equal(node.querySelector('table').style.minWidth, 408 + 320 + 'px', 'and keeps 320 px of it');
});

test('a trace recorded before rootSummary reads its root name, as it did', () => {
  const node = traceTable([{ traceId: 't1', start: 1_700_000_000_000, rootName: 'GET /report', services: ['orders'], durationMs: 5, spanCount: 2 }]);
  assert.equal(node.querySelector('.trace-root b').textContent, 'GET /report');
});

test('the slowest of a group show the span they are ordered by, with the bar on it (pages.adoc#endpoints)', () => {
  const row = (traceId, durationMs, matchMs) => ({ traceId, start: 1_700_000_000_000, rootName: 'GET /report', services: ['orders'], durationMs, matchMs, spanCount: 2 });
  const node = traceTable([row('a', 900, 850), row('b', 3000, 80)], { match: { label: 'Query', title: 'The query' } });
  assert.deepEqual(node.querySelectorAll('th').map((th) => th.textContent).slice(0, 4), ['Time', 'Root', 'Query', 'Duration']);
  const cells = (i) => node.querySelectorAll('tbody tr')[i].querySelectorAll('td').map((td) => td.textContent);
  assert.deepEqual(cells(0).slice(2, 4), ['850 ms', '900 ms']);
  assert.deepEqual(cells(1).slice(2, 4), ['80.0 ms', '3,000 ms']);
  const bars = node.querySelectorAll('.dbar-fill').map((bar) => bar.style.width);
  assert.equal(bars.length, 2, 'one bar a row, on the matching span');
  assert.equal(bars[0], '100%');
  assert.ok(parseFloat(bars[1]) < 10, bars[1]);
  const plain = traceTable([row('a', 900, 850)]);
  assert.ok(!plain.querySelectorAll('th').some((th) => th.textContent === 'Query'));
});

test('a trace row on a page of one service leaves its chip out and keeps the others (ui.adoc#narrow-screens)', () => {
  const row = (traceId, services) => ({ traceId, start: 1_700_000_000_000, rootName: 'GET /report', services, durationMs: 10, spanCount: 2 });
  const chipsOf = (node) => node.querySelectorAll('tbody tr').map((tr) => tr.querySelectorAll('.chip-service').map((c) => c.textContent));
  const rows = [row('a', ['orders']), row('b', ['orders', 'books']), row('c', ['books', 'orders', 'pay', 'mail', 'ship'])];
  assert.deepEqual(chipsOf(traceTable(rows, { service: () => 'orders' })), [[], ['books'], ['books', 'pay', 'mail']]);
  assert.deepEqual(chipsOf(traceTable(rows)), [['orders'], ['orders', 'books'], ['books', 'orders', 'pay']]);
  const node = traceTable(rows, { service: () => 'orders' });
  assert.ok(!node.querySelectorAll('tbody tr')[0].querySelector('td.wide .row'), 'a row with no other service has no empty line of chips');
  assert.equal(node.querySelectorAll('tbody tr')[2].textContent.includes('+1'), true, 'the count past three leaves the page\'s service out too');
});
