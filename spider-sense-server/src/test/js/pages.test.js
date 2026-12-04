// Every page renders against the mock (ui.adoc#mock): no error box, a refresh, a destroy, and the
// interactions the refactors touched. The browser is browser-env.js, so this is a smoke test of
// the page code, not of the layout.
import './browser-env.js';
import { Element } from './fake-dom.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const JS = '../../main/resources/public/assets/js/';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Waits until `done()` holds, as the mock answers on its own time; fails after two seconds. */
async function until(done, what) {
  for (let waited = 0; !done(); waited += 10) {
    if (waited > 2000) assert.fail('timed out waiting for ' + what);
    await settle(10);
  }
}
let api, router, ui, ids, CURSOR_GROUP;

before(async () => {
  const log = console.log;
  console.log = () => {};          // the mock announces itself
  await import(JS + 'dev/mock.js');
  console.log = log;
  api = await import(JS + 'api.js');
  router = await import(JS + 'router.js');
  ui = await import(JS + 'ui.js');
  ({ CURSOR_GROUP } = await import(JS + 'charts.js'));
  api.state.status = await api.status();
  ids = {
    service: (await api.services()).services[0].name,
    endpoint: (await api.endpoints({})).endpoints[0].endpointId,
    trace: (await api.traces({ limit: 1 })).traces[0].traceId,
    query: (await api.queries({ limit: 1 })).queries[0].queryId,
    error: (await api.errors({ limit: 1 })).errors[0].errorId,
  };
  for (const p of ['/', '/services/:name', '/endpoints/:id', '/traces/:id', '/queries/:id', '/errors/:id']) router.register(p);
});

/** What app.js hands a page: query() reads the hash as it is now, initialQuery as it was. */
function pageContext(params) {
  return { params, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle() {}, setService() {}, navigate() {} };
}

/** Renders a page, waits for its answer, and fails on a thrown error or an error box. */
async function visit(name, params = {}, service = '') {
  api.state.service = service;
  const page = await import(JS + 'pages/' + name + '.js');
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, pageContext(params)) || {};
  await until(() => !root.querySelector('.loading, .finding-skeleton'), name + ' to load');
  await settle();
  assert.deepEqual(root.querySelectorAll('.error-box').map((b) => b.textContent), [], name + ' shows an error box');
  return { root, instance };
}

const PAGES = [
  ['overview'], ['findings'], ['compare'], ['map'], ['services'], ['service', () => ({ name: ids.service })],
  ['endpoint', () => ({ id: ids.endpoint })], ['scatter'], ['traces'], ['trace', () => ({ id: ids.trace })],
  ['queries'], ['query', () => ({ id: ids.query })], ['errors'], ['error', () => ({ id: ids.error })],
  ['logs'], ['jvm'], ['metrics'],
];

for (const [name, params] of PAGES) {
  test('the ' + name + ' page renders, refreshes and goes', async () => {
    for (const service of ['', ids.service]) {
      const { root, instance } = await visit(name, params ? params() : {}, service);
      assert.ok(root.children.length > 0);
      if (instance.refresh) instance.refresh();
      await settle(60);
      assert.equal(root.querySelectorAll('.error-box').length, 0, name + ' after a refresh');
      if (instance.destroy) instance.destroy();
      assert.deepEqual(uPlot.sync(CURSOR_GROUP).plots, [], name + ' leaves no chart in the cursor group');
    }
  });
}

test('Enter opens a log row and Space a finding (ui.adoc#accessibility)', async () => {
  const logs = await visit('logs');
  const row = logs.root.querySelector('tbody tr');
  row.dispatch('keydown', { key: 'Enter' });
  assert.equal(logs.root.querySelectorAll('tr.log-detail').length, 1);
  assert.equal(row.querySelector('button').getAttribute('aria-expanded'), 'true');
  assert.match(row.querySelector('button').getAttribute('aria-label'), /^Details of the record at /);
  logs.instance.destroy();

  const findings = await visit('findings');
  findings.root.querySelector('tbody tr').dispatch('keydown', { key: ' ' });
  assert.equal(findings.root.querySelectorAll('tr.f-detail').length, 1);
  findings.instance.refresh();
  await settle(60);
  assert.equal(findings.root.querySelectorAll('tr.f-detail').length, 1, 'an open finding stays open across a refresh');
  findings.instance.destroy();
});

test('the chart switches press their buttons and the legends follow the series', async () => {
  const overview = await visit('overview');
  const load = overview.root.querySelectorAll('button').find((b) => b.textContent === 'Load');
  load.click();
  await until(() => /^≤125 ms/.test(overview.root.querySelector('.chart-legend').textContent), 'the Load legend');
  assert.equal(load.getAttribute('aria-pressed'), 'true');
  assert.match(overview.root.querySelector('.chart-legend').textContent, /^≤125 ms.*Errorsp95 response time, right axis$/);
  overview.instance.destroy();

  const error = await visit('error', { id: ids.error });
  const all = error.root.querySelectorAll('button').find((b) => b.textContent === 'All');
  all.click();
  assert.equal(all.getAttribute('aria-pressed'), 'true');
  error.instance.destroy();
});

test('the Metrics and JVM charts take the new palette when the theme flips (ui.adoc#palette)', async () => {
  const charts = await import(JS + 'charts.js');
  const LIGHT = ['#d1532f', '#6f7889', '#2e9e57', '#c98c14', '#2f7fc4', '#c9497a', '#6a5ad6', '#17867f'];
  const browserStyle = globalThis.getComputedStyle;
  /** What app.js's applyTheme does once the stylesheet answers with `series` for --series-1 to --series-8. */
  const theme = (series) => {
    globalThis.getComputedStyle = series
      ? () => ({ getPropertyValue: (name) => series[+(/^--series-(\d)$/.exec(name) || [])[1] - 1] || '', paddingLeft: '0', paddingRight: '0' })
      : browserStyle;
    ui.readSeriesColors();
    charts.retheme();
  };
  const panelOf = (root, title) => root.querySelectorAll('section.panel').find((p) => (p.querySelector('.panel-title') || {}).textContent === title);
  const strokes = (panelNode) => panelNode.querySelector('div.chart').children[0].plot.series.slice(1).map((s) => s.stroke);
  const swatches = (panelNode) => panelNode.querySelectorAll('.chart-legend i').map((i) => i.style.background);
  try {
    const metrics = await visit('metrics');
    await until(() => metrics.root.querySelectorAll('div.chart').every((c) => c.children.length), 'the metric charts');
    const [metricPanel, countPanel] = metrics.root.querySelectorAll('section.panel').filter((p) => p.querySelector('div.chart'));
    theme(LIGHT);
    for (const panelNode of [metricPanel, countPanel]) {
      assert.ok(strokes(panelNode).every((c) => LIGHT.includes(c)), 'a Metrics chart in the light palette: ' + strokes(panelNode).join(' '));
    }
    assert.ok(swatches(metricPanel).slice(0, -1).every((s) => /^var\(--series-\d\)$/.test(s)), 'its swatches are the tokens: ' + swatches(metricPanel).join(' '));
    theme(null);
    metrics.instance.destroy();

    const jvm = await visit('jvm', {}, ids.service);
    theme(LIGHT);
    assert.deepEqual(strokes(panelOf(jvm.root, 'Memory pools')), LIGHT.slice(0, strokes(panelOf(jvm.root, 'Memory pools')).length), 'the memory pools');
    const gc = strokes(panelOf(jvm.root, 'Garbage collection'));
    assert.ok(gc.length && gc.filter((c, i) => i % 2 === 0).every((c) => LIGHT.includes(c)), 'the collection counts: ' + gc.join(' '));
    assert.ok(swatches(panelOf(jvm.root, 'Memory pools')).every((s) => /^var\(--series-\d\)$/.test(s)));
    jvm.instance.destroy();
  } finally {
    theme(null);
  }
});

test('every chart of the JVM page runs over the axis of the GC buckets, whatever the samples cover (pages.adoc#jvm)', async () => {
  const served = globalThis.fetch;
  const lateSeries = (res) => {
    const start = res.gc[0].t.length - 12;
    for (const series of [res.heap, res.nonHeap, res.threads, res.cpu, res.classes, ...res.pools, ...res.connectionPools]) {
      for (const [key, values] of Object.entries(series)) if (Array.isArray(values) && values.length === res.gc[0].t.length) series[key] = values.slice(start);
    }
    return res;
  };
  globalThis.fetch = async (input, init) => {
    const res = await served(input, init);
    return new URL(input, location.href).pathname === '/api/jvm' ? new Response(JSON.stringify(lateSeries(await res.json()))) : res;
  };
  try {
    const jvm = await visit('jvm', {}, ids.service);
    const plots = jvm.root.querySelectorAll('div.chart').map((c) => c.children[0].plot);
    assert.ok(plots.length >= 7, plots.length + ' charts');
    const gc = plots.find((p) => p.opts.series.some((s) => /count$/.test(s.label)));
    assert.ok(plots.some((p) => p.data[0][0] > gc.data[0][0]), 'the samples start later than the buckets');
    for (const plot of plots) assert.deepEqual(plot.opts.scales.x.range(), gc.opts.scales.x.range());
    assert.equal(gc.opts.scales.x.range()[0], gc.data[0][0], 'and the axis starts at the first bucket');
    jvm.instance.destroy();
  } finally {
    globalThis.fetch = served;
  }
});

/** The panel of a page that carries this title. */
const titled = (root, title) => root.querySelectorAll('section.panel').find((p) => (p.querySelector('.panel-title') || {}).textContent === title);

test('the Heap chart scales to committed and keeps the limit in its legend, with its value (pages.adoc#jvm)', async () => {
  const jvm = await visit('jvm', {}, ids.service);
  const heap = titled(jvm.root, 'Heap memory');
  const series = heap.querySelector('div.chart').children[0].plot.opts.series.slice(1);
  assert.deepEqual(series.map((s) => [s.label, s.auto]).filter(([label]) => label !== 'used'), [['committed', true], ['limit', false]]);
  const limit = heap.querySelectorAll('.legend-item').find((item) => item.textContent.startsWith('limit'));
  assert.equal(limit.textContent, 'limit1,024 MiB', 'the mock\'s heap limit');
  assert.equal(limit.querySelector('.legend-value').textContent, '1,024 MiB');
  jvm.instance.destroy();
});

test('a collector\'s time line takes the colour of its bars, dashed, so each pair reads as one (pages.adoc#jvm)', async () => {
  const jvm = await visit('jvm', {}, ids.service);
  const { series, axes } = titled(jvm.root, 'Garbage collection').querySelector('div.chart').children[0].plot.opts;
  const drawn = series.slice(1);
  assert.equal(drawn.length, 4, 'two collectors in the mock, a count and a time each');
  const colours = [];
  for (let i = 0; i < drawn.length; i += 2) {
    const [count, time] = [drawn[i], drawn[i + 1]];
    assert.match(count.label, /count$/);
    assert.equal(time.stroke, count.stroke, count.label + ' and its time');
    assert.deepEqual(time.dash, [4, 3], 'a line in the bars\' colour is told from them by its dash');
    assert.match(count.fill, /, 0\.35\)$/, 'over bars this light, or the line is lost where it crosses them');
    colours.push(count.stroke);
  }
  assert.equal(new Set(colours).size, colours.length, 'one colour per collector: ' + colours.join(' '));
  assert.ok(!colours.includes('#e2603f'), 'and none of them the accent');
  assert.equal(axes[2].stroke, axes[1].stroke, 'the right axis belongs to every collector, so it is as muted as the left');
  jvm.instance.destroy();
});

test('the JVM page draws every CPU point as a percentage, a sum above 1.0 too (pages.adoc#jvm)', async () => {
  const served = globalThis.fetch;
  const t = [Date.now() - 30000, Date.now() - 20000, Date.now() - 10000, Date.now()];
  globalThis.fetch = async (input, init) => {
    if (new URL(input, 'http://localhost:4000').pathname !== '/api/jvm') return served(input, init);
    return new Response(JSON.stringify({ service: ids.service, runtime: {}, threads: { t, count: [40, 40, 40, 40], daemon: [20, 20, 20, 20] }, cpu: { t, utilization: [0.95, 1.2, 0.6, 1], systemLoad1m: [] } }), { status: 200 });
  };
  try {
    const jvm = await visit('jvm', {}, ids.service);
    const cpu = jvm.root.querySelectorAll('section.panel').find((p) => (p.querySelector('.panel-title') || {}).textContent === 'CPU');
    const plot = cpu.querySelector('div.chart').children[0].plot;
    assert.deepEqual(plot.data[1].map((v) => Math.round(v * 10) / 10), [95, 120, 60, 100]);
    jvm.instance.destroy();
  } finally {
    globalThis.fetch = served;
  }
});

test('the query page\'s callers and the error page\'s endpoints link to the endpoint page (api.adoc#callers)', async () => {
  for (const [name, id] of [['query', ids.query], ['error', ids.error]]) {
    const { root, instance } = await visit(name, { id });
    const links = root.querySelectorAll('a').map((a) => a.getAttribute('href') || '').filter((href) => href.startsWith('#/endpoints/'));
    assert.ok(links.length > 0, name + ' links an endpoint');
    instance.destroy();
  }
});

/** What a table has at a 1280 px window under a 15 px page scrollbar, by the grid its panel sits in. */
function roomAt1280(wrap) {
  let child = wrap;
  for (let n = wrap.parentNode; n; child = n, n = n.parentNode) {
    if (!n.classList) continue;
    if (n.classList.contains('grid-2')) return 496;
    if (n.classList.contains('grid-1-2')) return n.children[0] === child ? 330 : 661;
  }
  return 1007;
}

test('every table of a page fits its panel at 1280 px under a page scrollbar (ui.adoc#narrow-screens)', async () => {
  const tabs = ['slowest', 'recent', 'queries', 'errors'];
  const visits = [
    ['services'], ['service', { name: ids.service }], ['query', { id: ids.query }], ['errors'], ['error', { id: ids.error }],
    ['queries'], ['logs'], ['traces'], ['findings'], ['compare'],
    ...tabs.map((tab) => ['endpoint', { id: ids.endpoint }, tab]),
  ];
  for (const [name, params, tab] of visits) {
    if (tab) router.replace('/endpoints/' + ids.endpoint, { tab });
    const { root, instance } = await visit(name, params || {});
    const wraps = root.querySelectorAll('.table-wrap');
    assert.ok(wraps.length || name === 'compare', name + ' has a table, and Compare has one once two windows are chosen');
    for (const wrap of wraps) {
      const label = name + ' ' + (tab || '') + ' ' + wrap.querySelector('thead').textContent;
      assert.ok(wrap.classList.contains('table-fit'), label + ' is a fit table');
      const needs = parseFloat(wrap.querySelector('table').style.minWidth);
      assert.ok(needs <= roomAt1280(wrap), label + ' needs ' + needs + ' and has ' + roomAt1280(wrap));
    }
    instance.destroy();
    if (tab) router.replace('/', {});
  }
});

test('a page of one service shows no chip of it (ui.adoc#narrow-screens)', async () => {
  const service = (await api.query(ids.query)).query.service;
  const { root, instance } = await visit('query', { id: ids.query });
  const heads = root.querySelectorAll('thead').map((t) => t.textContent);
  assert.equal(heads.some((t) => t.includes('Service')), false, 'the callers have no Service column');
  const rows = root.querySelectorAll('tbody tr').filter((tr) => tr.classList.contains('clickable'));
  assert.ok(rows.length);
  for (const row of rows) {
    assert.equal(row.querySelectorAll('.chip-service').map((c) => c.textContent).includes(service), false, 'a trace row leaves the page\'s service out');
  }
  instance.destroy();
});

test('the Errors page names a type by its end, the full type in the title (pages.adoc#errors)', async () => {
  const { root, instance } = await visit('errors');
  const cells = root.querySelectorAll('tbody tr').map((row) => row.children[0].children[0]);
  assert.ok(cells.length);
  for (const cell of cells) {
    const type = cell.getAttribute('title');
    assert.ok(type === cell.textContent || type.endsWith('.' + cell.textContent), cell.textContent + ' is the end of ' + type);
    assert.equal(cell.textContent.includes('.'), false);
  }
  instance.destroy();
});

test('the Logs page and a trace\'s logs keep the end of a long logger (pages.adoc#logs)', async () => {
  const check = (root) => {
    const loggers = root.querySelectorAll('tbody td .cell-ellipsis');
    assert.ok(loggers.length);
    for (const cell of loggers) assert.ok(cell.getAttribute('title').endsWith(cell.textContent.replace(/^…/, '')), cell.textContent);
    assert.ok(loggers.some((cell) => cell.textContent.startsWith('…')), 'the mock has a logger longer than the column');
  };
  const logs = await visit('logs');
  check(logs.root);
  logs.instance.destroy();
  const traces = (await api.traces({ limit: 200 })).traces;
  let id = null;
  for (const t of traces) if (((await api.trace(t.traceId)).logs || []).some((l) => l.logger.length > 24)) { id = t.traceId; break; }
  assert.ok(id, 'the mock has a trace with a long logger');
  const { root, instance } = await visit('trace', { id });
  check(root.querySelectorAll('section').find((s) => s.id === 'trace-logs'));
  instance.destroy();
});

test('the query page lists where the statement is issued as code frames (pages.adoc#query)', async () => {
  let id = null;
  for (const q of (await api.queries({ limit: 100 })).queries) {
    if (((await api.query(q.queryId, {})).code || []).length) { id = q.queryId; break; }
  }
  assert.ok(id, 'the mock names the code of a query');
  const { root, instance } = await visit('query', { id });
  const code = root.querySelectorAll('div').find((d) => d.classList.contains('f-code'));
  assert.ok(code, 'the Code list');
  assert.ok(code.querySelectorAll('div').some((d) => d.classList.contains('src-frame')), 'its frames are code frames');
  instance.destroy();
});

test('the span drawer puts the statement first with a Copy button and folds a captured stack (pages.adoc#span-drawer)', async () => {
  const id = (await api.traces({ q: 'JdbcPreparedStatement', limit: 1 })).traces[0].traceId;
  const span = (await api.trace(id)).spans.find((s) => s.attributes['code.stacktrace']);
  assert.ok(span, 'the mock captures a stack on a slow statement');
  const { root, instance } = await visit('trace', { id });
  root.querySelectorAll('div').find((d) => d.dataset && d.dataset.key === span.spanId).click();
  const body = ui.drawerBody();
  const divs = body.querySelectorAll('div');
  const sections = divs.filter((d) => d.classList.contains('sub-head')).map((d) => d.textContent);
  assert.deepEqual(sections, ['db.statement', 'Attributes', 'code.stacktrace'], 'the statement first, the stack after the attributes');
  assert.ok(divs.some((d) => d.classList.contains('code-block')), 'the statement has a Copy button');
  assert.ok(!body.querySelectorAll('dt').some((dt) => dt.textContent === 'db.statement' || dt.textContent === 'code.stacktrace'),
    'neither is repeated among the attributes');
  const frames = divs.filter((d) => d.classList.contains('src-frame')).map((d) => d.textContent);
  assert.deepEqual(frames, ['net.benelog.bookstore.BookRepository.search(BookRepository.java:58)']);
  assert.ok(body.querySelectorAll('span').some((s) => s.classList.contains('st-fold')), 'the framework frames are folded');
  instance.destroy();
});

test('the waterfall labels a span with its summary and keeps its name in the title (pages.adoc#waterfall)', async () => {
  const trace = await api.trace(ids.trace);
  const { root, instance } = await visit('trace', { id: ids.trace });
  const labels = root.querySelectorAll('span').filter((s) => s.classList.contains('wf-label') && s.getAttribute('title'));
  assert.ok(labels.length > 0);
  for (const label of labels) {
    const named = trace.spans.filter((s) => s.name === label.getAttribute('title'));
    assert.ok(named.length, 'the title is a span name');
    assert.ok(named.some((s) => label.textContent === (s.summary || s.name)), label.textContent);
  }
  instance.destroy();
});

test('the trace page\'s log rows open to their detail, and the panel links to the Logs page (pages.adoc#trace-logs)', async () => {
  const traces = (await api.traces({ limit: 200 })).traces;
  let id = null;
  for (const t of traces) if (((await api.trace(t.traceId)).logs || []).length) { id = t.traceId; break; }
  assert.ok(id, 'the mock has a trace with logs');
  const { root, instance } = await visit('trace', { id });
  const panel = root.querySelectorAll('section').find((s) => s.id === 'trace-logs');
  const link = panel.querySelectorAll('a').find((a) => a.textContent === 'Logs page');
  assert.match(link.href, new RegExp('^#/logs\\?.*traceId=' + id));
  panel.querySelector('tbody tr').dispatch('keydown', { key: 'Enter' });
  assert.equal(panel.querySelectorAll('tr').filter((tr) => tr.classList.contains('log-detail')).length, 1);
  instance.destroy();

  const { rangeHolding } = await import(JS + 'pages/trace.js');
  const now = 10_000_000;
  assert.equal(rangeHolding(now - 60_000, now), '5m');
  assert.equal(rangeHolding(now - 10 * 60_000, now), '15m');
  assert.equal(rangeHolding(now - 7 * 3_600_000, now), 'all');
});

test('the Logs page link leaves a minute of slack, so the window still holds the trace\'s start when the page opens (pages.adoc#trace-logs)', async () => {
  const { rangeHolding } = await import(JS + 'pages/trace.js');
  const now = 10_000_000;
  assert.equal(rangeHolding(now - 5 * 60_000 + 100, now), '15m', 'a 5m window would lose it a tenth of a second later');
  assert.equal(rangeHolding(now - 4 * 60_000, now), '5m');
  assert.equal(rangeHolding(now - 15 * 60_000 + 30_000, now), '1h');
});

test('a list none of whose frames resolve says how to name the source roots (pages.adoc#code-frames)', async () => {
  const frames = await import(JS + 'frames.js');
  const hintOf = (box) => box.querySelectorAll('div').find((d) => d.classList.contains('src-hint'));
  // The mock resolves a frame with a file and a line, and nothing else.
  const lost = frames.codeFrames(document.createElement('div'), ['orders.Proxy.getName(Unknown Source)', 'orders.Gen.run(<generated>)']);
  await until(() => hintOf(lost), 'the hint');
  assert.match(hintOf(lost).textContent, /^No source found for these frames\. Set spidersense\.source\.dirs to your source roots/);
  assert.equal(hintOf(lost).querySelector('a').getAttribute('href'), frames.SOURCE_ROOTS_URL);
  assert.equal(lost.querySelectorAll('span').filter((s) => s.title).length, 2, 'each unresolved frame says so in its title');

  const found = frames.codeFrames(document.createElement('div'), ['orders.Proxy.getName(Unknown Source)', 'orders.OrderService.load(OrderService.java:41)']);
  await until(() => found.querySelectorAll('a').length === 1, 'the resolved frame');
  await settle(20);
  assert.equal(hintOf(found), undefined, 'one frame that resolves is enough');
});

test('a profile row opens the span drawer, and the page closes it when it goes', async () => {
  const trace = await visit('trace', { id: ids.trace });
  trace.root.querySelectorAll('button').find((b) => b.textContent === 'Profile').click();
  assert.ok(trace.root.querySelectorAll('tr.profile-row').length > 0);
  trace.root.querySelector('tr.profile-row').click();
  assert.equal(ui.drawerOpen(), true);
  assert.ok(ui.drawerBody().textContent.includes('span id'), 'the drawer body holds the span');
  trace.instance.destroy();
  assert.equal(ui.drawerOpen(), false);
  assert.equal(ui.drawerBody(), null);
});

test('the Mark dialog marks through the API and closes', async () => {
  let marked = null;
  const dlg = ui.markDialog({ onDone: (mark) => { marked = mark; } });
  dlg.querySelector('button.btn-primary').click();
  await until(() => !dlg.open, 'the dialog to close');
  assert.equal(dlg.open, false);
  assert.ok(marked && marked.name);
});

test('hovering a map edge highlights it and its two nodes (pages.adoc#map-edges)', async () => {
  const { root, instance } = await visit('map');
  const edges = root.querySelectorAll('g.map-edge');
  assert.ok(edges.length > 1, 'the mock draws more than one edge');
  const edge = edges[0];
  const from = edge.getAttribute('data-from'), to = edge.getAttribute('data-to');
  assert.ok(from && to, 'the edge names its ends');
  edge.dispatch('mouseenter');
  for (const n of root.querySelectorAll('g.map-node')) {
    const id = n.getAttribute('data-id');
    assert.equal(n.classList.contains('dim'), id !== from && id !== to, id);
  }
  for (const e of root.querySelectorAll('g.map-edge')) assert.equal(e.classList.contains('dim'), e !== edge);
  edge.dispatch('mouseleave');
  assert.equal(root.querySelectorAll('g.dim').length, 0);
  instance.destroy();
});

test('Space opens a map node as Enter does (ui.adoc#accessibility)', async () => {
  const { root, instance } = await visit('map');
  const ev = root.querySelector('g.map-node').dispatch('keydown', { key: ' ' });
  assert.equal(ui.drawerOpen(), true);
  assert.equal(ev.defaultPrevented, true, 'the panel does not scroll');
  instance.destroy();
});

test('the Metrics catalog is a listbox the arrow keys walk and Space picks from', async () => {
  const { root, instance } = await visit('metrics');
  const box = root.querySelector('.catalog');
  assert.equal(box.getAttribute('role'), 'listbox');
  assert.ok(box.getAttribute('aria-label'));
  const items = () => root.querySelectorAll('.catalog-item');
  assert.ok(items().length > 2);
  assert.deepEqual(items().map((i) => i.getAttribute('tabindex')), items().map((i) => (i.getAttribute('aria-selected') === 'true' ? '0' : '-1')),
    'one tab stop, on the selected option');
  items()[0].dispatch('keydown', { key: 'ArrowDown' });
  assert.equal(document.activeElement, items()[1]);
  items()[1].dispatch('keydown', { key: 'ArrowUp' });
  assert.equal(document.activeElement, items()[0]);
  const ev = items()[1].dispatch('keydown', { key: ' ' });
  assert.equal(ev.defaultPrevented, true);
  assert.equal(items()[1].getAttribute('aria-selected'), 'true');
  instance.destroy();
});

/** The URLs fetched while `fn` runs. */
async function asked(fn) {
  const real = globalThis.fetch;
  const urls = [];
  globalThis.fetch = (url, init) => { urls.push(String(url)); return real(url, init); };
  try { await fn(); } finally { globalThis.fetch = real; }
  return urls;
}

/** The scatter's uPlot, through the overlay the fake one leaves in the chart. */
const scatterPlot = (root) => root.querySelector('div.chart').children[0].plot;

test('the scatter widens a rectangle to whole milliseconds rather than rounding it (pages.adoc#scatter)', async () => {
  const { root, instance } = await visit('scatter');
  const plot = scatterPlot(root);
  // A pixel is a millisecond from 1000 s on the x-axis, and the y-axis grows upwards from 200 px.
  plot.posToVal = (v, axis) => (axis === 'y' ? 200 - v : 1000 + v / 1000);
  const urls = await asked(async () => {
    plot.setSelect({ left: 0.6, width: 999.8, top: 47.6, height: 52.8 });   // 1000000.6–1001000.4 ms, 99.6–152.4 ms
    await settle(60);
  });
  const traces = urls.filter((u) => u.startsWith('/api/traces'));
  assert.equal(traces.length, 1);
  const q = new URL(traces[0], 'http://localhost').searchParams;
  assert.equal(q.get('minMs'), '99');
  assert.equal(q.get('maxMs'), '153');
  assert.equal(q.get('from'), '1000000');
  assert.equal(q.get('to'), '1001001');
  instance.destroy();
});

test('a scatter toggle changes the view in place, without reloading the window (pages.adoc#scatter)', async () => {
  const { root, instance } = await visit('scatter');
  const button = (label) => root.querySelectorAll('button').find((b) => b.textContent === label);
  for (const label of ['Failed', 'Log scale', 'Heatmap']) {
    const urls = await asked(async () => {
      button(label).click();
      instance.refresh();          // what app.js does when the page's own query changes the hash
      await settle(80);
    });
    assert.deepEqual(urls.filter((u) => u.startsWith('/api/scatter')), [], label + ' reloads the points');
    assert.ok(urls.filter((u) => u.startsWith('/api/traces')).length <= 1, label + ' asks the traces twice');
  }
  instance.destroy();
});

test('a change of service reloads the scatter', async () => {
  const { instance } = await visit('scatter');
  const urls = await asked(async () => {
    api.state.service = ids.service;
    instance.refresh();
    await settle(80);
  });
  api.state.service = '';
  assert.equal(urls.filter((u) => u.startsWith('/api/scatter')).length, 1);
  instance.destroy();
});

test('the scatter redraws the selection on every rebuild of its chart, until it is cleared', async () => {
  const { root, instance } = await visit('scatter');
  const proto = Object.getPrototypeOf(scatterPlot(root));
  const valToPos = proto.valToPos;
  // The inverse of the posToVal below: a pixel is a millisecond from 1000 s, and y grows upwards from 200 px.
  proto.valToPos = (v, axis) => (axis === 'y' ? 200 - v : (v - 1000) * 1000);
  try {
    const plot = scatterPlot(root);
    plot.posToVal = (v, axis) => (axis === 'y' ? 200 - v : 1000 + v / 1000);
    plot.setSelect({ left: 0.6, width: 399.8, top: 47.6, height: 52.8 });
    await settle(60);
    for (const label of ['Failed', 'Log scale', 'Heatmap']) {
      root.querySelectorAll('button').find((b) => b.textContent === label).click();
      const rebuilt = scatterPlot(root);
      assert.notEqual(rebuilt, plot, label + ' rebuilt the chart');
      const near = Object.fromEntries(Object.entries(rebuilt.select).map(([k, v]) => [k, Math.round(v * 10) / 10]));
      assert.deepEqual(near, { left: 0, top: 47.6, width: 401, height: 52.8 }, 'the rectangle after ' + label);
    }
    instance.onEscape();
    root.querySelectorAll('button').find((b) => b.textContent === 'Dots').click();
    assert.equal(scatterPlot(root).select.width, 0, 'a cleared selection is not redrawn');
  } finally {
    proto.valToPos = valToPos;
    instance.destroy();
  }
});

/** Runs `fn` while the mock's answer to `path` goes through `change` first. */
async function withAnswer(path, change, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const res = await real(url, init);
    if (String(url).split('?')[0] !== path) return res;
    return new Response(JSON.stringify(change(await res.json())), { status: res.status, headers: { 'content-type': 'application/json' } });
  };
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('the Overview shows a worker\'s findings, services and tingles though it has no request (pages.adoc#overview)', async () => {
  await withAnswer('/api/overview', (body) => ({
    ...body,
    totals: { requests: 0, errors: 0, errorRate: 0, rps: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null, apdex: null, histogram: [0, 0, 0, 0, 0] },
    series: { t: [], requests: [], errors: [], p95Ms: [], histogram: [[], [], [], []] },
    tingles: [{ kind: 'slow-query', service: body.services[0].name, title: 'select', detail: '', at: Date.now(), traceId: 'abc' }],
  }), async () => {
    const { root, instance } = await visit('overview');
    assert.equal(root.querySelectorAll('.empty-state').length, 0, 'no empty state while there is something to show');
    assert.ok(root.querySelectorAll('.service-card').length > 0, 'the service cards');
    assert.equal(root.querySelectorAll('.tingle').length, 1, 'the tingle');
    assert.equal(root.querySelector('.summary-body').textContent, 'No request in this window.', 'the Response summary says so');
    assert.equal(root.querySelector('.hist-empty'), null, 'in place of a lone dash');
    const tiles = Object.fromEntries(root.querySelectorAll('.stat').map((t) => [t.querySelector('.stat-caption').textContent, t.querySelector('.stat-number').textContent]));
    assert.equal(tiles['error rate'], '-', 'no error rate without a request');
    assert.equal(tiles['requests per second'], '-', 'no rate without a request');
    instance.destroy();
  });
});

test('a tingle without a trace is not a link', async () => {
  await withAnswer('/api/overview', (body) => ({
    ...body,
    tingles: [
      { kind: 'slow-query', service: body.services[0].name, title: 'with', detail: '', at: Date.now(), traceId: 'abc' },
      { kind: 'slow-query', service: body.services[0].name, title: 'without', detail: '', at: Date.now() - 1, traceId: null },
    ],
  }), async () => {
    const { root, instance } = await visit('overview');
    const [withTrace, without] = root.querySelectorAll('.tingle');
    assert.equal(withTrace.getAttribute('role'), 'link');
    assert.equal(withTrace.getAttribute('tabindex'), '0');
    assert.equal(without.getAttribute('role'), null);
    assert.equal(without.getAttribute('tabindex'), null);
    instance.destroy();
  });
});

test('the Overview feed takes only the tingles of the service the top bar names (pages.adoc#overview)', async () => {
  const services = (await api.services()).services.map((s) => s.name);
  const [chosen, other] = services;
  api.state.live = true;
  const { root, instance } = await visit('overview', {}, chosen);
  const before = root.querySelectorAll('.tingle').length;
  instance.onTingle({ kind: 'error', service: other, title: 'elsewhere', detail: '', at: Date.now(), traceId: null });
  assert.equal(root.querySelectorAll('.tingle').length, before, 'another service\'s tingle stays out');
  instance.onTingle({ kind: 'error', service: chosen, title: 'here', detail: '', at: Date.now(), traceId: null });
  assert.equal(root.querySelectorAll('.tingle').length, Math.min(before + 1, 50), 'the chosen service\'s tingle comes in');
  assert.equal(root.querySelector('.tingle').textContent.includes('here'), true, 'on top');
  instance.destroy();
  api.state.service = '';
  api.state.live = false;
});

test('with Live off the Overview feed stays as the page loaded it (pages.adoc#overview)', async () => {
  const { root, instance } = await visit('overview');
  const before = root.querySelectorAll('.tingle').map((t) => t.textContent);
  instance.onTingle({ kind: 'error', service: (await api.services()).services[0].name, title: 'arrived after the window', detail: '', at: Date.now(), traceId: null });
  assert.deepEqual(root.querySelectorAll('.tingle').map((t) => t.textContent), before);
  instance.destroy();
});

test('two error tingles of one trace and one millisecond are two entries, in order, until newer ones push them out (pages.adoc#overview)', async () => {
  const at = Date.now() - 1000;
  const trace = '7'.repeat(32);
  await withAnswer('/api/overview', (body) => ({
    ...body,
    tingles: [
      { kind: 'error', service: 'shop', title: 'Stock.take', detail: '', at, traceId: trace, spanId: 'a'.repeat(16) },
      { kind: 'error', service: 'shop', title: 'POST /orders', detail: '', at, traceId: trace, spanId: 'b'.repeat(16) },
      { kind: 'slow-request', service: 'shop', title: 'older', detail: '', at: at - 5000, traceId: '8'.repeat(32), spanId: 'c'.repeat(16) },
    ],
  }), async () => {
    api.state.live = true;
    const { root, instance } = await visit('overview');
    try {
      const titles = () => root.querySelectorAll('.tingle').map((t) => t.querySelector('.t-title').textContent.replace(/^shop/, ''));
      assert.deepEqual(titles(), ['Stock.take', 'POST /orders', 'older']);
      const tingle = (i) => ({ kind: 'slow-query', service: 'shop', title: 'q' + i, detail: '', at: Date.now(), traceId: String(i).padStart(32, '9'), spanId: 'd'.repeat(16) });
      instance.onTingle(tingle(0));
      assert.deepEqual(titles(), ['q0', 'Stock.take', 'POST /orders', 'older']);
      for (let i = 1; i < 50; i++) instance.onTingle(tingle(i));
      assert.equal(titles().length, 50);
      assert.deepEqual(titles().filter((t) => !t.startsWith('q')), [], 'the pair has left with the older one');
    } finally {
      api.state.live = false;
      instance.destroy();
    }
  });
});

/** A tingle of the feed tests: one repeat of `title`, or what `over` makes of it. */
const repeat = (title, at, over = {}) => ({ kind: 'slow-query', service: 'shop', title, detail: title + ' at ' + at, at, traceId: String(at).padStart(32, '0'), spanId: 'a'.repeat(16), ...over });

/** The feed's rows as `title × n`, top to bottom. */
const feed = (root) => root.querySelectorAll('.tingle').map((t) => {
  const repeats = t.querySelector('.t-count');
  return t.querySelector('.t-title').children.at(-1).textContent + (repeats.hidden ? '' : ' ' + repeats.textContent);
});

test('the Overview feed folds repeats of one service, kind and title into one row with the newest time (pages.adoc#overview)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({
    ...body,
    tingles: [
      repeat('SELECT books', now - 1000),
      repeat('GET /rare', now - 2000, { kind: 'error' }),
      repeat('SELECT books', now - 3000),
      repeat('SELECT books', now - 4000, { service: 'other' }),
      repeat('SELECT books', now - 5000, { kind: 'error' }),
      repeat('SELECT books', now - 6000, { count: 40 }),
    ],
  }), async () => {
    const { root, instance } = await visit('overview');
    assert.deepEqual(feed(root), ['SELECT books × 42', 'GET /rare', 'SELECT books', 'SELECT books']);
    const [row] = root.querySelectorAll('.tingle');
    assert.equal(row.querySelector('.t-detail').textContent, 'SELECT books at ' + (now - 1000), 'the newest occurrence speaks for the row');
    assert.equal(row.querySelector('.t-count').title, '42 occurrences in this window');
    assert.equal(row.querySelector('.t-when').textContent, '1 s ago');
    const went = [];
    const hash = Object.getOwnPropertyDescriptor(location, 'hash');
    Object.defineProperty(location, 'hash', { configurable: true, get: hash.get, set: (v) => went.push(v) });
    row.click();
    Object.defineProperty(location, 'hash', hash);
    assert.deepEqual(went, ['#/traces/' + String(now - 1000).padStart(32, '0')], 'and the row opens its trace');
    instance.destroy();
  });
});

test('with Live on a tingle folds into its row, which moves to the top without sliding, and a new row slides in (pages.adoc#overview)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({
    ...body, tingles: [repeat('newer', now - 1000), repeat('older', now - 2000, { count: 3 })],
  }), async () => {
    api.state.live = true;
    const { root, instance } = await visit('overview');
    try {
      const rowOf = (text) => root.querySelectorAll('.tingle').find((t) => t.textContent.includes(text));
      const older = rowOf('older');
      instance.onTingle(repeat('older', now));
      assert.deepEqual(feed(root), ['older × 4', 'newer']);
      assert.equal(rowOf('older'), older, 'the same row');
      assert.equal(older.classList.contains('fresh'), false);
      assert.equal(older.querySelector('.t-when').textContent, 'now');
      assert.equal(older.querySelector('.t-detail').textContent, 'older at ' + now);

      instance.onTingle(repeat('another', now + 1));
      assert.deepEqual(feed(root), ['another', 'older × 4', 'newer']);
      assert.equal(rowOf('another').classList.contains('fresh'), true, 'a new row slides in');

      instance.onTingle(repeat('another', now + 2));
      assert.deepEqual(feed(root), ['another × 2', 'older × 4', 'newer']);
      assert.equal(rowOf('another').classList.contains('fresh'), false, 'a repeat does not slide it in again');
    } finally {
      api.state.live = false;
      instance.destroy();
    }
  });
});

test('a row keeps the focus when a repeat moves it to the top (ui.adoc#live-refresh)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({
    ...body, tingles: [repeat('newer', now - 1000), repeat('older', now - 2000)],
  }), async () => {
    api.state.live = true;
    const { root, instance } = await visit('overview');
    try {
      const older = root.querySelectorAll('.tingle')[1];
      older.focus();
      const list = older.parentNode;
      const insertBefore = list.insertBefore;
      list.insertBefore = function (node, next) {
        if (node === older) document.activeElement = document.body;   // a browser takes the focus off what it moves
        return insertBefore.call(this, node, next);
      };
      instance.onTingle(repeat('older', now));
      assert.equal(document.activeElement, older);
    } finally {
      api.state.live = false;
      instance.destroy();
    }
  });
});

test('a row whose newest occurrence has a trace is a link, and one whose newest has none is plain text (pages.adoc#overview)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({
    ...body, tingles: [repeat('imported', now - 1000, { traceId: null, spanId: null })],
  }), async () => {
    api.state.live = true;
    const { root, instance } = await visit('overview');
    try {
      const row = root.querySelector('.tingle');
      assert.equal(row.getAttribute('role'), null);
      row.click();
      instance.onTingle(repeat('imported', now));
      assert.equal(row.getAttribute('role'), 'link');
      assert.equal(row.getAttribute('tabindex'), '0');
      instance.onTingle(repeat('imported', now + 1, { traceId: null, spanId: null }));
      assert.equal(row.getAttribute('role'), null);
      assert.equal(row.getAttribute('tabindex'), null);
    } finally {
      api.state.live = false;
      instance.destroy();
    }
  });
});

test('the feed filters by kind: the counts stay, the choice lives in the hash, and a kind only the URL names can be released (pages.adoc#overview)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({
    ...body,
    tingles: [repeat('a', now - 1000), repeat('b', now - 2000, { kind: 'error' }), repeat('c', now - 3000, { kind: 'error', count: 9 })],
  }), async () => {
    const page = await import(JS + 'pages/overview.js');
    const root = document.createElement('main');
    document.body.replaceChildren(root);
    api.state.service = '';
    const instance = page.render(root, pageContext({}));
    await until(() => root.querySelector('.tingle'), 'the feed');
    const chips = () => root.querySelectorAll('.tingle-panel .f-chip');
    const named = (text) => chips().find((c) => c.textContent.startsWith(text));
    assert.deepEqual(chips().map((c) => c.textContent), ['Slow request0', 'Slow query1', 'Error2']);
    assert.deepEqual(chips().map((c) => c.getAttribute('aria-pressed')), ['false', 'false', 'false']);
    named('Error').click();
    assert.deepEqual(feed(root), ['b', 'c × 9']);
    assert.equal(named('Error').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(chips().map((c) => c.textContent), ['Slow request0', 'Slow query1', 'Error2'], 'a press does not change the counts');
    assert.equal(router.currentRoute().query.kind, 'error');
    named('Slow query').click();
    assert.deepEqual(feed(root), ['a', 'b', 'c × 9'], 'several can be pressed');
    assert.equal(router.currentRoute().query.kind, 'error,slow-query');
    named('Slow query').click();
    named('Error').click();
    named('Slow request').click();
    assert.deepEqual(feed(root), []);
    assert.equal(root.querySelector('.tingles').textContent, 'No tingle of this kind in this window.');
    named('Slow request').click();
    assert.equal(router.currentRoute().query.kind, undefined, 'and all of them released leaves the hash as it was');
    instance.destroy();

    const other = document.createElement('main');
    document.body.replaceChildren(other);
    const reopened = page.render(other, { ...pageContext({}), query: () => ({ kind: 'from-a-newer-server' }) });
    await until(() => other.querySelector('.tingles div'), 'the feed');
    const newer = other.querySelectorAll('.tingle-panel .f-chip').find((c) => c.textContent === 'from-a-newer-server0');
    assert.equal(newer.getAttribute('aria-pressed'), 'true');
    reopened.destroy();
  });
});

test('a tingle of a kind no chip presses joins its row out of sight (pages.adoc#overview)', async () => {
  const now = Date.now();
  await withAnswer('/api/overview', (body) => ({ ...body, tingles: [repeat('a', now - 1000)] }), async () => {
    api.state.live = true;
    const page = await import(JS + 'pages/overview.js');
    const root = document.createElement('main');
    document.body.replaceChildren(root);
    api.state.service = '';
    const instance = page.render(root, { ...pageContext({}), query: () => ({ kind: 'error' }) });
    try {
      await until(() => root.querySelector('.tingles div'), 'the feed');
      instance.onTingle(repeat('a', now));
      assert.deepEqual(feed(root), []);
      instance.onTingle(repeat('b', now, { kind: 'error' }));
      assert.deepEqual(feed(root), ['b']);
    } finally {
      api.state.live = false;
      instance.destroy();
    }
  });
});

test('the Overview opened by the tingles entry shows the feed when it has painted, once (ui.adoc#tingle-badge)', async () => {
  const page = await import(JS + 'pages/overview.js');
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  let shown = 0;
  api.state.service = '';
  document.activeElement = null;
  const instance = page.render(root, { ...pageContext({}), initialQuery: { focus: 'tingles' }, tinglesShown: () => { shown++; } });
  assert.equal(shown, 0, 'not before the page has painted');
  await until(() => shown, 'the feed to be shown');
  assert.equal(document.activeElement, root.querySelector('.tingles'));
  document.activeElement = null;
  instance.refresh();
  await settle(80);
  assert.equal(document.activeElement, null, 'a refresh takes no focus');
  assert.equal(shown, 1);
  instance.destroy();
});

/** Three services of a window that starts at `from`: a web one, a worker and one long gone, in name order. */
const cardsOf = (body, from) => [
  { ...body.services[0], name: 'a-gone', requests: 0, lastSeen: from - 1 },
  { ...body.services[0], name: 'b-web', requests: 3, lastSeen: from + 5000 },
  { ...body.services[0], name: 'c-worker', requests: 0, lastSeen: from + 5000 },
  { ...body.services[0], name: 'd-web', requests: 1, lastSeen: from + 5000 },
];

test('the Overview lists the services with a request first and folds the quiet ones under n quiet, which stays open across a refresh (pages.adoc#overview)', async () => {
  await withAnswer('/api/overview', (body) => ({ ...body, services: cardsOf(body, body.window.from) }), async () => {
    const { root, instance } = await visit('overview');
    const names = () => root.querySelectorAll('.service-cards').map((list) => (list.hidden ? [] : list.querySelectorAll('.sc-name').map((n) => n.textContent)));
    const toggle = root.querySelector('.quiet-toggle');
    assert.deepEqual(names(), [['b-web', 'd-web', 'c-worker'], []], 'a worker seen in the window is no quiet service');
    assert.equal(toggle.textContent, '1 quiet');
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    toggle.click();
    assert.deepEqual(names(), [['b-web', 'd-web', 'c-worker'], ['a-gone']]);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    instance.refresh();
    await settle(80);
    assert.deepEqual(names(), [['b-web', 'd-web', 'c-worker'], ['a-gone']]);
    toggle.click();
    assert.deepEqual(names(), [['b-web', 'd-web', 'c-worker'], []]);
    instance.destroy();
  });
});

test('with nobody sending the Overview lists every card and folds nothing (pages.adoc#overview)', async () => {
  await withAnswer('/api/overview', (body) => ({
    ...body, services: body.services.map((s) => ({ ...s, requests: 0, lastSeen: body.window.from - 1 })),
  }), async () => {
    const { root, instance } = await visit('overview');
    assert.ok(root.querySelectorAll('.service-card').length > 0);
    assert.equal(root.querySelector('.quiet-toggle').hidden, true);
    instance.destroy();
  });
});

test('the Services page keeps its columns and sorts a quiet service last, whatever the sort (pages.adoc#services)', async () => {
  await withAnswer('/api/services', (body) => ({ ...body, services: cardsOf(body, api.windowFor().from) }), async () => {
    const { root, instance } = await visit('services');
    const names = () => root.querySelectorAll('tbody tr').map((r) => r.querySelector('b').textContent);
    assert.deepEqual(names(), ['b-web', 'd-web', 'c-worker', 'a-gone']);
    assert.equal(root.querySelectorAll('th').length, 11, 'every column stays');
    const sortByName = () => root.querySelectorAll('th button').find((b) => b.textContent.startsWith('Service')).click();
    sortByName();
    assert.deepEqual(names(), ['d-web', 'c-worker', 'b-web', 'a-gone'], 'a sort by name leaves it last');
    sortByName();
    assert.deepEqual(names(), ['b-web', 'c-worker', 'd-web', 'a-gone'], 'either way');
    instance.destroy();
  });
});

for (const [page, label, params] of [['services', 'p95', () => ({})], ['service', 'Calls', () => ({ name: ids.service })]]) {
  test('a sort on the ' + page + ' page keeps the table, the focus on its header and the sideways scroll (ui.adoc#accessibility)', async () => {
    const { root, instance } = await visit(page, params());
    const button = root.querySelectorAll('th button').find((b) => b.textContent.startsWith(label));
    const scroller = button.closest('.table-scroll');
    const firstRow = () => scroller.querySelector('tbody tr').dataset.key;
    let routed = 0;
    router.start(() => { routed++; });
    routed = 0;
    try {
      button.focus();
      scroller.scrollLeft = 90;
      button.click();
      assert.ok(root.contains(scroller), 'the table is still the one on the page');
      assert.ok(root.contains(button), 'and so is the button that was pressed');
      assert.equal(document.activeElement, button);
      assert.equal(scroller.scrollLeft, 90);
      assert.equal(button.parentNode.getAttribute('aria-sort'), 'descending');
      assert.match(button.textContent, /▼$/);
      assert.equal(root.querySelectorAll('th[aria-sort="descending"]').length, 1, 'and the old header no longer says so');
      assert.match(location.hash, /dir=desc/);
      const descending = firstRow();
      button.click();
      assert.equal(button.parentNode.getAttribute('aria-sort'), 'ascending');
      assert.match(location.hash, /dir=asc/);
      assert.notEqual(firstRow(), descending, 'the rows did turn');
      assert.equal(routed, 0, 'the rows are here: nothing is asked, so no failed answer takes the table away');
    } finally {
      router.start(null);
      instance.destroy();
    }
  });
}

test('a sort the hash names on a page load shows and takes no focus (ui.adoc#accessibility)', async () => {
  document.activeElement = document.body;
  router.replace('/', { sort: 'rps', dir: 'asc' });
  const { root, instance } = await visit('services');
  assert.equal(root.querySelector('th[aria-sort="ascending"]').textContent, 'rps▲');
  assert.equal(document.activeElement, document.body);
  instance.destroy();
  router.replace('/', {});
});

test('the Queries sort, which asks the server, keeps the table and the focus until the answer, and works again after one that failed (ui.adoc#accessibility)', async () => {
  const { root, instance } = await visit('queries');
  const select = root.querySelector('select');
  const scroller = root.querySelector('.table-scroll');
  const choose = (sort) => { select.value = sort; select.dispatch('change'); };
  const real = globalThis.fetch;
  let release, failing = false;
  const asked = [];
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith('/api/queries?')) return real(url, init);
    asked.push(new URLSearchParams(String(url).split('?')[1]).get('sort'));
    await new Promise((resolve) => { release = resolve; });
    return failing ? new Response('{"error":"no"}', { status: 500 }) : real(url, init);
  };
  try {
    select.focus();
    scroller.scrollLeft = 90;
    choose('calls');
    await settle();
    assert.ok(root.contains(scroller), 'the table stays while the answer is out');
    assert.equal(document.activeElement, select);
    release();
    await settle(40);
    assert.equal(asked.at(-1), 'calls');
    assert.ok(root.contains(scroller), 'the answer goes into the same table');
    assert.equal(scroller.scrollLeft, 90);
    assert.equal(document.activeElement, select);
    failing = true;
    choose('max');
    await settle();
    release();
    await until(() => root.querySelector('.error-box'), 'the error box');
    assert.equal(document.activeElement, select, 'a failed answer leaves the focus on what asked');
    failing = false;
    choose('p95');
    await settle();
    release();
    await until(() => !root.querySelector('.error-box') && root.querySelector('tbody tr'), 'the rows again');
    assert.equal(asked.at(-1), 'p95', 'the sort still works');
    assert.equal(document.activeElement, select);
  } finally {
    globalThis.fetch = real;
    instance.destroy();
  }
});

test('the Overview shows the empty state only before anything has arrived', async () => {
  await withAnswer('/api/findings', () => ({ findings: [] }), () => withAnswer('/api/overview', (body) => ({
    ...body, totals: { requests: 0, histogram: [0, 0, 0, 0, 0] }, services: [], tingles: [],
  }), async () => {
    const { root, instance } = await visit('overview');
    assert.equal(root.querySelectorAll('.empty-state').length, 1);
    assert.match(root.querySelector('.empty-sentence').textContent, /^Nothing has arrived yet\./);
    instance.destroy();
  }));
});

test('the Overview asks for the service the top bar names (api.adoc#overview)', async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = (url, init) => { asked.push(String(url)); return real(url, init); };
  try {
    const { instance } = await visit('overview', {}, ids.service);
    const overview = asked.find((u) => u.startsWith('/api/overview?'));
    assert.equal(new URLSearchParams(overview.split('?')[1]).get('service'), ids.service);
    instance.destroy();
  } finally {
    globalThis.fetch = real;
    api.state.service = '';
  }
});

/** Runs `body` with /api/findings, or the read `path` names, held until the `release` it is handed is called, once per `hold`. */
async function withFindingsHeld(body, path = '/api/findings') {
  const real = globalThis.fetch;
  let open = Promise.resolve();
  let release = () => {};
  const hold = () => { open = new Promise((r) => { release = r; }); };
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith(path + '?')) await open;
    return real(url, init);
  };
  try {
    hold();
    await body({ release: () => release(), hold });
  } finally {
    release();
    globalThis.fetch = real;
  }
}

/** The Overview rendered with its first paint done and its findings left to the caller. */
async function overviewPainted() {
  api.state.service = '';
  const page = await import(JS + 'pages/overview.js');
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, pageContext({}));
  await until(() => root.querySelectorAll('.stat').length === 7, 'the stat tiles');
  return { root, instance };
}

test('the Overview paints before its findings answer, and they fill their panel when they come (pages.adoc#overview)', async () => {
  await withFindingsHeld(async ({ release }) => {
    const { root, instance } = await overviewPainted();
    const titles = root.querySelectorAll('.panel').map((p) => p.querySelector('.panel-title').textContent);
    assert.deepEqual(titles.slice(0, 2), ['Findings', 'Throughput and latency'], 'the panel keeps its place above the chart');
    assert.equal(root.querySelectorAll('.findings .finding-skeleton').length, 5, 'five rows hold the panel\'s place');
    release();
    await until(() => !root.querySelector('.finding-skeleton'), 'the findings');
    assert.ok(root.querySelectorAll('.findings .finding').length > 0);
    instance.destroy();
  });
});

test('a refresh leaves the findings in place until the new answer, with no skeleton (pages.adoc#overview)', async () => {
  await withFindingsHeld(async ({ release, hold }) => {
    const { root, instance } = await overviewPainted();
    release();
    await until(() => root.querySelector('.finding'), 'the findings');
    const rows = root.querySelectorAll('.finding').length;
    hold();
    instance.refresh();
    await settle();
    assert.equal(root.querySelectorAll('.finding').length, rows);
    assert.equal(root.querySelector('.finding-skeleton'), null);
    instance.destroy();
  });
});

test('with Live on the findings panel keeps its height across a refresh, and leaving Live or a new window lets it go (pages.adoc#overview)', async () => {
  const held = (root) => root.querySelector('.findings').closest('.panel').style.minHeight;
  await withAnswer('/api/findings', () => ({ findings: [] }), async () => {
    const { root, instance } = await visit('overview');
    try {
      instance.refresh();
      assert.equal(held(root), '', 'with Live off the panel takes each answer\'s height');
      api.state.live = true;
      instance.refresh();
      assert.equal(held(root), '300px', 'the height it had, which browser-env gives every node');
      api.state.live = false;
      instance.refresh();
      assert.equal(held(root), '', 'pressing Live off refreshes the page, and the panel takes the answer\'s height');
      api.state.live = true;
      instance.refresh();
      assert.equal(held(root), '300px');
      api.state.range = '1h';
      instance.refresh();
      assert.equal(held(root), '', 'another window is another answer');
    } finally {
      api.state.live = false;
      api.state.range = '15m';
      instance.destroy();
    }
  });
});

test('a Live answer that grows the findings panel leaves what a reader past it is reading in place (pages.adoc#overview)', async () => {
  const scrolled = [];
  globalThis.scrollBy = (x, y) => scrolled.push([x, y]);
  const style = globalThis.getComputedStyle;
  globalThis.getComputedStyle = () => ({ ...style(), getPropertyValue: (name) => (name === '--top' ? '52px' : '') });
  const { root, instance } = await visit('overview');
  const findings = root.querySelector('.findings').closest('.panel');
  const under = root.querySelector('.grid-2-1');
  /** A refresh that finds the panel's bottom edge at `bottom`, and moves what follows it by `moved`. */
  const tick = async ({ bottom, moved = 100 }) => {
    const tops = [-40, -40 + moved];
    findings.getBoundingClientRect = () => ({ height: 300, bottom });
    under.getBoundingClientRect = () => ({ top: tops.length > 1 ? tops.shift() : tops[0] });
    scrolled.length = 0;
    instance.refresh();
    await settle(60);
    return scrolled.slice();
  };
  try {
    assert.deepEqual(await tick({ bottom: -100 }), [], 'with Live off nothing refreshes by itself');
    api.state.live = true;
    assert.deepEqual(await tick({ bottom: -100 }), [[0, 100]], 'the same amount, for a browser that left it to the page');
    assert.deepEqual(await tick({ bottom: 30 }), [[0, 100]], 'a panel under the top bar is out of sight too');
    assert.deepEqual(await tick({ bottom: -100, moved: 0 }), [], 'the browser\'s scroll anchoring has done it, and it is not done twice');
    assert.deepEqual(await tick({ bottom: -100, moved: 0.3 }), [], 'to the pixel it scrolls by');
    assert.deepEqual(await tick({ bottom: 53 }), [], 'a reader who still sees the panel is not moved');
    api.state.range = '1h';
    assert.deepEqual(await tick({ bottom: -100 }), [], 'another window is not a Live refresh');
  } finally {
    api.state.live = false;
    api.state.range = '15m';
    instance.destroy();
    delete globalThis.scrollBy;
    globalThis.getComputedStyle = style;
  }
});

test('a Live answer with fewer rows leaves a reader at the page\'s end where they are, with the panel in view (pages.adoc#overview)', async () => {
  const px = (node) => parseFloat(node.style.minHeight) || 0;
  const scrollBy = globalThis.scrollBy;
  globalThis.scrollBy = () => {};
  const { root, instance } = await visit('overview');
  const answer = root.querySelector('.findings');
  const place = answer.closest('.panel');
  const head = 40;
  const rowsHeight = () => answer.querySelectorAll('.finding').length * 60;
  // What a browser does: reading a rect lays the page out, as tall as the panel is then, and a
  // scroll past the new end is clamped to it and stays there, whatever is put back after the read.
  const others = 1250;
  const innerHeight = 1500;
  let scrollY = Infinity;
  const layOut = () => {
    const panelHeight = Math.max(px(place), head + Math.max(px(answer), rowsHeight()));
    scrollY = Math.min(scrollY, Math.max(0, others + panelHeight - innerHeight));
    return panelHeight;
  };
  answer.getBoundingClientRect = () => ({ height: layOut() - head, bottom: 500 });
  place.getBoundingClientRect = () => ({ height: layOut(), bottom: 500 });
  try {
    api.state.live = true;
    layOut();
    const end = scrollY;
    assert.ok(end > 0, 'the reader starts at the page\'s end');
    await withAnswer('/api/findings', (body) => ({ ...body, findings: body.findings.slice(0, 1) }), async () => {
      instance.refresh();
      await until(() => rowsHeight() === 60, 'the one row');
    });
    assert.equal(scrollY, end);
  } finally {
    api.state.live = false;
    instance.destroy();
    globalThis.scrollBy = scrollBy;
  }
});

test('the findings panel reserves the height of its last answer at this width, and five rows without one (pages.adoc#overview)', async () => {
  const stored = new Map();
  const storage = globalThis.localStorage;
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  globalThis.innerWidth = 1440;
  try {
    const first = await visit('overview');
    first.instance.destroy();
    assert.deepEqual([...stored.values()].map((v) => JSON.parse(v)), [{ width: 1440, height: 300 }]);
    await withFindingsHeld(async ({ release }) => {
      const { root, instance } = await overviewPainted();
      const body = root.querySelector('.findings');
      assert.equal(body.style.height, '300px', 'the skeleton is clipped to the last answer\'s height');
      release();
      await until(() => !root.querySelector('.finding-skeleton'), 'the findings');
      assert.equal(body.style.height, '', 'and the answer takes its own');
      instance.destroy();
    });
    globalThis.innerWidth = 360;
    await withFindingsHeld(async () => {
      const { root, instance } = await overviewPainted();
      assert.equal(root.querySelector('.findings').style.height, undefined, 'a height of another width says nothing');
      instance.destroy();
    });
  } finally {
    globalThis.localStorage = storage;
    delete globalThis.innerWidth;
  }
});

test('findings that answer before the overview have their height noted once the panel is in the page, and an error box never (pages.adoc#overview)', async () => {
  const stored = new Map();
  const storage = globalThis.localStorage;
  const rect = Element.prototype.getBoundingClientRect;
  const real = globalThis.fetch;
  let failFindings = false;
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => stored.set(k, v) };
  globalThis.innerWidth = 1440;
  // A browser measures nothing out of the page, and an error box is shorter than the answer.
  Element.prototype.getBoundingClientRect = function () {
    const height = !this.isConnected ? 0 : this.querySelector('.error-box') ? 80 : 300;
    return { left: 0, top: 0, width: 600, height };
  };
  globalThis.fetch = async (url, init) => {
    if (failFindings && String(url).startsWith('/api/findings?')) return new Response('{"error":"no"}', { status: 500 });
    return real(url, init);
  };
  try {
    await withFindingsHeld(async ({ release, hold }) => {
      api.state.service = '';
      const page = await import(JS + 'pages/overview.js');
      const root = document.createElement('main');
      document.body.replaceChildren(root);
      const instance = page.render(root, pageContext({}));
      try {
        await settle(60);
        assert.equal(root.querySelector('.findings'), null, 'the overview is held, so the panel is not in the page');
        assert.equal(stored.size, 0, 'nothing to measure yet');
        release();
        await until(() => root.querySelector('.findings .finding'), 'the findings, then the overview');
        assert.deepEqual([...stored.values()].map((v) => JSON.parse(v)), [{ width: 1440, height: 300 }]);
        stored.clear();
        hold();
        failFindings = true;
        instance.refresh();
        await until(() => root.querySelector('.findings .error-box'), 'the error box, before the overview');
        release();
        await settle(60);
        assert.equal(stored.size, 0, 'the paint after an error box remembers nothing');
      } finally {
        instance.destroy();
      }
    }, '/api/overview');
  } finally {
    Element.prototype.getBoundingClientRect = rect;
    globalThis.fetch = real;
    globalThis.localStorage = storage;
    delete globalThis.innerWidth;
  }
});

test('a findings failure takes the reserved height off, so the error box is not clipped (pages.adoc#overview)', async () => {
  const stored = new Map([['spidersense.overview.findingsHeight', JSON.stringify({ width: 1440, height: 20 })]]);
  const storage = globalThis.localStorage;
  const real = globalThis.fetch;
  globalThis.localStorage = { getItem: (k) => stored.get(k) ?? null, setItem: () => {} };
  globalThis.innerWidth = 1440;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('/api/findings?')) return new Response('{"error":"no"}', { status: 500 });
    return real(url, init);
  };
  try {
    const { root, instance } = await overviewPainted();
    await until(() => root.querySelector('.findings .error-box'), 'the error box');
    assert.equal(root.querySelector('.findings').style.height, '');
    instance.destroy();
  } finally {
    globalThis.fetch = real;
    globalThis.localStorage = storage;
    delete globalThis.innerWidth;
  }
});

test('only the Overview\'s Response summary is tall and words its emptiness: the Map drawer and the compact forms keep theirs (pages.adoc#overview)', async () => {
  const { histogramBars } = await import(JS + 'buckets.js');
  assert.equal(histogramBars([0, 0, 0, 0, 0]).textContent, '-');
  assert.equal(histogramBars(null, { compact: true }).textContent, '-');
  assert.equal(histogramBars([1, 0, 0, 0, 0]).className, 'hist');
  assert.equal(histogramBars([1, 0, 0, 0, 0], { compact: true }).className, 'hist compact');
  const { root, instance } = await visit('overview');
  assert.equal(root.querySelector('.summary-panel .summary-body .hist').className, 'hist hist-tall');
  instance.destroy();
});

test('the Overview\'s tiles and Response summary bars link to the pages behind them (pages.adoc#overview)', async () => {
  const { root, instance } = await visit('overview');
  const tiles = root.querySelectorAll('.stat-row a.stat-link').map((a) => a.getAttribute('href').split('?')[0]);
  assert.deepEqual(tiles, ['#/traces', '#/errors', '#/scatter', '#/scatter', '#/scatter', '#/traces']);
  const bars = root.querySelectorAll('a.hist-link').map((a) => a.getAttribute('href'));
  assert.equal(bars.length, 5);
  assert.match(bars[1], /^#\/traces\?.*minMs=\d+.*maxMs=\d+/);
  assert.match(bars[4], /status=error/);
  instance.destroy();
});
