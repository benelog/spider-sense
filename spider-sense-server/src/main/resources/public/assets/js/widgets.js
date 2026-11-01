// The widgets more than one page shows, so that a page module is only a page: the trace table,
// the Overview's stat tiles, the RED charts, a finding's severity dot, kind chip and target, and
// a query group's schema block.

import * as api from './api.js';
import * as router from './router.js';
import { h, table, icon, chip, stat, serviceChip, statusChip, durationBar } from './ui.js';
import { chartBox } from './charts.js';
import { fitTable } from './columns.js';
import { chartModeSwitch, throughputSpec } from './throughput.js';
import { apdexClass, ERROR_RATE_BAD, DEFAULT_SLOW_REQUEST_MS } from './buckets.js';
import { dur, count, rate, pct, apdex, time, bothTimes, shortId, ifRequests } from './format.js';

// --- traces ---------------------------------------------------------------

/**
 * The trace table of the Traces, Endpoint, Query, Error and Scatter pages. With `opts.match`,
 * `{ label, title }`, the rows are the slowest of a group and carry `matchMs`, the group's own
 * span they are ordered by: it is a column of its own before the trace's Duration, and the
 * bar is drawn on it (pages.adoc#endpoints). On a page of one service `opts.service()` names it,
 * and a row leaves its chip out. `opts.wideMin` is fitTable's.
 */
export function traceTable(rows, opts = {}) {
  const match = opts.match || null;
  const scaled = match ? 'matchMs' : 'durationMs';
  const durationScale = { max: 0 };
  const rescale = (nextRows) => { durationScale.max = nextRows.reduce((m, r) => Math.max(m, r[scaled] || 0), 0); };
  rescale(rows);
  const otherServices = (r) => (r.services || []).filter((s) => !opts.service || s !== opts.service());
  const columns = [
    // Wide enough for the longest time, `Oct 12 14:03:22`.
    { key: 'start', label: 'Time', sortable: false, width: '116px', render: (r) => h('span.mono', { title: bothTimes(r.start) }, time(r.start)) },
    {
      key: 'rootName', label: 'Root', sortable: false, cls: 'wide',
      render: (r) => {
        // The name alone is all a trace recorded before `rootSummary` carries.
        const name = r.rootSummary || r.rootName;
        const services = otherServices(r);
        return h('div.trace-root',
          h('b.cell-ellipsis', { title: name }, name),
          services.length ? h('div.row', { style: { gap: '4px' } },
            services.slice(0, 3).map((s) => serviceChip(s)),
            services.length > 3 ? h('span.muted', '+' + (services.length - 3)) : null) : null);
      },
    },
    match ? {
      key: 'matchMs', label: match.label, align: 'right', sortable: false, width: '96px',
      render: (r) => h('div.duration-cell', { title: match.title },
        h('span', dur(r.matchMs)),
        durationBar(r.matchMs, durationScale.max, null)),
    } : null,
    {
      key: 'durationMs', label: 'Duration', align: 'right', sortable: false, width: match ? '72px' : '96px',
      render: (r) => (match
        ? h('span', { class: r.error ? 'bad' : r.slow ? 'warned' : '', title: 'The whole trace' }, dur(r.durationMs))
        : h('div.duration-cell',
          h('span', { class: r.error ? 'bad' : r.slow ? 'warned' : '' }, dur(r.durationMs)),
          durationBar(r.durationMs, durationScale.max, r.error ? 'err' : r.slow ? 'slow' : null))),
    },
    { key: 'spanCount', label: 'Spans', align: 'right', sortable: false, width: '50px', render: (r) => count(r.spanCount) },
    { key: 'dbCount', label: 'DB', align: 'right', sortable: false, width: '40px', render: (r) => (r.dbCount ? count(r.dbCount) : h('span.muted', '-')) },
    { key: 'httpStatus', label: 'Status', align: 'right', sortable: false, width: '52px', render: (r) => statusChip(r.httpStatus) },
    {
      key: 'marks', label: '', sortable: false, width: '54px',
      render: (r) => h('span.row', { style: { gap: '4px' } },
        r.error ? h('span.marker.err', { title: 'Error' }, icon('bolt')) : null,
        r.slow ? h('span.marker.slow', { title: 'Slow request' }, icon('turtle')) : null),
    },
  ].filter(Boolean);
  if (opts.showId) {
    columns.splice(1, 0, { key: 'traceId', label: 'Trace', sortable: false, width: '92px', render: (r) => h('span.mono.muted', { title: r.traceId }, shortId(r.traceId)) });
  }
  const rowOpts = {
    rowKey: (r) => r.traceId,
    rowClass: (r) => (r.error ? 'is-error' : r.slow ? 'is-slow' : ''),
    onRowClick: opts.onRowClick || ((r) => router.openDetail('traces', r.traceId)),
    empty: opts.empty || 'No trace matches this window and filter.',
  };
  // The Root column takes what the others leave, since a summary with a URL needs it beside its
  // chips, and keeps the 320 px a wide column has in a table that does not fit, or the `wideMin`
  // of a narrower panel.
  const node = fitTable(table(columns, { rows, ...rowOpts }), columns, opts.wideMin ?? 320);
  /** Replace the rows in place: scroll position and the sort header survive. */
  const setRows = node.setRows;
  node.setRows = (nextRows) => { rescale(nextRows); return setRows(nextRows); };
  return node;
}

// --- a service's numbers and charts --------------------------------------

/**
 * The seven tiles of pages.adoc#overview item 1; the Service page shows the same row. With
 * `opts.links` each tile but Apdex links to the page behind its number: the requests and the
 * rate to the traces, the error rate to the errors, the percentiles to the scatter.
 */
export function statTiles(totals, thresholds, opts = {}) {
  const t = totals || {};
  const slow = (thresholds && thresholds.slowRequestMs) || DEFAULT_SLOW_REQUEST_MS;
  const to = (path, title) => (opts.links ? { href: router.href(path, api.sharedQuery()), title } : {});
  const traces = to('/traces', 'Open the traces');
  const scatter = to('/scatter', 'Open the scatter');
  return [
    stat(count(t.requests), 'total', 'requests', traces),
    stat(apdex(t.apdex), '', 'apdex', { class: apdexClass(t.apdex), title: 'Apdex, T = ' + dur(slow) }),
    stat(ifRequests(t, () => pct(t.errorRate || 0)), '', 'error rate', { class: t.errorRate > ERROR_RATE_BAD ? 'is-bad' : '', ...to('/errors', 'Open the errors') }),
    stat(ifRequests(t, () => dur(t.p50Ms)), '', 'p50', scatter),
    stat(ifRequests(t, () => dur(t.p95Ms)), '', 'p95', { class: t.p95Ms > slow ? 'is-warn' : '', ...scatter }),
    stat(ifRequests(t, () => dur(t.p99Ms)), '', 'p99', scatter),
    stat(ifRequests(t, () => rate(t.rps || 0)), '/s', 'requests per second', traces),
  ];
}

/**
 * The three RED charts of the Service and Endpoint pages. The first carries the
 * Requests | Load switch; `chart` in the hash query wins, Load is the default here.
 */
export function redCharts() {
  let lastSeries = {};
  const modeSwitch = chartModeSwitch('load', () => node.apply(lastSeries));
  const charts = [
    chartBox({ title: 'Requests and errors', actions: modeSwitch }),
    chartBox({ title: 'Response time' }),
    chartBox({ title: 'Error rate' }),
  ];
  const node = h('div.grid-3', charts.map((c) => c.node));

  /** A same-page hash change only calls refresh(), so `chart` is re-read here. */
  node.syncMode = () => modeSwitch.sync();

  node.apply = (series) => {
    lastSeries = series;
    const t = series.t || [];
    const specs = [
      throughputSpec(series, modeSwitch.value(), { height: 160 }),
      {
        height: 160, t,
        series: [
          { label: 'p50', values: series.p50Ms || [], color: 'series5', type: 'line', scale: 'ms', width: 1.6 },
          { label: 'p95', values: series.p95Ms || [], color: 'accent', type: 'line', scale: 'ms', width: 2 },
          { label: 'p99', values: series.p99Ms || [], color: 'warn', type: 'line', scale: 'ms', width: 1.6, dash: [4, 3] },
        ],
        axes: [{ scale: 'ms', label: 'ms' }],
      },
      {
        height: 160, t,
        series: [{
          label: 'Error rate', legendLabel: 'Errors as a share of requests',
          values: errorRate(series), color: 'err', type: 'area', scale: 'pct', width: 2,
        }],
        axes: [{ scale: 'pct', label: '%' }],
      },
    ];
    specs.forEach((spec, i) => charts[i].show(spec));
  };
  node.destroy = () => charts.forEach((c) => c.destroy());
  return node;
}

function errorRate(series) {
  const req = series.requests || [];
  const err = series.errors || [];
  return req.map((r, i) => (r ? ((err[i] || 0) / r) * 100 : null));
}

// --- findings -------------------------------------------------------------

const KIND_LABEL = {
  regression: 'regression',
  error: 'error',
  'log-error': 'log error',
  'n-plus-one': 'n+1',
  'n-plus-one-http': 'n+1 http',
  'slow-query': 'slow query',
  'slow-endpoint': 'slow endpoint',
  'slow-job': 'slow job',
  'slow-external': 'slow external',
  'pool-exhausted': 'pool',
  'gc-pause': 'gc pause',
  'heap-pressure': 'heap',
  'thread-growth': 'threads',
};

/** Every kind, in the order the Findings page's chips list them. */
export const KINDS = Object.keys(KIND_LABEL);

export function kindLabel(kind) {
  return KIND_LABEL[kind] || kind;
}

export function severityDot(severity) {
  const s = severity || 'low';
  return h('span.sev-dot', { class: 'sev-' + s, title: s + ' severity' });
}

export function kindChip(kind) {
  return chip(kindLabel(kind), { class: 'chip-kind', title: kind });
}

/**
 * Where a finding points: its subject's page, and the first evidence trace when the
 * subject has no page of its own (a job) or names nothing (pages.adoc#findings).
 * `label` names the destination, for the button that goes there.
 */
export function findingTarget(finding, shared = api.sharedQuery()) {
  const subject = finding.subject || {};
  if (subject.endpointId) return { path: router.detailPath('endpoints', subject.endpointId), query: shared, label: 'Endpoint' };
  if (subject.queryId) return queryTarget(finding, shared);
  if (subject.errorId) return { path: router.detailPath('errors', subject.errorId), query: shared, label: 'Error' };
  if (subject.pool || subject.jvm) return { path: '/jvm', query: { ...shared, service: finding.service || shared.service }, label: 'JVM' };
  if (subject.logger) {
    return {
      path: '/logs',
      query: { ...shared, service: finding.service || shared.service, severity: 'ERROR', q: subject.logger },
      label: 'Logs',
    };
  }
  const trace = (finding.traces || [])[0];
  if (trace) return { path: router.detailPath('traces', trace), query: shared, label: 'Trace' };
  return null;
}

/**
 * The query page of a finding that names a statement, or null: an N+1 points at its endpoint
 * first, and this is the second place it leads to (pages.adoc#findings).
 */
export function queryTarget(finding, shared = api.sharedQuery()) {
  const queryId = (finding.subject || {}).queryId;
  return queryId ? { path: router.detailPath('queries', queryId), query: shared, label: 'Query' } : null;
}

export function goToFinding(finding) {
  const target = findingTarget(finding);
  if (target) router.go(target.path, target.query);
}

/**
 * The schema block under the statement (findings.adoc#schema), as the
 * text rendering has it: one line per table, then one line for the columns.
 *
 * <p>Nothing is computed here. The tables, the predicates and the unindexed columns
 * are the ones the API carries, so the page and the CLI say the same thing; a
 * finding whose block is null shows nothing.
 */
export function schemaLines(schema) {
  if (!schema) return null;
  const predicates = schema.predicates || [];
  const unindexed = schema.unindexed || [];
  return h('div.f-schema.mono',
    (schema.tables || []).map((t) => h('div.f-schema-line',
      h('span.muted', 'indexes ' + t.table + ': '),
      (t.indexes || []).length
        ? (t.indexes || []).map((index, i) => h('span',
          i ? ', ' : null,
          (index.name || '') + ' (' + (index.columns || []).join(', ') + ')',
          index.unique ? h('span.muted', ' unique') : null))
        : h('span.muted', 'none'))),
    h('div.f-schema-line',
      h('span.muted', 'predicates: '),
      predicates.length
        ? [predicates.join(', '),
          h('span.muted', '; unindexed: '),
          unindexed.length ? h('span.accent', unindexed.join(', ')) : h('span.muted', 'none')]
        : h('span.muted', 'none')));
}
