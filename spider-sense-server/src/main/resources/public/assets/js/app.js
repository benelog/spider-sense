// Boot: router, top-bar state, SSE, theme, keyboard shortcuts.

import * as api from './api.js';
import { RANGES, DEFAULT_RANGE, state } from './api.js';
import * as router from './router.js';
import * as ui from './ui.js';
import { h, fill, fillOptions, dialog, copyBlock, closeDrawer, closeDrawerSilently, drawerOpen } from './ui.js';
import { EDITORS, editor, setEditor } from './frames.js';
import { retheme, redrawAll } from './charts.js';
import * as fmt from './format.js';
import { liveRefresh, onBusyChange, onPainted } from './page.js';

import * as overview from './pages/overview.js';
import * as findingsPage from './pages/findings.js';
import * as comparePage from './pages/compare.js';
import * as services from './pages/services.js';
import * as servicePage from './pages/service.js';
import * as endpointPage from './pages/endpoint.js';
import * as scatter from './pages/scatter.js';
import * as mapPage from './pages/map.js';
import * as traces from './pages/traces.js';
import * as tracePage from './pages/trace.js';
import * as queries from './pages/queries.js';
import * as queryPage from './pages/query.js';
import * as errorsPage from './pages/errors.js';
import * as errorPage from './pages/error.js';
import * as logs from './pages/logs.js';
import * as jvm from './pages/jvm.js';
import * as metrics from './pages/metrics.js';

/**
 * Where the service filter leads from a page of one service (ui.adoc#top-bar): that page cannot
 * show another service, so the choice opens the service's own page, or the list it belongs to
 * filtered by the service. No service chosen is that list unfiltered.
 */
const leadToService = (service) => ({ path: service ? router.detailPath('services', service) : '/services', query: {} });
const leadToList = (path) => (service) => ({ path, query: { service } });

/**
 * The page table: the route pattern, the page module, the title, the nav entry it lights up, and
 * `ofService` on a page that belongs to one service, which is where the service filter leads from it.
 */
const PAGES = [
  { pattern: '/', page: overview, title: 'Overview', nav: '/' },
  { pattern: '/findings', page: findingsPage, title: 'Findings', nav: '/findings' },
  { pattern: '/compare', page: comparePage, title: 'Compare', nav: '/compare' },
  { pattern: '/map', page: mapPage, title: 'Service map', nav: '/map' },
  { pattern: '/services', page: services, title: 'Services', nav: '/services' },
  { pattern: '/services/:name', page: servicePage, title: 'Service', nav: '/services', ofService: leadToService },
  { pattern: '/endpoints/:id', page: endpointPage, title: 'Endpoint', nav: '/services', ofService: leadToService },
  { pattern: '/scatter', page: scatter, title: 'Response time scatter', nav: '/scatter' },
  { pattern: '/traces', page: traces, title: 'Traces', nav: '/traces' },
  { pattern: '/traces/:id', page: tracePage, title: 'Trace', nav: '/traces' },
  { pattern: '/queries', page: queries, title: 'Queries', nav: '/queries' },
  { pattern: '/queries/:id', page: queryPage, title: 'Query', nav: '/queries', ofService: leadToList('/queries') },
  { pattern: '/errors', page: errorsPage, title: 'Errors', nav: '/errors' },
  { pattern: '/errors/:id', page: errorPage, title: 'Error', nav: '/errors', ofService: leadToList('/errors') },
  { pattern: '/logs', page: logs, title: 'Logs', nav: '/logs' },
  { pattern: '/jvm', page: jvm, title: 'JVM', nav: '/jvm' },
  { pattern: '/metrics', page: metrics, title: 'Metrics', nav: '/metrics' },
];

const shell = {};
let active = null;          // { module, instance, navKey }
let liveTimer = null;
let events = null;
// The feed's rows a tingle came for since the last reset, which is what the badge counts.
const tingleRows = new Set();
/** The service of the page on screen when it belongs to one, which the filter shows (ui.adoc#top-bar). */
let ownService = '';

// --- theme ---------------------------------------------------------------

const THEME_KEY = 'spidersense.theme';

/**
 * The remembered theme. Every access to the storage is wrapped in `try`: a browser that
 * refuses site data throws on any touch of `localStorage`, and keeps the default theme.
 */
function storedTheme() {
  try { return localStorage.getItem(THEME_KEY) || ''; } catch (e) { return ''; }
}

function storeTheme(theme) {
  try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* the choice lasts until reload */ }
}

/** Whether a theme, or the system's when none is chosen, is dark. */
function isDark(theme) {
  return theme ? theme === 'dark' : !matchMedia('(prefers-color-scheme: light)').matches;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme || '';
  const dark = isDark(theme);
  const label = dark ? 'Switch to light theme' : 'Switch to dark theme';
  // The stylesheet shows one of the two: the top bar's, or below 720 px the sidebar foot's.
  shell.themeToggle.setAttribute('aria-label', label);
  shell.footTheme.querySelector('span').textContent = label;
  for (const btn of [shell.themeToggle, shell.footTheme]) btn.querySelector('use').setAttribute('href', dark ? '#i-sun' : '#i-moon');
  ui.readSeriesColors();
  retheme();
}

function toggleTheme() {
  const next = isDark(document.documentElement.dataset.theme) ? 'light' : 'dark';
  storeTheme(next);
  applyTheme(next);
}

// --- Live ----------------------------------------------------------------

const LIVE_KEY = 'spidersense.live';

/** The remembered Live, `1`, `0` or '', with the theme's guard on the storage. */
function storedLive() {
  try { return localStorage.getItem(LIVE_KEY) || ''; } catch (e) { return ''; }
}

function storeLive(value) {
  try { localStorage.setItem(LIVE_KEY, value); } catch (e) { /* the choice lasts until reload */ }
}

/** A press writes the hash and the storage (ui.adoc#top-bar). */
function toggleLive() {
  const next = state.live ? '0' : '1';
  storeLive(next);
  router.setQuery({ live: next });
}

/** What a hash says of Live, else the remembered choice, else on. A recording has no Live. */
function readLive(query) {
  state.liveQuery = router.queryParam(query, 'live', ['0', '1'], '');
  state.live = !state.recording && (state.liveQuery || storedLive() || '1') === '1';
}

let asOf = null;

/** With Live off, the instant the page on screen asked for its data, as a button that asks again. */
function paintAsOf() {
  shell.asOf.hidden = state.live || state.recording || asOf === null;
  if (asOf !== null) fill(shell.asOf, h('span.as-of-word', 'as of '), fmt.time(asOf));
}

// --- top bar -------------------------------------------------------------

function syncStateFromQuery(query) {
  state.service = ownService || query.service || '';
  state.range = rangeOfQuery(query);
  readLive(query);
  state.chart = router.queryParam(query, 'chart', ['requests', 'load'], '');
  fillServiceSelect();
  fillRangeSelect();
  shell.liveToggle.setAttribute('aria-pressed', String(state.live));
  shell.rateReadout.hidden = !state.live;
  paintAsOf();
  document.body.classList.toggle('is-live', state.live);
  startLive();
  carryQuery();
}

/** The range a hash names: a preset, a mark outside a recording, whose one preset is all it offers, or the default. */
function rangeOfQuery(query) {
  if (!state.recording && api.isMarkRange(query.range)) return query.range;
  return router.queryParam(query, 'range', RANGES.map((r) => r.id), DEFAULT_RANGE);
}

const RANGE_TITLE = 'Time range ([ and ] step it)';

/** The time range's options. A range that names no mark says so in the title too, where a narrow select cuts it. */
function fillRangeSelect() {
  const options = api.rangeOptions();
  fillOptions(shell.rangeSelect, options);
  shell.rangeSelect.value = state.range;
  const shown = api.rangeUnseen() ? options.find(([value]) => value === state.range) : null;
  shell.rangeSelect.title = shown ? shown[1] + '. ' + RANGE_TITLE : RANGE_TITLE;
}

/**
 * The sidebar's links, the logo and the tingles entry carry the top bar's query, as every
 * internal link does (ui.adoc#urls), so a page picked there keeps the service, range, Live and chart.
 * So do the links a page built with router.link, which it does not rebuild on every change.
 */
function carryQuery() {
  const query = api.sharedQuery();
  for (const a of document.querySelectorAll('a[data-nav]')) a.setAttribute('href', router.href(a.dataset.nav, query));
  for (const a of document.querySelectorAll('a[data-carry]')) a.setAttribute('href', router.carriedHref(a.dataset.carry));
}

/**
 * Reads the service of a page that belongs to one, whose URL names none: a `service=` there leaves
 * the hash and is obeyed by nothing (ui.adoc#top-bar). A service page has its service in the path.
 * The others learn it from their answer (setOwnService), and the filter keeps what the link carried until then.
 */
function readOwnService(current) {
  if (!pageOf(current).ofService) { ownService = ''; return; }
  const carried = current.query.service || '';
  if (carried) router.setQuery({ service: '' }, { quiet: true });
  if (current.params.name) ownService = current.params.name;
  else if (routeChangePending) ownService = carried;
}

/** What a page calls when its answer names its service. Its links carry the service from here on. */
function setOwnService(service) {
  if (!service || service === ownService) return;
  const mark = api.rangeMark();
  ownService = service;
  state.service = service;
  fillServiceSelect();
  fillRangeSelect();
  carryQuery();
  // `start` reads the service's own mark, so the page asked for another window than it now names.
  if (api.rangeMark() !== mark) refreshPage();
}

/** The filter changed: a page of one service cannot show another, so the choice leaves it. */
function chooseService(service) {
  const lead = pageOf(router.currentRoute()).ofService;
  if (!lead) { router.setQuery({ service }); return; }
  const { path, query } = lead(service);
  router.go(path, { ...api.sharedQuery(), service: '', ...query });
}

let knownServices = [];

/** Reads the services the service filter offers; a failure leaves the filter as it is. */
function loadServices() {
  return api.services().then((res) => {
    const names = (res.services || []).map((s) => s.name);
    ui.seedServices(names);
    fillServiceSelect(names);
  }).catch(() => {});
}

/**
 * The service filter's options: every known service, and the one the URL names when it is none
 * of them, as `<name> (not seen)`, so a filter that matches nothing stays visible and can be cleared.
 */
function fillServiceSelect(names = knownServices) {
  knownServices = names;
  const unseen = state.service && !names.includes(state.service) ? state.service : '';
  const wanted = ['', ...names, ...(unseen ? [unseen] : [])];
  const have = Array.from(shell.serviceSelect.options).map((o) => o.value);
  if (have.length !== wanted.length || !have.every((v, i) => v === wanted[i])) {
    fill(shell.serviceSelect, h('option', { value: '' }, 'All services'),
      names.map((n) => h('option', { value: n }, n)),
      unseen ? h('option', { value: unseen }, unseen + ' (not seen)') : null);
  }
  shell.serviceSelect.value = state.service;
}

/** How often Live refreshes the page (ui.adoc#live-refresh). */
const LIVE_PERIOD_MS = 5000;

function startLive() {
  clearInterval(liveTimer);
  liveTimer = null;
  if (!state.live) return;
  liveTimer = setInterval(liveTick, LIVE_PERIOD_MS);
}

/**
 * What says where the window starts, or null when the clock does: the status under `all`, whose
 * oldest span it is, and the marks under a range that names one.
 */
function windowStart(marks, status) {
  if (state.range === 'all') return status;
  return api.isMarkRange(state.range) ? marks : null;
}

/**
 * The refresh waits for what says where the window starts.
 * A load of the page still out when the tick comes is left to answer (page.js#liveRefresh).
 * A hidden tab asks nothing, which is what makes Live cheap to leave on.
 */
function liveTick() {
  if (document.hidden) return;
  const start = windowStart(loadMarks(), freshStatus());
  if (start) start.then(() => { if (state.live) liveRefresh(refreshPage); });
  else liveRefresh(refreshPage);
}

/** A tab shown again catches up at once, and the next tick is a full period away. */
function onVisibility() {
  if (document.hidden || !state.live) return;
  startLive();
  liveTick();
}

/** The `as of` button: the page's data again, also on the pages a Live tick asks only for what is new. */
function reloadPage() {
  const again = () => {
    const { reload, refresh } = (active && active.instance) || {};
    const run = reload || refresh;
    if (run) { try { run(); } catch (e) { console.error(e); } }
  };
  const start = windowStart(loadMarks(), freshStatus());
  if (start) start.then(again);
  else again();
}

/**
 * Re-reads /api/status: the footer, the counts the empty states test, and `oldest.span`, the
 * start of the `all` window. Read only at boot, `all` would stay the last 15 minutes for as
 * long as the page was first opened on an empty store. It never fails; a stale status is kept.
 */
function freshStatus() {
  return api.refreshStatus().then(paintFoot).catch(noteStatusFailure);
}

/** The foot's mode says `not answering` while the server gives no answer (ui.adoc#not-answering). */
function noteStatusFailure(e) {
  if (api.isUnreachable(e)) document.getElementById('foot-mode').textContent = 'not answering';
}

/**
 * The marks belong to the shell, not to a page (ui.adoc#marks-on-charts): every chart draws
 * them, so they are fetched once per route change and once per Live tick and kept
 * in the shared state. A change redraws the charts without refetching their data.
 */
function loadMarks() {
  return api.marks().then((res) => {
    const list = res.marks || [];
    const signature = (marks) => marks.map((m) => m.id + ':' + m.at + ':' + m.name).join(',');
    const changed = signature(state.marks) !== signature(list);
    state.marks = list;
    if (changed) { fillRangeSelect(); redrawAll(); }
    return list;
  }).catch(() => state.marks);
}

/** The Mark button and the `M` key: mark, exercise, compare (marks-and-compare.adoc#marks). */
function openMarkDialog() {
  ui.markDialog({ onDone: () => loadMarks().then(() => refreshPage()) });
}

function refreshPage() {
  if (active && active.instance && active.instance.refresh) {
    try { active.instance.refresh(); } catch (e) { console.error(e); }
  }
}

// --- routing -------------------------------------------------------------

function setTitle(text) {
  shell.title.textContent = text;
  document.title = text === 'Overview' ? 'Spider Sense' : text + ' — Spider Sense';
}

function markNav(navKey) {
  for (const a of shell.nav.querySelectorAll('a[data-nav]')) {
    if (a.dataset.nav === navKey) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}

let routeSeq = 0;
let routeChangePending = false;

/** The entry of the page table a route belongs to, empty before the first route. */
function pageOf(current) {
  return PAGES.find((p) => current.route && p.pattern === current.route.pattern) || {};
}

function onRoute(current, changedRoute) {
  routeChangePending = routeChangePending || changedRoute;
  // A recording has no Live: a `live=` it is opened with goes from the hash (ui.adoc#recording).
  if (state.recording && current.query.live) { router.setQuery({ live: '' }); return; }
  readOwnService(current);
  const route = router.currentRoute();
  syncStateFromQuery(route.query);
  const start = windowStart(loadMarks(), freshStatus());
  // Under `all` or a mark the page waits for what says where the window starts; any other range
  // paints at once. A route that came while waiting wins.
  const seq = ++routeSeq;
  if (!start) { showRoute(route); return; }
  start.then(() => { if (seq === routeSeq) showRoute(route); });
}

function showRoute(current) {
  const changedRoute = routeChangePending;
  routeChangePending = false;
  const { page: module, title, nav: navKey } = pageOf(current);
  // The tingles entry on the Overview itself keeps the page (ui.adoc#tingle-badge).
  if (active && active.module === module && active.instance.openFeed && current.query.focus === 'tingles') {
    active.instance.openFeed();
    return;
  }
  if (!changedRoute && active && active.module === module) {
    refreshPage();
    return;
  }
  if (active && active.instance && active.instance.destroy) {
    try { active.instance.destroy(); } catch (e) { console.error(e); }
  }
  closeDrawerSilently();
  shell.main.replaceChildren();
  shell.main.scrollTop = 0;
  scrollTo(0, 0);
  setTitle(title);
  markNav(navKey);
  const ctx = {
    params: current.params,
    // The query the page was opened with; a query the page or the top bar changes through
    // router.setQuery only refreshes the page, so a page reads the hash's query as it is now
    // through query().
    initialQuery: current.query,
    query: () => router.currentRoute().query || {},
    setTitle,
    setService: setOwnService,
    navigate: (path, query) => router.go(path, { ...api.sharedQuery(), ...query }),
    tinglesShown: resetBadge,
  };
  let instance = null;
  try {
    instance = module.render(shell.main, ctx) || {};
  } catch (e) {
    console.error(e);
    fill(shell.main, ui.errorBox(e, () => router.reload()));
    instance = {};
  }
  active = { module, instance, navKey };
}

// --- dialogs -------------------------------------------------------------

function sendDataDialog() {
  const base = api.collectorBase();
  const snippets = ui.snippetText();
  const body = ui.tabs([
    { id: 'agent', label: '-javaagent', render: () => copyBlock(snippets.agent) },
    { id: 'env', label: 'Environment', render: () => copyBlock(snippets.env) },
    { id: 'curl', label: 'curl', render: () => copyBlock(snippets.curl) },
  ]);
  dialog({
    title: 'How to send data',
    body: [
      h('p.muted', 'Spider Sense receives OTLP/HTTP on ' + base + '. Anything that speaks the protocol can send to it.'),
      body,
    ],
    actions: h('button.btn', { type: 'button', onclick: (e) => e.target.closest('dialog').close() }, 'Close'),
  });
}

/** The keys of ui.adoc#keyboard, opened by `?`. */
const SHORTCUTS = [
  ['/', 'Focus the search or filter field of the page'],
  ['Esc', 'Close a drawer, or clear the scatter selection'],
  ['L', 'Turn Live on or off'],
  ['[  ]', 'Step the time range shorter or longer'],
  ['M', 'Mark this moment'],
  ['?', 'Show these keys'],
];

function shortcutsDialog() {
  // A recording has no Live, so it has no key for it either.
  const keys = SHORTCUTS.filter(([key]) => !(state.recording && key === 'L'));
  const dlg = dialog({
    title: 'Keyboard shortcuts',
    body: [
      h('dl.shortcuts', keys.map(([key, what]) => h('div', h('dt', h('kbd', key)), h('dd', what)))),
      h('p.muted', 'The keys act outside a text field and while no dialog is open.'),
    ],
    actions: h('button.btn', { type: 'button', onclick: () => dlg.close() }, 'Close'),
  });
}

function clearDataDialog() {
  const dlg = dialog({
    title: 'Clear data',
    // api.adoc#data: what DELETE /api/data removes from the store on disk, and what it keeps.
    body: h('p', 'Every span, trace, log, metric point and series, tingle, mark, acknowledgement, resolution'
      + ' and index catalog is deleted from the store.'
      + ' Services, metric metadata and each service\u2019s newest start mark stay.'),
    actions: [
      h('button.btn', { type: 'button', onclick: () => dlg.close() }, 'Cancel'),
      h('button.btn.btn-primary', {
        type: 'button',
        onclick: async () => {
          dlg.close();
          try {
            await api.clearData();
          } catch (e) {
            // Nothing was deleted, so the page stays as it is.
            ui.toast('Data not cleared: ' + ui.errorText(e));
            return;
          }
          await api.refreshStatus().then(paintFoot).catch(() => {});
          resetBadge();
          router.reload();
          ui.toast('Data cleared');
        },
      }, 'Clear data'),
    ],
  });
}

// --- live events ---------------------------------------------------------

function updateBadge() {
  const count = tingleRows.size;
  const shown = count > 99 ? '99+' : String(count);
  shell.tingleBadge.hidden = count === 0;
  shell.tingleBadge.textContent = shown;
  // The entry's aria-label stands in for its text, the badge's included, so it says the count too (ui.adoc#layout).
  document.getElementById('tingle-link').setAttribute('aria-label', count ? 'Tingles, ' + shown + ' new' : 'Tingles');
}

function resetBadge() {
  tingleRows.clear();
  updateBadge();
}

function pulse() {
  const mark = document.querySelector('.brand-mark');
  if (!mark) return;
  mark.classList.remove('tingle');
  void mark.offsetWidth;
  mark.classList.add('tingle');
}

function connectEvents() {
  if (events) { events.close(); events = null; }
  const Source = globalThis.EventSource;
  if (!Source) return;
  try {
    events = new Source(api.eventsUrl());
  } catch (e) {
    return;
  }
  events.addEventListener('tingle', (ev) => {
    let data = null;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    tingleRows.add(overview.tingleKey(data));
    updateBadge();
    pulse();
    if (active && active.instance && active.instance.onTingle) {
      try { active.instance.onTingle(data); } catch (e) { console.error(e); }
    }
  });
  events.addEventListener('stats', (ev) => {
    let data = null;
    try { data = JSON.parse(ev.data); } catch (e) { return; }
    const perSecond = data.perSecond || {};
    shell.rateReadout.textContent = fmt.rate(perSecond.spans || 0) + ' spans/s';
    shell.rateReadout.title = 'Spans per second, and ' + fmt.rate(perSecond.logs || 0) + ' logs/s';
    noteDroppedSpans(data.droppedSpans);
  });
  events.addEventListener('service', () => loadServices());
  events.onerror = () => { /* the browser retries on its own */ };
}

// --- keyboard ------------------------------------------------------------

function isTyping(target) {
  return target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable);
}

function onKey(e) {
  // A modal dialog owns the keyboard: Esc closes it natively, and no shortcut acts on the page
  // underneath it or opens a second dialog over it.
  if (document.querySelector('dialog[open]')) return;
  if (e.key === 'Escape') {
    if (document.body.classList.contains('nav-open')) { setNav(false); return; }
    if (drawerOpen()) { closeDrawer(); return; }
    if (active && active.instance && active.instance.onEscape) active.instance.onEscape();
    return;
  }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (isTyping(e.target)) return;
  if (e.key === '/') {
    const input = shell.main.querySelector('.querybar input, input[type="search"], input[type="text"]');
    if (input) { e.preventDefault(); input.focus(); input.select(); }
    return;
  }
  if ((e.key === 'l' || e.key === 'L') && !state.recording) { e.preventDefault(); toggleLive(); return; }
  if (e.key === 'm' || e.key === 'M') { e.preventDefault(); openMarkDialog(); return; }
  if (e.key === '?') { e.preventDefault(); shortcutsDialog(); return; }
  if (e.key === '[' || e.key === ']') {
    e.preventDefault();
    router.setQuery({ range: api.steppedRange(e.key === ']' ? 1 : -1) }, { defaults: { range: DEFAULT_RANGE } });
  }
}

function setNav(open) {
  document.body.classList.toggle('nav-open', open);
  shell.scrim.hidden = !open;
  shell.menuBtn.setAttribute('aria-expanded', String(open));
}

// --- boot ----------------------------------------------------------------

async function boot() {
  if (new URLSearchParams(location.search).get('mock') === '1') {
    await import('./dev/mock.js');
  } else if (document.documentElement.dataset.dolthub || new URLSearchParams(location.search).get('dolthub')) {
    await import('./dev/replay.js');
  }

  Object.assign(shell, {
    main: document.getElementById('main'),
    title: document.getElementById('page-title'),
    nav: document.getElementById('nav'),
    serviceSelect: document.getElementById('service-select'),
    rangeSelect: document.getElementById('range-select'),
    liveToggle: document.getElementById('live-toggle'),
    asOf: document.getElementById('as-of'),
    themeToggle: document.getElementById('theme-toggle'),
    footTheme: document.getElementById('foot-theme-toggle'),
    rateReadout: document.getElementById('rate-readout'),
    tingleBadge: document.getElementById('tingle-badge'),
    markBtn: document.getElementById('mark-btn'),
    menuBtn: document.getElementById('menu-btn'),
    scrim: document.getElementById('scrim'),
  });

  fillRangeSelect();
  const editorSelect = document.getElementById('editor-select');
  // The option says what the setting does, since the select carries no visible label (ui.adoc#top-bar).
  fill(editorSelect, EDITORS.map((x) => h('option', { value: x.id }, 'Open code in ' + x.label)));
  editorSelect.value = editor();
  editorSelect.addEventListener('change', () => setEditor(editorSelect.value));
  applyTheme(storedTheme());

  // While a load is out the Live button says so, so a slow answer reads as one on its way.
  onBusyChange((busy) => {
    shell.liveToggle.classList.toggle('is-busy', busy);
    shell.main.setAttribute('aria-busy', String(busy));
  });
  shell.themeToggle.addEventListener('click', toggleTheme);
  shell.footTheme.addEventListener('click', toggleTheme);
  shell.serviceSelect.addEventListener('change', () => chooseService(shell.serviceSelect.value));
  shell.rangeSelect.addEventListener('change', () => router.setQuery({ range: shell.rangeSelect.value }, { defaults: { range: DEFAULT_RANGE } }));
  shell.liveToggle.addEventListener('click', toggleLive);
  shell.asOf.addEventListener('click', reloadPage);
  onPainted((asked) => { asOf = asked; paintAsOf(); });
  document.addEventListener('visibilitychange', onVisibility);
  shell.markBtn.addEventListener('click', openMarkDialog);
  document.getElementById('send-data-btn').addEventListener('click', sendDataDialog);
  document.getElementById('clear-data-btn').addEventListener('click', clearDataDialog);
  // The drawer closes on the entry too, which sits under the nav, so the feed is what shows.
  document.getElementById('tingle-link').addEventListener('click', () => setNav(false));
  shell.menuBtn.addEventListener('click', () => setNav(!document.body.classList.contains('nav-open')));
  shell.scrim.addEventListener('click', () => setNav(false));
  shell.nav.addEventListener('click', () => setNav(false));
  addEventListener('keydown', onKey);
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (!document.documentElement.dataset.theme) applyTheme('');
  });

  for (const { pattern } of PAGES) router.register(pattern);

  // A server that did not answer, at boot or since, is read again once it does, whichever
  // request finds it back: the foot and the service filter come back with it (ui.adoc#not-answering).
  api.onAnsweringAgain(() => { freshStatus(); loadServices(); });

  try {
    await api.refreshStatus();
    paintFoot();
  } catch (e) {
    noteStatusFailure(e);
  }

  // A failure leaves the filter on All services and the range without marks; the page shows its
  // own error. With the marks here, the range's first paint can tell a mark that is gone.
  await Promise.all([loadServices(), loadMarks()]);

  router.start(onRoute);
  connectEvents();
}

/** Mode, port, version, and where the data is kept. */
function paintFoot() {
  const status = state.status || {};
  document.getElementById('foot-mode').textContent = status.mode || '-';
  document.getElementById('foot-port').textContent = portOf(status.endpoint);
  document.getElementById('foot-version').textContent = 'v' + (status.version || '?');

  const store = status.storage || {};
  const row = document.getElementById('foot-store-row');
  const cell = document.getElementById('foot-store');
  const hours = status.retention && status.retention.hours;
  if (store.path || store.url) {
    row.hidden = false;
    cell.textContent = store.sizeBytes != null ? fmt.bytes(store.sizeBytes) : 'on disk';
    row.title = [
      store.path || store.url,
      store.sizeBytes != null ? fmt.bytes(store.sizeBytes) + ' on disk' : null,
      hours ? 'kept for ' + hours + ' h' : null,
    ].filter(Boolean).join('\n');
  } else {
    row.hidden = true;
  }

  noteDroppedSpans(store.droppedSpans);

  const warn = document.getElementById('foot-storage-warn');
  if (store.fallback) {
    warn.hidden = false;
    warn.textContent = 'in memory only';
    warn.title = store.fallbackReason || 'The database could not be opened; data is kept in memory and is lost on restart.';
  } else if (store.droppedBatches > 0) {
    warn.hidden = false;
    warn.textContent = fmt.count(store.droppedBatches) + ' batches dropped';
    warn.title = 'The write queue overflowed' + (store.queued ? ', ' + fmt.count(store.queued) + ' batches waiting' : '') + '.';
  } else {
    warn.hidden = true;
  }
}

/**
 * The `dropping spans` line (ui.adoc#sidebar-foot): shown while the ingest cap is biting, so a
 * load test that crossed it reads as partial data rather than as a quiet application.
 * It stays for a minute after the last increase and then goes.
 */
const DROPPING_HOLD_MS = 60_000;
let droppedSpans = null;
let droppingTimer = null;

function noteDroppedSpans(count) {
  if (typeof count !== 'number' || !isFinite(count)) return;
  const first = droppedSpans === null;
  const grew = !first && count > droppedSpans;
  const wasAlreadyDropping = first && count > 0;
  droppedSpans = count;
  if (!grew && !wasAlreadyDropping) return;

  const line = document.getElementById('foot-dropping');
  if (!line) return;
  line.hidden = false;
  line.textContent = 'dropping spans';
  line.title = fmt.count(count) + ' spans dropped by the ingest cap (spidersense.ingest.max-spans-per-second).';
  clearTimeout(droppingTimer);
  droppingTimer = setTimeout(() => { line.hidden = true; }, DROPPING_HOLD_MS);
}

function portOf(endpoint) {
  try { return ':' + (new URL(endpoint).port || '80'); } catch (e) { return '-'; }
}

boot().catch((e) => {
  console.error(e);
  const main = document.getElementById('main');
  if (main) fill(main, ui.errorBox(e, () => location.reload()));
});
