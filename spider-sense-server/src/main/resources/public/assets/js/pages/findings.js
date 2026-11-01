// Findings: what is worth fixing in this window, the agent's first answer (findings.adoc),
// as a table whose rows open into the evidence behind them.

import * as api from '../api.js';
import * as router from '../router.js';
import { h, fill, panel, table, chip, serviceChip, copyBlock, spinner, noDataYet, formDialog, errorText, toast, breakdownBar, breakdownLead, renderList, BREAKDOWN_BUCKETS } from '../ui.js';
import { formatSql, storedSql } from '../sql.js';
import { count, counted, dur, rate, pct, apdex, bytes, time, bothTimes, truncate, shortId } from '../format.js';
import { codeFrames } from '../frames.js';
import { copyButtons, cliLine } from '../copyas.js';
import { pageLoader } from '../page.js';
import { severityDot, kindChip, kindLabel, KINDS, findingTarget, queryTarget, schemaLines } from '../widgets.js';
import { fitTable } from '../columns.js';

/** The dot and the word, so the severity is not carried by colour alone. */
export function severityMark(severity) {
  const s = severity || 'low';
  return h('span.sev-mark', severityDot(s), h('span.sev-word', s));
}

/**
 * Whether a finding is listed last and dimmed: acknowledged, or resolved and not
 * back since (findings.adoc#resolutions).
 */
export function isSetAside(finding) {
  return !!finding.ack || (!!finding.resolution && finding.kind !== 'regression');
}

/**
 * The severity cell of a row: `acked` in place of the word for an acknowledged
 * finding, `resolved` for a resolved one that has not come back, with the note
 * as its title (pages.adoc#findings).
 */
function severityCell(finding) {
  if (finding.ack) {
    return h('span.sev-mark', { title: finding.ack.note || finding.severity + ' severity, acknowledged' },
      severityDot(finding.severity), h('span.sev-word', 'acked'));
  }
  if (isSetAside(finding)) {
    return h('span.sev-mark', { title: finding.resolution.note || finding.severity + ' severity, resolved' },
      severityDot(finding.severity), h('span.sev-word', 'resolved'));
  }
  return severityMark(finding.severity);
}

const STATE_TITLE = {
  new: 'not in the run before the last restart of its service',
  ongoing: 'also in the run before the last restart of its service',
  regressed: 'resolved, and back since',
};

/** `new`, `ongoing` or `regressed`, as a chip (pages.adoc#findings). */
export function stateChip(state) {
  if (!state) return null;
  return chip(state, { class: 'chip-state state-' + state, title: STATE_TITLE[state] || state });
}

/**
 * The groups of chips above the table (pages.adoc#findings). `key` is the group's key in the hash
 * query, `of` a finding's value in it, and `order` keeps each chip in its place as the counts
 * move; a value it does not name, as a newer server's kind would be, comes after those it does.
 */
const FACETS = [
  {
    key: 'severity', label: 'Severity', of: (f) => f.severity || 'low', order: ['high', 'medium', 'low'],
    content: (value) => [severityDot(value), value], title: (value) => value + ' severity',
  },
  {
    key: 'state', label: 'State', of: (f) => f.state, order: ['regressed', 'new', 'ongoing'],
    content: (value) => value, title: (value) => STATE_TITLE[value] || value,
  },
  { key: 'kind', label: 'Kind', of: (f) => f.kind, order: KINDS, content: kindLabel, title: (value) => value, cls: 'chip-kind' },
];

/** What a hash query asks to see: each group's pressed values, and whether set-aside findings are left out. */
export function filtersOf(query) {
  const q = query || {};
  return {
    pressed: Object.fromEntries(FACETS.map(({ key }) => [key, new Set(String(q[key] || '').split(',').filter(Boolean))])),
    hideAcked: q.hideAcked === '1',
  };
}

/** Those filters as hash query keys, an empty value removing its key. */
export function filterQuery({ pressed, hideAcked }) {
  return { ...Object.fromEntries(FACETS.map(({ key }) => [key, [...pressed[key]].join(',')])), hideAcked: hideAcked ? '1' : '' };
}

/** Whether a finding stays: one of the pressed values of every group with a chip pressed. */
export function passes(finding, { pressed, hideAcked }) {
  if (hideAcked && isSetAside(finding)) return false;
  return FACETS.every(({ key, of }) => !pressed[key].size || pressed[key].has(of(finding)));
}

/**
 * A group's chips as `{ value, n }`, `n` counted over `rows`. A pressed value no row holds keeps
 * its chip, at 0, or a link naming it would leave a filter nothing on the page can release.
 */
function chipsOf({ of, order }, rows, pressed) {
  const counts = new Map();
  for (const finding of rows) {
    const value = of(finding);
    if (value) counts.set(value, (counts.get(value) || 0) + 1);
  }
  const values = new Set([...counts.keys(), ...pressed]);
  return [...order.filter((value) => values.has(value)), ...[...values].filter((value) => !order.includes(value)).sort()]
    .map((value) => ({ value, n: counts.get(value) || 0 }));
}

/**
 * The number the kind is ranked by, as pages.adoc#findings spells the column out:
 * `{ text, cls, title }`, `cls` the class of its span when it has one, and `title` the number
 * in words, since the column mixes units. A number that is no duration or share carries its
 * unit word in `text` too.
 */
export function impactText(finding) {
  const n = finding.numbers || {};
  // A regression is ranked by the number its original kind is ranked by.
  if (finding.kind === 'regression' && n.originalKind) return impactText({ ...finding, kind: n.originalKind });
  switch (finding.kind) {
    case 'error': return { text: counted(n.count, 'time'), cls: 'bad', title: counted(n.count, 'occurrence') };
    case 'log-error': return { text: counted(n.count, 'time'), cls: 'bad', title: counted(n.count, 'error log') };
    case 'n-plus-one':
    case 'n-plus-one-http': return {
      text: count(n.medianRepeats) + ' × ' + count(n.affected),
      title: counted(n.medianRepeats, 'repeat') + ' (the median) × ' + counted(n.affected, 'affected request'),
    };
    case 'pool-exhausted': return {
      text: count(n.pendingMax) + ' pending',
      title: counted(n.pendingMax, 'request') + ' waiting for a connection at the peak',
    };
    case 'gc-pause': return { text: dur(n.worstMs), title: dur(n.worstMs) + ', the longest pause' };
    case 'heap-pressure': return { text: pct(n.ratioMax), title: pct(n.ratioMax) + ' of the heap limit at the peak' };
    case 'thread-growth': {
      const grown = (n.last || 0) - (n.first || 0);
      return { text: '+' + counted(grown, 'thread'), title: '+' + counted(grown, 'thread') + ' over the window' };
    }
    default: return { text: dur(n.totalMs), title: dur(n.totalMs) + ' in total' };
  }
}

/** A `{ text, cls, title }` as a span. */
function textSpan({ text, cls, title }) {
  return h(cls ? 'span.' + cls : 'span', { title }, text);
}

/** The impact cell of a row. */
function impactOf(finding) {
  return textSpan(impactText(finding));
}

const NUMBER_LABEL = {
  p50Ms: 'p50', p95Ms: 'p95', maxMs: 'max', totalMs: 'total', msPerRequest: 'ms per request',
  dbCallsPerRequest: 'db calls / request', dbMsPerRequest: 'db ms / request',
  dbCallsPerRun: 'db calls / run', dbMsPerRun: 'db ms / run', dbShare: 'db share',
  slowCalls: 'slow calls', medianRepeats: 'median repeats', maxRepeats: 'max repeats',
  hotSpans: 'hot spans', breakdown: 'breakdown',
  firstSeen: 'first seen', lastSeen: 'last seen', usedMax: 'used max', pendingMax: 'pending max',
  at: 'worst at', worstMs: 'longest', shareMax: 'worst share', ratioMax: 'worst ratio',
  gc: 'collector', hotSpan: 'hot span',
  resolvedAt: 'resolved at', originalKind: 'was',
};

/**
 * The numbers whose unit the key alone does not say: `usedMax` is connections on a
 * `pool-exhausted` and bytes on a `heap-pressure`, so the kind decides.
 */
const BYTE_NUMBERS = { 'heap-pressure': new Set(['usedMax', 'limit']) };

function numberLabel(key) {
  return NUMBER_LABEL[key] || key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase();
}

/**
 * One scalar value of `numbers` (absent, a string or a number) as `{ text, cls, title }`,
 * formatted as the same value is formatted everywhere else; `kind` decides the unit a key
 * alone does not say.
 */
export function numberText(key, value, kind) {
  if (value === null || value === undefined) return { text: '-', cls: 'muted' };
  if (typeof value === 'string') return { text: truncate(value, 200), cls: 'mono' };
  if (key === 'at' || key === 'firstSeen' || key === 'lastSeen' || key === 'resolvedAt') {
    return { text: time(value), title: bothTimes(value) };
  }
  if (key === 'apdex') return { text: apdex(value) };
  if (key === 'dbShare' || key === 'shareMax' || key === 'ratioMax') return { text: pct(value) };
  if ((BYTE_NUMBERS[kind] || new Set()).has(key)) return { text: bytes(value) };
  // A duration ends in Ms, or in Ms per request or run (msPerRequest, dbMsPerRequest, dbMsPerRun).
  if (/(^ms|Ms)(PerRequest|PerRun)?$/.test(key)) return { text: dur(value) };
  if (key.endsWith('PerRequest') || key.endsWith('PerRun')) return { text: rate(value) };
  // max (a pool's connections, a JVM's threads) is a count like the rest (pages.adoc#findings).
  return { text: count(value) };
}

/** One value of `numbers`: the structured ones as lists, the rest as numberText says. */
function numberValue(key, value, kind) {
  if (value !== null && value !== undefined) {
    if (key === 'hotSpan') return hotSpanLine(value);
    if (key === 'hotSpans') return hotSpanList(value);
    if (key === 'breakdown') return breakdownLine(value);
    if (Array.isArray(value)) {
      if (!value.length) return h('span.muted', 'none');
      return h('ul.f-list', value.slice(0, 5).map((item) => {
        const name = item.endpoint || item.name || String(item);
        return h('li',
          h('span.f-list-name', { title: name }, name),
          (item.calls != null || item.count != null)
            ? h('span.f-list-count', count(item.calls != null ? item.calls : item.count))
            : null);
      }));
    }
  }
  return textSpan(numberText(key, value, kind));
}

/** `SELECT order_line · 312.4 ms self · 62.0%`: where the time went (findings.adoc#time). */
function hotSpanLine(hot) {
  if (!hot || typeof hot !== 'object') return h('span.muted', '-');
  return h('span',
    h('span.mono', truncate(String(hot.name || ''), 120)),
    h('span.muted', ' · ' + dur(hot.selfMs) + ' self · ' + pct(hot.share)));
}

/**
 * The three summaries the time went to, over the finding's sample
 * (findings.adoc#time): the name, then its own time, share and count.
 */
function hotSpanList(spans) {
  if (!Array.isArray(spans) || !spans.length) return h('span.muted', 'none');
  return h('ul.f-hot', spans.map((hot) => h('li',
    h('span.f-hot-name', { title: String(hot.name || '') }, String(hot.name || '')),
    h('span.f-hot-num', dur(hot.selfMs) + ' · ' + pct(hot.share) + ' · ×' + count(hot.count)))));
}

/** The four shares as the bar the endpoint page draws, with the numbers beside it. */
function breakdownLine(breakdown) {
  const bar = breakdownBar(breakdown);
  if (!bar) return h('span.muted', 'none');
  return h('div.f-breakdown', bar,
    h('span.muted', BREAKDOWN_BUCKETS
      .map((bucket) => bucket + ' ' + pct(breakdown[bucket] || 0)).join(' · ')));
}

/**
 * The Acknowledge and Resolve dialogs (ui.adoc#dialogs): one optional note, then the POST.
 *
 * <p>Small on purpose — the note is a sentence about why a finding is accepted or what the fix
 * was, and the finding itself is on the screen behind it.
 */
const DECISIONS = {
  ack: {
    title: 'Acknowledge this finding',
    outro: 'It stays in the list, ranked after everything else, until it is withdrawn.',
    placeholder: 'optional',
    submitLabel: 'Acknowledge',
    call: api.ackFinding,
    done: 'Acknowledged ',
  },
  resolve: {
    title: 'Resolve this finding',
    outro: 'If it occurs again it is reported as a regression, ranked above everything else.',
    placeholder: 'optional, such as what the fix was',
    submitLabel: 'Resolve',
    call: api.resolveFinding,
    done: 'Resolved ',
  },
};

function decisionDialog(kind, finding, onDone) {
  const d = DECISIONS[kind];
  return formDialog({
    title: d.title,
    intro: finding.title || finding.id,
    fields: [{ name: 'note', label: 'Note', placeholder: d.placeholder }],
    outro: d.outro,
    submitLabel: d.submitLabel,
    submit: ({ note }) => d.call(finding.id, note),
    done: () => {
      toast(d.done + finding.id);
      if (onDone) onDone();
    },
  });
}

/** A button that withdraws something and reloads the page. */
function withdrawButton(label, done, call, onChange) {
  const button = h('button.btn.btn-ghost', {
    type: 'button',
    onclick: async () => {
      button.disabled = true;
      try {
        await call();
        toast(done);
        if (onChange) onChange();
      } catch (e) {
        button.disabled = false;
        toast(errorText(e));
      }
    },
  }, label);
  return button;
}

/**
 * The last line of the evidence: acknowledge or resolve it, or the note of what
 * was decided and a way back.
 */
function ackLine(finding, onChange) {
  if (finding.resolution) {
    return h('div.f-ack',
      h('span.muted', (finding.kind === 'regression' ? 'Resolved ' : 'Resolved, not back since ')
        + time(finding.resolution.at)),
      finding.resolution.note ? h('span.f-ack-note', finding.resolution.note) : null,
      withdrawButton('Reopen', 'Reopened ' + finding.id, () => api.unresolveFinding(finding.id), onChange));
  }
  if (finding.ack) {
    return h('div.f-ack',
      h('span.muted', 'Acknowledged ' + time(finding.ack.at)),
      finding.ack.note ? h('span.f-ack-note', finding.ack.note) : null,
      withdrawButton('Unacknowledge', 'Unacknowledged ' + finding.id, () => api.unackFinding(finding.id), onChange));
  }
  return h('div.f-ack',
    h('button.btn.btn-ghost', {
      type: 'button', onclick: () => decisionDialog('resolve', finding, onChange),
    }, 'Resolve'),
    h('button.btn.btn-ghost', {
      type: 'button', onclick: () => decisionDialog('ack', finding, onChange),
    }, 'Acknowledge'));
}

/** The title of each link to a finding's subject, by the label findingTarget gives it. */
const TARGET_TITLE = {
  Endpoint: 'Open the endpoint page',
  Query: 'Open the query page',
  Error: 'Open the error page',
  JVM: 'Open the JVM page',
  Logs: 'Open the error logs of this logger',
  Trace: 'Open the first evidence trace',
};

/**
 * The expanded row: why, the numbers, the statement, the code and the evidence.
 *
 * @param onChange called after an acknowledgement or a resolution changed, so the page reloads;
 *        with none, the evidence carries no buttons
 * @param listWindow returns the window the list was last asked for ({ from, to }), which the
 *        Copy as Markdown and Copy CLI line buttons name; with none, they are left out
 */
export function evidence(finding, onChange, listWindow) {
  // A hot span the finding has no trace for is left out, as the text rendering leaves it out.
  const numbers = Object.entries(finding.numbers || {})
    .filter(([key, value]) => {
      if (key === 'hotSpan') return !!value;
      // An empty sample says nothing, as a finding without a trace says nothing.
      if (key === 'hotSpans') return Array.isArray(value) && value.length > 0;
      if (key === 'breakdown') return !!breakdownLead(value);
      return true;
    });
  const traces = finding.traces || [];
  // The targets' own queries: their links add the top bar's, and keep it as it changes.
  const target = findingTarget(finding, {});
  // An N+1 goes to its endpoint, and its statement has a page too.
  const query = target && target.label !== 'Query' ? queryTarget(finding, {}) : null;
  return h('div.f-evidence',
    finding.why ? h('p.f-why', finding.why) : null,
    numbers.length
      ? h('dl.f-numbers', numbers.map(([key, value]) => h('div', {
        // Two of them are lists rather than values, so they take the whole row.
        class: key === 'hotSpans' || key === 'breakdown' ? 'f-wide' : null,
      },
        h('dt', numberLabel(key)),
        h('dd', numberValue(key, value, finding.kind === 'regression' ? (finding.numbers || {}).originalKind : finding.kind)))))
      : null,
    finding.statement ? copyBlock(storedSql(formatSql(finding.statement), finding.statementCut)) : null,
    schemaLines(finding.schema),
    (finding.code || []).length
      // Its frames resolve after it is built, so a refresh tells it by the frames it was built from.
      ? codeFrames(h('div.f-code', { dataset: { sig: JSON.stringify(finding.code) } }, h('div.sub-head', 'Code')), finding.code)
      : null,
    h('div.f-links',
      traces.length
        ? h('span.row', { style: { gap: '6px' } }, h('span.muted', 'Traces'),
          traces.map((id) => h('a.mono', {
            ...router.detailLink('traces', id),
            title: id,
          }, shortId(id, 12))))
        : null,
      target
        ? h('span.row.f-targets', { style: { gap: '6px' } }, [target, query].filter(Boolean).map((t) => h('a.btn.btn-ghost', {
          ...router.link(t.path, t.query),
          title: TARGET_TITLE[t.label],
        }, t.label)))
        : null,
      listWindow ? copyButtons({
        markdown: () => ({ path: '/api/findings/' + encodeURIComponent(finding.id), query: api.params({}, { window: listWindow() }) }),
        cli: () => cliLine('findings', listWindow(), api.state.service),
      }) : null),
    onChange ? ackLine(finding, onChange) : null);
}

/** "in the last 15 min" or "since before", so an empty state says which window it is empty in. */
export function windowName() {
  if (api.rangeMark()) return 'since ' + api.markName(api.state.range);
  const range = api.rangeOf(api.state.range);
  return range.ms == null ? 'in all the data' : 'in the ' + range.label.toLowerCase();
}

export function render(root, ctx) {
  let rows = [];
  let listWindow = null;
  let node = null;
  // The position in the whole list, which a filter leaves as it is.
  let ranks = new Map();
  // The open rows, kept across a table rebuilt after an error or an empty window.
  const expanded = new Set();
  const filters = filtersOf(ctx.query());

  const body = h('div', spinner());
  // The limit cut the list: say so, as the CLI's `20 of 54 findings` does (pages.adoc#findings).
  const cutNote = h('div.panel-note', { style: { borderTop: 'none', borderBottom: '1px solid var(--line)' } });
  cutNote.hidden = true;
  const groups = FACETS.map((facet) => ({ facet, chips: h('span.f-chips') }));
  const asideCount = h('span.f-chip-count');
  const asideToggle = h('button.chip.f-chip', {
    type: 'button',
    title: 'Leave out the acknowledged findings, and the resolved ones that have not come back',
    onclick: () => { filters.hideAcked = !filters.hideAcked; filtersChanged(); },
  }, 'Hide acknowledged and resolved', asideCount);
  const [severityGroup, stateGroup, kindGroup] = groups.map(({ facet, chips }) => h('div.f-facet',
    { role: 'group', 'aria-label': facet.label }, h('span.f-facet-name', facet.label), chips));
  // In the order of the table's columns, the toggle before the kinds, the long group, which take the last line.
  const filterBar = h('div.querybar.f-filters', severityGroup, stateGroup, asideToggle, kindGroup);
  filterBar.hidden = true;
  root.appendChild(panel({ title: 'Findings' }, cutNote, filterBar, body));

  function paintCut(total) {
    cutNote.hidden = !(total > rows.length);
    cutNote.textContent = cutNote.hidden ? ''
      : count(rows.length) + ' of ' + count(total) + ' findings; '
        + (api.state.service ? 'a shorter range' : 'a service or a shorter range') + ' shows the rest. '
        + 'The counts are over these ' + count(rows.length) + '.';
  }

  /** One chip of a group. Its value stays; paintChip gives it its count and its pressed state. */
  function filterChip(facet, value) {
    const pressed = filters.pressed[facet.key];
    return h('button.chip.f-chip', {
      class: facet.cls,
      type: 'button',
      title: facet.title(value),
      onclick: () => {
        if (pressed.has(value)) pressed.delete(value); else pressed.add(value);
        filtersChanged();
      },
    }, facet.content(value), h('span.f-chip-count'));
  }

  function paintChip(chipNode, pressed, { value, n }) {
    chipNode.setAttribute('aria-pressed', String(pressed.has(value)));
    chipNode.querySelector('.f-chip-count').textContent = count(n);
    return chipNode;
  }

  function paintFilters() {
    filterBar.hidden = !rows.length;
    for (const { facet, chips } of groups) {
      const pressed = filters.pressed[facet.key];
      renderList(chips, chipsOf(facet, rows, pressed), {
        key: (c) => c.value,
        create: (c) => paintChip(filterChip(facet, c.value), pressed, c),
        update: (chipNode, c) => paintChip(chipNode, pressed, c),
      });
    }
    asideToggle.setAttribute('aria-pressed', String(filters.hideAcked));
    asideCount.textContent = count(rows.filter(isSetAside).length);
  }

  /** A chip was pressed: the rows are on the client already, so the hash only records it. */
  function filtersChanged() {
    router.setQuery(filterQuery(filters), { quiet: true });
    paintFilters();
    paint();
  }

  function clearFilters() {
    for (const pressed of Object.values(filters.pressed)) pressed.clear();
    filters.hideAcked = false;
    filtersChanged();
    // The button that was pressed went with the row it stood in.
    filterBar.querySelector('button').focus();
  }

  const columns = [
    // The width holds the button that opens a row and a position of 100, the most the page asks for.
    { key: 'n', label: '#', sortable: false, width: '56px', cls: 'f-c-rank', render: (f) => h('span.muted', String(ranks.get(f.id))) },
    { key: 'severity', label: 'Severity', sortable: false, width: '96px', cls: 'f-c-severity', render: (f) => severityCell(f) },
    { key: 'state', label: 'State', sortable: false, width: '96px', cls: 'f-c-state', render: (f) => stateChip(f.state) },
    { key: 'kind', label: 'Kind', sortable: false, width: '112px', cls: 'f-c-kind', render: (f) => kindChip(f.kind) },
    { key: 'service', label: 'Service', sortable: false, width: '150px', cls: 'f-c-service', render: (f) => serviceChip(f.service) },
    { key: 'title', label: 'Title', sortable: false, cls: 'wide f-c-title', render: (f) => h('span.cell-ellipsis', { title: f.title }, f.title) },
    { key: 'impact', label: 'Impact', align: 'right', sortable: false, width: '110px', cls: 'f-c-impact', render: (f) => impactOf(f) },
  ];

  /**
   * What an open evidence row shows, from the kind and the numbers to the decision: a Live refresh
   * redraws the parts of it that changed, as when a resolved finding comes back, and leaves it
   * alone otherwise (pages.adoc#findings).
   */
  function evidenceSignature(f) {
    return JSON.stringify([f.kind, f.why, f.numbers, f.statement, f.statementCut, f.schema, f.code, f.traces,
      f.subject, f.service, f.ack, f.resolution]);
  }

  function paint() {
    if (!node) {
      node = fitTable(table(columns, {
        rowKey: (f) => f.id,
        rowClass: (f) => (isSetAside(f) ? 'is-acked' : null),
        detail: (f) => evidence(f, loader.load, () => listWindow),
        detailKey: evidenceSignature,
        detailClass: 'f-detail',
        detailLabel: (f) => 'Evidence for ' + f.title,
        expanded,
        roles: true,
        empty: () => (rows.length
          ? ['No finding matches these filters. ', h('button.link-btn', { type: 'button', onclick: clearFilters }, 'Clear the filters')]
          : 'Nothing worth fixing ' + windowName() + '.'),
      }), columns);
      // Below 720 px the stylesheet lays these same rows out as the Overview's (pages.adoc#findings).
      node.classList.add('f-table');
      fill(body, node);
    }
    node.setRows(rows.filter((f) => passes(f, filters)));
  }

  const loader = pageLoader({
    fetch: () => api.findings({ limit: 100 }),
    paint: (res) => {
      rows = res.findings || [];
      ranks = new Map(rows.map((f, i) => [f.id, i + 1]));
      listWindow = res.window || api.windowFor();
      paintCut(res.total);
      paintFilters();
      if (!rows.length && !res.requests) {
        node = null;
        fill(body, noDataYet(((api.state.status || {}).counts || {}).spans
          ? 'No request ' + windowName() + ', so there is nothing to judge. Send some traffic, or widen the range in the top bar.'
          : 'Nothing has arrived yet. Attach Spider Sense to an application, or point any OTLP/HTTP sender at this collector.'));
        return;
      }
      paint();
    },
    body,
    // The error box takes the table's place, and a chip's repaint would put the table back over it.
    onError: () => { node = null; filterBar.hidden = true; },
  });

  loader.load();
  return { refresh: loader.load, destroy: loader.destroy };
}
