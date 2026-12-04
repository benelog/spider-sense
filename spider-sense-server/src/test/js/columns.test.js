// columns.js and buckets.apdexCell: the cells one API shape gets on every page.
import './browser-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { table } from '../../main/resources/public/assets/js/ui.js';
import {
  statementColumn, errorTypeColumn, messageColumn, loggerColumn, seenColumn, durationColumn, countColumn, fitTable, endpointCell,
} from '../../main/resources/public/assets/js/columns.js';
import { apdexCell } from '../../main/resources/public/assets/js/buckets.js';

test('statementColumn shows one line cut at its length, the whole statement in the title', () => {
  const cell = statementColumn(20).render({ statement: 'select a, b from orders where id = ?' });
  assert.equal(cell.textContent.length, 20);
  assert.equal(cell.getAttribute('title'), 'select a, b from orders where id = ?');
});

test('statementColumn says in the title when the store may have cut the statement', () => {
  const cell = statementColumn(20).render({ statement: 'select a from t where id in (?,?', statementCut: true });
  assert.equal(cell.getAttribute('title'), 'select a from t where id in (?,?… (cut at 2,000 characters)');
});

test('errorTypeColumn mutes the package, or shows the simple name alone', () => {
  const row = { type: 'java.lang.IllegalStateException' };
  const split = errorTypeColumn({ width: '260px' });
  assert.equal(split.width, '260px');
  assert.equal(split.cls, null);
  const cell = split.render(row);
  assert.equal(cell.children[0].textContent, 'java.lang.');
  assert.equal(cell.textContent, 'java.lang.IllegalStateException');
  assert.equal(errorTypeColumn().cls, 'wide');
  const short = errorTypeColumn({ short: true }).render(row);
  assert.equal(short.textContent, 'IllegalStateException');
  assert.equal(short.getAttribute('title'), 'java.lang.IllegalStateException');
});

test('loggerColumn cuts a logger from its start, so the class stays, the whole name in the title (pages.adoc#logs)', () => {
  const column = loggerColumn('170px', 23);
  assert.equal(column.width, '170px');
  const cell = column.render({ logger: 'com.acme.orders.service.OrderService' });
  assert.equal(cell.textContent, '…service.OrderService');
  assert.equal(cell.getAttribute('title'), 'com.acme.orders.service.OrderService');
  assert.equal(column.render({ logger: 'o.e.j.s.Server' }).textContent, 'o.e.j.s.Server');
  assert.equal(column.render({}).textContent, '-');
});

test('the value columns align right and format their key', () => {
  assert.equal(durationColumn('p95Ms', 'p95').render({ p95Ms: 12.34 }), '12.3 ms');
  assert.equal(countColumn('calls', 'Calls').render({ calls: 1234 }), '1,234');
  assert.equal(countColumn('calls', 'Calls').align, 'right');
  assert.equal(messageColumn(5).render({ message: 'abcdefgh' }).textContent, 'abcd…');
  const call = messageColumn(12).render({ message: '', target: 'GET localhost:8081/api/flaky' });
  assert.equal(call.textContent, 'GET localho…', 'a group with no message reads the call that failed');
  assert.equal(call.getAttribute('title'), 'GET localhost:8081/api/flaky');
  assert.equal(messageColumn(40).render({ message: 'refused', target: 'GET localhost:8081/api/flaky' }).textContent, 'refused');
  assert.equal(messageColumn(5).render({ message: '' }).textContent, '', 'and an answer recorded before the field is empty, as it was');
  const seen = seenColumn('firstSeen', 'First seen');
  assert.equal(seen.key, 'firstSeen');
  assert.equal(seen.render({ firstSeen: Date.now() }).textContent, 'now');
});

test('a factory leaves sortable to the table unless told', () => {
  assert.equal('sortable' in durationColumn('p50Ms', 'p50'), false);
  assert.equal(seenColumn('lastSeen', 'Last seen', '92px', { sortable: false }).sortable, false);
});

test('apdexCell grades as apdexClass does', () => {
  assert.equal(apdexCell(0.95).className, '');
  assert.equal(apdexCell(0.8).className, 'warned');
  assert.equal(apdexCell(0.5).className, 'bad');
  assert.equal(apdexCell(0.5).textContent, '0.50');
  assert.equal(apdexCell(0.95, 'b').tagName, 'B');
});

test('fitTable fixes the layout and keeps the wide column at least its minimum (ui.adoc#narrow-screens)', () => {
  const wrap = document.createElement('div');
  wrap.appendChild(document.createElement('table'));
  const columns = [statementColumn(), durationColumn('avgMs', 'avg', '70px'), countColumn('calls', 'Calls', '54px')];
  assert.equal(fitTable(wrap, columns, 200), wrap);
  assert.ok(wrap.classList.contains('table-fit'));
  assert.equal(wrap.querySelector('table').style.minWidth, '324px');
});

/**
 * A fit table of 324 px under a top bar of 52, with observers the test drives: `resizeTo` measures
 * the wrap and tells the ResizeObserver, and `scrolled` tells the IntersectionObserver.
 */
function observedTable(run, opts = {}) {
  const observed = [];
  const edges = [];
  const style = globalThis.getComputedStyle;
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback; }
    observe(target) { observed.push({ target, resize: this.callback }); }
  };
  globalThis.IntersectionObserver = class {
    constructor(callback, init) { this.callback = callback; this.init = init; }
    observe(target) { edges.push({ target, init: this.init, cross: this.callback }); }
  };
  globalThis.getComputedStyle = () => ({ ...style(), getPropertyValue: (name) => (name === '--top' ? '52px' : '') });
  try {
    const columns = [statementColumn(), durationColumn('avgMs', 'avg', '70px'), countColumn('calls', 'Calls', '54px')];
    const wrap = table(columns, { rows: [], ...opts });
    fitTable(wrap, columns, 200);
    const resizeTo = (width) => {
      Object.defineProperty(wrap, 'clientWidth', { value: width, configurable: true });
      observed[0].resize();
    };
    run({
      wrap, observed, edges, resizeTo,
      /** The page scrolled so that the head starts at `top`, and the observer saying so. */
      scrolled(top) {
        edges[0].target.getBoundingClientRect = () => ({ top });
        edges[0].cross();
      },
      copy: () => wrap.querySelector('.head-copy'),
      track: () => wrap.querySelector('.head-track'),
      scroller: wrap.querySelector('.table-scroll'),
    });
  } finally {
    delete globalThis.ResizeObserver;
    delete globalThis.IntersectionObserver;
    globalThis.getComputedStyle = style;
  }
}

test('a table sticks its header only while it fits, and lets go when its panel narrows (ui.adoc#narrow-screens)', () => {
  observedTable(({ wrap, observed, resizeTo }) => {
    assert.equal(observed.length, 1);
    assert.equal(observed[0].target, wrap);
    const sticks = (width) => {
      resizeTo(width);
      return wrap.classList.contains('table-sticky');
    };
    assert.equal(sticks(800), true, 'it needs 324 px');
    assert.equal(sticks(324), true, 'it fits to the pixel');
    assert.equal(sticks(323), false, 'one pixel less and it scrolls sideways, so it may not clip');
    assert.equal(sticks(800), true, 'a wider panel gives the header back');
  });
});

test('a table that fits has no copy of its head, and a narrower panel gives it one (ui.adoc#narrow-screens)', () => {
  observedTable(({ wrap, resizeTo, copy, scroller }) => {
    resizeTo(800);
    assert.equal(copy(), null, 'its own header sticks');
    resizeTo(323);
    assert.equal(copy().querySelector('table').style.minWidth, '324px', 'as wide as the table, so a fixed layout gives it the same columns');
    assert.deepEqual(copy().querySelectorAll('th').map((th) => [th.textContent, th.style.width]),
      wrap.querySelector('thead').querySelectorAll('th').map((th) => [th.textContent, th.style.width]));
    assert.equal(scroller.contains(copy()), false, 'outside what scrolls, or it could not stick to the page');
    assert.equal(wrap.querySelector('table'), scroller.querySelector('table'), 'the first table in the wrap is still the table');
  });
});

test('the copy shows while the head is past the top bar and the table does not fit (ui.adoc#narrow-screens)', () => {
  observedTable(({ edges, resizeTo, scrolled, track }) => {
    resizeTo(323);
    assert.equal(edges[0].init.rootMargin, '-52px 0px 0px 0px', 'the observer sees the page below the top bar');
    scrolled(52);
    assert.equal(track().hidden, true, 'the head has reached the top bar and is all there');
    scrolled(51);
    assert.equal(track().hidden, false, 'it has started under the top bar');
    resizeTo(800);
    assert.equal(track().hidden, true, 'the head sticks by itself again');
    resizeTo(323);
    assert.equal(track().hidden, false);
    scrolled(400);
    assert.equal(track().hidden, true);
  });
});

test('a jump that takes the head past the top bar in one frame shows the copy, as the table comes into view (ui.adoc#narrow-screens)', () => {
  observedTable(({ wrap, edges, resizeTo, track }) => {
    resizeTo(323);
    const edge = edges.find((e) => e.target.classList.contains('head-edge'));
    edge.target.getBoundingClientRect = () => ({ top: 540 });
    edge.cross();
    assert.equal(track().hidden, true, 'the head is below the window');
    const table = edges.find((e) => e.target === wrap);
    assert.ok(table, 'the observer watches the table as well as the edge');
    assert.equal(table.cross, edge.cross);
    // The edge was outside the root before the jump and after it, so only the table reports one.
    edge.target.getBoundingClientRect = () => ({ top: -176 });
    table.cross();
    assert.equal(track().hidden, false, 'the head has passed the top bar and the table is on screen');
    edge.target.getBoundingClientRect = () => ({ top: -2000 });
    table.cross();
    assert.ok(wrap.contains(track()), 'past the whole table the copy stays in the track, which ends with the wrap');
  });
});

test('a table rebuilt under a page scrolled past its head has its copy at once, as a sort does (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, track }) => {
    resizeTo(323);
    assert.equal(track().hidden, false, 'browser-env puts everything at 0, past a top bar of 52');
  });
});

test('a table that measures nothing, gone from the page or in a hidden tab, gets no copy', () => {
  observedTable(({ resizeTo, copy }) => {
    resizeTo(0);
    assert.equal(copy(), null);
  });
});

test('the copy is hidden from a screen reader and the tab order, and its buttons sort as the head\'s do (ui.adoc#narrow-screens)', () => {
  const sorted = [];
  observedTable(({ wrap, resizeTo, copy }) => {
    resizeTo(323);
    assert.equal(copy().getAttribute('aria-hidden'), 'true');
    const buttons = copy().querySelectorAll('button');
    assert.deepEqual(buttons.map((b) => b.textContent), ['Statement', 'avg▼', 'Calls']);
    assert.deepEqual(buttons.map((b) => b.getAttribute('tabindex')), ['-1', '-1', '-1']);
    buttons[1].click();
    buttons[2].click();
    assert.deepEqual(sorted, ['avgMs', 'calls']);
    assert.deepEqual(wrap.querySelector('thead').querySelectorAll('button').map((b) => b.getAttribute('tabindex')), [null, null, null],
      'the head itself stays in the tab order');
  }, { sort: { key: 'avgMs', dir: 'desc' }, onSort: (key) => sorted.push(key) });
});

test('a sort in place changes what the head and its copy say, and a press on the copy leaves the focus on the head (ui.adoc#accessibility)', () => {
  let node = null;
  const opts = {
    sort: { key: 'avgMs', dir: 'desc' },
    onSort: (key) => node.setRows([], { key, dir: 'desc' }),
  };
  observedTable(({ wrap, resizeTo, copy, scroller }) => {
    node = wrap;
    resizeTo(323);
    const head = wrap.querySelector('thead');
    const copyHead = copy().querySelector('thead');
    const copied = copyHead.querySelectorAll('button');
    const says = (row) => row.querySelectorAll('th').map((th) => [th.textContent, th.getAttribute('aria-sort')]);
    copied[0].focus();
    scroller.scrollLeft = 90;
    copied[2].click();
    const after = [['Statement', 'none'], ['avg', 'none'], ['Calls▼', 'descending']];
    assert.deepEqual(says(head), after);
    assert.deepEqual(says(copyHead), after, 'the copy is not left behind');
    assert.equal(document.activeElement, head.querySelectorAll('button')[2], 'the keyboard never meets the copy, and goes on from the header');
    assert.equal(scroller.scrollLeft, 90);
    assert.ok(wrap.contains(copied[2]), 'the copy stays too');
  }, opts);
});

test('rows without a sort leave the header as it is, as a Live refresh does', () => {
  const columns = [statementColumn(), durationColumn('avgMs', 'avg', '70px')];
  const node = table(columns, { rows: [], sort: { key: 'avgMs', dir: 'asc' }, onSort: () => {} });
  node.setRows([{ statement: 'select 1', avgMs: 1 }]);
  assert.equal(node.querySelectorAll('th')[1].getAttribute('aria-sort'), 'ascending');
  assert.equal(node.querySelectorAll('th')[1].textContent, 'avg▲');
});

/** A scroller as a browser's is: a write rounds to whole pixels and clamps at `max`. */
function roundedScroll(el, max = Infinity) {
  let offset = 0;
  Object.defineProperty(el, 'scrollLeft', {
    configurable: true,
    get: () => offset,
    set: (v) => { offset = Math.min(max, Math.round(v * 2) / 2); },
  });
}

test('the copy and the table keep in step, whichever one moves (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, copy, scroller }) => {
    roundedScroll(scroller);
    resizeTo(323);
    roundedScroll(copy());
    scroller.scrollLeft = 120;
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 120, 'a swipe on the rows moves the copy');
    copy().dispatch('scroll');
    copy().scrollLeft = 200;
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 200, 'a swipe or a wheel on the copy moves the table');
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 200);
  });
});

test('a value that came from the other side is not written back, so a momentum scroll keeps going (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, copy, scroller }) => {
    roundedScroll(scroller);
    resizeTo(323);
    roundedScroll(copy());
    scroller.scrollLeft = 120;
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 120);
    scroller.scrollLeft = 150;                     // the fling has gone on by the time the copy's event comes
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 150, 'the copy\'s own scroll, at the offset it was given, does not pull the table back');
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 150);
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 150);
    copy().scrollLeft = 150.5;                     // and a move of the copy after that one is its own
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 150.5);
  });
});

test('an offset a side rounds or clamps does not creep back (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, copy, scroller }) => {
    roundedScroll(scroller);
    resizeTo(323);
    roundedScroll(copy(), 300);
    scroller.scrollLeft = 120.25;
    assert.equal(scroller.scrollLeft, 120.5);
    Object.defineProperty(scroller, 'scrollLeft', { configurable: true, value: 120.75, writable: true });  // a position only the browser reaches
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 121, 'rounded on the way');
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 120.75, 'and that rounding stays there');
    scroller.scrollLeft = 340;
    scroller.dispatch('scroll');
    assert.equal(copy().scrollLeft, 300, 'clamped');
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 340, 'and the clamp stays there too');
  });
});

test('a write that changes nothing fires no scroll, so the next one is not taken for its echo (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, copy, scroller }) => {
    roundedScroll(scroller);
    resizeTo(323);
    roundedScroll(copy());
    scroller.scrollLeft = 80;
    scroller.dispatch('scroll');
    copy().dispatch('scroll');
    scroller.dispatch('scroll');                   // the table says 80 again, and the copy is there already
    copy().scrollLeft = 90;
    copy().dispatch('scroll');
    copy().scrollLeft = 80;
    copy().dispatch('scroll');
    assert.equal(scroller.scrollLeft, 80, 'the copy\'s move to 80 is its own');
  });
});

test('the copy leaves no wheel of its own to forward, and no tab stop (ui.adoc#narrow-screens)', () => {
  observedTable(({ resizeTo, copy, scroller }) => {
    scroller.scrollLeft = 0;
    resizeTo(323);
    copy().dispatch('wheel', { deltaX: 30 });
    assert.equal(scroller.scrollLeft, 0, 'the copy scrolls by itself, and the table follows that');
    assert.equal(copy().getAttribute('tabindex'), '-1', 'a browser may make a scroller with nothing to focus in it a tab stop');
  });
});

test('the copy stays out of the page: it scrolls sideways with no scrollbar, it lets the pointer through, and it stops at the last row (ui.adoc#narrow-screens)', () => {
  const css = readFileSync(new URL('../../main/resources/public/assets/app.css', import.meta.url), 'utf8');
  const rule = (selector) => (css.match(new RegExp('^\\s*' + selector.replace(/[.>]/g, '\\$&') + ' \\{([^}]*)\\}', 'm')) || [])[1];
  assert.match(rule('.head-copy'), /position: sticky; top: var\(--top\); overflow: auto hidden; scrollbar-width: none/, 'a scroller, with no scrollbar of its own');
  assert.match(css, /\.head-copy::-webkit-scrollbar \{ display: none; \}/, 'and none in a browser without scrollbar-width');
  assert.match(rule('.head-track'), /position: absolute; inset: 0;.*pointer-events: none/, 'as tall as the wrap, and only the copy takes a click');
  assert.match(rule('.table-wrap'), /position: relative/);
  assert.equal(rule('.f-table .head-track').trim(), 'display: none;', 'a table shown as cards has no columns to name');
  assert.match(rule('.table-sticky > .table-scroll'), /overflow-x: clip/, 'a table that fits keeps its own header stuck');
});

test('endpointCell links an endpoint with a page and leaves the others plain (api.adoc#callers)', () => {
  const linked = endpointCell('GET /orders/{id}', 'abc123');
  assert.equal(linked.tagName, 'A');
  assert.equal(linked.getAttribute('href'), '#/endpoints/abc123');
  const plain = endpointCell('(no endpoint)', null);
  assert.equal(plain.tagName, 'SPAN');
  assert.equal(plain.textContent, '(no endpoint)');
});
