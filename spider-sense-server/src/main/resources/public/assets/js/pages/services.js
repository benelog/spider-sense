// Services list: one sortable table.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, panel, table, chip, serviceVar, comparator, sortFromQuery, nextSort, spinner, noDataYet, seedServices } from '../ui.js';
import { pageLoader } from '../page.js';
import { sparkline } from '../charts.js';
import { apdexCell, ERROR_RATE_BAD } from '../buckets.js';
import { seenColumn, durationColumn, countColumn, fitTable } from '../columns.js';
import { rate, pct, dur, ifRequests, isQuiet } from '../format.js';

export function render(root, ctx) {
  let rows = [];
  let sort = sortFromQuery(ctx.query(), 'requests');
  let node = null;

  const body = h('div', spinner());
  root.appendChild(panel({ title: 'Services' }, body));

  const columns = [
    {
      key: 'name', label: 'Service', cls: 'wide',
      render: (s) => h('div.row', { style: { gap: '8px' } },
        h('span.dot.service-dot', { style: { background: serviceVar(s.name) } }),
        h('b.cell-ellipsis', { title: s.name }, s.name),
        s.embedded ? chip('embedded', { class: 'chip-accent' }) : null),
    },
    { key: 'language', label: 'Language', width: '88px', render: (s) => (s.language ? chip(s.language) : h('span.muted', 'unknown')) },
    countColumn('requests', 'Requests', '78px'),
    // A service with no request in the window reads - for what needs one (pages.adoc#services).
    { key: 'rps', label: 'rps', align: 'right', width: '56px', render: (s) => ifRequests(s, () => rate(s.rps || 0)) },
    { key: 'errorRate', label: 'Errors', align: 'right', width: '60px', render: (s) => h('span', { class: s.errorRate > ERROR_RATE_BAD ? 'bad' : '' }, ifRequests(s, () => pct(s.errorRate || 0))) },
    { key: 'apdex', label: 'Apdex', align: 'right', width: '60px', render: (s) => apdexCell(s.apdex) },
    durationColumn('p50Ms', 'p50', '70px', { render: (s) => ifRequests(s, () => dur(s.p50Ms)) }),
    durationColumn('p95Ms', 'p95', '70px', { render: (s) => ifRequests(s, () => dur(s.p95Ms)) }),
    durationColumn('p99Ms', 'p99', '70px', { render: (s) => ifRequests(s, () => dur(s.p99Ms)) }),
    { key: 'spark', label: 'Requests over time', sortable: false, width: '132px', render: (s) => sparkline(s.sparkline || [], { color: serviceVar(s.name), label: s.name + ' requests per bucket' }) },
    seenColumn('lastSeen', 'Last seen', '84px'),
  ];

  const opts = {
    rowKey: (s) => s.name,
    onRowClick: (s) => router.openDetail('services', s.name),
    empty: 'No service has reported in this window.',
  };

  /** The sort the viewer chose, with the services that sent nothing in the window after the rest. */
  function sorted() {
    const { from } = api.windowFor();
    const ordered = rows.slice().sort(comparator(sort));
    return [...ordered.filter((s) => !isQuiet(s, from)), ...ordered.filter((s) => isQuiet(s, from))];
  }

  /** The rows are here, so the hash only records the sort, and the table stays (ui.adoc#accessibility). */
  function onSort(key) {
    sort = nextSort(sort, key);
    router.setQuery({ sort: key, dir: sort.dir }, { quiet: true });
    paint();
  }

  function paint() {
    if (!node) {
      node = fitTable(table(columns, { ...opts, rows: sorted(), sort, onSort }), columns);
      fill(body, node);
    } else {
      node.setRows(sorted(), sort);
    }
  }

  const loader = pageLoader({
    fetch: () => api.services(),
    paint: (res) => {
      rows = res.services || [];
      seedServices(rows.map((s) => s.name));
      if (!rows.length) {
        node = null;
        fill(body, noDataYet('No service has sent anything yet.'));
        return;
      }
      paint();
    },
    body,
    onError: () => { node = null; },
  });

  loader.load();
  return { refresh: loader.load, destroy: loader.destroy };
}
