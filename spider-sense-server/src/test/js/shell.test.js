// app.js: the shell around the pages, booted against the mock on index.html's own body
// (ui.adoc#urls, ui.adoc#keyboard, ui.adoc#recording), and the size of what a page loads (ui.adoc#size).
import './browser-env.js';
import { document, Element } from './fake-dom.js';
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { EventSourceStub } from '../../main/resources/public/assets/js/dev/shim.js';

const JS = '../../main/resources/public/assets/js/';
/** One turn of the event loop: whatever is already queued has run, and it waits for nothing else. */
const turn = () => new Promise((r) => setTimeout(r, 1));

/** index.html's body as elements: tags, attributes and text, enough for app.js to find its controls. */
function parseBody(html) {
  const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('</body>'))
    .replace(/<!--[\s\S]*?-->/g, '').replace(/<script[\s\S]*?<\/script>/g, '');
  const VOID = new Set(['input', 'br', 'img', 'meta', 'link', 'hr']);
  const stack = [document.body];
  const re = /<\/([\w-]+)\s*>|<([\w-]+)((?:\s+[\w:-]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(body))) {
    const top = stack[stack.length - 1];
    if (m[1]) { stack.pop(); continue; }
    if (m[5] !== undefined) { if (m[5].trim()) top.appendChild(document.createTextNode(m[5])); continue; }
    const el = document.createElement(m[2]);
    for (const a of m[3].matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) el.setAttribute(a[1], a[2] === undefined ? '' : a[2]);
    top.appendChild(el);
    if (!m[4] && !VOID.has(m[2].toLowerCase())) stack.push(el);
  }
}

/** A select's options, which the service filter compares before it refills them. */
Object.defineProperty(Element.prototype, 'options', { get() { return this.all('option'); } });

/** The window's listeners, which browser-env drops: app.js's keydown, the router's hashchange. */
const listeners = {};
globalThis.addEventListener = (type, fn) => { (listeners[type] ||= []).push(fn); };

/** The storage a browser keeps, for what app.js remembers. */
const stored = new Map();
globalThis.localStorage = { getItem: (key) => (stored.has(key) ? stored.get(key) : null), setItem: (key, value) => { stored.set(key, value); } };

/** The document's listeners, which the fake document has none of: app.js's visibilitychange. */
const documentListeners = {};
document.addEventListener = (type, fn) => { (documentListeners[type] ||= []).push(fn); };

/**
 * The Live period's timer, kept so a test can run a tick without waiting five seconds, and not
 * started: on a loaded machine a tick of its own would land in the middle of a test that counts reads.
 */
let liveInterval = null;
const realSetInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms) => {
  if (ms !== 5000) return realSetInterval(fn, ms);
  liveInterval = fn;
  return 0;
};

/** Requests the mock has not answered yet, counted under whatever a test wraps round its fetch. */
let out = 0;

function countRequests() {
  const answer = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    out++;
    try { return await answer(url, init); } finally { out--; }
  };
}

/** Until the page has what it asked for: nothing out, for the two turns an answer takes to paint and ask again. */
async function quiet() {
  for (let calm = 0; calm < 2; calm = out ? 0 : calm + 1) await turn();
}

let api, router;

before(async () => {
  parseBody(readFileSync(new URL('../../main/resources/public/index.html', import.meta.url), 'utf8'));
  const log = console.log;
  console.log = () => {};          // the mock announces itself
  // Its clock stays off. Every three seconds it makes traces, whose tingles reach the badge in the
  // middle of a test, and drops the traces an hour old, all of them under a test's `Date.now` an
  // hour on. So the tingles here are the ones a test dispatches, and the traces those of the import.
  const clock = globalThis.setInterval;
  globalThis.setInterval = () => 0;
  await import(JS + 'dev/mock.js');
  globalThis.setInterval = clock;
  console.log = log;
  countRequests();
  api = await import(JS + 'api.js');
  router = await import(JS + 'router.js');
  await import(JS + 'app.js');
  await until(() => document.getElementById('main').children.length, 'the shell to boot');
});

/** Each test starts with nothing on its way from the last one and nothing on the badge. */
beforeEach(async () => {
  await quiet();
  const badge = document.getElementById('tingle-badge');
  if (badge.hidden) return;
  followEntry();
  await until(() => badge.hidden, 'the badge to reset');
  await quiet();
});

function navHref(path) {
  return document.querySelectorAll('a[data-nav]').find((a) => a.getAttribute('data-nav') === path).getAttribute('href');
}

test('the sidebar\'s links carry the service, the range, Live and the chart the top bar shows (ui.adoc#urls)', async () => {
  router.setQuery({ service: 'spring-orders', range: '1h', live: '1', chart: 'load' });
  assert.equal(navHref('/traces'), '#/traces?service=spring-orders&range=1h&live=1&chart=load');
  assert.equal(document.querySelector('a.brand').getAttribute('href'), '#/?service=spring-orders&range=1h&live=1&chart=load', 'the logo too');
  assert.equal(document.getElementById('tingle-link').getAttribute('href'), '#/?service=spring-orders&range=1h&live=1&chart=load&focus=tingles', 'and the tingles entry');
  router.setQuery({ service: '', range: '', live: '', chart: '' });
  assert.equal(navHref('/traces'), '#/traces', 'a link names only what differs from the defaults');
});

/**
 * Waits until `done()` holds, as the mock answers on its own time. The bound is for a page that
 * never gets there, however loaded the machine, and on `performance.now`, since a test moves `Date.now`.
 */
async function until(done, what) {
  const giveUp = performance.now() + 30_000;
  while (!done()) {
    if (performance.now() > giveUp) assert.fail('timed out waiting for ' + what);
    await turn();
  }
}

/** A hash the page did not set: a link followed, Back or Forward, an edited URL. */
function follow(hash) {
  location.hash = hash;
  for (const fn of listeners.hashchange) fn({});
}

const main = () => document.getElementById('main');
const selectOf = (label) => main().querySelectorAll('select').find((s) => s.getAttribute('aria-label') === label);
const pickedMetric = () => {
  const item = main().querySelectorAll('.catalog-item').find((i) => i.getAttribute('aria-selected') === 'true');
  return item && item.querySelector('.catalog-name').textContent;
};

test('a hash the page did not set opens the view it names, on the same route too (ui.adoc#urls)', async () => {
  follow('#/traces?status=error');
  await until(() => selectOf('Status filter') && main().querySelector('tbody'), 'the traces filtered to errors');
  assert.equal(selectOf('Status filter').value, 'error');
  follow('#/traces');                // the sidebar's Traces entry, or Back
  await until(() => selectOf('Status filter').value === 'all', 'the traces unfiltered');
  const page = main().children[0];
  router.setQuery({ range: '1h' });  // a change the top bar makes only refreshes the page
  assert.equal(main().children[0], page);
  router.setQuery({ range: '' });

  follow('#/metrics?metric=jvm.memory.used');
  await until(() => pickedMetric() === 'jvm.memory.used', 'the metric the URL names');
  follow('#/metrics?metric=jvm.memory.committed');
  await until(() => pickedMetric() === 'jvm.memory.committed', 'the metric the new URL names');
  follow('#/');
});

const linkNamed = (text) => main().querySelectorAll('a').find((a) => a.textContent === text);

test('a link a page built once carries the service, the range and Live the top bar shows now (ui.adoc#urls)', async () => {
  follow('#/');
  await until(() => linkNamed('All findings'), 'the Overview');
  router.setQuery({ service: 'spring-orders', range: '1h', live: '1' });
  assert.equal(linkNamed('All findings').getAttribute('href'), '#/findings?service=spring-orders&range=1h&live=1');
  assert.equal(linkNamed('All services').getAttribute('href'), '#/services?service=spring-orders&range=1h&live=1');
  router.setQuery({ service: '', range: '', live: '' });

  follow('#/services/spring-orders');
  await until(() => linkNamed('All queries'), 'the Service page');
  router.setQuery({ range: '6h' });
  assert.equal(linkNamed('All queries').getAttribute('href'), '#/queries?service=spring-orders&range=6h', 'its own service stays');
  assert.equal(linkNamed('All errors').getAttribute('href'), '#/errors?service=spring-orders&range=6h');
  router.setQuery({ range: '' });

  follow('#/findings');
  await until(() => main().querySelector('tbody tr'), 'the findings');
  main().querySelector('tbody tr').click();
  const evidenceLinks = () => main().querySelectorAll('tr.f-detail a').map((a) => a.getAttribute('href')).filter((href) => href.startsWith('#/'));
  assert.ok(evidenceLinks().length > 0, 'the open finding links its subject');
  router.setQuery({ range: '1h' });
  for (const href of evidenceLinks()) assert.match(href, /[?&]range=1h(&|$)/);
  router.setQuery({ range: '' });

  let id = null;
  for (const t of (await api.traces({ limit: 200 })).traces) if (((await api.trace(t.traceId)).logs || []).length) { id = t.traceId; break; }
  follow('#/traces/' + id);
  await until(() => linkNamed('Logs page') && linkNamed('Logs page').dataset.carry, 'the trace page');
  router.setQuery({ live: '1' });
  const logs = new URLSearchParams(linkNamed('Logs page').getAttribute('href').split('?')[1]);
  assert.deepEqual([logs.get('live'), logs.get('traceId'), logs.has('service')], ['1', id, false]);
  router.setQuery({ live: '' });
  follow('#/');
});

const filter = () => document.getElementById('service-select');

/** The person picks a service in the top bar; a choice that leaves the page lands as a hash change does. */
function chooseService(service) {
  const before = location.hash;
  filter().value = service;
  filter().dispatch('change');
  if (location.hash !== before) for (const fn of listeners.hashchange) fn({});
}

const pageTitle = () => document.getElementById('page-title').textContent;

test('a service page shows its service in the filter, and another choice opens that service (ui.adoc#top-bar)', async () => {
  follow('#/services/spring-orders?service=silk-bookstore&range=1h');
  await until(() => linkNamed('All queries'), 'the service page');
  assert.equal(location.hash, '#/services/spring-orders?range=1h', 'a service= in the URL is dropped');
  assert.equal(filter().value, 'spring-orders', 'and not obeyed');
  assert.equal(pageTitle(), 'spring-orders');
  assert.equal(navHref('/queries'), '#/queries?service=spring-orders&range=1h', 'the next page keeps what the filter shows');

  router.setQuery({ range: '6h' });
  assert.equal(location.hash, '#/services/spring-orders?range=6h', 'a change of range keeps the page');
  assert.equal(filter().value, 'spring-orders');

  chooseService('silk-bookstore');
  assert.equal(location.hash, '#/services/silk-bookstore?range=6h');
  await until(() => pageTitle() === 'silk-bookstore', 'the other service');
  assert.equal(filter().value, 'silk-bookstore');

  chooseService('');
  assert.equal(location.hash, '#/services?range=6h', 'All services is the list the page belongs to');
  await until(() => pageTitle() === 'Services', 'the list');
  assert.equal(filter().value, '');
  follow('#/');
});

test('an endpoint, query or error page shows its service once it has it, and the filter leads off it (ui.adoc#top-bar)', async () => {
  const { service } = (await api.endpoints({})).endpoints[0];
  const other = (await api.services()).services.map((s) => s.name).find((name) => name !== service);
  const endpoint = (await api.endpoints({ service })).endpoints.find((e) => e.service === service);
  const query = (await api.queries({ limit: 200 })).queries[0];
  const error = (await api.errors({ limit: 200 })).errors[0];
  const pages = [
    { hash: '#/endpoints/' + encodeURIComponent(endpoint.endpointId), own: endpoint.service, to: (s) => '#/services/' + s, list: '#/services' },
    { hash: '#/queries/' + query.queryId, own: query.service, to: (s) => '#/queries?service=' + s, list: '#/queries' },
    { hash: '#/errors/' + error.errorId, own: error.service, to: (s) => '#/errors?service=' + s, list: '#/errors' },
  ];
  for (const { hash, own, to, list } of pages) {
    const elsewhere = own === other ? service : other;
    follow(hash + '?service=' + elsewhere);
    assert.equal(location.hash, hash, 'a service= in the URL is dropped');
    await until(() => filter().value === own, 'the page\'s own service in the filter on ' + hash);
    assert.match(navHref('/traces'), new RegExp('service=' + own), 'the next page keeps what the filter shows');
    chooseService(elsewhere);
    assert.equal(location.hash, to(elsewhere), 'another service, from ' + hash);
    follow(hash);
    await until(() => filter().value === own, 'the page\'s own service again');
    chooseService('');
    assert.equal(location.hash, list, 'All services, from ' + hash);
    await quiet();
  }
  follow('#/');
});

test('a trace crosses services, so its page keeps the filter as it is (ui.adoc#top-bar)', async () => {
  const { traceId } = (await api.traces({ limit: 1 })).traces[0];
  follow('#/traces/' + traceId + '?service=spring-orders');
  await until(() => main().querySelector('.waterfall, .wf, table, .trace-head'), 'the trace page');
  assert.equal(location.hash, '#/traces/' + traceId + '?service=spring-orders');
  assert.equal(filter().value, 'spring-orders');
  chooseService('silk-bookstore');
  assert.equal(location.hash, '#/traces/' + traceId + '?service=silk-bookstore', 'the choice keeps the page');
  router.setQuery({ service: '' });
  follow('#/');
});

const rangeSelect = () => document.getElementById('range-select');
const rangeLabels = () => rangeSelect().options.map((o) => o.textContent);

test('Since start and the marks made are offered, and a mark range reaches the page and every link (ui.adoc#top-bar)', async () => {
  follow('#/logs');
  await until(() => main().querySelector('tbody'), 'the logs');
  assert.deepEqual(rangeLabels().slice(-3), ['Since start', 'Since after', 'Since before']);
  rangeSelect().value = 'mark:before';
  rangeSelect().dispatch('change');
  assert.equal(location.hash, '#/logs?range=mark:before');
  assert.equal(rangeSelect().value, 'mark:before');
  assert.equal(navHref('/traces'), '#/traces?range=mark:before');
  const { at } = api.state.marks.find((m) => m.name === 'before');
  assert.equal(api.windowFor().from, at);
  router.setQuery({ range: '' });
  follow('#/');
});

test('the first paint under a mark waits for the marks, as under all it waits for the status (ui.adoc#top-bar)', async () => {
  follow('#/');
  await quiet();
  const made = await api.createMark({ name: 'fresh' });  // a mark this page has not read yet
  const served = globalThis.fetch;
  const asked = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (url, init) => {
    asked.push(String(url));
    if (!String(url).startsWith('/api/marks')) return served(url, init);
    await held;
    const answer = await served(url, init);
    asked.push('the marks answered');
    return answer;
  };
  const logsRead = () => asked.findIndex((u) => u.startsWith('/api/logs'));
  try {
    follow('#/logs?range=mark:fresh');
    assert.deepEqual(asked.filter((u) => u.startsWith('/api/marks')), ['/api/marks?limit=500']);
    release();
    await until(() => logsRead() >= 0, 'the logs read');
    assert.ok(asked.slice(0, logsRead()).includes('the marks answered'), 'no read went out with a window nobody knows: ' + asked.join(' '));
    const from = new URLSearchParams(asked[logsRead()].split('?')[1]).get('from');
    assert.equal(+from, made.at, 'the window starts at the mark');
    assert.equal(rangeSelect().value, 'mark:fresh');
    assert.ok(rangeLabels().includes('Since fresh'));
  } finally {
    globalThis.fetch = served;
    router.setQuery({ range: '' });
    follow('#/');
  }
});

test('a mark that is gone, or a service with no start, stays in the select, and the page shows the default window (ui.adoc#top-bar)', async () => {
  follow('#/?range=mark:gone');
  await until(() => rangeSelect().value === 'mark:gone', 'the range');
  await quiet();
  assert.equal(rangeLabels().at(-1), 'gone (not seen), last 15 min');
  assert.match(rangeSelect().title, /^gone \(not seen\), last 15 min\. Time range/);
  const win = api.windowFor();
  assert.equal(win.to - win.from, 15 * 60_000);

  follow('#/?range=start&service=nobody');
  await until(() => rangeLabels().includes('start (not seen), last 15 min'), 'the start of a service with none');
  assert.equal(rangeSelect().value, 'start');

  follow('#/?range=start');
  await until(() => rangeLabels().includes('Since start'), 'the start of any service');
  assert.equal(rangeSelect().title, 'Time range ([ and ] step it)');
  follow('#/?range=mark:%20bad');
  await until(() => rangeSelect().value === '15m', 'the default range for what is no mark name');
  follow('#/');
});

test('the keys step from a mark to the nearest preset, and the range never names a mark again (ui.adoc#keyboard)', async () => {
  follow('#/?range=start');
  await until(() => rangeSelect().value === 'start', 'the range');
  await quiet();
  // The mock's newest start is a little under 15 minutes old.
  press(']');
  assert.equal(location.hash, '#/', '15 minutes, the default range, which the hash leaves out');
  follow('#/?range=start');
  await until(() => rangeSelect().value === 'start', 'the range');
  await quiet();
  press('[');
  assert.equal(location.hash, '#/?range=5m');
  follow('#/');
});

test('a mark range reads the start of a page\'s own service, and asks again once the page knows it (ui.adoc#top-bar)', async () => {
  const { queries } = await api.queries({ limit: 200 });
  const own = api.state.marks.find((m) => m.name === 'start' && m !== api.rangeMark('start', api.state.marks, ''));
  const query = queries.find((q) => q.service === own.service);
  const served = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init) => { asked.push(String(url)); return served(url, init); };
  try {
    follow('#/queries/' + query.queryId + '?range=start');
    await until(() => asked.filter((u) => u.startsWith('/api/queries/')).length === 2, 'the second read');
    const last = asked.filter((u) => u.startsWith('/api/queries/')).pop();
    assert.equal(+new URLSearchParams(last.split('?')[1]).get('from'), own.at);
    await quiet();
    assert.equal(rangeSelect().value, 'start');
  } finally {
    globalThis.fetch = served;
    follow('#/');
  }
});

test('a sort on the Queries page asks the server once (ui.adoc#accessibility)', async () => {
  router.replace('/queries', {});
  await until(() => document.getElementById('main').querySelector('select'), 'the sort select');
  await quiet();
  const select = document.getElementById('main').querySelector('select');
  const served = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init) => { asked.push(String(url)); return served(url, init); };
  try {
    select.value = 'calls';
    select.dispatch('change');
    await until(() => asked.some((u) => u.startsWith('/api/queries?')), 'the sorted read');
    await quiet();
    assert.deepEqual(asked.filter((u) => u.startsWith('/api/queries?')).map((u) => new URLSearchParams(u.split('?')[1]).get('sort')), ['calls']);
  } finally {
    globalThis.fetch = served;
    router.replace('/', {});
  }
});

test('Try again after the server came back brings the foot and the service filter back with it (ui.adoc#not-answering)', async () => {
  const served = globalThis.fetch;
  const foot = () => document.getElementById('foot-mode').textContent;
  const offered = () => document.getElementById('service-select').options.map((o) => o.textContent);
  globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  try {
    follow('#/errors');
    await until(() => main().querySelector('.error-box'), 'the error box');
    assert.equal(foot(), 'not answering');
  } finally {
    // The server is back, and knows a service it did not before.
    globalThis.fetch = async (url, init) => {
      const res = await served(url, init);
      if (String(url).split('?')[0] !== '/api/services') return res;
      const body = await res.json();
      body.services.push({ name: 'late-service' });
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    };
  }
  try {
    main().querySelector('.error-box button').click();
    await until(() => offered().includes('late-service'), 'the service filter');
    await until(() => foot() !== 'not answering', 'the foot');
  } finally {
    globalThis.fetch = served;
    follow('#/');
  }
});

/** The live stream app.js subscribes to, caught as it subscribes, so a test can deliver an event as the server would. */
let stream = null;
const subscribe = EventSourceStub.prototype.addEventListener;
EventSourceStub.prototype.addEventListener = function (type, fn) {
  if (type === 'tingle') stream = this;
  return subscribe.call(this, type, fn);
};

test('the tingles entry carries its name as a title and an aria-label, and the label the count of new tingles (ui.adoc#layout)', () => {
  const link = document.getElementById('tingle-link');
  assert.equal(link.getAttribute('title'), 'Tingles');
  assert.equal(link.getAttribute('aria-label'), 'Tingles', 'a collapsed icon still says where it goes');
  stream.dispatch('tingle', { kind: 'error', at: Date.now(), service: 'spring-orders', title: 'GET /orders', detail: 'IllegalStateException', traceId: 'a1b2' });
  assert.equal(document.getElementById('tingle-badge').textContent, '1');
  assert.equal(link.getAttribute('aria-label'), 'Tingles, 1 new', 'and the count its badge shows');
});

test('the badge counts the feed\'s rows since the last reset, not the occurrences (ui.adoc#tingle-badge)', async () => {
  follow('#/errors');
  await until(() => main().querySelector('tbody'), 'the Errors page');
  const badge = document.getElementById('tingle-badge');
  const tingle = (over) => ({ kind: 'slow-query', at: Date.now(), service: 'silk-bookstore', title: 'SELECT books', detail: '', traceId: 'a1b2', ...over });
  for (let i = 0; i < 5; i++) stream.dispatch('tingle', tingle({ traceId: 'a' + i }));
  assert.equal(badge.textContent, '1', 'five repeats are one row');
  stream.dispatch('tingle', tingle({ kind: 'error' }));
  stream.dispatch('tingle', tingle({ service: 'spring-orders' }));
  stream.dispatch('tingle', tingle({ title: 'SELECT authors' }));
  assert.equal(badge.textContent, '4', 'another kind, service or title is another row');
});

/** The tingles entry followed, as a click on it is: its own href, which the shell keeps carrying the query. */
function followEntry() {
  const link = document.getElementById('tingle-link');
  link.click();
  follow(link.getAttribute('href'));
}

test('the tingles entry opens the Overview at the feed from another page, and the count resets once the feed is shown (ui.adoc#tingle-badge)', async () => {
  follow('#/errors');
  await until(() => main().querySelector('tbody'), 'the Errors page');
  stream.dispatch('tingle', { kind: 'error', at: Date.now(), service: 'spring-orders', title: 'GET /a', detail: '', traceId: 'a1b2' });
  const badge = document.getElementById('tingle-badge');
  assert.equal(badge.hidden, false);
  const scrolled = [];
  const scrollIntoView = Element.prototype.scrollIntoView;
  Element.prototype.scrollIntoView = function () { scrolled.push(this); };
  try {
    followEntry();
    assert.equal(badge.hidden, false, 'the click alone resets nothing');
    await until(() => badge.hidden, 'the feed to be shown');
    assert.equal(document.activeElement, main().querySelector('.tingles'), 'the focus is on the feed');
    assert.deepEqual(scrolled, [main().querySelector('.tingles').parentNode], 'and its panel in view');
    assert.equal(location.hash, '#/', 'the hash says no more than where the page is');
  } finally {
    Element.prototype.scrollIntoView = scrollIntoView;
  }
});

test('the tingles entry on the Overview itself keeps the page, shows the feed again and carries the query (ui.adoc#tingle-badge)', async () => {
  follow('#/?range=1h');
  await until(() => main().querySelector('.tingles'), 'the Overview');
  const page = main().children[0];
  const shown = async () => {
    stream.dispatch('tingle', { kind: 'error', at: Date.now(), service: 'spring-orders', title: 'GET /b', detail: '', traceId: 'a1b2' });
    assert.equal(document.getElementById('tingle-badge').hidden, false);
    document.activeElement = null;
    followEntry();
    await until(() => document.getElementById('tingle-badge').hidden, 'the feed to be shown');
    assert.equal(document.activeElement, main().querySelector('.tingles'));
    assert.equal(main().children[0], page, 'the page stays');
    assert.equal(location.hash, '#/?range=1h', 'the range stays');
  };
  await shown();
  await shown();
  follow('#/');
  await until(() => main().querySelector('.tingles'), 'the Overview');
});

test('a repeat after a reset counts again (ui.adoc#tingle-badge)', async () => {
  const badge = document.getElementById('tingle-badge');
  const again = { kind: 'error', at: Date.now(), service: 'spring-orders', title: 'GET /b', detail: '', traceId: 'a1b2' };
  stream.dispatch('tingle', again);
  followEntry();
  await until(() => badge.hidden, 'the feed to be shown');
  stream.dispatch('tingle', again);
  assert.equal(badge.textContent, '1', 'the row shown before is new again');
});

test('the tingles entry leaves the count alone when the Overview cannot show the feed (ui.adoc#tingle-badge)', async () => {
  const served = globalThis.fetch;
  follow('#/errors');
  await until(() => main().querySelector('tbody'), 'the Errors page');
  await quiet();
  stream.dispatch('tingle', { kind: 'error', at: Date.now(), service: 'spring-orders', title: 'GET /c', detail: '', traceId: 'a1b2' });
  globalThis.fetch = async (url, init) => (String(url).startsWith('/api/overview')
    ? new Response('{"error":"no"}', { status: 500 }) : served(url, init));
  try {
    followEntry();
    await until(() => main().querySelector('.error-box'), 'the error box');
    await quiet();
    assert.equal(document.getElementById('tingle-badge').hidden, false);
  } finally {
    globalThis.fetch = served;
    follow('#/');
  }
});

/** A key pressed on the page, outside any field. */
function press(key) {
  const event = { key, target: document.body, preventDefault() {} };
  for (const fn of listeners.keydown) fn(event);
}

test('Live is on by default, with no word in the hash and none in any link (ui.adoc#top-bar)', () => {
  assert.equal(stored.size, 0, 'nothing is remembered until a press');
  assert.equal(api.state.live, true);
  assert.doesNotMatch(location.hash, /live=/);
  assert.equal(navHref('/traces'), '#/traces');
  assert.equal(document.getElementById('live-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(document.body.classList.contains('is-live'), true);
  assert.equal(document.getElementById('rate-readout').hidden, false);
  assert.equal(document.getElementById('as-of').hidden, true);
});

test('a press writes the hash and the storage, the hash wins, and every link carries it (ui.adoc#top-bar)', async () => {
  const toggle = document.getElementById('live-toggle');
  try {
    toggle.click();
    assert.equal(api.state.live, false);
    assert.equal(location.hash, '#/?live=0');
    assert.equal(stored.get('spidersense.live'), '0');
    assert.equal(navHref('/traces'), '#/traces?live=0', 'off survives a link as on does');

    follow('#/traces');             // a URL that does not say: the remembered choice
    assert.equal(api.state.live, false);
    assert.equal(navHref('/logs'), '#/logs');

    follow('#/traces?live=1');      // a shared URL says otherwise, and nothing is remembered from it
    assert.equal(api.state.live, true);
    assert.equal(stored.get('spidersense.live'), '0');
    assert.equal(navHref('/logs'), '#/logs?live=1');

    press('L');
    assert.equal(api.state.live, false);
    assert.match(location.hash, /live=0/);
    press('L');
    assert.equal(api.state.live, true);
    assert.equal(stored.get('spidersense.live'), '1');
  } finally {
    stored.clear();
    follow('#/');
  }
});

test('a browser that refuses storage keeps Live on, and a press lasts as long as the page (ui.adoc#top-bar)', () => {
  const kept = globalThis.localStorage;
  const refuse = () => { throw new Error('The operation is insecure.'); };
  globalThis.localStorage = { getItem: refuse, setItem: refuse };
  try {
    follow('#/');
    assert.equal(api.state.live, true);
    document.getElementById('live-toggle').click();
    assert.equal(api.state.live, false);
    assert.equal(location.hash, '#/?live=0');
  } finally {
    globalThis.localStorage = kept;
    follow('#/');
  }
});

test('a hidden tab runs no Live tick, and shown again refreshes at once (ui.adoc#top-bar)', async () => {
  follow('#/errors');
  await until(() => main().querySelector('tbody'), 'the errors');
  await quiet();
  const served = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init) => { asked.push(String(url)); return served(url, init); };
  const visibilityChanged = () => { for (const fn of documentListeners.visibilitychange) fn({}); };
  try {
    document.hidden = true;
    liveInterval();
    assert.deepEqual(asked, [], 'a hidden tab asks nothing');
    visibilityChanged();
    assert.deepEqual(asked, [], 'and hiding it asks nothing either');

    document.hidden = false;
    visibilityChanged();
    assert.ok(asked.length, 'a tick asks as it runs, so the empty lists above say it asked nothing, not nothing yet');
    await until(() => asked.some((u) => u.startsWith('/api/errors')), 'the refresh');
    assert.ok(asked.some((u) => u.startsWith('/api/status')));

    follow('#/errors?live=0');
    await quiet();
    asked.length = 0;
    visibilityChanged();
    assert.deepEqual(asked, [], 'with Live off the page stays as it is');
  } finally {
    document.hidden = false;
    globalThis.fetch = served;
    follow('#/');
  }
});

test('with Live off, as of says when the page asked, and reads the data again, on a trace and the Scatter too (ui.adoc#top-bar)', async () => {
  const asOf = document.getElementById('as-of');
  const { traceId } = (await api.traces({ limit: 1 })).traces[0];
  const served = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init) => { asked.push(String(url)); return served(url, init); };
  try {
    for (const [hash, read] of [['#/errors', '/api/errors'], ['#/traces/' + traceId, '/api/traces/'], ['#/scatter', '/api/scatter'], ['#/logs', '/api/logs']]) {
      follow(hash + '?live=0');
      await until(() => !asOf.hidden, 'as of on ' + hash);
      await quiet();
      assert.match(asOf.textContent, /^as of \d\d:\d\d:\d\d$/);
      asked.length = 0;
      const realNow = Date.now;
      Date.now = () => realNow() + 3600_000;   // the next load, later
      const before = asOf.textContent;
      try {
        asOf.click();
        await until(() => asked.some((u) => u.startsWith(read)), 'the read of ' + hash);
        await until(() => asOf.textContent !== before, 'the time of the load on ' + hash);
      } finally {
        Date.now = realNow;
      }
    }
    router.setQuery({ live: '1' });
    assert.equal(asOf.hidden, true, 'Live on takes it away');
    assert.equal(document.getElementById('rate-readout').hidden, false);
  } finally {
    globalThis.fetch = served;
    follow('#/');
  }
});

test('a recording has no Live: L does nothing, live= leaves the hash, and the keys dialog leaves L out (ui.adoc#recording)', async () => {
  api.state.recording = true;
  try {
    for (const word of ['1', '0']) {
      router.setQuery({ live: word });
      assert.equal(api.state.live, false);
      assert.doesNotMatch(location.hash, /live=/, 'the hash drops live=' + word);
    }
    assert.equal(document.body.classList.contains('is-live'), false);
    assert.equal(document.getElementById('as-of').hidden, true, 'and nothing says as of what');
    press('L');
    assert.equal(api.state.live, false);
    assert.doesNotMatch(location.hash, /live=/);
    press('?');
    const dlg = document.querySelector('dialog');
    const keys = dlg.querySelectorAll('kbd').map((k) => k.textContent);
    assert.ok(keys.includes('M') && !keys.includes('L'), 'the dialog lists ' + keys.join(' '));
    dlg.close();
    router.setQuery({ range: 'start' });
    assert.equal(api.state.range, '15m', 'a recording reads no mark range');
    assert.ok(!rangeLabels().includes('Since start'));
    router.setQuery({ range: '' });
  } finally {
    api.state.recording = false;
  }
  router.setQuery({ live: '' });
  assert.equal(api.state.live, true, 'outside a recording Live is on');
  press('L');
  assert.equal(api.state.live, false, 'and L turns it off');
  press('L');
  assert.equal(api.state.live, true);
  router.setQuery({ live: '' });
  stored.clear();
});

test('the sidebar foot holds a theme toggle too, for below 720 px, and the two say the same (ui.adoc#narrow-screens)', () => {
  const top = document.getElementById('theme-toggle');
  const foot = document.getElementById('foot-theme-toggle');
  const icon = (btn) => btn.querySelector('use').getAttribute('href');
  const was = document.documentElement.dataset.theme;
  foot.click();
  assert.notEqual(document.documentElement.dataset.theme, was);
  const label = foot.querySelector('span').textContent;
  assert.equal(top.getAttribute('aria-label'), label);
  assert.equal(icon(top), icon(foot));
  top.click();
  assert.notEqual(foot.querySelector('span').textContent, label, 'a press on either tells both');
  assert.equal(icon(top), icon(foot));
  stored.clear();
});

test('the Mark button carries its word, which the stylesheet shows from 1100 px up (ui.adoc#top-bar)', () => {
  const mark = document.getElementById('mark-btn');
  assert.equal(mark.textContent.trim(), 'Mark');
  assert.equal(mark.getAttribute('aria-label'), 'Mark this moment');
  const css = readFileSync(new URL('../../main/resources/public/assets/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.btn-mark span \{ display: none; \}\n@media \(min-width: 1100px\) \{[^}]*\}\n  \.btn-mark span \{ display: inline; \}/);
});

const PUBLIC = new URL('../../main/resources/public/', import.meta.url);
/** What a page can load: every file served but uPlot and, as ui.adoc#size says, dev/. */
const loadedFiles = () => readdirSync(PUBLIC, { recursive: true })
  .filter((file) => !file.startsWith('assets/vendor/') && !file.startsWith('assets/js/dev/')
    && statSync(new URL(file, PUBLIC)).isFile());

test('what a browser loads, uPlot and dev/ apart, is under 600 KB uncompressed (ui.adoc#size)', () => {
  const bytes = loadedFiles().reduce((sum, file) => sum + statSync(new URL(file, PUBLIC)).size, 0);
  assert.ok(bytes > 100000, 'the walk found the UI: ' + bytes + ' bytes');
  assert.ok(bytes < 600000, 'the UI is ' + bytes + ' bytes');
});

test('only the mock and the recording bring dev/ in, which is what leaves it out of the size (ui.adoc#size)', () => {
  const sources = loadedFiles().filter((file) => /\.(js|html)$/.test(file))
    .map((file) => [file, readFileSync(new URL(file, PUBLIC), 'utf8')]);
  for (const [file, source] of sources) {
    assert.doesNotMatch(source, /^import\b.*dev\//m, file + ' imports dev/ for every page');
    assert.doesNotMatch(source, /<script[^>]*dev\//, file + ' loads dev/ for every page');
  }
  const dynamic = sources.flatMap(([, source]) => source.match(/import\('[^']*dev\/[^']*'\)/g) || []);
  assert.deepEqual(dynamic.sort(), ["import('./dev/mock.js')", "import('./dev/replay.js')"]);
});
