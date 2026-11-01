// Compare: two windows side by side, [before, after) and [after, until), named by
// marks (marks-and-compare.adoc#compare). The agent's compare, for people.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, fillOptions, panel, table, chip, serviceChip, markDialog, copyBlock, spinner, emptyState } from '../ui.js';
import { pageLoader } from '../page.js';
import { commandLine } from '../copyas.js';
import { oneLineSql, storedSql } from '../sql.js';
import { errorTypeColumn, messageColumn, serviceColumn, fitTable } from '../columns.js';
import { count, counted, dur, rate, apdex, time, windowLength } from '../format.js';

const VERDICTS = ['worse', 'new', 'same', 'better', 'gone'];

/** The verdict chip: the word first, so the colour is never alone. */
function verdictChip(verdict) {
  const v = VERDICTS.includes(verdict) ? verdict : 'same';
  return chip(v, { class: 'verdict verdict-' + v });
}

/** `before → after`, with `—` for the side that has no data; a `new` or `gone` row prints its one side alone. */
function beforeAfterCell(before, after, format, verdict) {
  const fmt = (v) => (v === null || v === undefined ? '—' : format(v));
  if (verdict === 'new') return h('span.ba', h('span.ba-after', fmt(after)));
  if (verdict === 'gone') return h('span.ba', h('span.ba-before', fmt(before)));
  return h('span.ba',
    h('span.ba-before', fmt(before)),
    h('span.ba-arrow', '→'),
    h('span.ba-after', fmt(after)));
}

/** One measure of a row's two sides, `before → after`. */
function sidesColumn(key, label, format) {
  const sideValue = (side) => (side ? side[key] : null);
  // Narrow enough for the tables to fit 1280 px: a pair that does not fit wraps its after value.
  return { key, label, align: 'right', width: '86px', render: (r) => beforeAfterCell(sideValue(r.before), sideValue(r.after), format, r.verdict) };
}

/** More than a fifth of where it was and at least 10 ms: Compare.java's bounds for a p95. */
const PARTS = 5;
const ABSOLUTE_MS = 10;

/** `to` grew past both bounds over `from`, as Compare.grew decides it, in whole fifths. */
function grew(from, to) {
  return PARTS * to > (PARTS + 1) * from && to - from >= ABSOLUTE_MS;
}

/** `to` shrank past both bounds under `from`, a fifth of `from`, as Compare.shrank decides it. */
function shrank(from, to) {
  return PARTS * to < (PARTS - 1) * from && from - to >= ABSOLUTE_MS;
}

/**
 * The API's own rule for errors and p95 (marks-and-compare.adoc#verdicts), as pages.adoc#compare
 * repeats it for the tiles, and the page's own for the Apdex, which the API gives no verdict.
 */
export function verdictOf(kind, before, after) {
  if (before == null || after == null) return 'same';
  if (kind === 'errors') return after > before ? 'worse' : after < before ? 'better' : 'same';
  if (kind === 'p95') {
    if (grew(before, after)) return 'worse';
    if (shrank(before, after)) return 'better';
    return 'same';
  }
  if (kind === 'apdex') {
    // The tile's own rule, as the API gives no Apdex verdict: compared as the tile prints them.
    const from = Number(apdex(before)), to = Number(apdex(after));
    return to < from ? 'worse' : to > from ? 'better' : 'same';
  }
  return 'same';
}

function compareTile(caption, before, after, format, verdict, note) {
  const fmt = (v) => (v === null || v === undefined ? '—' : format(v));
  return h('div.stat.cmp-tile', { class: 'is-' + (verdict || 'same') },
    h('div.cmp-tile-value',
      h('span.cmp-before', fmt(before)),
      h('span.cmp-arrow', '→'),
      h('span.cmp-after', fmt(after))),
    h('div.stat-caption', caption, note ? h('span.cmp-few', ' · ' + note) : null));
}

/** 5% of fewer requests than this is less than one request, so a p95 cannot set the slowest aside. */
const MIN_REQUESTS = 20;
const TOO_FEW = 'too few to judge';

/** A side too small to judge (pages.adoc#compare), the page's rule: the API's verdicts stay as they are. */
function tooFew(totals) {
  return totals.requests != null && totals.requests < MIN_REQUESTS;
}

/**
 * `Before 10:06:34–10:06:41 (7 s)`, a window of the API's. Its `to` is the last millisecond in the
 * window, one before the moment that ends it. `open` is a window that runs to now, which Live moves.
 */
function windowText(label, { from, to }, totals, open) {
  const end = to + 1;
  return h('span.cmp-window', label + ' ' + time(from) + '–' + (open ? 'now' : time(end)) + ' (' + windowLength(end - from),
    tooFew(totals) ? h('span.cmp-few', ', ' + counted(totals.requests, 'request') + ': ' + TOO_FEW) : null,
    ')');
}

/** `name · HH:mm:ss · service`, and the epoch when two marks share a name. */
function markOptions(marks) {
  const seen = new Map();
  for (const m of marks) seen.set(m.name, (seen.get(m.name) || 0) + 1);
  return marks.map((m) => ({
    mark: m,
    value: seen.get(m.name) > 1 ? String(m.at) : m.name,
    label: [m.name, time(m.at), m.service].filter(Boolean).join(' · '),
  }));
}

/**
 * What the selects offer and what of the hash stands. A server answers every pair or says why not,
 * so that is every mark. A recording answers the pairs it holds, and none with an Until
 * (ui.adoc#recording): a Before keeps the newest After held for it, and a Before with none leaves
 * the windows to the default pair.
 */
function offered(options, q) {
  const pairs = api.state.recordedPairs;
  if (!pairs) return { marks: options, befores: options, afters: () => options, untils: options, asked: q };
  const held = (test) => options.filter((o) => pairs.some((p) => test(p, o.value)));
  const afters = (before) => held((p, value) => p.before === before && p.after === value);
  const kept = afters(q.before);
  const after = kept.some((o) => o.value === q.after) ? q.after : (kept[0] || {}).value;
  return {
    marks: held((p, value) => p.before === value || p.after === value),
    befores: held((p, value) => p.before === value),
    afters,
    untils: [],
    asked: after ? { before: q.before, after, scope: q.scope } : {},
  };
}

/**
 * The pair the page takes when the URL names no window (pages.adoc#compare), from `options`
 * newest first: the two newest marks somebody made, or else the two newest `start` marks of one
 * service, its previous run and this one. Services that started together make no such pair.
 * `scope` is the service of a pair of `start` marks: a restart says nothing of the others' traffic.
 */
function defaultPair(options, service) {
  const isStart = (o) => o.mark.name === 'start';
  const made = options.filter((o) => !isStart(o));
  if (made.length >= 2) return { before: made[1].value, after: made[0].value, scope: '' };
  const named = options.find((o) => o.mark.service);
  const owner = service || (named ? named.mark.service : null);
  const [after, before] = options.filter((o) => isStart(o) && o.mark.service === owner);
  return before ? { before: before.value, after: after.value, scope: owner } : { before: '', after: '', scope: '' };
}

export function render(root, ctx) {
  let data = null;
  let built = false;
  let writingDefaultSelectors = false;

  const beforeSelect = h('select', { 'aria-label': 'Before' });
  const afterSelect = h('select', { 'aria-label': 'After' });
  const untilSelect = h('select', { 'aria-label': 'Until' });
  const compareBtn = h('button.btn.btn-primary', { type: 'button', onclick: () => apply() }, 'Compare');
  const untilLabel = h('label', h('span', 'Until'), untilSelect);
  untilLabel.hidden = !!api.state.recordedPairs;

  const bar = h('div.querybar.cmp-bar',
    h('label', h('span', 'Before'), beforeSelect),
    h('label', h('span', 'After'), afterSelect),
    untilLabel,
    compareBtn);

  const windows = h('div.cmp-windows');
  windows.hidden = true;
  const tiles = h('div.stat-row.cmp-tiles');
  const body = h('div', spinner());
  const page = h('div', { style: { display: 'grid', gap: 'var(--gap)' } },
    panel({ class: 'cmp-panel' }, bar, windows), tiles, body);
  root.appendChild(page);

  function apply() {
    const q = ctx.query();
    const samePair = beforeSelect.value === q.before && afterSelect.value === q.after;
    router.setQuery({
      before: beforeSelect.value,
      after: afterSelect.value,
      until: untilSelect.value,
      // Another mark is a choice of the windows, and the traffic is the top bar's again.
      scope: samePair ? q.scope : '',
    }, { defaults: { until: 'now' } });
    load();
  }

  /** The three selects, and the default pair for a window the hash does not name. */
  function paintSelects() {
    const q = ctx.query();
    const { marks, befores, afters, untils, asked } = offered(markOptions(api.state.marks || []), q);
    const fillMarkSelect = (node, chosen, list, extra) => {
      // a selector from the hash that no mark carries is still shown, as it was typed
      const known = list.some((o) => o.value === chosen);
      const typed = chosen && !known && chosen !== 'now' ? [[chosen, chosen]] : [];
      // rebuilt only when the marks changed, so a Live tick leaves an open list alone
      fillOptions(node, [...extra, ...list.map((o) => [o.value, o.label]), ...typed]);
      node.value = chosen || '';
    };
    const pair = defaultPair(marks, api.state.service);
    const before = asked.before || pair.before;
    const after = asked.after || pair.after;
    const until = asked.until || 'now';
    // The default pair's service, which the URL keeps with the pair; the top bar's goes first.
    const scope = api.state.service ? '' : (asked.before || asked.after ? asked.scope || '' : pair.scope);
    fillMarkSelect(beforeSelect, before, befores, []);
    fillMarkSelect(afterSelect, after, afters(before), []);
    fillMarkSelect(untilSelect, until, untils, [['now', 'now']]);
    const hasBothMarks = !!(before && after);
    compareBtn.disabled = !hasBothMarks;
    // the default pair is a choice like any other: it belongs in the URL, and what a recording
    // does not hold goes from it, as its `live=` does (ui.adoc#recording)
    if (hasBothMarks && (q.before !== before || q.after !== after || (q.until || 'now') !== until)) {
      writingDefaultSelectors = true;
      router.setQuery({ before, after, until, scope }, { defaults: { until: 'now' } });
      writingDefaultSelectors = false;
    }
    return { before, after, until: until === 'now' ? '' : until, scope, hasBothMarks };
  }

  function needMarks() {
    windows.hidden = true;
    tiles.hidden = true;
    built = false;
    const listed = (api.state.marks || []).length >= 2;
    fill(body, panel({}, emptyState(
      'Compare needs two marks: one before the change and one after it. Mark a moment, exercise the application, change the code, mark again.'
        + (listed ? ' Or choose two from the lists above.' : ''),
      h('div', { style: { display: 'grid', gap: '10px', justifyItems: 'center', width: 'min(640px, 100%)' } },
        h('button.btn.btn-primary', { type: 'button', onclick: () => markDialog({ onDone: () => loadMarks() }) }, 'Mark this moment'),
        copyBlock(commandLine('mark before'))))));
  }

  // --- the tables ---------------------------------------------------------

  const endpointColumns = [
    { key: 'verdict', label: '', width: '70px', render: (r) => verdictChip(r.verdict) },
    {
      key: 'name', label: 'Endpoint', cls: 'wide',
      render: (r) => h('span.row', { style: { gap: '8px' } },
        h('span.cell-ellipsis', { title: r.name }, r.name), serviceChip(r.service)),
    },
    sidesColumn('calls', 'Calls', count),
    sidesColumn('errors', 'Errors', count),
    sidesColumn('p50Ms', 'p50', dur),
    sidesColumn('p95Ms', 'p95', dur),
    sidesColumn('maxMs', 'max', dur),
    sidesColumn('dbCallsPerRequest', 'db calls / req', rate),
    sidesColumn('dbMsPerRequest', 'db ms / req', dur),
  ];

  const queryColumns = [
    { key: 'verdict', label: '', width: '70px', render: (r) => verdictChip(r.verdict) },
    {
      key: 'statement', label: 'Statement', cls: 'wide',
      render: (r) => h('span.row', { style: { gap: '8px' } },
        h('span.cell-ellipsis.mono', { title: storedSql(r.statement, r.statementCut) }, oneLineSql(r.statement || '')), serviceChip(r.service)),
    },
    sidesColumn('calls', 'Calls', count),
    sidesColumn('callsPerRequest', 'Calls / req', rate),
    sidesColumn('p95Ms', 'p95', dur),
    sidesColumn('totalMs', 'Total', dur),
  ];

  const errorColumns = [
    { key: 'verdict', label: '', width: '70px', render: (r) => verdictChip(r.verdict) },
    errorTypeColumn({ width: '220px' }),
    messageColumn(160),
    serviceColumn('130px'),
    { key: 'count', label: 'Count', align: 'right', width: '110px', render: (r) => beforeAfterCell(r.before, r.after, count, r.verdict) },
  ];

  const nodes = {};

  function paintTable(key, title, columns, rows, opts) {
    if (!nodes[key]) {
      const node = table(columns, { ...opts, rows });
      fitTable(node, columns);
      nodes[key] = { table: node, panel: panel({ title }, node) };
    } else {
      nodes[key].table.setRows(rows);
    }
    return nodes[key].panel;
  }

  function paint(chosen) {
    const totals = (data && data.totals) || {};
    const before = totals.before || {};
    const after = totals.after || {};
    // A side with no request has no p95 and no rate (the API's null and 0): it reads — and has no verdict.
    const p95Of = (side) => (side.requests ? side.p95Ms : null);
    const rateOf = (side) => (side.requests ? side.rps : null);
    const p95Before = p95Of(before), p95After = p95Of(after);
    const few = tooFew(before) || tooFew(after);
    // A p95 and an Apdex estimate the whole, so a side too small has them unjudged. Errors are counted.
    const estimate = (caption, kind, from, to, format) =>
      compareTile(caption, from, to, format, few ? 'same' : verdictOf(kind, from, to), few ? TOO_FEW : null);
    windows.hidden = false;
    fill(windows,
      chosen.scope ? 'Traffic of ' + chosen.scope + ' · ' : null,
      windowText('Before', data.before, before, false), ' · ',
      windowText('After', data.after, after, !chosen.until));
    tiles.hidden = false;
    fill(tiles,
      compareTile('requests', before.requests, after.requests, count, 'same'),
      compareTile('requests per second', rateOf(before), rateOf(after), (v) => rate(v) + '/s', 'same'),
      compareTile('errors', before.errors, after.errors, count, verdictOf('errors', before.errors, after.errors)),
      estimate('p95', 'p95', p95Before, p95After, dur),
      estimate('apdex', 'apdex', before.apdex, after.apdex, apdex));

    const endpoints = paintTable('endpoints', 'Endpoints', endpointColumns, (data && data.endpoints) || [], {
      rowKey: (r) => r.endpointId,
      onRowClick: (r) => router.openDetail('endpoints', r.endpointId),
      empty: 'No endpoint in either window.',
    });
    const queries = paintTable('queries', 'Queries', queryColumns, (data && data.queries) || [], {
      rowKey: (r) => r.queryId,
      onRowClick: (r) => router.openDetail('queries', r.queryId),
      empty: 'No query in either window.',
    });
    const errors = paintTable('errors', 'Errors', errorColumns, (data && data.errors) || [], {
      rowKey: (r) => r.errorId,
      onRowClick: (r) => router.openDetail('errors', r.errorId),
      empty: 'No error in either window.',
    });
    if (!built) {
      built = true;
      fill(body, h('div', { style: { display: 'grid', gap: 'var(--gap)' } }, endpoints, queries, errors));
    }
  }

  // Newest wins: a slow answer to the selectors before the last change never paints over it.
  const loader = pageLoader({
    fetch: (chosen) => api.compare({ before: chosen.before, after: chosen.after, until: chosen.until || undefined }, { service: chosen.scope || null }),
    paint: (res, chosen) => { data = res; paint(chosen); },
    body,
    retry: () => load(),
    onError: () => {
      delete nodes.endpoints; delete nodes.queries; delete nodes.errors;
      built = false;
      windows.hidden = true;
      tiles.hidden = true;
    },
  });

  function load() {
    if (writingDefaultSelectors) return;
    const chosen = paintSelects();
    if (!chosen.hasBothMarks) { needMarks(); return; }
    loader.load(chosen);
  }

  for (const select of [beforeSelect, afterSelect, untilSelect]) {
    select.addEventListener('change', () => apply());
  }

  // The page reads the marks from the shared state, which the shell fetches on a route
  // change and a Live tick only: the page fetches them itself when it opens (they may
  // still be in flight) and after its own Mark button made one.
  function loadMarks() {
    return api.marks().then((res) => {
      if (loader.isDestroyed()) return;
      api.state.marks = res.marks || api.state.marks;
      load();
    }).catch(() => { if (!loader.isDestroyed()) load(); });
  }

  loadMarks();

  return {
    refresh: () => { if (!loader.isDestroyed()) load(); },
    destroy: loader.destroy,
  };
}
