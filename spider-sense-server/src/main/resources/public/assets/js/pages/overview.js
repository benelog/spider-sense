// Overview: stat tiles, throughput and latency, service cards, the tingle feed.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, icon, panel, chip, serviceChip, serviceVar, renderList, emptyState, snippetBlocks, placeholder, seedServices } from '../ui.js';
import { pageLoader, skeleton } from '../page.js';
import { chartBox, sparkline } from '../charts.js';
import { histogramBars, bucketFilter, apdexCell, ERROR_RATE_BAD } from '../buckets.js';
import { chartModeSwitch, throughputSpec } from '../throughput.js';
import { statTiles, severityDot, kindChip, goToFinding } from '../widgets.js';
import { dur, rate, pct, rel, bothTimes, ifRequests } from '../format.js';

const TINGLE_ICON = { 'slow-request': 'turtle', 'slow-query': 'database', error: 'bolt' };
const TINGLE_LABEL = { 'slow-request': 'Slow request', 'slow-query': 'Slow query', error: 'Error' };

const FINDINGS_ROWS = 5;
const FINDINGS_HEIGHT_KEY = 'spidersense.overview.findingsHeight';

/** The height of the Findings panel's last answer at this width of the window, or null. */
function rememberedFindingsHeight() {
  try {
    const saved = JSON.parse(localStorage.getItem(FINDINGS_HEIGHT_KEY));
    return saved && saved.width === innerWidth ? saved.height : null;
  } catch (e) { return null; }
}

function rememberFindingsHeight(height) {
  try {
    localStorage.setItem(FINDINGS_HEIGHT_KEY, JSON.stringify({ width: innerWidth, height }));
  } catch (e) { /* the next load reserves five rows */ }
}

/** What holds the Findings panel's place until they answer (pages.adoc#overview). */
function findingsSkeleton() {
  return [
    h('span.sr-only', 'Loading'),
    Array.from({ length: FINDINGS_ROWS }, () => h('div.finding-skeleton', { 'aria-hidden': 'true' },
      h('span.sk-dot'), h('div.f-main', h('span.sk-line'), h('span.sk-line'), h('span.sk-line')))),
  ];
}

export function render(root, ctx) {
  let tingles = [];
  let lastSeries = {};
  let findingsAnswered = false;
  let findingsScope = '';
  // The tingles entry opened the page; the feed is shown once it has painted (ui.adoc#tingle-badge).
  let feedWanted = ctx.initialQuery.focus === 'tingles';

  const statsRow = h('div.stat-row', h('div.stat', h('div.stat-caption', 'Loading')));
  const modeSwitch = chartModeSwitch('requests', () => paintChart(lastSeries));
  const chart = chartBox({ title: 'Throughput and latency', actions: modeSwitch });
  const summaryBody = h('div');
  const summaryPanel = panel({ title: 'Response summary' }, summaryBody);
  const chartRow = h('div.grid-2-1', chart.node, summaryPanel);
  // The findings answer on their own time, often after the rest (pages.adoc#overview).
  const findingsBody = h('div.findings', findingsSkeleton());
  const reservedHeight = rememberedFindingsHeight();
  if (reservedHeight) Object.assign(findingsBody.style, { height: reservedHeight + 'px', overflow: 'hidden' });
  const findingsPanel = panel({
    title: 'Findings',
    actions: h('a.link-btn', router.link('/findings'), 'All findings'),
  }, findingsBody);
  const servicesBody = h('div.service-cards');
  const servicesPanel = panel({
    title: 'Services',
    actions: h('a.link-btn', router.link('/services'), 'All services'),
  }, servicesBody);
  const tingleBody = h('div.tingles', { tabindex: -1, role: 'region', 'aria-label': 'Tingles' });
  const tinglePanel = panel({ title: 'Tingles', class: 'tingle-panel' }, tingleBody);

  const layout = skeleton(root, () => [statsRow, findingsPanel, chartRow, servicesPanel, tinglePanel]);

  function paintStats(totals, thresholds) {
    fill(statsRow, statTiles(totals, thresholds, { links: true }));
  }

  function paintChart(series) {
    lastSeries = series;
    chart.show(throughputSpec(series, modeSwitch.value(), { height: 220, p95: true }));
  }

  /** The top five findings, each a row that goes where the finding points (pages.adoc#overview). */
  function paintFindings(list) {
    findingsAnswered = true;
    releaseFindingsHeight();
    renderList(findingsBody, list, {
      key: (f) => f.id,
      create: (f) => findingRow(f),
      update: (node, f) => node.replaceChildren(...findingRow(f).childNodes),
    });
    if (!list.length) {
      fill(findingsBody, placeholder('Nothing worth fixing in this window.'));
    }
    noteFindingsHeight();
  }

  /** Takes off the height reserved for the first answer, which the skeleton was clipped to. */
  function releaseFindingsHeight() {
    Object.assign(findingsBody.style, { height: '', overflow: '' });
  }

  /** Remembers the height the answer takes by itself, without what a Live refresh holds. */
  function noteFindingsHeight() {
    const held = findingsBody.style.minHeight;
    findingsBody.style.minHeight = '';
    const { height } = findingsBody.getBoundingClientRect();
    findingsBody.style.minHeight = held;
    if (height) rememberFindingsHeight(height);
  }

  /**
   * With Live on the panel keeps the height it has, so a tick that brings fewer rows or an error
   * moves nothing under the pointer; a window the viewer changed lets it go (pages.adoc#overview).
   */
  function holdFindingsHeight() {
    const scope = api.state.service + '\0' + api.state.range;
    const held = findingsAnswered && api.state.live && scope === findingsScope ? findingsBody.getBoundingClientRect().height : 0;
    findingsBody.style.minHeight = held ? held + 'px' : '';
    findingsScope = scope;
  }

  function findingRow(f) {
    const frame = (f.code || [])[0];
    const open = () => goToFinding(f);
    return h('div.finding', {
      'data-severity': f.severity || 'low',
      tabindex: 0,
      role: 'link',
      onclick: open,
      onkeydown: (e) => { if (e.key === 'Enter') open(); },
    },
      severityDot(f.severity),
      h('div.f-main',
        h('div.f-head', kindChip(f.kind), serviceChip(f.service), h('b.f-title', f.title)),
        f.why ? h('div.f-why.muted', f.why) : null,
        frame ? h('div.mono.f-frame', frame) : null));
  }

  function paintServices(list) {
    seedServices(list.map((s) => s.name));
    renderList(servicesBody, list, {
      key: (s) => s.name,
      create: (s) => card(s),
      update: (node, s) => node.replaceChildren(...card(s).childNodes),
    });
    if (!list.length) fill(servicesBody, h('div.service-card', h('span.muted', 'No service in this window.')));
  }

  function card(s) {
    const color = serviceVar(s.name);
    const node = h('div.service-card', {
      style: { borderLeftColor: color },
      tabindex: 0,
      role: 'link',
      onclick: () => router.openDetail('services', s.name),
      // Only the card's own Enter: one on the JVM link inside it is the link's.
      onkeydown: (e) => {
        if (e.key === 'Enter' && e.target === e.currentTarget) router.openDetail('services', s.name);
      },
    },
      h('div.sc-head',
        h('span.dot.service-dot', { style: { background: color } }),
        h('span.sc-name', s.name),
        s.language ? chip(s.language) : null,
        s.embedded ? chip('embedded', { class: 'chip-accent' }) : null),
      h('div.sc-stats',
        h('div', h('b', ifRequests(s, () => rate(s.rps || 0))), 'rps'),
        h('div', h('b', ifRequests(s, () => dur(s.p95Ms))), 'p95'),
        h('div', h('b', { class: s.errorRate > ERROR_RATE_BAD ? 'bad' : '' }, ifRequests(s, () => pct(s.errorRate || 0))), 'errors'),
        h('div', apdexCell(s.apdex, 'b'), 'apdex')),
      h('div.sc-foot',
        sparkline(s.sparkline || [], { color, label: s.name + ' requests per bucket' }),
        s.hasJvm ? h('a.link-btn', {
          href: router.href('/jvm', { ...api.sharedQuery(), service: s.name }),
          onclick: (e) => e.stopPropagation(),
        }, 'JVM') : null));
    return node;
  }

  function paintTingles() {
    renderList(tingleBody, tingles.slice(0, 50), {
      // A span raises one tingle of a kind at most (api.adoc#tingles), and one trace can raise two
      // errors in one millisecond: a request and the method that threw inside it.
      key: (t) => (t.traceId || '') + ':' + (t.spanId || '') + ':' + t.at + ':' + t.kind,
      create: (t) => tingleRow(t),
      update: (node, t) => {
        const when = node.querySelector('.t-when');
        if (when) { when.textContent = rel(t.at); when.title = bothTimes(t.at); }
      },
      enter: (node, t) => { if (t.fresh) node.classList.add('fresh'); },
    });
    if (!tingles.length) fill(tingleBody, placeholder('Nothing noteworthy in this window.'));
  }

  /** A tingle with a trace is a link to it; one without, as an imported one can be, is plain text. */
  function tingleRow(t) {
    const open = () => router.openDetail('traces', t.traceId);
    return h('div.tingle', {
      'data-kind': t.kind,
      title: TINGLE_LABEL[t.kind] || t.kind,
      ...(t.traceId ? {
        tabindex: 0,
        role: 'link',
        onclick: open,
        onkeydown: (e) => { if (e.key === 'Enter') open(); },
      } : {}),
    },
      h('span.t-icon', icon(TINGLE_ICON[t.kind] || 'bolt')),
      h('div.t-title', serviceChip(t.service), h('span', t.title)),
      h('span.t-when', { title: bothTimes(t.at) }, rel(t.at)),
      h('div.t-detail', t.detail || ''));
  }

  /** Brings the feed into view with the focus on it, and only then has the shell reset its badge. */
  function showFeed() {
    feedWanted = false;
    tinglePanel.scrollIntoView({ block: 'start' });
    tingleBody.focus({ preventScroll: true });
    router.setQuery({ focus: '' }, { quiet: true });
    if (ctx.tinglesShown) ctx.tinglesShown();
  }

  function paint(data) {
    const services = data.services || [];
    const requests = (data.totals || {}).requests || 0;
    // The empty state is for a collector nothing has reached. A worker sends no request, as its
    // jobs are not entry spans, yet its services, tingles and findings are worth the page.
    if (!requests && !services.length && !(data.tingles || []).length) {
      layout.replace(panel({}, emptyState(
        'Nothing has arrived yet. Attach Spider Sense to an application, or point any OTLP/HTTP sender at this collector.',
        h('div', { style: { display: 'grid', gap: '10px', justifyItems: 'center', width: '100%' } },
          h('img.empty-hero', { src: 'assets/logo.svg', alt: '', width: '96', height: '96' }),
          snippetBlocks()))));
      return;
    }
    layout.build();
    modeSwitch.sync();
    paintStats(data.totals || {}, (api.state.status || {}).thresholds);
    paintChart(data.series || {});
    fill(summaryBody, histogramBars((data.totals || {}).histogram, {
      href: (i) => router.href('/traces', { ...api.sharedQuery(), ...bucketFilter(i) }),
    }));
    paintServices(services);
    tingles = data.tingles || [];
    paintTingles();
    if (feedWanted) showFeed();
  }

  const loader = pageLoader({ fetch: () => api.overview(), paint, body: layout });
  // The findings are a load of their own: the rest of the page paints as soon as it answers,
  // and a slow findings list fills its panel when it comes.
  const findingsLoader = pageLoader({
    // hideAcked: the top five are the unacknowledged ones (pages.adoc#overview).
    fetch: () => api.findings({ limit: 5, hideAcked: true }),
    paint: (found) => paintFindings(found.findings || []),
    body: findingsBody,
    onError: releaseFindingsHeight,
  });
  const load = () => { holdFindingsHeight(); loader.load(); findingsLoader.load(); };

  load();

  return {
    refresh: load,
    // What the badge counts may have come since the page loaded, with Live off above all.
    openFeed: () => { feedWanted = true; load(); },
    onTingle: (t) => {
      // With Live off the feed stays the window the page loaded, as the tiles and the chart do;
      // the shell's badge still counts the tingle (pages.adoc#overview).
      if (!layout.built || !api.state.live) return;
      // The feed is the top bar's service's, as the rest of the page is (pages.adoc#overview).
      if (api.state.service && t.service !== api.state.service) return;
      tingles = [{ ...t, fresh: true }, ...tingles].slice(0, 50);
      paintTingles();
    },
    destroy: () => { loader.destroy(); findingsLoader.destroy(); chart.destroy(); },
  };
}
