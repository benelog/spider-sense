// One service: resource header, RED charts, endpoints, top queries and errors,
// dependencies and the resource attributes.

import * as api from '../api.js';
import * as router from '../router.js';
import {
  h, fill, icon, panel, table, chip, methodChip, statusBar, comparator, sortFromQuery, nextSort, categoryIcon,
  spinner, serviceVar,
} from '../ui.js';
import { pageLoader, skeleton } from '../page.js';
import { histogramBars, apdexCell } from '../buckets.js';
import { statTiles, redCharts } from '../widgets.js';
import { statementColumn, errorTypeColumn, messageColumn, seenColumn, durationColumn, countColumn, fitTable } from '../columns.js';
import { count, rate, rel, bothTimes } from '../format.js';

/** The endpoints table. */
function endpointTable(rows, sortState, onSort) {
  const columns = [
    { key: 'method', label: 'Method', width: '70px', render: (e) => methodChip(e.method) || h('span.muted', '-') },
    { key: 'route', label: 'Endpoint', cls: 'wide', render: (e) => h('span.cell-ellipsis', { title: e.name }, e.route || e.name) },
    countColumn('calls', 'Calls', '60px'),
    { key: 'rps', label: 'rps', align: 'right', width: '54px', render: (e) => rate(e.rps || 0) },
    { key: 'apdex', label: 'Apdex', align: 'right', width: '60px', render: (e) => apdexCell(e.apdex) },
    durationColumn('avgMs', 'avg', '64px'),
    durationColumn('p50Ms', 'p50', '64px'),
    durationColumn('p95Ms', 'p95', '64px'),
    durationColumn('p99Ms', 'p99', '64px'),
    durationColumn('maxMs', 'max', '64px'),
    { key: 'errors', label: 'Errors', align: 'right', width: '58px', render: (e) => (e.errors ? h('span.bad', count(e.errors)) : h('span.muted', '0')) },
    { key: 'statusCodes', label: 'Status', sortable: false, width: '82px', render: (e) => statusBar(e.statusCodes) },
    durationColumn('totalMs', 'Total time', '86px'),
  ];
  const opts = {
    rowKey: (e) => e.endpointId,
    onRowClick: (e) => router.openDetail('endpoints', e.endpointId),
    empty: 'No endpoint in this window.',
  };
  return fitTable(table(columns, { ...opts, rows, sort: sortState, onSort }), columns);
}

export function render(root, ctx) {
  const name = ctx.params.name;
  let sort = sortFromQuery(ctx.query(), 'totalMs');
  let endpoints = [];
  let endpointNode = null;

  ctx.setTitle(name);

  const head = h('div.trace-head');
  const headPanel = panel({}, head);
  const statsRow = h('div.stat-row');
  const red = redCharts();
  const endpointBody = h('div', spinner());
  const endpointPanel = panel({ title: 'Endpoints' }, endpointBody);
  const queriesBody = h('div');
  const errorsBody = h('div');
  const half = h('div.grid-2',
    panel({ title: 'Top queries', actions: h('a.link-btn', router.link('/queries', { service: name }), 'All queries') }, queriesBody),
    panel({ title: 'Top errors', actions: h('a.link-btn', router.link('/errors', { service: name }), 'All errors') }, errorsBody));
  const depsBody = h('div');
  const depsPanel = panel({ title: 'Dependencies' }, depsBody);
  const resourceBody = h('div');
  const resourcePanel = h('section.panel',
    h('details.collapsible', h('summary', 'Resource attributes'), resourceBody));

  const layout = skeleton(root, () => [headPanel, statsRow, red, endpointPanel, half, depsPanel, resourcePanel]);

  function paintHead(summary, resource) {
    const attrs = resource || {};
    fill(head,
      h('div.row', { style: { gap: '10px' } },
        h('span.dot.service-dot.large', { style: { background: serviceVar(name) } }),
        h('b', { style: { fontSize: '15px' } }, name),
        summary.embedded ? chip('embedded', { class: 'chip-accent' }) : null,
        summary.language ? chip(summary.language) : null,
        attrs['process.runtime.name'] ? chip(attrs['process.runtime.name'] + ' ' + (attrs['process.runtime.version'] || '')) : null,
        attrs['host.name'] ? chip(attrs['host.name'], { title: 'host.name' }) : null,
        attrs['process.pid'] ? chip('pid ' + attrs['process.pid']) : null),
      h('div.row', { style: { marginLeft: 'auto', gap: '12px' } },
        h('span.muted', { style: { fontSize: '11px' }, title: bothTimes(summary.lastSeen) }, 'last seen ' + rel(summary.lastSeen)),
        summary.hasJvm ? h('a.btn', { href: router.href('/jvm', { ...api.sharedQuery(), service: name }) }, icon('jvm'), 'JVM') : null,
        h('a.btn', { href: router.href('/traces', { ...api.sharedQuery(), service: name }) }, icon('trace'), 'Traces'),
        histogramBars(summary.histogram, { compact: true })));
  }

  function sortedEndpoints() {
    return endpoints.slice().sort(comparator(sort, { route: (e) => e.route || e.name }));
  }

  /** The rows are here, so the hash only records the sort, and the table stays (ui.adoc#accessibility). */
  function onSort(key) {
    sort = nextSort(sort, key);
    router.setQuery({ sort: key, dir: sort.dir }, { quiet: true });
    paintEndpoints();
  }

  function paintEndpoints() {
    if (!endpointNode) {
      endpointNode = endpointTable(sortedEndpoints(), sort, onSort);
      fill(endpointBody, endpointNode);
    } else {
      endpointNode.setRows(sortedEndpoints(), sort);
    }
  }

  // The three tables under the endpoints are built once, and a Live refresh gives them new
  // rows, so a focused row and a scrolled table survive it (ui.adoc#live-refresh).
  const queryColumns = [
    statementColumn(140),
    countColumn('calls', 'Calls', '58px'),
    durationColumn('avgMs', 'avg', '66px'),
    durationColumn('p95Ms', 'p95', '66px'),
    durationColumn('totalMs', 'Total', '74px'),
  ];
  const queriesTable = fitTable(table(queryColumns, {
    rowKey: (q) => q.queryId,
    onRowClick: (q) => router.openDetail('queries', q.queryId),
    empty: 'No database call in this window.',
  }), queryColumns);
  fill(queriesBody, queriesTable);

  const errorColumns = [
    errorTypeColumn({ short: true, width: '204px' }),
    messageColumn(90),
    { key: 'count', label: 'Count', align: 'right', width: '48px', render: (e) => h('span.bad', count(e.count)) },
    seenColumn('lastSeen', 'Last seen', '80px'),
  ];
  const errorsTable = fitTable(table(errorColumns, {
    rowKey: (e) => e.errorId,
    onRowClick: (e) => router.openDetail('errors', e.errorId),
    empty: 'No error in this window.',
  }), errorColumns, 160);
  fill(errorsBody, errorsTable);

  const depColumns = [
    { key: 'kind', label: 'Kind', sortable: false, width: '96px', render: (d) => h('span.row', { style: { gap: '6px' } }, icon(categoryIcon(d.kind)), d.kind) },
    { key: 'target', label: 'Target', sortable: false, cls: 'wide', render: (d) => h('span.cell-ellipsis.mono', { title: d.target }, d.target) },
    countColumn('calls', 'Calls'),
    { key: 'errors', label: 'Errors', align: 'right', width: '66px', render: (d) => (d.errors ? h('span.bad', count(d.errors)) : h('span.muted', '0')) },
    durationColumn('avgMs', 'avg'),
    durationColumn('p95Ms', 'p95'),
  ];
  const depsTable = fitTable(table(depColumns, {
    rowKey: (d) => d.kind + '|' + d.target,
    empty: 'This service called nothing else in this window.',
  }), depColumns);
  fill(depsBody, depsTable);

  function paintResource(resource) {
    const entries = Object.entries(resource || {});
    fill(resourceBody, h('div', { style: { padding: '0 14px 14px' } },
      entries.length
        ? h('dl.kv', entries.map(([k, v]) => [h('dt', k), h('dd', String(v))]))
        : h('span.muted', 'No resource attribute.')));
  }

  const loader = pageLoader({
    fetch: () => api.service(name),
    paint: (data) => {
      layout.build();
      paintHead(data.service || {}, data.resource);
      fill(statsRow, statTiles(data.service || {}, (api.state.status || {}).thresholds));
      red.syncMode();
      red.apply(data.series || {});
      endpoints = data.endpoints || [];
      paintEndpoints();
      queriesTable.setRows(data.queries || []);
      errorsTable.setRows(data.errors || []);
      depsTable.setRows(data.dependencies || []);
      paintResource(data.resource);
    },
    body: layout,
  });

  loader.load();
  return { refresh: loader.load, destroy: () => { loader.destroy(); red.destroy(); } };
}
