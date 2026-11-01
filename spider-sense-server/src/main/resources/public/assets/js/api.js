// Fetch wrappers for api.adoc, the shared top-bar state, and the window it implies.

export const RANGES = [
  { id: '5m', label: 'Last 5 min', ms: 5 * 60 * 1000 },
  { id: '15m', label: 'Last 15 min', ms: 15 * 60 * 1000 },
  { id: '1h', label: 'Last hour', ms: 60 * 60 * 1000 },
  { id: '6h', label: 'Last 6 hours', ms: 6 * 60 * 60 * 1000 },
  { id: 'all', label: 'All data', ms: null },
];

/** The range a hash without `range` means, and the one a link leaves out. */
export const DEFAULT_RANGE = '15m';

/**
 * The top-bar state every page reads. app.js writes it from the hash query and /api/status and
 * keeps `marks` fresh; the Compare page refreshes `marks` too when it opens (pages/compare.js).
 */
export const state = {
  service: '',
  range: DEFAULT_RANGE,
  live: false,
  /** What the hash says of Live, `1`, `0` or '', which every link carries as it came (ui.adoc#top-bar). */
  liveQuery: '',
  /** The Requests | Load choice, '' when no page has made one (pages.adoc#services). */
  chart: '',
  status: null,
  /** The marks the shell keeps fresh, so every chart can draw them for free. */
  marks: [],
  /** Set by dev/replay.js: a recording has no Live (ui.adoc#recording). */
  recording: false,
  /** Set by dev/replay.js: the `{ before, after }` a recording holds a comparison of; a server answers any (ui.adoc#recording). */
  recordedPairs: null,
};

/** The part of the hash query every internal link carries. */
export function sharedQuery() {
  const q = {};
  if (state.service) q.service = state.service;
  if (state.range !== DEFAULT_RANGE) q.range = state.range;
  if (state.liveQuery) q.live = state.liveQuery;
  if (state.chart) q.chart = state.chart;
  return q;
}

/** The range with this id, or the default range. */
export function rangeOf(id) {
  return RANGES[rangeIndex(id)];
}

/** The position of the range with this id in RANGES, or of the default range. */
export function rangeIndex(id) {
  const i = RANGES.findIndex((r) => r.id === id);
  return i < 0 ? RANGES.findIndex((r) => r.id === DEFAULT_RANGE) : i;
}

/** The range after the presets that a mark selector names: `start`, or `mark:` and a mark's name. */
const MARK_RANGE = /^(start|mark:[A-Za-z0-9._-]{1,64})$/;

/** Whether a range names a mark rather than a length (ui.adoc#top-bar). */
export function isMarkRange(range) {
  return MARK_RANGE.test(range);
}

/** The name of the mark a mark range names. */
export function markName(range) {
  return range === 'start' ? 'start' : range.slice('mark:'.length);
}

/**
 * The mark a mark range names, read as the selector reads it (marks-and-compare.adoc#time-selectors):
 * the newest with its name, the top bar's service's own first, and for `start` that service's own
 * and no other. Null when there is none, and for a range that names no mark.
 */
export function rangeMark(range = state.range, marks = state.marks, service = state.service) {
  if (!isMarkRange(range)) return null;
  const name = markName(range);
  const named = marks.filter((m) => m.name === name);
  const own = service ? named.find((m) => m.service === service) : null;
  return own || (service && name === 'start' ? null : named[0] || null);
}

/** Whether a mark range names no mark, so the page shows the default window instead. */
export function rangeUnseen(range = state.range) {
  return isMarkRange(range) && !rangeMark(range);
}

/**
 * The range select's `[value, label]` pairs: the presets, `Since start`, the marks somebody made
 * with each name once, newest first, and a mark range that names no mark, which stays in sight as
 * the service filter's does, saying the window it fell back to. A recording offers its preset only.
 */
export function rangeOptions() {
  const presets = RANGES.map((r) => [r.id, r.label]);
  if (state.recording) return presets;
  const unseen = (name) => name + ' (not seen), ' + rangeOf(DEFAULT_RANGE).label.toLowerCase();
  const start = ['start', state.range === 'start' && rangeUnseen() ? unseen('start') : 'Since start'];
  const made = [...new Set(state.marks.map((m) => m.name))].filter((name) => name !== 'start');
  const options = [...presets, start, ...made.map((name) => ['mark:' + name, 'Since ' + name])];
  const gone = state.range !== 'start' && rangeUnseen();
  return gone ? [...options, [state.range, unseen(markName(state.range))]] : options;
}

/**
 * The preset `[` (-1) or `]` (1) steps to. From a preset it is the next one; from a mark it is the
 * nearest one that way: the longest preset shorter than the window or the shortest longer than it,
 * and the shortest preset when `[` finds none shorter.
 */
export function steppedRange(direction, range = state.range, now = Date.now()) {
  const i = RANGES.findIndex((r) => r.id === range);
  if (i >= 0) return RANGES[Math.min(RANGES.length - 1, Math.max(0, i + direction))].id;
  const { from, to } = windowFor(range, now);
  const length = to - from;
  if (direction > 0) return RANGES.find((r) => r.ms == null || r.ms > length).id;
  const shorter = RANGES.filter((r) => r.ms != null && r.ms < length);
  return (shorter.length ? shorter[shorter.length - 1] : RANGES[0]).id;
}

/**
 * The window the current range implies. `all` starts at /api/status.oldest.span, which the
 * shell re-reads before every route change and Live refresh under `all`; an empty store
 * answers 0 there, and then `all` is the default range. A mark range starts at its mark, which
 * the shell re-reads the same way, and is the default range when no mark answers to it.
 */
export function windowFor(range = state.range, now = Date.now()) {
  if (isMarkRange(range)) {
    const mark = rangeMark(range);
    return { from: mark ? Math.min(mark.at, now) : now - rangeOf(DEFAULT_RANGE).ms, to: now };
  }
  const r = rangeOf(range);
  if (r.ms == null) {
    const oldest = state.status && state.status.oldest ? state.status.oldest.span : 0;
    return { from: oldest > 0 ? oldest : now - rangeOf(DEFAULT_RANGE).ms, to: now };
  }
  return { from: now - r.ms, to: now };
}

/**
 * The service a read names: none with `omitService` (a read of one thing, which names its own),
 * `opts.service` when the caller gives one, and the top bar's otherwise.
 */
function serviceFor(opts = {}) {
  if (opts.omitService) return '';
  return opts.service !== undefined && opts.service !== null ? opts.service : state.service;
}

/** from/to/service plus whatever the caller adds; empty values are dropped (compactQuery). */
export function params(extra = {}, opts = {}) {
  const w = opts.window || windowFor();
  const out = { from: w.from, to: w.to };
  const service = serviceFor(opts);
  if (service) out.service = service;
  return { ...out, ...compactQuery(extra) };
}

/**
 * The entries that carry a value: undefined, null, '' and false are left out, so a query built
 * from optional filters names only the ones that are set. The hash and the API follow one rule.
 */
export function compactQuery(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    out[k] = v;
  }
  return out;
}

/** `a=1&b=x`, the entries compactQuery keeps, in their order. */
export function queryString(obj) {
  return new URLSearchParams(Object.entries(compactQuery(obj)).map(([k, v]) => [k, String(v)])).toString();
}

function qs(obj) {
  const s = queryString(obj);
  return s ? '?' + s : '';
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.name = 'ApiError'; this.status = status; }
}

/**
 * No answer at all, where the browser's own word is `Failed to fetch`: the server has stopped,
 * or never ran at this address (ui.adoc#not-answering). Its message names the origin.
 */
export class UnreachableError extends Error {
  constructor(origin) {
    super('Spider Sense at ' + origin + ' is not answering. Start it again and reload, or try again.');
    this.name = 'UnreachableError';
    this.origin = origin;
  }
}

/** Whether a failure is UnreachableError: nothing answered. */
export function isUnreachable(e) {
  return !!e && e.name === 'UnreachableError';
}

/** Whether a failure is the page's own abort of the request (ui.adoc#live-refresh): no answer was wanted. */
export function isAborted(e) {
  return !!e && e.name === 'AbortError';
}

let scopeSignal = null;

/**
 * Runs `fn` with `signal` as the signal of every request it starts synchronously, so a page's
 * fetch hands its load's signal to each read without naming it (page.js#pageLoader). Returns
 * what `fn` returns.
 */
export function withSignal(signal, fn) {
  const outer = scopeSignal;
  scopeSignal = signal;
  try { return fn(); } finally { scopeSignal = outer; }
}

/** The signal of the load in progress, for a read a page starts after an await; null outside one. */
export function loadSignal() {
  return scopeSignal;
}

const answerListeners = new Set();
let answering = true;

/**
 * Calls `listener()` when a request is answered after one got no answer at all, such as the one
 * Try again sends once the server is back (ui.adoc#not-answering). Returns what stops it.
 */
export function onAnsweringAgain(listener) {
  answerListeners.add(listener);
  return () => answerListeners.delete(listener);
}

function noteAnswer(answered) {
  const again = answered && !answering;
  answering = answered;
  if (!again) return;
  for (const listener of answerListeners) {
    try { listener(); } catch (e) { console.error(e); }
  }
}

/**
 * One request and its answer's text. `query` goes into the URL as compactQuery leaves it and
 * `body` is sent as JSON. A status outside 2xx throws an ApiError whose message is the server's
 * `error` sentence when the answer carries one, and the status line otherwise, whatever the verb.
 */
async function request(method, path, { query, body, accept = 'application/json', signal } = {}) {
  const init = { method, headers: { accept } };
  if (signal) init.signal = signal;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path + qs(query), init);
  } catch (e) {
    // An abort is the page's own doing, and says nothing about the server.
    if (isAborted(e)) throw e;
    // fetch rejects only when no answer came at all; an HTTP error status is an answer.
    noteAnswer(false);
    throw new UnreachableError(globalThis.location ? location.origin : '');
  }
  noteAnswer(true);
  const text = await res.text();
  if (!res.ok) throw errorFrom(res, text);
  return text;
}

function errorFrom(res, text) {
  let message = res.status + ' ' + res.statusText;
  try { message = JSON.parse(text).error || message; } catch (e) { /* no JSON body: the status line says it */ }
  return new ApiError(message, res.status);
}

/** The answer as JSON, or null for an empty or unreadable one. */
function parsed(text) {
  try { return JSON.parse(text); } catch (e) { return null; }
}

const inflight = new Map();

/**
 * GET with in-flight de-duplication: the same URL asked twice at once is fetched once. A load's
 * signal (withSignal) aborts the fetch once every asker of the URL has aborted, and the asker's
 * own promise rejects with its AbortError at once (ui.adoc#live-refresh).
 */
export function getJSON(path, query) {
  const url = path + qs(query);
  const signal = scopeSignal;
  let shared = inflight.get(url);
  // An aborted fetch stays in the map until its rejection settles, and it cannot answer anybody.
  if (!shared || shared.controller.signal.aborted) {
    const controller = new AbortController();
    // askers: the loads that can still abort; an asker without a signal keeps the fetch alive.
    shared = { controller, askers: 0, pinned: false, promise: null };
    shared.promise = request('GET', url, { signal: controller.signal }).then(parsed)
      .finally(() => { if (inflight.get(url) === shared) inflight.delete(url); });
    inflight.set(url, shared);
  }
  if (!signal) { shared.pinned = true; return shared.promise; }
  if (signal.aborted) return Promise.reject(signal.reason || abortError());
  shared.askers++;
  return new Promise((resolve, reject) => {
    const abort = () => {
      shared.askers--;
      if (shared.askers === 0 && !shared.pinned) shared.controller.abort();
      reject(signal.reason || abortError());
    };
    signal.addEventListener('abort', abort, { once: true });
    shared.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function abortError() {
  return new DOMException('The request was aborted', 'AbortError');
}

/**
 * One stream of a page's loads, newest wins. Each call starts a request and returns a check that
 * stays true only until the next call starts one (page.js#pageLoader is the one user):
 *
 *   const startRequest = api.requestSequence();
 *   async function load() { const isNewest = startRequest(); const res = await api.x(); if (!isNewest()) return; ... }
 *
 * The window's `to` moves with the clock, so two loads of the same view are two URLs, and a slow
 * answer to an older range or filter would otherwise paint over the newer one.
 */
export function requestSequence() {
  let last = 0;
  return () => {
    const mine = ++last;
    return () => mine === last;
  };
}

/** GET a text rendering (api.adoc#text-rendering): format=text, the body as it came. */
export function getText(path, query) {
  return request('GET', path, { query: { ...query, format: 'text' }, accept: 'text/markdown' });
}

// --- status and control -------------------------------------------------

/** POST with a JSON body; the agent-facing endpoints are the only writers. */
export function postJSON(path, body) {
  return request('POST', path, { body: body || {} }).then(parsed);
}

/** DELETE, answering null; a refusal throws an ApiError as every other request does. */
function del(path) {
  return request('DELETE', path).then(() => null);
}

export function status() { return getJSON('/api/status'); }

export async function refreshStatus() {
  state.status = await status();
  return state.status;
}

/** DELETE /api/data; a refusal (a lock on the shared file, a Host check) throws an ApiError. */
export function clearData() {
  return del('/api/data');
}

export function exportUrl(extra = {}) {
  return '/api/export' + qs(extra.traceId ? { traceId: extra.traceId } : params(extra));
}

export function eventsUrl() { return '/api/events'; }

/** Where an application sends: the collector /api/status names, or this page's own origin before it answers. */
export function collectorBase() {
  return (state.status || {}).endpoint || location.origin;
}

// --- what a command line names --------------------------------------------

/** The Spider Sense the CLI asks, and an application started under the agent opens, when told no other (cli.adoc). */
export const DEFAULT_URL = 'http://127.0.0.1:4000';

/** Whether a base URL is DEFAULT_URL, so a command line can leave it out. */
export function isDefaultUrl(base) {
  return String(base || '').replace(/\/+$/, '') === DEFAULT_URL;
}

/** A word as the shell reads it: as it is when `safe` matches it, in single quotes otherwise. */
export function shellWord(word, safe = /^[\w@%+=:,./-]+$/) {
  const text = String(word);
  return safe.test(text) ? text : "'" + text.replace(/'/g, "'\\''") + "'";
}

/** The jar a command line names: /api/status.jar, else the name the manual uses. */
export function jarOf(status = state.status) {
  const path = (status || {}).jar;
  return path ? shellWord(path) : 'spider-sense.jar';
}

// --- reads --------------------------------------------------------------

export function overview(opts) { return getJSON('/api/overview', params({}, opts)); }

export function services(opts) { return getJSON('/api/services', params({}, { ...opts, omitService: true })); }

export function service(name, opts) { return getJSON('/api/services/' + encodeURIComponent(name), params({}, { ...opts, omitService: true })); }

export function endpoints(extra, opts) { return getJSON('/api/endpoints', params(extra, opts)); }

export function endpoint(id, opts) { return getJSON('/api/endpoints/' + encodeURIComponent(id), params({}, { ...opts, omitService: true })); }

export function traces(extra, opts) { return getJSON('/api/traces', params(extra, opts)); }

export function trace(id) { return getJSON('/api/traces/' + encodeURIComponent(id)); }

export function scatter(extra, opts) { return getJSON('/api/scatter', params(extra, opts)); }

export function map(opts) { return getJSON('/api/map', params({}, { ...opts, omitService: true })); }

export function queries(extra, opts) { return getJSON('/api/queries', params(extra, opts)); }

export function query(id, opts) { return getJSON('/api/queries/' + encodeURIComponent(id), params({}, { ...opts, omitService: true })); }

export function errors(extra, opts) { return getJSON('/api/errors', params(extra, opts)); }

export function errorGroup(id, opts) { return getJSON('/api/errors/' + encodeURIComponent(id), params({}, { ...opts, omitService: true })); }

export function logs(extra, opts) { return getJSON('/api/logs', params(extra, opts)); }

export function metricCatalog(extra) {
  return getJSON('/api/metrics', { service: serviceFor(extra) });
}

export function metricSeries(extra, opts) { return getJSON('/api/metrics/series', params(extra, opts)); }

export function jvm(extra, opts) { return getJSON('/api/jvm', params(extra, opts)); }

// --- the agent-facing endpoints the UI also shows (api.adoc#agent-endpoints) ----------

export function findings(extra, opts) { return getJSON('/api/findings', params({ limit: 100, ...extra }, opts)); }

const findingPath = (id, decision) => '/api/findings/' + encodeURIComponent(id) + '/' + decision;

/** Accepts a known finding, so the list stays about what is new (findings.adoc#acknowledgements). */
export function ackFinding(id, note) {
  return postJSON(findingPath(id, 'ack'), { note: note || null });
}

/** Withdraws that; 404 means there was nothing to withdraw. */
export function unackFinding(id) {
  return del(findingPath(id, 'ack'));
}

/** Marks a finding fixed; if it comes back it is a regression (findings.adoc#resolutions). */
export function resolveFinding(id, note) {
  return postJSON(findingPath(id, 'resolve'), { note: note || null });
}

/** Withdraws that; 404 means there was nothing to withdraw. */
export function unresolveFinding(id) {
  return del(findingPath(id, 'resolve'));
}

export function acks(limit = 200) { return getJSON('/api/acks', { limit }); }

/**
 * What the shell keeps of the marks: the newest 50, or all the server gives under a range that
 * names a mark, so a quiet service's `start` is still found behind other services' restarts.
 */
export function marks(limit = isMarkRange(state.range) ? 500 : 50) { return getJSON('/api/marks', { limit }); }

export function createMark({ name, note, service } = {}) {
  return postJSON('/api/marks', { name, note: note || null, service: service || null });
}

/** The two windows are named by selectors, not by from/to, so the window is not sent. */
export function compare({ before, after, until } = {}, opts = {}) {
  return getJSON('/api/compare', { before, after, until, service: serviceFor(opts) });
}
