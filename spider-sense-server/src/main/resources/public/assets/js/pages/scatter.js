// Scatter: every request is a point on time × response time, as dots or as a
// heatmap. Drag a rectangle to list those traces. pages.adoc#scatter.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, panel, spinner, errorBox, serviceVar, seedServices, noDataYet, segmented } from '../ui.js';
import { pageLoader } from '../page.js';
import { scatterChart, legend, POINT, isError, isSlow } from '../charts.js';
import { traceTable } from '../widgets.js';
import { count, dur, time } from '../format.js';

/** Under Live the scatter merges the last 10 s every 2 s (pages.adoc#scatter), faster than the page refresh. */
const LIVE_MERGE_PERIOD_MS = 2000;
const LIVE_MERGE_WINDOW_MS = 10000;
/** The points a full load asks for, and the most a Live session keeps. */
const POINT_LIMIT = 5000;

/**
 * A point's identity: its start, duration, service, endpoint and trace. Not the trace alone,
 * since a trace that crosses services has a point per entry span, and not the flags, whose
 * slow-query bit can come on between two fetches of the same span.
 */
const pointKey = (p) => JSON.stringify([p[POINT.START], p[POINT.MS], p[POINT.SERVICE], p[POINT.ENDPOINT], p[POINT.TRACE]]);

/**
 * Fresh points merged into the ones on screen: each point once, the ones before `from`
 * dropped, and held to `limit`, the oldest going first, so a long Live session costs
 * what a full load costs. `cut` says whether the limit dropped any.
 */
export function mergePoints(points, fresh, from, limit = POINT_LIMIT) {
  const seen = new Set(points.map(pointKey));
  const merged = points.concat(fresh.filter((p) => !seen.has(pointKey(p))))
    .filter((p) => p[POINT.START] >= from);
  if (merged.length <= limit) return { points: merged, cut: false };
  merged.sort((a, b) => b[POINT.START] - a[POINT.START]);
  return { points: merged.slice(0, limit), cut: true };
}

/**
 * The selection's label under the chart: its time span, each end read as the tooltips read a
 * time (ui.adoc#numbers-and-times), so an end outside today names its day, then its response-time span.
 */
export function selectionLabel(selection, now = Date.now()) {
  return time(selection.from, now) + ' – ' + time(selection.to, now) + ', ' +
    dur(selection.minMs) + ' – ' + dur(selection.maxMs);
}

/**
 * The linear axis' maximum: half again the p99 of the durations shown, so a few outliers do
 * not flatten the rest; at least 10 ms, and 100 ms when there is no point.
 */
export function scatterYMax(durations) {
  const ds = durations.slice().sort((a, b) => a - b);
  if (!ds.length) return 100;
  const p99 = ds[Math.min(ds.length - 1, Math.floor(ds.length * 0.99))];
  return Math.max(10, p99 * 1.5);
}

export function render(root, ctx) {
  let points = [];
  let chart = null;
  let selection = null;
  let liveTimer = null;
  let truncated = false;
  const hidden = new Set();
  /** The service and range the points were last loaded for in full; Live only merges within them. */
  let loadedFor = null;
  const scope = () => api.state.service + '|' + api.state.range;

  ctx.setTitle('Response time scatter');

  let mode = router.queryParam(ctx.query(), 'mode', ['dots', 'heatmap'], 'dots');
  let showOk = ctx.query().hide !== 'ok';
  let showErr = ctx.query().hide !== 'err';

  let logScale = ctx.query().log === '1';

  const logToggle = h('button.btn', {
    type: 'button', 'aria-pressed': String(logScale),
    onclick: () => {
      logScale = !logScale;
      logToggle.setAttribute('aria-pressed', String(logScale));
      router.setQuery({ log: logScale ? '1' : '' });
      if (chart) chart.setLogScale(logScale);
      paintBar();
    },
  }, 'Log scale');

  /** Success and Failed: both on by default, one off hides those points everywhere. */
  function statusButton(id, label) {
    const btn = h('button.btn', {
      type: 'button', 'aria-pressed': String(id === 'ok' ? showOk : showErr),
      onclick: () => {
        if (id === 'ok') showOk = !showOk; else showErr = !showErr;
        if (!showOk && !showErr) { if (id === 'ok') showOk = true; else showErr = true; }
        btn.setAttribute('aria-pressed', String(id === 'ok' ? showOk : showErr));
        okBtn.setAttribute('aria-pressed', String(showOk));
        errBtn.setAttribute('aria-pressed', String(showErr));
        router.setQuery({ hide: showOk && showErr ? '' : showOk ? 'err' : 'ok' });
        paintBar();
        if (chart) chart.setPoints(shown(), null, yMaxOf());
        loadTraces();
      },
    }, label);
    return btn;
  }
  const okBtn = statusButton('ok', 'Success');
  const errBtn = statusButton('err', 'Failed');

  const modeSwitch = segmented({
    label: 'Chart mode',
    options: [['dots', 'Dots'], ['heatmap', 'Heatmap']],
    value: mode,
    onChange: (id) => {
      mode = id;
      router.setQuery({ mode: id }, { defaults: { mode: 'dots' } });
      if (chart) chart.setMode(mode);
    },
  });

  const legendBox = h('div');
  const counts = h('div.scatter-counts');
  const clipNote = h('span.clip-note');
  const selBox = h('span.scatter-sel');
  selBox.hidden = true;
  const bar = h('div.scatter-bar', legendBox, okBtn, errBtn, logToggle, modeSwitch, clipNote, counts);
  const chartBody = h('div.chart', { style: { minHeight: '380px' } }, spinner());
  const chartPanel = panel({
    title: 'Response time over time',
    actions: selBox,
  }, bar, chartBody);

  const listBody = h('div');
  const listTitle = h('h2.panel-title', 'Traces in this window');
  const listPanel = h('section.panel',
    h('div.panel-head', listTitle, h('div.panel-actions', h('span.muted', { style: { fontSize: '11px' } }, 'Drag a rectangle on the chart to filter'))),
    listBody);

  const page = h('div', { style: { display: 'grid', gap: 'var(--gap)' } }, chartPanel, listPanel);
  root.appendChild(page);

  let listNode = null;

  /** The points the Success / Failed toggles leave; the chart hides services itself. */
  function shown() {
    return points.filter((p) => (isError(p) ? showErr : showOk));
  }

  function visible() {
    return shown().filter((p) => !hidden.has(p[POINT.SERVICE]));
  }

  function stats() {
    const list = visible();
    return {
      total: list.length,
      errors: list.filter((p) => isError(p)).length,
      slow: list.filter((p) => isSlow(p)).length,
    };
  }

  function yMaxOf() {
    return scatterYMax(visible().map((p) => p[POINT.MS]));
  }

  function paintBar() {
    const services = [...new Set(points.map((p) => p[POINT.SERVICE]))].sort();
    seedServices(services);
    fill(legendBox, legend(services.map((s) => ({
      label: s, color: serviceVar(s), off: hidden.has(s),
      value: count(shown().filter((p) => p[POINT.SERVICE] === s).length),
    })), {
      onToggle: (item) => {
        if (hidden.has(item.label)) hidden.delete(item.label); else hidden.add(item.label);
        paintBar();
        if (chart) { chart.setHidden(hidden); chart.setYMax(yMaxOf()); }
      },
    }));
    const s = stats();
    fill(counts,
      h('span', h('b', count(s.total)), ' points'),
      h('span', h('b', { class: s.errors ? 'bad' : '' }, count(s.errors)), ' errors'),
      h('span', h('b', { class: s.slow ? 'warned' : '' }, count(s.slow)), ' slow'));
    const max = yMaxOf();
    // Only the linear axis clips; the log scale runs to the slowest point.
    const above = logScale ? 0 : visible().filter((p) => p[POINT.MS] > max).length;
    clipNote.textContent = above ? '▲ ' + count(above) + ' above ' + dur(max) : '';
    clipNote.title = above ? 'Points above the axis maximum; switch to log scale to see them.' : '';
    if (truncated) {
      clipNote.textContent = (clipNote.textContent ? clipNote.textContent + ' · ' : '') + 'list truncated, shorten the range';
    }
  }

  function paintSelection() {
    if (!selection) {
      selBox.hidden = true;
      listTitle.textContent = 'Traces in this window';
      return;
    }
    selBox.hidden = false;
    fill(selBox,
      h('span', selectionLabel(selection)),
      h('button.btn.btn-ghost', { type: 'button', onclick: clearSelection }, 'Clear'));
    listTitle.textContent = 'Traces in the selection';
  }

  function clearSelection() {
    selection = null;
    if (chart) chart.clearSelect();
    paintSelection();
    loadTraces();
  }

  /** The traces under the chart: the window's, or the selection's, filtered as the toggles are. */
  const traceList = pageLoader({
    fetch: () => {
      // A point is a request, an entry span, so the list matches traces by their requests (api.adoc#traces).
      const extra = { limit: 50, by: 'entry' };
      if (showOk !== showErr) extra.status = showErr ? 'error' : 'ok';
      let opts;
      if (selection) {
        // The API takes whole milliseconds: the bounds widen to them, so no point drawn inside is left out.
        // minMs is open, so it is the whole millisecond below the rectangle's floor; one from 0 needs none.
        if (selection.minMs > 0) extra.minMs = Math.ceil(selection.minMs) - 1;
        extra.maxMs = Math.ceil(selection.maxMs);
        opts = { window: { from: selection.from, to: selection.to } };
      }
      return api.traces(extra, opts);
    },
    paint: (res) => {
      const rows = res.traces || [];
      if (!listNode) {
        listNode = traceTable(rows, { empty: () => (selection ? 'No trace in this selection.' : 'No trace in this window.') });
        fill(listBody, listNode);
      } else {
        listNode.setRows(rows);
      }
    },
    body: listBody,
    onError: () => { listNode = null; },
  });
  const loadTraces = () => traceList.load();

  function makeChart(window) {
    if (chart) { chart.destroy(); chart = null; }
    fill(chartBody);
    chart = scatterChart(chartBody, {
      height: Math.max(320, Math.round(innerHeight * 0.42)),
      points: shown(),
      window,
      hidden,
      mode,
      logScale,
      yMax: yMaxOf(),
      select: selection,
      onSelect: (rect) => {
        selection = rect;
        paintSelection();
        loadTraces();
      },
      onPick: (p) => router.openDetail('traces', p[POINT.TRACE]),
    });
  }

  /** The whole window's points, for the service and range the top bar shows. */
  const loader = pageLoader({
    fetch: async () => ({ requested: scope(), res: await api.scatter({ limit: POINT_LIMIT }) }),
    paint: ({ requested, res }) => {
      // Only a full load can be cut; the 10 s a Live merge asks for leaves the cut set as it was.
      truncated = !!res.truncated;
      points = res.points || [];
      const w = (res.window && res.window.from) ? res.window : api.windowFor();
      if (!points.length && !(api.state.status && api.state.status.counts && api.state.status.counts.spans)) {
        // Nothing to keep yet: the next refresh loads again rather than merging into nothing.
        loadedFor = null;
        fill(chartBody, noDataYet('No request has been recorded yet.'));
        fill(counts);
        return;
      }
      loadedFor = requested;
      // A selection the new window no longer holds goes, so the list is not filtered by a rectangle off the chart.
      if (selection && (selection.to < w.from || selection.from > w.to)) {
        selection = null;
        paintSelection();
        loadTraces();
      }
      paintBar();
      makeChart(w);
    },
    body: chartBody,
  });

  /**
   * The last 10 s merged into the points on screen, every 2 s under Live. A merge never
   * supersedes a full load; it is dropped when the service or the range changed meanwhile.
   */
  async function mergeRecent() {
    // A hidden tab asks nothing. Its merges are not made up for, so the next refresh loads the whole window.
    if (document.hidden) { loadedFor = null; return; }
    const requested = scope();
    try {
      const now = Date.now();
      const res = await api.scatter({ limit: POINT_LIMIT }, { window: { from: now - LIVE_MERGE_WINDOW_MS, to: now } });
      if (loader.isDestroyed() || requested !== loadedFor) return;
      const w = api.windowFor();
      const merged = mergePoints(points, res.points || [], w.from);
      points = merged.points;
      if (merged.cut) truncated = true;
      paintBar();
      // The axis follows the merged points, as the ▲ note paintBar just wrote does.
      if (chart) chart.setPoints(shown(), w, yMaxOf());
    } catch (e) {
      if (!loader.isDestroyed()) fill(chartBody, errorBox(e, () => loader.load()));
    }
  }

  function startLive() {
    clearInterval(liveTimer);
    liveTimer = null;
    if (!api.state.live) return;
    liveTimer = setInterval(mergeRecent, LIVE_MERGE_PERIOD_MS);
  }

  loader.load().then(() => { if (!loader.isDestroyed()) loadTraces(); });
  startLive();

  return {
    refresh: () => {
      startLive();
      // Only a change of service or range reloads the whole window and its traces, Live or not.
      // The page's own toggles write the hash and land here too, but they have already changed
      // the view in place; under Live the 2 s timer merges the last 10 s.
      if (loadedFor === scope()) return;
      loader.load();
      loadTraces();
    },
    reload: () => { loader.load(); loadTraces(); },
    onEscape: () => { if (selection) clearSelection(); },
    destroy: () => {
      loader.destroy();
      traceList.destroy();
      clearInterval(liveTimer);
      if (chart) chart.destroy();
    },
  };
}
