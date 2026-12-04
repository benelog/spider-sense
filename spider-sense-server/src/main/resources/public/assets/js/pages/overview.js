// Overview: stat tiles, throughput and latency, service cards, the tingle feed.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, icon, panel, chip, serviceChip, serviceVar, renderList, emptyState, snippetBlocks, placeholder, seedServices, topBarHeight } from '../ui.js';
import { pageLoader, skeleton } from '../page.js';
import { chartBox, sparkline } from '../charts.js';
import { histogramBars, bucketFilter, apdexCell, ERROR_RATE_BAD } from '../buckets.js';
import { chartModeSwitch, throughputSpec } from '../throughput.js';
import { statTiles, severityDot, kindChip, goToFinding } from '../widgets.js';
import { dur, rate, pct, rel, bothTimes, ifRequests, isQuiet, count, counted } from '../format.js';

const TINGLE_ICON = { 'slow-request': 'turtle', 'slow-query': 'database', error: 'bolt' };
const TINGLE_LABEL = { 'slow-request': 'Slow request', 'slow-query': 'Slow query', error: 'Error' };

/** How many rows the feed keeps: as many as the overview's answer can hold (api.adoc#overview). */
const TINGLE_ROWS = 50;

/** What makes two tingles one row of the feed, and one count of the shell's badge (pages.adoc#overview). */
export function tingleKey(t) {
  return JSON.stringify([t.service, t.kind, t.title]);
}

/**
 * Tingles, newest first, as the feed's rows: the newest of each key, with `count` the occurrences
 * of the ones it stands for. An answer's rows carry theirs (api.adoc#tingles), and an event, or a
 * row of a recording captured before the answer folded them, is one occurrence.
 */
function foldTingles(list) {
  const rows = new Map();
  for (const t of list) {
    const held = rows.get(tingleKey(t));
    if (held) held.count += t.count || 1;
    else rows.set(tingleKey(t), { ...t, count: t.count || 1 });
  }
  return [...rows.values()];
}

/** The kinds a hash query presses; the chips filter the feed on the client (pages.adoc#overview). */
function pressedKinds(query) {
  return new Set(String((query || {}).kind || '').split(',').filter(Boolean));
}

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
  let kinds = pressedKinds(ctx.query());
  let lastSeries = {};
  let findingsAnswered = false;
  // An answer whose height is not remembered yet: one that came before the panel was in the page.
  let findingsUnnoted = false;
  let findingsScope = '';
  // The tingles entry opened the page; the feed is shown once it has painted (ui.adoc#tingle-badge).
  let feedWanted = ctx.initialQuery.focus === 'tingles';

  const statsRow = h('div.stat-row', h('div.stat', h('div.stat-caption', 'Loading')));
  const modeSwitch = chartModeSwitch('requests', () => paintChart(lastSeries));
  const chart = chartBox({ title: 'Throughput and latency', actions: modeSwitch });
  const summaryBody = h('div.summary-body');
  const summaryPanel = panel({ title: 'Response summary', class: 'summary-panel' }, summaryBody);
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
  // The services that sent nothing in the window, under a button; it stays open across a refresh.
  let quietOpen = false;
  const quietBody = h('div.service-cards');
  const quietToggle = h('button.quiet-toggle', {
    type: 'button',
    title: 'The services that sent nothing in this window',
    onclick: () => { quietOpen = !quietOpen; paintQuiet(); },
  });
  const servicesPanel = panel({
    title: 'Services',
    actions: h('a.link-btn', router.link('/services'), 'All services'),
  }, servicesBody, quietToggle, quietBody);
  const tingleBody = h('div.tingles', { tabindex: -1, role: 'region', 'aria-label': 'Tingles' });
  const kindChips = h('div.f-facet', { role: 'group', 'aria-label': 'Kind' });
  const tinglePanel = panel({ title: 'Tingles', class: 'tingle-panel', actions: kindChips }, tingleBody);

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
    const place = placeUnderFindings();
    findingsAnswered = true;
    findingsUnnoted = true;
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
    keepPlaceUnderFindings(place);
  }

  /** Where what follows the panel stands on screen, for a reader past the panel as a Live answer comes; else null. */
  function placeUnderFindings() {
    const past = findingsPanel.style.minHeight && findingsPanel.getBoundingClientRect().bottom <= topBarHeight();
    return past ? chartRow.getBoundingClientRect().top : null;
  }

  /**
   * Scrolls by as much as what follows the panel has moved on screen, so a taller answer leaves
   * what is being read where it was (pages.adoc#overview). A browser that anchors the scroll by
   * itself has either moved it back by now, and this leaves it alone, or gives way to this scroll.
   */
  function keepPlaceUnderFindings(top) {
    if (top === null) return;
    const moved = chartRow.getBoundingClientRect().top - top;
    if (Math.abs(moved) >= 1) scrollBy(0, moved);
  }

  /** Takes off the height reserved for the first answer, which the skeleton was clipped to. */
  function releaseFindingsHeight() {
    Object.assign(findingsBody.style, { height: '', overflow: '' });
  }

  /**
   * Remembers the height the answer takes by itself, which a Live refresh's hold on the panel does
   * not change. Out of the page it measures nothing, so findings that answer before the overview
   * are noted by the paint that puts the panel in; an error box since then has nothing to note.
   */
  function noteFindingsHeight() {
    if (!findingsUnnoted) return;
    const { height } = findingsBody.getBoundingClientRect();
    if (!height) return;
    rememberFindingsHeight(height);
    findingsUnnoted = false;
  }

  /** What a findings failure does: the error box is not clipped, and its height is not the answer's. */
  function findingsFailed() {
    findingsUnnoted = false;
    releaseFindingsHeight();
  }

  /**
   * With Live on the panel keeps the height it has, so a tick that brings fewer rows or an error
   * moves nothing under the pointer; a window the viewer changed lets it go (pages.adoc#overview).
   * The hold is the panel's and not the answer's: a grid with a `min-height` of its own stretches
   * its rows, and noting the answer's height would have to take the hold off, which shortens the
   * page and clamps the scroll of a reader at its end.
   */
  function holdFindingsHeight() {
    const scope = api.state.service + '\0' + api.state.range;
    const held = findingsAnswered && api.state.live && scope === findingsScope ? findingsPanel.getBoundingClientRect().height : 0;
    findingsPanel.style.minHeight = held ? held + 'px' : '';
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

  /** With a request first, then seen in the window, and the quiet ones under their button. */
  function paintServices(list, from) {
    seedServices(list.map((s) => s.name));
    const withRequests = list.filter((s) => s.requests);
    const quiet = list.filter((s) => isQuiet(s, from));
    const seen = list.filter((s) => !s.requests && !quiet.includes(s));
    // With nobody sending the button would be all the panel holds, and every card as quiet as the next.
    const folded = withRequests.length || seen.length ? quiet : [];
    paintCards(servicesBody, folded.length ? [...withRequests, ...seen] : [...withRequests, ...seen, ...quiet]);
    paintCards(quietBody, folded);
    quietToggle.textContent = count(folded.length) + ' quiet';
    quietToggle.hidden = !folded.length;
    paintQuiet();
    if (!list.length) fill(servicesBody, h('div.service-card', h('span.muted', 'No service in this window.')));
  }

  function paintCards(body, list) {
    renderList(body, list, {
      key: (s) => s.name,
      create: (s) => card(s),
      update: (node, s) => node.replaceChildren(...card(s).childNodes),
    });
  }

  function paintQuiet() {
    quietToggle.setAttribute('aria-expanded', String(quietOpen));
    quietBody.hidden = quietToggle.hidden || !quietOpen;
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

  /** One chip of the feed's filter, as the Findings page's are. Its kind stays; paintKindChip does the rest. */
  function tingleKindChip(kind) {
    return h('button.chip.f-chip', {
      type: 'button',
      title: 'Only ' + (TINGLE_LABEL[kind] || kind).toLowerCase() + ' rows',
      onclick: () => {
        if (kinds.has(kind)) kinds.delete(kind); else kinds.add(kind);
        router.setQuery({ kind: [...kinds].join(',') }, { quiet: true });
        paintTingles();
      },
    }, TINGLE_LABEL[kind] || kind, h('span.f-chip-count'));
  }

  function paintKindChip(node, { kind, n }) {
    node.setAttribute('aria-pressed', String(kinds.has(kind)));
    node.querySelector('.f-chip-count').textContent = count(n);
    return node;
  }

  /** Each kind's chip with its rows; a kind this page does not name, or only the URL does, comes after. */
  function paintKindChips() {
    const known = new Set([...Object.keys(TINGLE_LABEL), ...tingles.map((t) => t.kind), ...kinds]);
    renderList(kindChips, [...known].map((kind) => ({ kind, n: tingles.filter((t) => t.kind === kind).length })), {
      key: (c) => c.kind,
      create: (c) => paintKindChip(tingleKindChip(c.kind), c),
      update: paintKindChip,
    });
  }

  /** `arrived` is the key of the tingle that just came: its row slides in if it is a new one. */
  function paintTingles(arrived = null) {
    paintKindChips();
    const rows = tingles.filter((t) => !kinds.size || kinds.has(t.kind));
    const focused = document.activeElement;
    renderList(tingleBody, rows, {
      key: tingleKey,
      create: tingleRow,
      update: (node, t) => {
        // A repeat moves its row up, and an element put back starts its animation again.
        if (node.dataset.count !== String(t.count)) node.classList.remove('fresh');
        paintTingleRow(node, t);
      },
      enter: (node, t) => { if (tingleKey(t) === arrived) node.classList.add('fresh'); },
    });
    // The row moved took the focus out with it, which a Live refresh never does (ui.adoc#live-refresh).
    if (focused !== document.activeElement && tingleBody.contains(focused)) focused.focus({ preventScroll: true });
    if (!tingles.length) fill(tingleBody, placeholder('Nothing noteworthy in this window.'));
    else if (!rows.length) fill(tingleBody, placeholder('No tingle of this kind in this window.'));
  }

  /** A row with a trace is a link to it; one without, as an imported one can be, is plain text. */
  function tingleRow(t) {
    const open = () => { if (node.dataset.trace) router.openDetail('traces', node.dataset.trace); };
    const node = h('div.tingle', {
      'data-kind': t.kind,
      title: TINGLE_LABEL[t.kind] || t.kind,
      onclick: open,
      onkeydown: (e) => { if (e.key === 'Enter') open(); },
    },
      h('span.t-icon', icon(TINGLE_ICON[t.kind] || 'bolt')),
      h('div.t-title', serviceChip(t.service), h('span', t.title)),
      h('div.t-meta', h('b.t-count'), h('span.t-when')),
      h('div.t-detail'));
    return paintTingleRow(node, t);
  }

  /** What a repeat changes in a row: the count, and everything that is the newest occurrence's. */
  function paintTingleRow(node, t) {
    node.dataset.count = t.count;
    if (t.traceId) {
      node.dataset.trace = t.traceId;
      node.setAttribute('tabindex', '0');
      node.setAttribute('role', 'link');
    } else {
      for (const name of ['data-trace', 'tabindex', 'role']) node.removeAttribute(name);
    }
    const repeats = node.querySelector('.t-count');
    repeats.hidden = t.count < 2;
    repeats.textContent = '\u00d7 ' + count(t.count);
    repeats.title = counted(t.count, 'occurrence') + ' in this window';
    const when = node.querySelector('.t-when');
    when.textContent = rel(t.at);
    when.title = bothTimes(t.at);
    node.querySelector('.t-detail').textContent = t.detail || '';
    return node;
  }

  /** Brings the feed into view with the focus on it, and only then has the shell reset its badge. */
  function showFeed() {
    feedWanted = false;
    tingleBody.scrollTop = 0;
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
    noteFindingsHeight();
    modeSwitch.sync();
    paintStats(data.totals || {}, (api.state.status || {}).thresholds);
    paintChart(data.series || {});
    fill(summaryBody, histogramBars((data.totals || {}).histogram, {
      href: (i) => router.href('/traces', { ...api.sharedQuery(), ...bucketFilter(i) }),
      tall: true,
      empty: placeholder('No request in this window.'),
    }));
    paintServices(services, data.window.from);
    tingles = foldTingles(data.tingles || []);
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
    onError: findingsFailed,
  });
  const load = () => { holdFindingsHeight(); loader.load(); findingsLoader.load(); };

  load();

  return {
    refresh: load,
    // What the badge counts may have come since the page loaded, with Live off above all.
    openFeed: () => { feedWanted = true; kinds = pressedKinds(ctx.query()); load(); },
    onTingle: (t) => {
      // With Live off the feed stays the window the page loaded, as the tiles and the chart do;
      // the shell's badge still counts the tingle (pages.adoc#overview).
      if (!layout.built || !api.state.live) return;
      // The feed is the top bar's service's, as the rest of the page is (pages.adoc#overview).
      if (api.state.service && t.service !== api.state.service) return;
      tingles = foldTingles([t, ...tingles]).slice(0, TINGLE_ROWS);
      paintTingles(tingleKey(t));
    },
    destroy: () => { loader.destroy(); findingsLoader.destroy(); chart.destroy(); },
  };
}
