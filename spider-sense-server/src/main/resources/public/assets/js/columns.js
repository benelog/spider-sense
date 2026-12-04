// Column factories for ui.table(): the cells one API shape gets on every page that lists it
// (a query group, an error group, a time, a duration, a count, a service). The factories leave
// `sortable` out, so a column sorts in a table that sorts; pass { sortable: false } to stop it.

import { h, serviceChip, topBarHeight } from './ui.js';
import { detailLink } from './router.js';
import { oneLineSql, storedSql } from './sql.js';
import { dur, count, rel, bothTimes, truncate, truncateStart, splitType } from './format.js';

/** "12 s ago", both forms of the time in its title. */
export function timeAgo(ts) {
  return h('span', { title: bothTimes(ts) }, rel(ts));
}

/** A query group's statement on one line, cut at `max` characters, all the store kept of it in the title. */
export function statementColumn(max = 200, extra = {}) {
  return {
    key: 'statement', label: 'Statement', cls: 'wide',
    render: (q) => h('span.cell-ellipsis.mono', { title: storedSql(q.statement, q.statementCut) }, oneLineSql(q.statement, max)),
    ...extra,
  };
}

/**
 * An error group's exception type: the package muted before the simple name, or with `short`
 * the simple name alone, for a narrow table. The full type is the title either way.
 */
export function errorTypeColumn({ short = false, ...extra } = {}) {
  return {
    key: 'type', label: 'Type', cls: extra.width ? null : 'wide',
    render: (e) => {
      const { pkg, name } = splitType(e.type);
      return short
        ? h('span.cell-ellipsis.mono', { title: e.type }, name || '-')
        : h('span.mono.cell-ellipsis', { title: e.type }, h('span.muted', pkg), name);
    },
    ...extra,
  };
}

/**
 * An error group's message, or the call that failed when it has none, cut at `max` characters,
 * the whole of it in the title.
 */
export function messageColumn(max, extra = {}) {
  return {
    key: 'message', label: 'Message', cls: 'wide',
    render: (e) => {
      const text = e.message || e.target;
      return h('span.cell-ellipsis', { title: text }, truncate(text, max));
    },
    ...extra,
  };
}

/**
 * A log record's logger, dimmed and cut from its start at `chars`, the characters `width` holds
 * in the monospace face: the class at the end is what tells two loggers apart. The whole name
 * is the title.
 */
export function loggerColumn(width, chars) {
  return {
    key: 'logger', label: 'Logger', sortable: false, width,
    render: (log) => h('span.cell-ellipsis.mono.muted', { title: log.logger }, log.logger ? truncateStart(log.logger, chars, '.') : '-'),
  };
}

/** The service chip. */
export function serviceColumn(width = '150px', extra = {}) {
  return { key: 'service', label: 'Service', width, render: (x) => serviceChip(x.service), ...extra };
}

/** A time as "12 s ago", right-aligned: `lastSeen` unless another key is named. */
export function seenColumn(key = 'lastSeen', label = 'Last seen', width = '92px', extra = {}) {
  return { key, label, align: 'right', width, render: (x) => timeAgo(x[key]), ...extra };
}

/** A duration in ms, right-aligned. */
export function durationColumn(key, label, width = '74px', extra = {}) {
  return { key, label, align: 'right', width, render: (x) => dur(x[key]), ...extra };
}

/** A count, right-aligned. */
export function countColumn(key, label, width = '72px', extra = {}) {
  return { key, label, align: 'right', width, render: (x) => count(x[key]), ...extra };
}

/**
 * Makes a list table fit its panel (ui.adoc#narrow-screens): the columns keep their widths, the
 * wide one takes the rest and cuts its text, but never gets less than `wideMin`, below which
 * the table scrolls sideways instead. While it fits, `table-sticky` lets its header stick under
 * the top bar, and while it scrolls a copy of the header does: a window or a drawer can take that
 * width away at any time. Returns the table's wrap.
 */
export function fitTable(node, columns, wideMin = 200) {
  const needs = columns.reduce((sum, col) => sum + (parseFloat(col.width) || 0), 0) + wideMin;
  node.classList.add('table-fit');
  const t = node.querySelector('table');
  if (t) t.style.minWidth = needs + 'px';
  if (typeof ResizeObserver === 'function') {
    let setFits = null;
    new ResizeObserver(() => {
      const width = node.clientWidth;
      const fits = needs <= width;
      node.classList.toggle('table-sticky', fits);
      // A table gone from the page, or in a hidden tab, measures 0 and shows no header to copy.
      if (width && !fits && !setFits) setFits = stickyHeadCopy(node, needs);
      if (setFits) setFits(fits);
    }).observe(node);
  }
  return node;
}

/**
 * The header of a table that scrolls sideways (ui.adoc#narrow-screens). `sticky` cannot reach the
 * page's scroll from inside a scroller, so a copy outside it shows, over the rows, once the head
 * reaches the top bar. Its columns are the head's: the same widths in a fixed layout at the same
 * width and minimum, whatever the rows. It is a scroller of its own, so a wheel or a swipe that
 * starts on it scrolls, and it and the table keep in step. It is for the eye and the pointer, and
 * a screen reader and the keyboard meet the head itself: the tabindex is for a browser that makes
 * a scroller with nothing to focus in it a tab stop. Returns what tells it whether the table fits.
 */
function stickyHeadCopy(node, minWidth) {
  const scroller = node.querySelector('.table-scroll');
  const head = node.headTable();
  head.style.minWidth = minWidth + 'px';
  const copy = h('div.head-copy', { 'aria-hidden': 'true', tabindex: -1 }, head);
  const track = h('div.head-track', copy);
  const edge = h('div.head-edge');
  node.append(edge, track);
  let fits = false;
  const followTable = scrollTogether(scroller, copy);
  const paint = () => {
    track.hidden = fits || edge.getBoundingClientRect().top >= topBarHeight();
    followTable();
  };
  // An observer tells when a target goes in or out, so a jump that takes the edge from below the
  // window to above the top bar in one frame tells nothing: the table coming into view does. A
  // copy left showing by a jump past the whole table stays in the track, which ends with the wrap.
  if (typeof IntersectionObserver === 'function') {
    const observer = new IntersectionObserver(paint, { rootMargin: -topBarHeight() + 'px 0px 0px 0px' });
    observer.observe(edge);
    observer.observe(node);
  }
  return (nowFits) => { fits = nowFits; paint(); };
}

/**
 * Keeps two scrollers at one sideways offset, whichever of them moves, and returns what brings
 * `b` to `a`. A scroll that arrives at the offset an element was given is the other's, and stops
 * there: written back, it would pull a momentum scroll to where it was a frame ago, and a rounded
 * offset would creep. The offset kept is the one read back, which is the browser's rounding.
 */
function scrollTogether(a, b) {
  const given = new Map();
  const bring = (to, from) => {
    const was = to.scrollLeft;
    to.scrollLeft = from.scrollLeft;
    // An offset that did not change fires no scroll to wait for.
    if (to.scrollLeft !== was) given.set(to, to.scrollLeft);
  };
  const follow = (self, other) => self.addEventListener('scroll', () => {
    if (given.get(self) === self.scrollLeft) given.delete(self);
    else bring(other, self);
  }, { passive: true });
  follow(a, b);
  follow(b, a);
  return () => bring(b, a);
}

/**
 * An endpoint's name as a link to its page, or plain text when it has no page: `(no endpoint)`,
 * or an entry span with no endpoint name (api.adoc#query-stats).
 */
export function endpointCell(name, endpointId) {
  return endpointId
    ? h('a.cell-ellipsis', { ...detailLink('endpoints', endpointId), title: 'Open ' + name }, name)
    : h('span.cell-ellipsis', { title: name }, name);
}
