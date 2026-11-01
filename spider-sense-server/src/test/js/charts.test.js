// charts.js: the legend a chart's spec implies, and the series alignment of the JVM and Metrics pages.
process.env.TZ = 'UTC';

import './browser-env.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { document } from './fake-dom.js';
import { legendItems, alignedTimes, alignTo, stackColumns, tipLeft, valueText, tickText, durationRange, countScales, COUNT_INCRS, TIME_INCRS, timeTicks, timeSeries, chartBox, chartWindow, retheme, CURSOR_GROUP, markLines, markLabel } from '../../main/resources/public/assets/js/charts.js';
import * as fmt from '../../main/resources/public/assets/js/format.js';
import { throughputSpec } from '../../main/resources/public/assets/js/throughput.js';
import { state, windowFor } from '../../main/resources/public/assets/js/api.js';

/** Puts the pointer over point `idx`, as uPlot does, and answers the chart's tooltip. */
function pointAt(chart, idx, container, cursor = {}) {
  chart.plot.cursor = { idx, idxs: chart.plot.series.map(() => idx), left: 10, top: 10, event: { type: 'mousemove' }, ...cursor };
  for (const hook of chart.plot.opts.hooks.setCursor) hook(chart.plot);
  return container.querySelector('.chart-tip');
}

const xRange = (chart) => chart.plot.opts.scales.x.range();

test('the legend lists the series under their legend label, leaving out the hidden ones', () => {
  const spec = {
    series: [
      { label: 'Calls', legendLabel: 'Calls per bucket', color: 'silk' },
      { label: 'p95', color: 'accent' },
      { label: 'a p95', color: 'series1', legend: false },
    ],
    legendExtra: [{ label: 'dashed: p95', color: 'silk' }],
  };
  assert.deepEqual(legendItems(spec), [
    { label: 'Calls per bucket', color: 'silk' },
    { label: 'p95', color: 'accent' },
    { label: 'dashed: p95', color: 'silk' },
  ]);
});

test('the legend gives a series its value, and a line left out of the scale keeps its place in it', () => {
  const spec = {
    t: [Date.now() - 60000, Date.now()],
    series: [{ label: 'used', values: [1, 2] }, { label: 'limit', legendValue: '7,896 MiB', values: [7896, 7896], auto: false, color: 'warn' }],
  };
  assert.deepEqual(legendItems(spec), [{ label: 'used', color: undefined }, { label: 'limit', color: 'warn', value: '7,896 MiB' }]);
  const chart = timeSeries(document.createElement('div'), spec);
  assert.deepEqual(chart.plot.opts.series.slice(1).map((s) => [s.label, s.auto]), [['used', true], ['limit', false]]);
  chart.destroy();
});

test('the throughput legend follows its mode', () => {
  const series = { t: [1, 2], requests: [3, 4], errors: [0, 1], histogram: [[1, 1], [1, 1], [0, 1], [0, 0]], p95Ms: [5, 6] };
  assert.deepEqual(legendItems(throughputSpec(series, 'requests', { p95: true })).map((i) => i.label),
    ['Requests per bucket', 'Errors', 'p95 response time, right axis']);
  assert.deepEqual(legendItems(throughputSpec(series, 'load')).map((i) => i.label),
    ['≤125 ms', '≤500 ms', '≤2 s', '>2 s', 'Errors']);
});

test('both throughput modes draw a bar as tall as its requests with the errors on top, and the tooltip gives the counts (pages.adoc#overview)', () => {
  const series = { t: [Date.now() - 60000, Date.now()], requests: [10, 4], errors: [1, 0], histogram: [[6, 2], [2, 1], [1, 1], [0, 0]] };
  for (const [mode, under] of [['requests', 'Requests'], ['load', '>2 s']]) {
    const spec = throughputSpec(series, mode);
    const { columns, column } = stackColumns(spec.series);
    const top = (label) => columns[column[spec.series.findIndex((s) => s.label === label)] - 1];
    assert.deepEqual(top('Errors'), [10, 4], mode + ': the errors end where the requests do');
    assert.deepEqual(top(under), [9, 4], mode + ': the segment under them ends where they begin');
  }
  const container = document.createElement('div');
  const chart = timeSeries(container, throughputSpec(series, 'requests'));
  const tip = pointAt(chart, 0, container).innerHTML;
  assert.match(tip, /Requests<\/span><span class="v">10</, 'the requests, errors included: ' + tip);
  assert.match(tip, /Errors<\/span><span class="v">1</);
  chart.destroy();
});

test('what replaced a chart box\'s chart stays when the theme flips, until the next show', () => {
  const box = chartBox({ title: 'Metric' });
  const spec = { t: [Date.now() - 60000, Date.now()], series: [{ label: 'v', values: [1, 2] }] };
  box.show(spec);
  const sentence = document.createElement('p');
  box.empty(sentence);
  retheme();
  assert.deepEqual(box.body.children, [sentence], 'the empty state, not the chart it replaced');
  assert.equal(box.node.querySelector('.chart-legend'), null, 'and no legend');
  box.show(spec);
  assert.ok(box.body.children[0].plot, 'the next show draws the chart again');
  retheme();
  assert.ok(box.body.children[0].plot, 'which a flip redraws');
  box.destroy();
});

test('series sampled at different instants share the union of their times', () => {
  const a = { t: [1, 3], used: [10, 30] };
  const b = { t: [2, 3], used: [20, null] };
  const t = alignedTimes([a, b]);
  assert.deepEqual(t, [1, 2, 3]);
  assert.deepEqual(alignTo(t, a, 'used'), [10, null, 30]);
  assert.deepEqual(alignTo(t, b, 'used'), [null, 20, null]);
});

test('a stacked series holds the cumulative value and paints before the ones below it', () => {
  const { columns, order, column } = stackColumns([
    { label: 'fast', type: 'bar', stack: 'load', values: [1, 2] },
    { label: 'slow', type: 'bar', stack: 'load', values: [3, null] },
    { label: 'p95', type: 'line', values: [5, null] },
  ]);
  assert.deepEqual(order, [1, 0, 2]);
  assert.deepEqual(columns, [[4, 2], [1, 2], [5, null]]);
  assert.deepEqual(column, [2, 1, 3], 'spec series i is uPlot series column[i]');
});

test('bars take one slot per stack and one per unstacked bar series', () => {
  const { slotOf, bars } = stackColumns([
    { type: 'bar', stack: 'a', values: [] },
    { type: 'line', values: [] },
    { type: 'bar', values: [] },
    { type: 'bar', stack: 'a', values: [] },
  ]);
  assert.deepEqual([...slotOf], [[0, 0], [2, 1], [3, 0]]);
  assert.equal(bars, 2);
});

test('a tooltip is centred on its anchor and kept 4 px inside the chart', () => {
  assert.equal(tipLeft(200, 100, 600), '150px');
  assert.equal(tipLeft(10, 100, 600), '4px');
  assert.equal(tipLeft(590, 100, 600), '496px');
});

test('a duration in a tooltip carries its own unit, in seconds from 10 s', () => {
  assert.equal(valueText('ms', 12.34), '12.3 ms');
  assert.equal(valueText('ms', 250), '250 ms');
  assert.equal(valueText('ms', 12000), '12.0 s');
  assert.equal(valueText('ms', null), '-');
  assert.equal(durationRange(5000, 12000), '5,000 ms – 12.0 s');
});

test('a value that is not a count keeps its fraction in the tooltip and on the axis', () => {
  assert.equal(valueText('y', 0.25), '0.25');
  assert.equal(valueText('y', 0.003), '0.003');
  assert.deepEqual([1.4, 0.7, 2.6].map((v) => valueText('load', v)), ['1.4', '0.7', '2.6']);
  assert.equal(valueText('y', 42), '42');
  assert.equal(valueText('y', 1234.5), '1,235');
  assert.deepEqual([0, 0.5, 1, 1.5, 2].map((v) => tickText('load', v)), ['0', '0.5', '1', '1.5', '2']);
});

test('only a scale of whole numbers that is no duration, percentage or load counts', () => {
  const counts = countScales([
    { scale: 'y', values: [1, 2, null] },
    { scale: 'ms', values: [3, 4] },
    { scale: 'pending', values: [0, 1] },
    { scale: 'load', values: [1, 2] },
  ]);
  assert.deepEqual([...counts].sort(), ['pending', 'y']);
  assert.deepEqual([...countScales([{ values: [0.25, 0.5] }, { values: [1] }])], [], 'a metric under 1 is not a count');
});

test('the ticks of an axis labelled ms stay in milliseconds', () => {
  assert.equal(tickText('ms', 50), '50.0');
  assert.equal(tickText('ms', 5000), '5,000');
  assert.equal(tickText('ms', 12000), '12,000');
});

test('a count axis in the billions still finds a whole-number step that keeps its ticks 30 px apart', () => {
  // uPlot's own search: the first step whose ticks are at least `space` px apart, or none, and with none it draws no tick and no grid
  const step = (range, plotPx, space = 30) => COUNT_INCRS.find((incr) => incr * plotPx / range >= space);
  const memory = 1.6e8;
  assert.ok(countScales([{ values: [memory, memory + 1] }]).has('y'), 'bytes are whole numbers, so a count axis');
  assert.equal(step(memory * 1.15, 160), 5e7);
  assert.ok(step(4e12 * 1.15, 1000) != null, 'a few terabytes still have a step');
  assert.equal(step(1.15, 160), 1, 'a series at 0 or 1 still steps by one');
  assert.ok(COUNT_INCRS.every(Number.isInteger));
});

test('a value axis widens to its widest tick, so a count in the billions keeps its digits and clears the axis label', () => {
  const container = document.createElement('div');
  const chart = timeSeries(container, {
    t: [Date.now() - 60000, Date.now()],
    series: [{ label: 'committed', values: [1.2e9, 1.5e9] }],
    axes: [{ scale: 'y', label: 'By' }, { scale: 'y', side: 1, label: 'By' }],
  });
  // uPlot's side of it: the axis font at the pixel ratio, the gap before the values, and a canvas that measures 6 px a character
  const u = {
    axes: [{}, { font: ['11px sans-serif', 11, 11], gap: 5, ticks: { show: false, size: 10 }, _size: 52 }],
    ctx: { measureText: (text) => ({ width: 6 * text.length }) },
  };
  u.axes[2] = u.axes[1];
  for (const i of [1, 2]) {
    const axis = chart.plot.opts.axes[i];
    const sizeOf = (ticks) => (typeof axis.size === 'function' ? axis.size(u, ticks, i, 1) : axis.size);
    const ticks = axis.values(u, [0, 5e8, 1e9, 1.5e9]);
    assert.deepEqual(ticks, ['0', '500,000,000', '1,000,000,000', '1,500,000,000']);
    assert.ok(sizeOf(ticks) >= 6 * 13 + 5, `the widest tick and its gap fit in ${sizeOf(ticks)} px`);
    assert.equal(sizeOf(['0', '50', '100']), 52, 'short ticks keep the 52 px');
  }
  chart.destroy();
});

test('a value axis reaches under 0 when a value does, so a gauge below zero stays in the plot', () => {
  const t = [Date.now() - 60000, Date.now()];
  /** The range the chart gives uPlot for `values`, with uPlot's own min and max of them. */
  const rangeOf = (values, scale = 'y') => {
    const chart = timeSeries(document.createElement('div'), { t, series: [{ label: 'v', values, scale }] });
    const range = chart.plot.opts.scales[scale].range(chart.plot, Math.min(...values), Math.max(...values));
    chart.destroy();
    return range;
  };
  for (const values of [[-21, -18], [-21, 4], [-0.75, -0.25], [-3.5, 12.25]]) {
    const [low, high] = rangeOf(values);
    assert.ok(low < Math.min(...values) && high >= Math.max(...values), `[${values}] is drawn on [${low}, ${high}]`);
  }
  assert.deepEqual(rangeOf([-21, -18]), [-21 * 1.15, 0], 'all below zero: from under the lowest up to 0');
  assert.deepEqual(rangeOf([3, 7]), [0, 7 * 1.15], 'none below zero: from 0, as before');
  assert.deepEqual(rangeOf([0, 0]), [0, 1], 'a count at 0 keeps whole-number ticks');
  assert.deepEqual(rangeOf([0.2, 0.4], 'pct'), [0, 1], 'a percentage keeps its least of 1');
});

test('a time axis steps in whole seconds, so a window seconds long never prints one clock twice, and reaches years (ui.adoc#numbers-and-times)', () => {
  assert.equal(TIME_INCRS[0], 1);
  assert.ok(TIME_INCRS.every(Number.isInteger));
  assert.ok(TIME_INCRS.every((step, i) => i === 0 || step > TIME_INCRS[i - 1]), 'in order, as uPlot needs them');
  assert.ok(TIME_INCRS.at(-1) >= 10 * 365 * 86400);
});

test('a time axis names the day under its first tick before today and under the first tick of each day after', () => {
  const now = Date.UTC(2026, 9, 15, 12, 0, 0) / 1000;
  const hours = (...hs) => hs.map((h) => now + h * 3600);
  assert.deepEqual(timeTicks(hours(-2, -1, 0), false, now * 1000), ['10:00:00', '11:00:00', '12:00:00'], 'today: the clock alone');
  assert.deepEqual(timeTicks(hours(-24, -12, 0), true, now * 1000), ['12:00\nOct 14', '00:00\nOct 15', '12:00'],
    'yesterday named under its first tick, today under its first');
});

test('a time-series tooltip names the day of a point before today', () => {
  const at = Date.now() - 2 * 86400000;
  const container = document.createElement('div');
  const chart = timeSeries(container, { t: [at, at + 60000], series: [{ label: 'Requests', values: [3, 4] }] });
  const tip = pointAt(chart, 0, container).innerHTML;
  assert.ok(tip.includes(`<div class="t">${fmt.day(at)} ${fmt.clock(at)}</div>`), tip);
  chart.destroy();
});

test('a chart runs over the whole window, however little of it the data covers (ui.adoc#time-series-charts)', () => {
  const win = windowFor();
  const late = win.to - 60000;
  const chart = timeSeries(document.createElement('div'), { t: [late, win.to - 30000], series: [{ label: 'heap', values: [1, 2] }] });
  const [from, to] = xRange(chart);
  assert.ok(Math.abs(from * 1000 - win.from) < 1000, 'it starts where the window does, not at the first sample');
  assert.ok(Math.abs(to * 1000 - win.to) < 1000, 'and ends where the window does');
  chart.destroy();
});

test('the first bucket, which starts before the window, stays on the axis', () => {
  const realNow = Date.now;
  const now = realNow();
  Date.now = () => now;
  try {
    const win = windowFor();
    const bucket = win.from - 7000;
    assert.deepEqual(chartWindow([bucket, bucket + 15000]), { ...win, from: bucket }, 'or uPlot leaves it out, and under `all` it holds the oldest span');
    assert.equal(chartWindow([win.to - 1000]).from, win.from, 'a sample in the window moves nothing');
    assert.equal(chartWindow().from, win.from);
    const chart = timeSeries(document.createElement('div'), { t: [bucket, bucket + 15000], series: [{ label: 'n', values: [1, 2] }] });
    assert.equal(xRange(chart)[0], bucket / 1000);
    chart.destroy();
  } finally {
    Date.now = realNow;
  }
});

test('a chart with no point draws the window, and an update moves it', () => {
  const win = { from: 1000000, to: 1900000 };
  const chart = timeSeries(document.createElement('div'), { t: [], window: win, series: [{ label: 'a', values: [] }, { label: 'b', values: [] }] });
  assert.deepEqual(chart.plot.data, [[1000, 1900], [null, null], [null, null]]);
  assert.deepEqual(xRange(chart), [1000, 1900]);
  chart.update({ t: [1500000], window: { from: 1200000, to: 2100000 }, series: [{ label: 'a', values: [1] }, { label: 'b', values: [2] }] });
  assert.deepEqual(xRange(chart), [1200, 2100]);
  chart.destroy();
});

test('a theme flip redraws the axis the data was loaded for, and the next load moves it', () => {
  const box = chartBox({ title: 'Metric' });
  const realNow = Date.now;
  const start = realNow();
  const spec = { t: [start - 60000, start], series: [{ label: 'v', values: [1, 2] }] };
  try {
    box.show(spec);
    const plotOf = () => box.body.children[0].plot;
    const before = plotOf().opts.scales.x.range();
    Date.now = () => start + 600000;
    retheme();
    assert.deepEqual(plotOf().opts.scales.x.range(), before, 'the same axis, ten minutes later');
    box.show(spec);
    assert.ok(plotOf().opts.scales.x.range()[1] > before[1], 'a new answer follows the clock');
  } finally {
    Date.now = realNow;
    box.destroy();
  }
});

test('over the part of the window with no point near, the tooltip stays hidden', () => {
  const t0 = Date.now() - 45000;
  const container = document.createElement('div');
  const chart = timeSeries(container, {
    t: [t0, t0 + 15000, t0 + 30000, t0 + 45000], window: { from: t0 - 855000, to: t0 + 45000 }, series: [{ label: 'heap', values: [1, 2, 3, 4] }],
  });
  assert.ok(pointAt(chart, 0, container).classList.contains('show'), 'the pointer on a point reads it');
  assert.ok(!pointAt(chart, 0, container, { idxs: [0, null] }).classList.contains('show'), 'uPlot found none within reach');
  const prox = chart.plot.opts.cursor.hover.prox;
  chart.plot.bbox.width = 90000;
  assert.equal(prox(chart.plot), 1500, 'one step of the series: 15 s of 900 s across the plot');
  chart.plot.bbox.width = 300;
  assert.equal(prox(chart.plot), 16, 'and 16 px at the least, however close the points lie');
  chart.destroy();
});

test('the charts of a page share a cursor, and a theme flip or a new answer keeps them in the group (ui.adoc#time-series-charts)', () => {
  const group = () => uPlot.sync(CURSOR_GROUP).plots;
  const spec = () => ({ t: [Date.now() - 60000, Date.now()], series: [{ label: 'v', values: [1, 2] }] });
  const boxes = [chartBox({ title: 'a' }), chartBox({ title: 'b' }), chartBox({ title: 'c' })];
  boxes.forEach((box) => box.show(spec()));
  const plotsOf = () => boxes.map((box) => box.body.children[0].plot);
  assert.deepEqual(group(), plotsOf());

  const first = plotsOf();
  retheme();
  assert.ok(plotsOf().every((plot, i) => plot !== first[i]), 'a flip builds new plots');
  assert.deepEqual(new Set(group()), new Set(plotsOf()), 'and those are the group, the old ones gone');

  boxes[1].show(spec());
  assert.deepEqual(new Set(group()), new Set(plotsOf()), 'as they are after a Live refresh');

  boxes[0].empty(document.createElement('p'));
  assert.equal(group().length, 2, 'an empty state lets its chart go');
  boxes.forEach((box) => box.destroy());
  assert.deepEqual(group(), [], 'and leaving the page lets them all go');
});

test('the tooltip stays on the chart under the pointer, and a chart following it hides its own', () => {
  const t = [Date.now() - 60000, Date.now()];
  const container = document.createElement('div');
  const chart = timeSeries(container, { t, series: [{ label: 'v', values: [1, 2] }] });
  assert.ok(pointAt(chart, 0, container).classList.contains('show'), 'under the pointer');
  assert.ok(!pointAt(chart, 0, container, { event: null }).classList.contains('show'), 'following another chart, with its line and points but no tooltip');
  chart.destroy();
});

/** Marks at these x positions: the fake plot places a value at itself, so a mark at `s` seconds is at `s` px. */
const marksAt = (...xs) => xs.map((x, i) => ({ id: i, at: x * 1000, name: 'start', service: 'svc-' + i }));

/** A chart under `marks`, what its draw hook writes on the canvas, in order, and its tooltip's container. */
function drawnMarks(marks, spec = {}) {
  state.marks = marks;
  const container = document.createElement('div');
  const chart = timeSeries(container, { t: [0, 500000], window: { from: 0, to: 500000 }, series: [{ label: 'v', values: [1, 2] }], ...spec });
  const calls = [];
  chart.plot.ctx = new Proxy({}, {
    get: (c, k) => {
      if (k === 'measureText') return () => ({ width: 40 });
      if (['moveTo', 'fillText', 'strokeText'].includes(k)) return (a, b) => calls.push({ call: k, a, b, strokeStyle: c.strokeStyle, fillStyle: c.fillStyle });
      return k in c ? c[k] : () => {};
    },
    set: (c, k, v) => { c[k] = v; return true; },
  });
  for (const hook of chart.plot.opts.hooks.draw) hook(chart.plot);
  return { chart, calls, container };
}

test('marks a few pixels apart make one line at the first of them, and a run stays near what it names', () => {
  const lines = (...xs) => markLines(marksAt(...xs), (m) => m.at / 1000).map((l) => [l.x, l.marks.length]);
  assert.deepEqual(lines(100, 101, 102, 104, 105), [[100, 5]], 'five starts in 7 s');
  assert.deepEqual(lines(100, 103, 106, 110, 115), [[100, 5]], 'the same five on a wider chart: each near the one before');
  assert.deepEqual(lines(100, 106), [[100, 1], [106, 1]], '6 px apart is two lines');
  assert.deepEqual(lines(105, 100), [[100, 2]], 'in time order, whatever the order they came');
  const run = Array.from({ length: 12 }, (_, i) => 100 + i * 5);
  assert.deepEqual(lines(...run), [[100, 5], [125, 5], [150, 2]], 'a long run keeps a line every 24 px or so');
});

test('a line\'s label gives each name once, counted where it repeats', () => {
  const named = (...names) => names.map((name) => ({ name }));
  assert.equal(markLabel(named('before')), 'before');
  assert.equal(markLabel(named('start', 'start', 'start', 'start', 'start')), 'start × 5');
  assert.equal(markLabel(named('start', 'before', 'start')), 'start × 2, before');
});

test('five starts within a few pixels draw one line labelled with their count, not a band (ui.adoc#marks-on-charts)', () => {
  try {
    const { chart, calls } = drawnMarks(marksAt(100, 101, 102, 104, 105));
    assert.deepEqual(calls.filter((c) => c.call === 'moveTo').map((c) => c.a), [100.5]);
    assert.deepEqual(calls.filter((c) => c.call === 'fillText').map((c) => c.a), ['start × 5']);
    chart.destroy();
  } finally {
    state.marks = [];
  }
});

test('a line that holds a person\'s mark takes the accent, and one of starts alone stays muted', () => {
  try {
    const mixed = drawnMarks([...marksAt(100), { id: 9, at: 102000, name: 'before', service: null }]);
    const line = mixed.calls.find((c) => c.call === 'moveTo');
    const label = mixed.calls.find((c) => c.call === 'fillText');
    assert.equal(line.strokeStyle, '#e2603f');
    assert.equal(label.a, 'start, before');
    assert.equal(label.fillStyle, '#ea8e76');
    mixed.chart.destroy();
    const starts = drawnMarks(marksAt(100, 102));
    assert.equal(starts.calls.find((c) => c.call === 'moveTo').strokeStyle, '#8a93a6');
    assert.equal(starts.calls.find((c) => c.call === 'fillText').fillStyle, '#8a93a6');
    starts.chart.destroy();
  } finally {
    state.marks = [];
  }
});

test('the labels go over every line on a halo of the panel, so a line beside one does not cross it', () => {
  try {
    const { chart, calls } = drawnMarks(marksAt(100, 120, 300));
    const lastLine = calls.map((c) => c.call).lastIndexOf('moveTo');
    const firstText = calls.findIndex((c) => c.call === 'strokeText');
    assert.ok(lastLine < firstText, 'every line first');
    assert.equal(calls[firstText].strokeStyle, '#1f232c', 'the halo is the panel');
    assert.deepEqual(calls.slice(firstText).map((c) => c.call), ['strokeText', 'fillText', 'strokeText', 'fillText'], 'and it goes under its text');
    assert.deepEqual(calls.filter((c) => c.call === 'fillText').map((c) => c.a), ['start', 'start'], 'the label at 120 px would overlap the one at 100');
    chart.destroy();
  } finally {
    state.marks = [];
  }
});

test('only the marks of the service on screen make up a line, and a mark outside the plot joins none', () => {
  try {
    state.service = 'svc-1';
    const filtered = drawnMarks(marksAt(100, 101, 102));
    assert.deepEqual(filtered.calls.filter((c) => c.call === 'fillText').map((c) => c.a), ['start']);
    filtered.chart.destroy();
    state.service = '';
    const outside = drawnMarks(marksAt(-2, 1, 501));
    assert.deepEqual(outside.calls.filter((c) => c.call === 'fillText').map((c) => c.a), ['start']);
    outside.chart.destroy();
  } finally {
    state.service = '';
    state.marks = [];
  }
});

test('the tooltip lists the marks of the line under the pointer, each with its service and time', () => {
  try {
    const { chart, container } = drawnMarks([...marksAt(100, 101, 102, 104, 105), { id: 9, at: 300000, name: '<b>', service: null }]);
    const tip = (left, cursor) => pointAt(chart, 0, container, { left, ...cursor });
    const over = tip(102).innerHTML;
    assert.match(over, /<div class="t">Marks<\/div>/);
    for (const i of [0, 1, 2, 3, 4]) assert.ok(over.includes(`svc-${i} `), 'the name of each: ' + over);
    assert.match(over, /<span class="k">v<\/span>|class="k"><i/, 'under the series rows');
    assert.ok(!tip(200).innerHTML.includes('Marks'), 'away from a line there are none');
    assert.ok(tip(300).innerHTML.includes('&lt;b&gt;'), 'a name is text, not markup');
    const empty = tip(102, { idxs: [0, null] });
    assert.ok(empty.classList.contains('show'), 'over a stretch with no point the marks still show');
    assert.ok(empty.innerHTML.includes('<div class="t">Marks</div>') && !empty.innerHTML.includes('<i style'), empty.innerHTML);
    chart.destroy();
  } finally {
    state.marks = [];
  }
});

test('a tooltip lists six marks and counts the rest', () => {
  try {
    const { chart, container } = drawnMarks(marksAt(...Array.from({ length: 9 }, (_, i) => 100 + i * 2)));
    const html = pointAt(chart, 0, container, { left: 104 }).innerHTML;
    assert.equal(html.match(/svc-\d/g).length, 6);
    assert.match(html, /3 more/);
    chart.destroy();
  } finally {
    state.marks = [];
  }
});
