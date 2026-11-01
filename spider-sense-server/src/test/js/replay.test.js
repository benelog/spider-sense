// dev/replay.js: the recorded demo answers the lists from the recording's tables with the
// filters the API takes (ui.adoc#recording), here against a DoltHub that records the SQL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import './browser-env.js';
import { capture } from '../../../../scripts/demo-site.mjs';

const JS = '../../main/resources/public/assets/js/';

/** Waits until `done()` holds, on `performance.now`; the bound is for a page that never gets there. */
async function until(done, what) {
  const giveUp = performance.now() + 30_000;
  while (!done()) {
    if (performance.now() > giveUp) assert.fail('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 1));
  }
}

/** The marks of the published recording: two made, and five `start` marks that share a name. */
const recordedMarks = [
  { id: 7, at: 7000, name: 'after', service: null, note: null },
  { id: 6, at: 6000, name: 'before', service: null, note: null },
  { id: 5, at: 5000, name: 'start', service: 'load-gen', note: 'pid 5' },
  { id: 4, at: 4000, name: 'start', service: 'batch-worker', note: 'pid 4' },
  { id: 3, at: 3000, name: 'start', service: 'servlet-warehouse', note: 'pid 3' },
  { id: 2, at: 2000, name: 'start', service: 'silk-bookstore', note: 'pid 2' },
  { id: 1, at: 1000, name: 'start', service: 'spring-orders', note: 'pid 1' },
];
const comparison = {
  before: { from: 6000, to: 6999 }, after: { from: 7000, to: 7999 },
  totals: { before: { requests: 30 }, after: { requests: 30 } }, endpoints: [], queries: [], errors: [],
};

/** A Spider Sense over those marks, as far as capture needs one: it refuses a `before` not before its `after`, as Reports does. */
async function spiderSense(input) {
  const url = new URL(input);
  const params = url.searchParams;
  const reply = (body, status = 200) => new Response(JSON.stringify(body), { status });
  const at = (name) => recordedMarks.find((m) => m.name === name && (name !== 'start' || !params.get('service') || m.service === params.get('service'))).at;
  if (url.pathname === '/api/status') return reply({ version: 'test' });
  if (url.pathname === '/api/services') return reply({ services: recordedMarks.filter((m) => m.service).map((m) => ({ name: m.service })) });
  if (url.pathname === '/api/marks') return reply({ marks: recordedMarks });
  if (url.pathname === '/api/compare') return at(params.get('before')) < at(params.get('after')) ? reply(comparison) : reply({ error: 'is not before' }, 400);
  return reply({});
}

/** The keys the real `capture` keeps over that Spider Sense, so this file cannot drift from the pairs it asks. */
async function capturedKeys() {
  const dir = mkdtempSync(join(tmpdir(), 'spider-sense-replay-'));
  const { log, warn } = console;
  try {
    writeFileSync(join(dir, 'recording.json'), JSON.stringify({ window: { from: 1000, to: 61000 } }));
    globalThis.fetch = spiderSense;
    console.log = console.warn = () => {};
    return (await capture({ url: 'http://127.0.0.1:1', recording: join(dir, 'recording.json'), tables: dir })).keys;
  } finally {
    Object.assign(console, { log, warn });
    rmSync(dir, { recursive: true, force: true });
  }
}

const captured = await capturedKeys();
const asked = [];
const answers = { '/manifest': { keys: captured, window: { from: 1000, to: 61000 } } };
for (const key of captured) if (key.startsWith('/api/compare')) answers[key] = comparison;
const loggerRow = {
  id: '7', at_ms: '2000', service: 'silk-bookstore', severity: 'ERROR', severity_number: '17',
  body: 'Payment declined', logger: 'net.benelog.Checkout', trace_id: null, span_id: null, attributes: '{}',
};
/** A span row as DoltHub answers it: every value a string, a column with no value null. */
const spanRow = (span_id, parent_span_id, more) => ({
  trace_id: 'a'.repeat(32), span_id, parent_span_id, service: 'silk-bookstore', name: 'GET /books', kind: 'SERVER',
  start_ms: '2000', start_ns: '2000000000', duration_ns: '5000000', status: 'UNSET', status_message: null, category: 'internal',
  scope: 'test', attributes: '{}', events: '[]', slow: '0', error: '0', endpoint_id: null, query_id: null, error_id: null, ...more,
});
const spanRows = [
  spanRow('0000000000000001', null, { endpoint_id: 'e00000000001', error_id: 'x00000000001', error: '1' }),
  spanRow('0000000000000002', '0000000000000001', { query_id: 'q00000000001', category: 'db', db_operation: 'SELECT', db_table: 'book' }),
];
let traceRows = [];
let rootRows = [];
let rootsDown = false;

globalThis.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const query = decodeURIComponent(url.search.slice('?q='.length));
  asked.push(query);
  let rows = [];
  const key = /FROM answer WHERE `key` = '([^']*)'/.exec(query);
  if (key) rows = answers[key[1]] ? [{ body: JSON.stringify(answers[key[1]]) }] : [];
  else if (/FROM mark ORDER BY/.test(query)) {
    rows = recordedMarks.map((m) => ({ id: String(m.id), at_ms: String(m.at), name: m.name, service: m.service, note: m.note }));
  } else if (/FROM log WHERE/.test(query)) {
    // the row matches only through its logger: the body does not repeat it
    const matches = /LOWER\(logger\) LIKE '%net\.benelog\.checkout%'/.test(query);
    rows = query.includes('COUNT(*)') ? [{ n: matches ? '1' : '0' }] : matches ? [loggerRow] : [];
  } else if (/FROM span WHERE trace_id = /.test(query)) rows = spanRows;
  else if (/FROM trace t WHERE/.test(query)) rows = query.includes('COUNT(*)') ? [{ n: String(traceRows.length) }] : traceRows;
  else if (/FROM span WHERE trace_id IN/.test(query)) {
    if (rootsDown) return new Response('{}', { status: 400 });
    rows = rootRows;
  }
  return new Response(JSON.stringify({ query_execution_status: 'Success', rows }), { status: 200 });
};

await import('../../main/resources/public/assets/js/dev/replay.js');

test('q on the logs matches the logger, as the API does, so a log-error finding finds its records', async () => {
  const res = await fetch('/api/logs?severity=ERROR&q=net.benelog.Checkout');
  const body = await res.json();
  assert.equal(body.total, 1);
  assert.deepEqual(body.logs.map((l) => l.logger), ['net.benelog.Checkout']);
});

test('a span of one trace names its groups from the span table\'s columns, null where it has none', async () => {
  const res = await fetch('/api/traces/' + 'a'.repeat(32));
  const { spans } = await res.json();
  assert.deepEqual(spans.map((s) => [s.endpointId, s.queryId, s.errorId]), [
    ['e00000000001', null, 'x00000000001'],
    [null, 'q00000000001', null],
  ]);
});

test('a listed trace gives its root span\'s summary, made from the span table, and the name stays', async () => {
  traceRows = [
    { trace_id: 'a'.repeat(32), root_span_id: '0000000000000001', root_name: 'GET', services: '[]' },
    { trace_id: 'b'.repeat(32), root_span_id: '0000000000000009', root_name: 'nightly', services: '[]' },
  ];
  rootRows = [
    { trace_id: 'a'.repeat(32), span_id: '0000000000000001', name: 'GET', kind: 'CLIENT', category: 'http', http_status: '200', attributes: '{"url.full":"http://localhost:8083/items"}' },
    // A span id another trace's root has, which the read cannot tell apart from the root.
    { trace_id: 'a'.repeat(32), span_id: '0000000000000009', name: 'GET', kind: 'CLIENT', category: 'http', attributes: '{}' },
  ];
  asked.length = 0;
  const { traces } = await (await fetch('/api/traces')).json();
  assert.deepEqual(traces.map((t) => [t.rootName, t.rootSummary]), [['GET', 'GET http://localhost:8083/items → 200'], ['nightly', null]]);
  const read = asked.find((q) => q.includes('FROM span WHERE trace_id IN'));
  assert.ok(read.includes("AND span_id IN ('0000000000000001', '0000000000000009')"), read);
});

test('a list whose root spans cannot be read still answers, by the root name', async () => {
  rootsDown = true;
  const warn = console.warn;
  console.warn = () => {};
  const res = await fetch('/api/traces');
  console.warn = warn;
  rootsDown = false;
  const { traces } = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(traces.map((t) => [t.rootName, t.rootSummary]), [['GET', null], ['nightly', null]]);
});

test('q matches a trace id too, whole or by its start, when it can be one (api.adoc#free-text-search)', async () => {
  const listed = async (q) => {
    asked.length = 0;
    await fetch('/api/traces?q=' + q);
    return asked.find((s) => s.startsWith('SELECT * FROM trace t WHERE'));
  };
  assert.ok((await listed('4BF92F35')).includes("(t.trace_id LIKE '4bf92f35%' OR EXISTS (SELECT 1 FROM span s"));
  assert.ok((await listed('4bf92f3577b34da6a3ce929d0e0e4736')).includes("t.trace_id LIKE '4bf92f3577b34da6a3ce929d0e0e4736%'"));
  for (const text of ['500', 'orders', 'zbf92f35']) {
    const list = await listed(text);
    assert.ok(list.includes('EXISTS (SELECT 1 FROM span s'), list);
    assert.ok(!list.includes('t.trace_id LIKE'), text + ' is no id');
  }
});

test('by=entry lists the traces by one of their requests, as the API does (api.adoc#traces)', async () => {
  asked.length = 0;
  await fetch('/api/traces?by=entry&service=silk-bookstore&status=ok&minMs=29&maxMs=31&from=1040&to=1060');
  const list = asked.find((q) => q.startsWith('SELECT * FROM trace t WHERE'));
  assert.ok(list, asked.join('\n'));
  assert.ok(list.includes("t.trace_id IN (SELECT s.trace_id FROM span s WHERE s.entry AND s.start_ms BETWEEN 1040 AND 1060"
    + " AND s.service = 'silk-bookstore' AND s.duration_ns > 29 * 1000000 AND s.duration_ns <= 31 * 1000000 AND NOT s.error)"), list);
  assert.ok(!list.includes('t.duration_ns') && !list.includes('t.error') && !list.includes('t.start_ms BETWEEN'), list);
});

// --- Compare (ui.adoc#recording) ---------------------------------------------------------

async function openCompare(query = {}) {
  const router = await import(JS + 'router.js');
  const page = await import(JS + 'pages/compare.js');
  router.register('/compare');
  router.replace('/compare', query);
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const ctx = { params: {}, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle() {}, navigate() {} };
  const instance = page.render(root, ctx);
  await until(() => root.querySelector('.cmp-tile, .error-box'), 'the first answer');
  return { root, instance, hash: () => router.currentRoute().query };
}

const offeredBy = (select) => select.querySelectorAll('option').map((o) => o.getAttribute('value'));

/** Chooses `value` as a visitor does, and fails on anything but a comparison. */
async function choose(root, select, value) {
  const shown = root.querySelector('.cmp-tile');
  select.value = value;
  select.dispatch('change');
  // An answer paints new tiles, and no answer a box.
  await until(() => root.querySelector('.error-box') || root.querySelector('.cmp-tile') !== shown, 'the answer to ' + value);
  assert.deepEqual(root.querySelectorAll('.error-box').map((b) => b.textContent), [], 'the answer to ' + value);
  assert.equal(root.querySelectorAll('.cmp-tile').length, 5, 'the answer to ' + value);
}

test('every option Compare offers in a recording has an answer, from the pairs capture really keeps', async () => {
  const { root, instance } = await openCompare();
  const [before, after, until] = root.querySelectorAll('select');
  const reached = [];
  for (const b of offeredBy(before)) {
    await choose(root, before, b);
    for (const a of offeredBy(after)) {
      await choose(root, after, a);
      reached.push(b + ' to ' + a);
    }
  }
  assert.deepEqual(reached, ['before to after'], 'a `start` mark, a reversed pair and a mark against itself are not offered');
  assert.deepEqual(offeredBy(until), ['now']);
  assert.equal(until.closest('label').hidden, true, 'no Until to choose');
  instance.destroy();
});

test('a link to what a recording does not hold keeps what has an answer, and the rest goes from the hash', async () => {
  const links = [
    [{ before: '5000', after: 'after' }, { before: 'before', after: 'after' }, 'a `start` mark by its time'],
    [{ before: 'before', after: 'after', until: 'after' }, { before: 'before', after: 'after' }, 'an Until'],
    [{ before: 'after', after: 'before' }, { before: 'before', after: 'after' }, 'a reversed pair'],
    [{ before: 'before', after: 'before' }, { before: 'before', after: 'after' }, 'a mark against itself'],
    [{ before: 'start', after: 'after' }, { before: 'start', after: 'after' }, 'the pair of `start` by name, which is held'],
    [{ before: 'start', after: '5000' }, { before: 'start', after: 'after' }, 'a Before held, with the newest After held for it'],
  ];
  for (const [query, windows, what] of links) {
    const { root, instance, hash } = await openCompare(query);
    assert.deepEqual(root.querySelectorAll('.error-box').map((b) => b.textContent), [], what);
    assert.equal(root.querySelectorAll('.cmp-tile').length, 5, what);
    assert.deepEqual(root.querySelectorAll('select').slice(0, 2).map((s) => s.value), [windows.before, windows.after], what);
    assert.deepEqual({ ...hash() }, windows, what);
    instance.destroy();
  }
});

test('a comparison falls back past a service, and never to another window', async () => {
  const warn = console.warn;
  const warned = [];
  console.warn = (line) => warned.push(line);
  const widened = await fetch('/api/compare?before=before&after=after&service=nope');
  const until = await fetch('/api/compare?before=before&after=after&until=after');
  console.warn = warn;
  assert.equal(widened.status, 200);
  assert.deepEqual(await widened.json(), comparison);
  assert.equal(until.status, 404);
  assert.equal(warned.length, 2, warned.join('\n'));
});
