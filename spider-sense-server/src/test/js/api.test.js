// api.js: the window a range implies, and the parameters every read sends.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  state, windowFor, params, rangeOf, rangeIndex, requestSequence, sharedQuery, compactQuery, queryString, DEFAULT_RANGE,
  getJSON, withSignal, loadSignal, isAborted, onAnsweringAgain, marks, rangeMark, rangeOptions, rangeUnseen, steppedRange, RANGES,
} from '../../main/resources/public/assets/js/api.js';

const NOW = 1_700_000_000_000;
const realFetch = globalThis.fetch;

afterEach(() => {
  Object.assign(state, { service: '', range: '15m', live: false, liveQuery: '', chart: '', status: null, marks: [], recording: false });
  globalThis.fetch = realFetch;
});

/** A fetch that records each call and answers when the test says; an aborted signal rejects it as a browser does. */
function stubFetch() {
  const calls = [];
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const call = { url, init, answer: () => resolve({ ok: true, status: 200, statusText: 'OK', text: async () => '{"ok":true}' }) };
    init.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    calls.push(call);
  });
  return calls;
}
const settle = () => new Promise((r) => setImmediate(r));

test('windowFor ends now and starts the range before it', () => {
  assert.deepEqual(windowFor('5m', NOW), { from: NOW - 5 * 60_000, to: NOW });
  assert.deepEqual(windowFor('1h', NOW), { from: NOW - 3600_000, to: NOW });
  assert.deepEqual(windowFor('nonsense', NOW), { from: NOW - 15 * 60_000, to: NOW });
});

test('windowFor all starts at the oldest span, and is the last 15 minutes on an empty store', () => {
  assert.deepEqual(windowFor('all', NOW), { from: NOW - 15 * 60_000, to: NOW });
  state.status = { oldest: { span: 0 } };
  assert.deepEqual(windowFor('all', NOW), { from: NOW - 15 * 60_000, to: NOW });
  state.status = { oldest: { span: NOW - 86400_000 } };
  assert.deepEqual(windowFor('all', NOW), { from: NOW - 86400_000, to: NOW });
});

const MARKS = [ // newest first, as the API answers
  { id: 6, at: NOW - 60_000, name: 'after', service: null },
  { id: 5, at: NOW - 2 * 60_000, name: 'start', service: 'orders' },
  { id: 4, at: NOW - 3 * 60_000, name: 'before', service: 'books' },
  { id: 3, at: NOW - 40 * 60_000, name: 'start', service: 'books' },
  { id: 2, at: NOW - 50 * 60_000, name: 'before', service: 'orders' },
  { id: 1, at: NOW - 2 * 3600_000, name: 'after', service: null },
];

test('a mark range starts at its mark as the selector reads it, and ends now (marks-and-compare.adoc#time-selectors)', () => {
  state.marks = MARKS;
  assert.deepEqual(windowFor('start', NOW), { from: NOW - 2 * 60_000, to: NOW }, 'the newest start of any service');
  assert.deepEqual(windowFor('mark:after', NOW), { from: NOW - 60_000, to: NOW }, 'the newest of the name');
  state.service = 'books';
  assert.deepEqual(windowFor('start', NOW), { from: NOW - 40 * 60_000, to: NOW }, "that service's own start");
  state.service = 'orders';
  assert.deepEqual(windowFor('mark:before', NOW), { from: NOW - 50 * 60_000, to: NOW }, "that service's own mark wins");
  assert.deepEqual(windowFor('mark:after', NOW), { from: NOW - 60_000, to: NOW }, 'with none of its own the newest of any service answers');
  state.service = 'worker';
  assert.equal(rangeMark('start'), null, "a start is a service's own and never another's");
  assert.equal(rangeMark('mark:before').at, NOW - 3 * 60_000);
});

test('a mark range with no mark is the default window, and a mark after now an empty one', () => {
  state.marks = MARKS;
  assert.deepEqual(windowFor('mark:gone', NOW), { from: NOW - 15 * 60_000, to: NOW });
  assert.equal(rangeUnseen('mark:gone'), true);
  assert.equal(rangeUnseen('mark:after'), false);
  assert.equal(rangeUnseen('1h'), false);
  state.marks = [{ id: 1, at: NOW + 5000, name: 'later', service: null }];
  assert.deepEqual(windowFor('mark:later', NOW), { from: NOW, to: NOW }, 'an axis never runs backwards');
});

test('the range select offers the presets, Since start, and each mark somebody made once, newest first (ui.adoc#top-bar)', () => {
  state.marks = MARKS;
  assert.deepEqual(rangeOptions().slice(RANGES.length), [['start', 'Since start'], ['mark:after', 'Since after'], ['mark:before', 'Since before']]);
});

test('a mark range with no mark stays in the select, saying the window it fell back to (ui.adoc#top-bar)', () => {
  state.marks = MARKS;
  state.range = 'mark:gone';
  assert.deepEqual(rangeOptions().at(-1), ['mark:gone', 'gone (not seen), last 15 min']);
  Object.assign(state, { range: 'start', service: 'worker' });
  assert.deepEqual(rangeOptions()[RANGES.length], ['start', 'start (not seen), last 15 min']);
  assert.equal(rangeOptions().filter(([value]) => value === 'start').length, 1);
  state.range = '15m';
  assert.deepEqual(rangeOptions()[RANGES.length], ['start', 'Since start'], 'a choice not made says nothing');
});

test('a recording offers its one preset and no mark', () => {
  Object.assign(state, { marks: MARKS, recording: true });
  assert.deepEqual(rangeOptions(), RANGES.map((r) => [r.id, r.label]));
});

test('the keys step the presets, and from a mark go to the nearest preset their way (ui.adoc#keyboard)', () => {
  assert.equal(steppedRange(1, '15m'), '1h');
  assert.equal(steppedRange(-1, '15m'), '5m');
  assert.equal(steppedRange(-1, '5m'), '5m');
  assert.equal(steppedRange(1, 'all'), 'all');
  assert.equal(steppedRange(1, '6h'), 'all');
  state.marks = [{ id: 1, at: NOW - 20 * 60_000, name: 'before', service: null }, { id: 2, at: NOW - 60_000, name: 'after', service: null },
    { id: 3, at: NOW - 86400_000, name: 'old', service: null }];
  assert.equal(steppedRange(-1, 'mark:before', NOW), '15m', 'the longest preset shorter than 20 minutes');
  assert.equal(steppedRange(1, 'mark:before', NOW), '1h', 'the shortest preset longer than it');
  assert.equal(steppedRange(-1, 'mark:after', NOW), '5m', 'none is shorter than a minute');
  assert.equal(steppedRange(1, 'mark:after', NOW), '5m');
  assert.equal(steppedRange(1, 'mark:old', NOW), 'all');
  assert.equal(steppedRange(-1, 'mark:gone', NOW), '5m', 'from the default window it fell back to');
  assert.equal(steppedRange(1, 'mark:gone', NOW), '1h');
});

test('the mark list reaches further under a range that names a mark', async () => {
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(url); return { ok: true, status: 200, statusText: 'OK', text: async () => '{"marks":[]}' }; };
  await marks();
  state.range = 'start';
  await marks();
  assert.deepEqual(urls, ['/api/marks?limit=50', '/api/marks?limit=500']);
});

test('rangeOf and rangeIndex fall back to the default range', () => {
  assert.equal(rangeOf('6h').id, '6h');
  assert.equal(rangeOf('x').id, '15m');
  assert.equal(rangeIndex('5m'), 0);
  assert.equal(rangeIndex('x'), 1);
});

test('params carries the window and the top bar service, and drops empty extras', () => {
  const window = { from: 1, to: 2 };
  assert.deepEqual(params({ q: 'x', empty: '', none: null, gone: undefined, zero: 0 }, { window }), { from: 1, to: 2, q: 'x', zero: 0 });
  state.service = 'orders';
  assert.deepEqual(params({}, { window }), { from: 1, to: 2, service: 'orders' });
  assert.deepEqual(params({}, { window, service: 'books' }), { from: 1, to: 2, service: 'books' });
  assert.deepEqual(params({}, { window, omitService: true }), { from: 1, to: 2 });
});

test('sharedQuery leaves out what is the default', () => {
  assert.deepEqual(sharedQuery(), {});
  Object.assign(state, { service: 'orders', range: '1h', liveQuery: '1', chart: 'load' });
  assert.deepEqual(sharedQuery(), { service: 'orders', range: '1h', live: '1', chart: 'load' });
  state.liveQuery = '0';
  assert.equal(sharedQuery().live, '0', 'off is carried as on is, since no live= means the remembered choice');
});

test('requestSequence keeps only the newest request current', () => {
  const startRequest = requestSequence();
  const first = startRequest();
  assert.equal(first(), true);
  const second = startRequest();
  assert.equal(first(), false);
  assert.equal(second(), true);
});

test('withSignal hands the load signal to the reads it starts, and aborting it aborts the fetch', async () => {
  const calls = stubFetch();
  const controller = new AbortController();
  let seen;
  const promise = withSignal(controller.signal, () => { seen = loadSignal(); return getJSON('/api/findings', { limit: 5 }); });
  assert.equal(seen, controller.signal);
  assert.equal(loadSignal(), null);
  assert.equal(calls.length, 1);
  controller.abort();
  await assert.rejects(promise, (e) => isAborted(e));
  assert.equal(calls[0].init.signal.aborted, true);
});

test('a fetch two loads share is aborted only once both have let go of it', async () => {
  const calls = stubFetch();
  const a = new AbortController();
  const b = new AbortController();
  const first = withSignal(a.signal, () => getJSON('/api/overview'));
  const second = withSignal(b.signal, () => getJSON('/api/overview'));
  assert.equal(calls.length, 1, 'one URL in flight is one fetch');
  a.abort();
  await assert.rejects(first, (e) => isAborted(e));
  assert.equal(calls[0].init.signal.aborted, false, 'the other load still wants the answer');
  calls[0].answer();
  assert.deepEqual(await second, { ok: true });
});

test('a load that follows an aborted one at once fetches for itself, and does not join the aborted fetch', async () => {
  const calls = stubFetch();
  const a = new AbortController();
  const b = new AbortController();
  const first = withSignal(a.signal, () => getJSON('/api/queries'));
  a.abort();   // In the same tick, as router.setQuery and a page's own load() do.
  const second = withSignal(b.signal, () => getJSON('/api/queries'));
  await assert.rejects(first, (e) => isAborted(e));
  assert.equal(calls.length, 2, 'the first fetch is aborted, so it cannot answer the second load');
  await settle();
  const third = withSignal(new AbortController().signal, () => getJSON('/api/queries'));
  assert.equal(calls.length, 2, 'the aborted fetch cleans up after itself and leaves the newer one shared');
  calls[1].answer();
  assert.deepEqual(await second, { ok: true });
  assert.deepEqual(await third, { ok: true });
});

test('an asker without a signal keeps a shared fetch alive', async () => {
  const calls = stubFetch();
  const shell = getJSON('/api/status');
  const c = new AbortController();
  const page = withSignal(c.signal, () => getJSON('/api/status'));
  c.abort();
  await assert.rejects(page, (e) => isAborted(e));
  assert.equal(calls[0].init.signal.aborted, false);
  calls[0].answer();
  assert.deepEqual(await shell, { ok: true });
});

test('an abort is not a server that stopped answering', async () => {
  const calls = stubFetch();
  let answeringAgain = 0;
  const stop = onAnsweringAgain(() => answeringAgain++);
  try {
    const c = new AbortController();
    const aborted = withSignal(c.signal, () => getJSON('/api/errors'));
    c.abort();
    await assert.rejects(aborted, (e) => isAborted(e) && e.name !== 'UnreachableError');
    const next = getJSON('/api/errors');
    await settle();
    calls[1].answer();
    await next;
    assert.equal(answeringAgain, 0, 'the next answer is no recovery, since nothing was lost');
  } finally {
    stop();
  }
});

test('compactQuery keeps only the entries that carry a value', () => {
  assert.deepEqual(compactQuery({ a: 'x', b: '', c: null, d: undefined, e: false, f: 0, g: true }), { a: 'x', f: 0, g: true });
  assert.deepEqual(compactQuery(null), {});
  assert.equal(queryString({ q: 'a b', empty: '', n: 3 }), 'q=a+b&n=3');
});

test('the default range is the 15 minutes the top bar starts on', () => {
  assert.equal(DEFAULT_RANGE, '15m');
  assert.equal(state.range, DEFAULT_RANGE);
});
