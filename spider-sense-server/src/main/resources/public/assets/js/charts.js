// uPlot helpers. Colours are read from CSS custom properties at render time and
// every chart rebuilds itself when the theme changes or its container resizes.

import * as fmt from './format.js';
import { state, windowFor } from './api.js';
import { panel, readSeriesColors, serviceColor, svgElement } from './ui.js';

const uPlot = globalThis.uPlot;

const charts = new Set();

/** The colour names a chart spec uses, their custom properties, and the dark theme's value as a fallback. */
const TOKENS = {
  text: ['--text', '#e6e9ef'],
  muted: ['--text-muted', '#8a93a6'],
  line: ['--line', '#343a47'],
  panel: ['--bg-panel', '#1f232c'],
  raised: ['--bg-raised', '#2b303b'],
  accent: ['--accent', '#e2603f'],
  ok: ['--ok', '#5ec27f'],
  warn: ['--warn', '#f0b64b'],
  err: ['--err', '#e5484d'],
  silk: ['--silk', '#8a93a6'],
  bucket1: ['--bucket-1', '#5ec27f'],
  bucket2: ['--bucket-2', '#35c0b6'],
  bucket3: ['--bucket-3', '#f0b64b'],
  bucket4: ['--bucket-4', '#e2603f'],
  accentText: ['--accent-text', '#ea8e76'],
  okText: ['--ok-text', '#5ec27f'],
  warnText: ['--warn-text', '#f0b64b'],
  errText: ['--err-text', '#f6827f'],
};

/** The colours with a token of their own for text, which reaches 4.5:1 where the colour itself may not (ui.adoc#accessibility). */
const TEXT_OF = { accent: 'accentText', ok: 'okText', warn: 'warnText', err: 'errText', text: 'text', muted: 'muted' };

/** A spec colour as canvas text: its text token, or the muted grey for a colour that has none. */
function textColor(color, colors) {
  return colors[TEXT_OF[color]] || colors.muted;
}

/** Colours for the current theme, read fresh from the stylesheet. */
export function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const colors = {};
  for (const [key, [name, fallback]] of Object.entries(TOKENS)) colors[key] = cs.getPropertyValue(name).trim() || fallback;
  colors.series = readSeriesColors();
  return colors;
}

/**
 * A spec colour in its CSS form, `var(--accent)` or `var(--series-3)`, for an element rather than
 * the canvas: the browser recolours it when the theme flips, with no repaint (ui.adoc#palette).
 */
export function cssColor(color) {
  if (!color) return 'var(--silk)';
  if (TOKENS[color]) return 'var(' + TOKENS[color][0] + ')';
  const m = /^series(\d)$/.exec(color);
  if (m) return 'var(--series-' + ((+m[1] - 1) % 8 + 1) + ')';
  return color;
}

/**
 * The i-th of the eight series colours as a spec colour, `series1` to `series8`: a name, not the
 * palette's hex, so the rebuild after a theme flip draws it in the new palette.
 */
export function seriesToken(i) {
  return 'series' + ((i % 8) + 1);
}

/** Called by app.js after the theme flips. */
export function retheme() {
  for (const c of charts) c.rebuild();
}

/** Called by app.js when the marks changed: the same data, one more line on it. */
export function redrawAll() {
  for (const c of charts) if (c.plot) c.plot.redraw();
}

/** Canvas fonts cannot use CSS variables, so the UI font is resolved once per build. */
function uiFont(px = 11) {
  const family = getComputedStyle(document.documentElement).getPropertyValue('--font-ui').trim();
  return `${px}px ${family || 'system-ui, sans-serif'}`;
}

function withAlpha(hex, alpha) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

/**
 * The labels of a time axis' ticks, `splits` in seconds: the clock, and under the first tick of
 * each day that day, so an axis that runs before today or across midnight names its days
 * (ui.adoc#numbers-and-times).
 */
export function timeTicks(splits, short, now = Date.now()) {
  let previous = fmt.day(now);
  return splits.map((s) => {
    const ms = s * 1000;
    const clock = short ? fmt.clockShort(ms) : fmt.clock(ms);
    const day = fmt.day(ms);
    if (day === previous) return clock;
    previous = day;
    return clock + '\n' + day;
  });
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The steps of a time axis, in seconds: whole seconds at the least, the finest the clock it prints
 * reads, since a window that starts at a mark can be seconds long, and on to years, since uPlot
 * draws no tick at all when none of the steps keeps its ticks apart.
 */
export const TIME_INCRS = [1, 2, 5, 10, 15, 30,
  ...[1, 2, 5, 10, 15, 30].map((n) => n * MINUTE),
  ...[1, 2, 3, 4, 6, 8, 12].map((n) => n * HOUR),
  ...[1, 2, 3, 7, 14, 30, 60, 90, 180, 365, 730, 1825, 3650].map((n) => n * DAY)];

/** Nice tick values for the time axis of a window. */
function timeAxis(colors, opts = {}) {
  return {
    scale: 'x',
    stroke: colors.muted,
    grid: { stroke: withAlpha(colors.line, 0.75), width: 1 },
    ticks: { stroke: withAlpha(colors.line, 0.75), width: 1, size: 4 },
    font: uiFont(),
    space: 70,
    incrs: TIME_INCRS,
    values: (u, splits) => timeTicks(splits, opts.short),
  };
}

/**
 * Scales that count things; their axes and their range stay on whole numbers.
 * The steps run 1, 2, 5 times every power of ten up to 10^15, so a count of bytes in the
 * billions still finds a step that keeps its ticks apart: uPlot draws no tick and no grid at
 * all when none of the steps does.
 */
export const COUNT_INCRS = [];
for (let pow = 1; pow <= 1e15; pow *= 10) COUNT_INCRS.push(pow, 2 * pow, 5 * pow);

function isCountScale(scale) {
  return scale !== 'ms' && scale !== 'pct' && scale !== 'load';
}

/**
 * The scales of a chart's spec series that count things: neither a duration, a percentage nor a
 * load, and holding whole numbers only, so a metric whose values are fractions is not forced
 * onto whole-number ticks.
 */
export function countScales(specSeries) {
  const scales = new Set();
  const fractional = new Set();
  for (const s of specSeries) {
    const scale = s.scale || 'y';
    scales.add(scale);
    if ((s.values || []).some((v) => v != null && !Number.isInteger(v))) fractional.add(scale);
  }
  return new Set([...scales].filter((scale) => isCountScale(scale) && !fractional.has(scale)));
}

/** A series' value in a tooltip; a duration carries its own unit (ui.adoc#numbers-and-times). */
export function valueText(scale, v) {
  if (v == null || Number.isNaN(v)) return '-';
  if (scale === 'ms') return fmt.dur(v);
  if (scale === 'pct') return v.toFixed(1) + '%';
  return fmt.num(v);
}

/** A tick of an axis; the ticks of an `ms` axis stay in milliseconds, the unit its label names. */
export function tickText(scale, v) {
  if (v == null) return '';
  if (scale === 'ms') return fmt.durBare(v);
  if (scale === 'pct') return v.toFixed(v < 10 ? 1 : 0) + '%';
  return fmt.num(v);
}

/** A range of durations, each end in its own unit: "5,000 ms – 12.0 s". */
export function durationRange(from, to) {
  return fmt.dur(Math.max(0, from)) + ' – ' + fmt.dur(Math.max(0, to));
}

/**
 * A value axis' `size`: as wide as its widest tick in the axis font, and `min` at the least, so a
 * count in the billions keeps its leading digits and its values stay clear of the axis label,
 * which uPlot draws outside this width.
 */
function fitTicks(min) {
  return (u, values, axisIdx, cycleNum) => {
    const axis = u.axes[axisIdx];
    // A value axis' ticks do not depend on the plot's width, so the first pass settles it.
    if (cycleNum > 1 && axis._size != null) return axis._size;
    let widest = 0;
    if (values && values.length) {
      u.ctx.font = axis.font[0];
      for (const v of values) if (v != null) widest = Math.max(widest, u.ctx.measureText(String(v)).width);
    }
    const ticks = axis.ticks && axis.ticks.show ? axis.ticks.size : 0;
    return Math.max(min, Math.ceil(widest / (devicePixelRatio || 1) + ticks + axis.gap + 2));
  };
}

function valueAxis(colors, axisOpts = {}) {
  return {
    scale: axisOpts.scale || 'y',
    side: axisOpts.side === undefined ? 3 : axisOpts.side,
    stroke: axisOpts.stroke || colors.muted,
    grid: axisOpts.grid === false ? { show: false } : { stroke: withAlpha(colors.line, 0.75), width: 1 },
    ticks: { show: false },
    font: uiFont(),
    size: fitTicks(axisOpts.size || 52),
    label: axisOpts.label,
    labelSize: axisOpts.label ? 18 : 0,
    labelFont: uiFont(),
    labelGap: 2,
    incrs: axisOpts.count ? COUNT_INCRS : undefined,
    values: axisOpts.values,
  };
}

/**
 * A resizing, theme-aware chart.
 * build(width, height, colors) must return { opts, data }.
 */
class Chart {
  constructor(container, build, height) {
    this.container = container;
    this.build = build;
    this.height = height;
    this.plot = null;
    this.data = null;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(container);
    charts.add(this);
    this.rebuild();
  }

  /** The container's content box: clientWidth still counts the padding. */
  width() {
    const cs = getComputedStyle(this.container);
    const pad = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    return Math.max(120, (this.container.clientWidth || 600) - pad);
  }

  rebuild() {
    const colors = themeColors();
    const w = this.width();
    const built = this.build(w, this.height, colors, this);
    if (!built) return;
    if (this.plot) { this.plot.destroy(); this.plot = null; }
    this.container.replaceChildren();
    this.data = built.data;
    this.plot = new uPlot({ width: w, height: this.height, ...built.opts }, built.data, this.container);
    if (built.after) built.after(this.plot);
  }

  resize() {
    if (!this.plot) return;
    const w = this.width();
    if (Math.abs(w - this.plot.width) < 2) return;
    this.plot.setSize({ width: w, height: this.height });
  }

  destroy() {
    charts.delete(this);
    this.ro.disconnect();
    if (this.plot) this.plot.destroy();
    this.plot = null;
    this.container.replaceChildren();
  }
}

export { Chart };

/** A tooltip's left edge, centred on `anchor` and kept 4 px inside a box `width` wide. */
export function tipLeft(anchor, tipWidth, width) {
  return Math.min(Math.max(anchor - tipWidth / 2, 4), width - tipWidth - 4) + 'px';
}

function tooltipFor(container) {
  let tip = container.querySelector('.chart-tip');
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'chart-tip';
    container.appendChild(tip);
  }
  return tip;
}

/** Marks fewer than this many CSS pixels apart draw as one line (ui.adoc#marks-on-charts). */
const MARK_GAP_PX = 6;

/** One line stands for marks across this many CSS pixels at the most, so it stays beside what it names. */
const MARK_RUN_PX = 24;

/** The marks a tooltip lists; it counts the rest. */
const MARK_TIP_ROWS = 6;

/**
 * The lines marks draw, oldest first: a mark joins the line before it when it falls within
 * MARK_GAP_PX of that line's last mark and MARK_RUN_PX of its first, where the line stands.
 * `xOf(mark)` is a mark's position in CSS pixels.
 */
export function markLines(marks, xOf) {
  const lines = [];
  for (const mark of marks.slice().sort((a, b) => a.at - b.at)) {
    const x = xOf(mark);
    const line = lines[lines.length - 1];
    if (line && x - line.end < MARK_GAP_PX && x - line.x < MARK_RUN_PX) {
      line.marks.push(mark);
      line.end = x;
    } else {
      lines.push({ x, end: x, marks: [mark] });
    }
  }
  return lines;
}

/** A line's label: its names in time order, each once and counted when it repeats, `start × 5`. */
export function markLabel(marks) {
  const counts = new Map();
  for (const mark of marks) counts.set(mark.name, (counts.get(mark.name) || 0) + 1);
  return [...counts].map(([name, n]) => (n > 1 ? name + ' × ' + n : name)).join(', ');
}

/** The lines of the marks inside a chart's plot. A mark that names a service belongs to that service only. */
function plotMarkLines(u) {
  const width = u.bbox.width / (devicePixelRatio || 1);
  const xOf = (mark) => u.valToPos(mark.at / 1000, 'x');
  return markLines((state.marks || []).filter((m) => m && m.at != null
    && (!m.service || !state.service || m.service === state.service)
    && xOf(m) >= 0 && xOf(m) <= width), xOf);
}

/**
 * The marks of the shared state, drawn on every time series (ui.adoc#marks-on-charts): a dashed
 * vertical line the full height of the plot with its label beside it, muted for the automatic
 * `start` marks and accent for a line that holds one a person or an agent made, the label in the
 * accent's text token. The labels go over every line, each on a halo of the panel, so a line
 * beside one does not cross it.
 */
function drawMarks(u, colors) {
  const lines = plotMarkLines(u);
  if (!lines.length) return;
  const dpr = devicePixelRatio || 1;
  const ctx = u.ctx;
  const { left, top, width, height } = u.bbox;
  const canvasX = (line) => Math.round(left + line.x * dpr) + 0.5;
  const automatic = (line) => line.marks.every((m) => m.name === 'start');
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, width, height);
  ctx.clip();
  ctx.lineWidth = Math.max(1, Math.round(dpr));
  ctx.setLineDash([4 * dpr, 3 * dpr]);
  for (const line of lines) {
    ctx.strokeStyle = automatic(line) ? colors.muted : colors.accent;
    ctx.beginPath();
    ctx.moveTo(canvasX(line), top);
    ctx.lineTo(canvasX(line), top + height);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.font = uiFont(11 * dpr);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  ctx.lineWidth = 3 * dpr;
  ctx.strokeStyle = colors.panel;
  let labelEnd = -Infinity;
  for (const line of lines) {
    const x = canvasX(line) + 3 * dpr;
    // two lines a few pixels apart get only one readable label, and the tooltip names the rest
    if (x < labelEnd) continue;
    const label = markLabel(line.marks);
    ctx.strokeText(label, x, top + 2 * dpr);
    ctx.fillStyle = automatic(line) ? colors.muted : colors.accentText;
    ctx.fillText(label, x, top + 2 * dpr);
    labelEnd = x + ctx.measureText(label).width + 4 * dpr;
  }
  ctx.restore();
}

/** A tooltip's rows for the mark line under the pointer at `left`: each mark's name, service and time. */
function markTipRows(u, left) {
  const reach = MARK_GAP_PX / 2;
  const line = plotMarkLines(u).find((l) => left >= l.x - reach && left <= l.end + reach);
  if (!line) return '';
  const rows = line.marks.slice(0, MARK_TIP_ROWS).map((m) => `<span class="k">${escapeHtml(m.name)}</span>`
    + `<span class="v">${escapeHtml([m.service, fmt.time(m.at)].filter(Boolean).join(' '))}</span>`);
  const more = line.marks.length - rows.length;
  if (more > 0) rows.push(`<span class="k">${fmt.count(more)} more</span><span class="v"></span>`);
  return `<div class="t">Marks</div>${rows.join('')}`;
}

/**
 * Series that carry their own `t` (api.adoc#metrics, a JVM memory pool) are sampled at
 * different instants, so a chart of several of them runs on the union of their timestamps.
 */
export function alignedTimes(series) {
  const all = new Set();
  for (const s of series) for (const x of s.t || []) all.add(x);
  return Array.from(all).sort((a, b) => a - b);
}

/** One array of a series (`v`, `p95`, `count`, `used`) on the shared axis, `null` where it has no point. */
export function alignTo(t, s, key) {
  const values = s[key] || [];
  const byTime = new Map();
  (s.t || []).forEach((x, i) => { byTime.set(x, values[i] == null ? null : values[i]); });
  return t.map((x) => (byTime.has(x) ? byTime.get(x) : null));
}

/**
 * A time series' data columns and paint order, from its spec series.
 * A series with `stack: <key>` sits on the previous series carrying the same key, so its
 * column holds the cumulative value.
 * uPlot paints series in order, so within a stack the tallest cumulative series goes first
 * and the ones below it paint over it: `order` lists the spec indexes in paint order,
 * `columns` their values in that order, and `column[i]` is spec series i's uPlot series index
 * (1-based, after the time column).
 * Bars take one slot per stack group and one per unstacked bar series: `slotOf` maps a bar
 * series' spec index to its slot, and `bars` counts the slots.
 */
export function stackColumns(specSeries) {
  const running = new Map();
  const values = specSeries.map((s) => {
    const raw = s.values || [];
    if (!s.stack) return raw.map((v) => (v == null ? null : v));
    const under = running.get(s.stack) || [];
    const out = raw.map((v, i) => (under[i] || 0) + (v == null ? 0 : v));
    running.set(s.stack, out);
    return out;
  });
  const order = specSeries.map((s, i) => i);
  const groups = new Map();
  specSeries.forEach((s, i) => {
    if (!s.stack) return;
    if (!groups.has(s.stack)) groups.set(s.stack, []);
    groups.get(s.stack).push(i);
  });
  for (const slots of groups.values()) {
    const reversed = slots.slice().reverse();
    slots.forEach((slot, k) => { order[slot] = reversed[k]; });
  }
  const column = [];
  order.forEach((specIndex, k) => { column[specIndex] = k + 1; });
  const slotKeys = [];
  const slotOf = new Map();
  specSeries.forEach((s, i) => {
    if (s.type !== 'bar') return;
    const key = s.stack ? 'stack:' + s.stack : 'bar:' + i;
    let k = slotKeys.indexOf(key);
    if (k < 0) { k = slotKeys.length; slotKeys.push(key); }
    slotOf.set(i, k);
  });
  return { columns: order.map((i) => values[i]), order, column, slotOf, bars: slotKeys.length };
}

/**
 * The window a chart of `t` runs over: the top bar's, reaching back to the first of `t`, since a
 * bucket is aligned to the epoch and the first one starts at or before the window, and uPlot
 * leaves out a point left of its axis (ui.adoc#time-series-charts).
 */
export function chartWindow(t = []) {
  const win = windowFor();
  return t.length && t[0] < win.from ? { ...win, from: t[0] } : win;
}

/** The pointer reads a point this many CSS pixels away at the least, however close its points lie. */
const MIN_HOVER_REACH_PX = 16;

/**
 * The uPlot sync group of the time series on screen: one page at a time, so one key. A plot joins
 * it when it is built, a rebuild's too, and leaves it when destroyed.
 */
export const CURSOR_GROUP = 'time-series';

/**
 * A time series.
 * spec = {
 *   height, t: [msEpoch], short, window: { from, to },
 *   series: [{ label, values, color, type: 'bar'|'line'|'area', scale: 'y'|'ms'|'pct', width, fill, dash, stack, tipValues, auto, legendValue }],
 *   axes: [{ scale, side, label, values }],
 *   legend: true
 * }
 * The tooltip gives a series' `values`, or its `tipValues` when what it draws is not what it counts,
 * as the requests without an error that a bar of requests stacks its errors on.
 * `auto: false` leaves a line out of its scale's range, so it shows only when it falls inside the
 * range the others set, and the legend gives its `legendValue` either way.
 * `window` is the x axis, chartWindow(t) by default, kept until the next `update` so a theme flip
 * redraws the same axis; the charts of a page that mix buckets and samples name one window.
 */
export function timeSeries(container, spec) {
  let win = spec.window || chartWindow(spec.t);
  const chart = new Chart(container, (width, height, colors) => {
    const xs = (spec.t || []).map((ms) => ms / 1000);
    const { columns, order, column, slotOf, bars } = stackColumns(spec.series);
    const from = win.from / 1000, to = win.to / 1000;
    // uPlot ranges no axis over no data, so a chart with no point holds the window's two ends.
    const data = xs.length ? [xs, ...columns] : [[from, to], ...columns.map(() => [null, null])];
    const scales = { x: { time: true, range: () => [from, to] } };
    // One step of the series, the time a bucket or a sample stands for.
    const step = xs.length > 1 ? (xs[xs.length - 1] - xs[0]) / (xs.length - 1) : 0;
    const counts = countScales(spec.series);
    const series = [{ label: 'Time' }];
    for (const specIndex of order) {
      const s = spec.series[specIndex];
      const color = resolveColor(s.color, colors);
      const scale = s.scale || 'y';
      scales[scale] = scales[scale] || { range: rangeFor(scale, counts.has(scale)) };
      if (s.type === 'bar') {
        const idx = slotOf.get(specIndex);
        series.push({
          // a stacked bar is opaque, so the segment under it does not tint it
          label: s.label, scale, stroke: color, fill: withAlpha(color, s.fillAlpha == null ? (s.stack ? 1 : 0.85) : s.fillAlpha),
          width: 0, points: { show: false },
          paths: uPlot.paths.bars({ size: [bars > 1 && idx > 0 ? 0.62 : 0.72, 24, 1], align: 0, radius: 0.15 }),
          value: (u, v) => valueText(scale, v),
        });
      } else {
        series.push({
          label: s.label, scale, stroke: color, width: s.width || 2,
          auto: s.auto !== false,
          dash: s.dash || null,
          fill: s.type === 'area' ? withAlpha(color, 0.12) : null,
          points: { show: false },
          spanGaps: true,
          value: (u, v) => valueText(scale, v),
        });
      }
    }
    const axes = [timeAxis(colors, { short: spec.short })];
    const declared = spec.axes || [{ scale: 'y' }];
    declared.forEach((a, i) => {
      axes.push(valueAxis(colors, {
        scale: a.scale || 'y',
        side: a.side !== undefined ? a.side : (i === 0 ? 3 : 1),
        label: a.label,
        // uPlot writes an axis' values and label in its stroke, so a coloured axis takes the colour's text token
        stroke: a.color ? textColor(a.color, colors) : colors.muted,
        grid: i === 0,
        count: counts.has(a.scale || 'y'),
        values: a.values || ((u, splits) => splits.map((s) => tickText(a.scale || 'y', s))),
        size: a.size,
      }));
    });
    return {
      data,
      opts: {
        scales,
        series,
        axes,
        legend: { show: false },
        cursor: {
          y: false,
          drag: { x: false, y: false },
          points: { size: 7, width: 2, fill: (u, i) => u.series[i].stroke },
          // Over the part of the window with no point near, the pointer reads nothing rather than the nearest sample.
          hover: { prox: (u) => Math.max(MIN_HOVER_REACH_PX, (step / (to - from)) * (u.bbox.width / (devicePixelRatio || 1))) },
          // Followed by time alone: the y scales differ, and no chart here draws a horizontal line.
          sync: { key: CURSOR_GROUP, scales: ['x', null] },
        },
        padding: [10, 8, 0, 0],
        hooks: {
          draw: [(u) => drawMarks(u, colors)],
          setCursor: [(u) => {
            const tip = tooltipFor(container);
            const { idx, idxs, left, top, event } = u.cursor;
            // A chart following another's cursor has no event of its own, and the tooltip stays with the pointer.
            if (event == null || left < 0) { tip.classList.remove('show'); return; }
            const rows = idx == null || idxs[1] == null ? [] : spec.series.map((s, i) => {
              const v = (s.tipValues || s.values || [])[idx];      // the raw value, not the stacked one
              if (v == null) return null;
              const color = resolveColor(s.color, colors);
              return `<span class="k"><i style="background:${color}"></i>${escapeHtml(s.label)}</span><span class="v">${escapeHtml(u.series[column[i]].value(u, v))}</span>`;
            }).filter(Boolean);
            const marks = markTipRows(u, left);
            if (!rows.length && !marks) { tip.classList.remove('show'); return; }
            const at = rows.length ? u.data[0][idx] : u.posToVal(left, 'x');
            tip.innerHTML = `<div class="t">${fmt.time(at * 1000)}</div>${rows.join('')}${marks}`;
            tip.classList.add('show');
            const w2 = tip.offsetWidth;
            tip.style.left = tipLeft(left, w2, u.width);
            tip.style.top = Math.max(4, top - tip.offsetHeight - 12) + 'px';
          }],
          setSize: [(u) => { const tip = container.querySelector('.chart-tip'); if (tip) tip.classList.remove('show'); }],
        },
      },
    };
  }, spec.height || 220);

  chart.update = (next) => {
    Object.assign(spec, next);
    win = next.window || chartWindow(spec.t);
    chart.rebuild();
  };
  return chart;
}

/**
 * A value scale's range: from 0, or from 15% under the lowest value when one is below 0, to 15%
 * over the highest, or to 0 when none is above it. uPlot gives a scale with no value a null or an
 * infinite min and max.
 */
function rangeFor(scale, count) {
  return (u, min, max) => {
    const top = Number.isFinite(max) && max > 0 ? max * 1.15 : 0;
    if (Number.isFinite(min) && min < 0) return [min * 1.15, top];
    // A count or a percentage never shrinks below [0, 1], so a series that stays at 0 still
    // gets whole-number ticks rather than thirds.
    if (count || scale === 'pct') return [0, Math.max(1, top)];
    return [0, top || 1];
  };
}

function resolveColor(color, colors) {
  if (!color) return colors.silk;
  if (color[0] === '#' || color.startsWith('rgb')) return color;
  if (colors[color]) return colors[color];
  const m = /^series(\d)$/.exec(color);
  if (m) return colors.series[(+m[1] - 1) % colors.series.length];
  return color;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/** A legend row that goes above a chart; items = [{label, color, muted}]. */
export function legend(items, opts = {}) {
  const node = document.createElement('div');
  node.className = 'chart-legend';
  for (const item of items) {
    const btn = document.createElement(opts.onToggle ? 'button' : 'span');
    btn.className = 'legend-item' + (item.off ? ' off' : '');
    if (opts.onToggle) {
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(!item.off));
      btn.addEventListener('click', () => opts.onToggle(item));
    }
    const swatch = document.createElement('i');
    swatch.style.background = cssColor(item.color);
    btn.appendChild(swatch);
    btn.appendChild(document.createTextNode(item.label));
    if (item.value != null) {
      const v = document.createElement('span');
      v.className = 'legend-value';
      v.textContent = item.value;
      btn.appendChild(v);
    }
    node.appendChild(btn);
  }
  return node;
}

/**
 * The legend a spec's series imply: each series under its `legendLabel`, or its `label` when the
 * legend says no more than the tooltip, with its `legendValue` if it has one; `legend: false`
 * leaves one out, and `spec.legendExtra` adds items after them. One declaration, so a colour or a name cannot differ between the two.
 */
export function legendItems(spec) {
  return (spec.series || [])
    .filter((s) => s.legend !== false)
    .map((s) => ({ label: s.legendLabel || s.label, color: s.color, ...(s.legendValue == null ? {} : { value: s.legendValue }) }))
    .concat(spec.legendExtra || []);
}

/**
 * A time series in a panel, its legend above it: `show(spec)` draws it the first time and
 * redraws it after, `empty(content)` lets the chart go and puts something else in its place until
 * the next `show`, so a theme flip does not draw it back, and `destroy()` lets it go.
 * `legend: false` leaves the legend out.
 */
export function chartBox({ title, actions, legend: withLegend = true } = {}) {
  const legendNode = document.createElement('div');
  const body = document.createElement('div');
  body.className = 'chart';
  const node = panel({ title, actions }, withLegend ? legendNode : null, body);
  let chart = null;
  return {
    node,
    body,
    show(spec) {
      if (withLegend) legendNode.replaceChildren(legend(legendItems(spec)));
      if (chart) chart.update(spec);
      else chart = timeSeries(body, spec);
    },
    empty(content) {
      if (chart) chart.destroy();
      chart = null;
      legendNode.replaceChildren();
      body.replaceChildren(content);
    },
    setTitle(text) {
      const heading = node.querySelector('.panel-title');
      if (heading) heading.textContent = text;
    },
    destroy() {
      if (chart) chart.destroy();
      chart = null;
    },
  };
}

/** An inline SVG sparkline: no library, no interaction, 120x28 by default. */
export function sparkline(values, opts = {}) {
  const width = opts.width || 120, height = opts.height || 28;
  const svg = svgElement('svg', {
    class: 'sparkline', viewBox: `0 0 ${width} ${height}`, width, height,
    role: 'img', 'aria-label': opts.label || 'Requests per bucket',
  });
  const vals = (values || []).map((v) => (v == null ? 0 : v));
  if (vals.length < 2) {
    svg.appendChild(svgElement('line', { x1: 0, x2: width, y1: height - 1, y2: height - 1, class: 'spark-flat' }));
    return svg;
  }
  const max = Math.max(1, ...vals);
  const step = width / (vals.length - 1);
  const y = (v) => height - 1 - (v / max) * (height - 3);
  const pts = vals.map((v, i) => `${(i * step).toFixed(2)},${y(v).toFixed(2)}`);
  const area = svgElement('path', { d: `M0,${height} L${pts.join(' L')} L${width},${height} Z`, class: 'spark-area' });
  const path = svgElement('path', { d: 'M' + pts.join(' L'), class: 'spark-line' });
  svg.appendChild(area);
  svg.appendChild(path);
  // A style, not an attribute: the stylesheet's .spark-line would win over an attribute, and a
  // var() in a style follows the theme.
  if (opts.color) {
    path.style.stroke = opts.color;
    area.style.fill = 'color-mix(in srgb, ' + opts.color + ' 14%, transparent)';
  }
  return svg;
}

/**
 * The fields of a scatter point, as api.adoc#scatter sends it:
 * [start, durationMs, service, endpointName, traceId, flags].
 */
export const POINT = { START: 0, MS: 1, SERVICE: 2, ENDPOINT: 3, TRACE: 4, FLAGS: 5 };

/** The flags of a point: 1 is an error, 2 a slow request (and 4 a slow query). */
export const isError = (p) => (p[POINT.FLAGS] & 1) !== 0;
export const isSlow = (p) => (p[POINT.FLAGS] & 2) !== 0;

/** A click picks the nearest point within this many CSS pixels. */
const PICK_RADIUS_PX = 12;

/**
 * The response-time scatter: one dot per request, or a density heatmap, drawn by
 * hand in a draw hook.
 * points: [start, durationMs, service, endpoint, traceId, flags]
 * opts: { height, mode, logScale, yMax, hidden:Set(service), select, onSelect(rect), onPick(point) }
 */
export function scatterChart(container, opts) {
  // The scatter's own view state; `state` would shadow the shared state drawMarks reads.
  const view = {
    points: opts.points || [],
    mode: opts.mode === 'heatmap' ? 'heatmap' : 'dots',
    logScale: !!opts.logScale,
    hidden: opts.hidden || new Set(),
    window: opts.window,
    yMax: opts.yMax,
    /** The selection in values ({ from, to, minMs, maxMs }), which every rebuild redraws. */
    select: opts.select || null,
  };

  const chart = new Chart(container, (width, height, colors) => {
    const visible = view.points.filter((p) => !view.hidden.has(p[POINT.SERVICE]));
    const xs = visible.map((p) => p[POINT.START] / 1000);
    const ys = visible.map((p) => p[POINT.MS]);
    // The log axis starts under the fastest visible point, at 0.5 ms at the most, so no point
    // falls below it; a point of 0 ms, which a log axis has no room for, sits on its bottom edge.
    const fastest = ys.reduce((m, y) => Math.min(m, y), Infinity);
    const floor = view.logScale ? Math.max(0.01, Math.min(0.5, fastest * 0.8)) : 0;
    /** A point's y position, a 0 ms point on the log axis' floor; `canvas` in canvas pixels. */
    const yOf = (plot, p, canvas = false) => plot.valToPos(Math.max(p[POINT.MS], floor || 0.0001), 'y', canvas);
    // The linear axis stops at yMax so a few outliers do not flatten the rest; the log
    // scale has room for them, so it runs to the slowest point.
    // A loop, not a spread: a long Live session holds more points than a call takes arguments.
    const slowest = ys.reduce((m, y) => Math.max(m, y), 10);
    const top = view.logScale ? slowest * 1.05 : (view.yMax || slowest * 1.05);
    const data = [xs.length ? xs : [view.window.from / 1000, view.window.to / 1000], xs.length ? ys : [null, null]];

    // The heatmap's cells, in CSS pixels, recomputed on every draw so the hover can
    // read the same bins the canvas shows.
    let bins = null;
    const CELL_W = 6, ROWS = 24;

    // Cell coordinates are CSS pixels inside the plotting area, the space valToPos
    // and posToVal speak; the canvas adds the bbox offset and the pixel ratio.
    const binPoints = (u) => {
      const dpr = devicePixelRatio || 1;
      const width = u.bbox.width / dpr, height = u.bbox.height / dpr;
      const cols = Math.max(1, Math.round(width / CELL_W));
      const cellW = width / cols, cellH = height / ROWS;
      const cells = new Map();
      let max = 0;
      for (const p of visible) {
        const x = u.valToPos(p[POINT.START] / 1000, 'x');
        const y = yOf(u, p);
        if (x < -0.5 || x > width + 0.5 || y < -0.5 || y > height + 0.5) continue;
        const c = Math.min(cols - 1, Math.max(0, Math.floor(x / cellW)));
        const r = Math.min(ROWS - 1, Math.max(0, Math.floor(y / cellH)));
        const key = c + ':' + r;
        let cell = cells.get(key);
        if (!cell) { cell = { c, r, count: 0, errors: 0 }; cells.set(key, cell); }
        cell.count++;
        if (isError(p)) cell.errors++;
        if (cell.count > max) max = cell.count;
      }
      return { cells, cols, rows: ROWS, cellW, cellH, width, height, max };
    };

    const drawHeatmap = (u) => {
      const dpr = devicePixelRatio || 1;
      const ctx = u.ctx;
      bins = binPoints(u);
      ctx.save();
      ctx.beginPath();
      ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
      ctx.clip();
      for (const cell of bins.cells.values()) {
        const x = u.bbox.left + cell.c * bins.cellW * dpr;
        const y = u.bbox.top + cell.r * bins.cellH * dpr;
        const cw = bins.cellW * dpr, ch = bins.cellH * dpr;
        const alpha = Math.max(0.08, Math.sqrt(cell.count / Math.max(1, bins.max)));
        ctx.fillStyle = withAlpha(colors.accent, alpha);
        ctx.fillRect(x, y, cw, ch);
        if (cell.errors) {
          ctx.strokeStyle = colors.err;
          ctx.lineWidth = 1 * dpr;
          ctx.strokeRect(x + dpr / 2, y + dpr / 2, cw - dpr, ch - dpr);
        }
      }
      ctx.restore();
    };

    const drawPoints = (u) => {
      if (view.mode === 'heatmap') { drawHeatmap(u); return; }
      bins = null;
      const ctx = u.ctx;
      const { left, top: t, width, height } = u.bbox;
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, t, width, height);
      ctx.clip();
      const colorFor = new Map();
      const pts = visible;
      // plain points first, then slow rings, then errors on top
      for (const p of pts) {
        if (isError(p)) continue;
        let c = colorFor.get(p[POINT.SERVICE]);
        if (!c) { c = serviceColor(p[POINT.SERVICE]); colorFor.set(p[POINT.SERVICE], c); }
        const x = u.valToPos(p[POINT.START] / 1000, 'x', true);
        const y = yOf(u, p, true);
        if (y < t - 4) continue;
        ctx.fillStyle = c;
        ctx.globalAlpha = 0.85;
        ctx.beginPath();
        ctx.arc(x, y, 2.1 * devicePixelRatio, 0, Math.PI * 2);
        ctx.fill();
        if (isSlow(p)) {
          ctx.globalAlpha = 1;
          ctx.strokeStyle = colors.warn;
          ctx.lineWidth = 1.5 * devicePixelRatio;
          ctx.beginPath();
          ctx.arc(x, y, 4.6 * devicePixelRatio, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
      ctx.strokeStyle = colors.err;
      ctx.lineWidth = 1.6 * devicePixelRatio;
      for (const p of pts) {
        if (!isError(p)) continue;
        const x = u.valToPos(p[POINT.START] / 1000, 'x', true);
        const y = yOf(u, p, true);
        if (y < t - 4) continue;
        const r = 3.6 * devicePixelRatio;
        ctx.beginPath();
        ctx.moveTo(x - r, y - r); ctx.lineTo(x + r, y + r);
        ctx.moveTo(x + r, y - r); ctx.lineTo(x - r, y + r);
        ctx.stroke();
      }
      ctx.restore();
    };

    // uPlot keeps the rectangle in the instance a rebuild throws away, so the new one redraws
    // it from the selection's values, clipped to the plot, without firing onSelect again.
    const restoreSelect = (u) => {
      const s = view.select;
      if (!s) return;
      const dpr = devicePixelRatio || 1;
      const clip = (v, max) => Math.min(max, Math.max(0, v));
      const w = u.bbox.width / dpr, hgt = u.bbox.height / dpr;
      const left = clip(u.valToPos(s.from / 1000, 'x'), w), right = clip(u.valToPos(s.to / 1000, 'x'), w);
      const top = clip(u.valToPos(s.maxMs, 'y'), hgt), bottom = clip(u.valToPos(Math.max(s.minMs, floor || 0.0001), 'y'), hgt);
      if (right - left < 1 || bottom - top < 1) return;
      u.setSelect({ left, top, width: right - left, height: bottom - top }, false);
    };

    return {
      data,
      opts: {
        scales: {
          x: { time: true, range: () => [view.window.from / 1000, view.window.to / 1000] },
          y: {
            distr: view.logScale ? 3 : 1,
            range: () => [floor, top],
          },
        },
        series: [
          { label: 'Time' },
          { label: 'Response time', scale: 'y', paths: () => null, points: { show: false } },
        ],
        axes: [
          timeAxis(colors),
          valueAxis(colors, { scale: 'y', count: false, label: 'Response time (ms)', size: 60, values: (u, splits) => splits.map((s) => tickText('ms', s)) }),
        ],
        legend: { show: false },
        cursor: {
          drag: { x: true, y: true, setScale: false },
          points: { show: false },
          dataIdx: () => null,
        },
        padding: [10, 12, 0, 0],
        hooks: {
          draw: [drawPoints],
          setSelect: [(u) => {
            const sel = u.select;
            if (!sel || sel.width < 3 || sel.height < 3) return;
            const x0 = u.posToVal(sel.left, 'x') * 1000;
            const x1 = u.posToVal(sel.left + sel.width, 'x') * 1000;
            const y1 = u.posToVal(sel.top, 'y');
            const y0 = u.posToVal(sel.top + sel.height, 'y');
            // Whole milliseconds, widened rather than rounded, so a point on the edge stays inside.
            view.select = { from: Math.floor(x0), to: Math.ceil(x1), minMs: Math.max(0, y0), maxMs: y1 };
            if (opts.onSelect) opts.onSelect(view.select);
          }],
          ready: [restoreSelect],
        },
      },
      after: (plot) => {
        const over = plot.over;
        const tip = tooltipFor(container);
        const pick = (ev) => {
          const rect = over.getBoundingClientRect();
          const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
          let best = null, bestD = PICK_RADIUS_PX * PICK_RADIUS_PX;
          for (const p of view.points) {
            if (view.hidden.has(p[POINT.SERVICE])) continue;
            const x = plot.valToPos(p[POINT.START] / 1000, 'x');
            const y = yOf(plot, p);
            const d = (x - px) * (x - px) + (y - py) * (y - py);
            if (d < bestD) { bestD = d; best = p; }
          }
          return best;
        };
        const showHeatmapTip = (ev) => {
          over.style.cursor = 'crosshair';
          const rect = over.getBoundingClientRect();
          const px = ev.clientX - rect.left, py = ev.clientY - rect.top;
          const cell = bins
            ? bins.cells.get(Math.floor(px / bins.cellW) + ':' + Math.floor(py / bins.cellH))
            : null;
          if (!cell) { tip.classList.remove('show'); return; }
          const x0 = plot.posToVal(cell.c * bins.cellW, 'x') * 1000;
          const x1 = plot.posToVal((cell.c + 1) * bins.cellW, 'x') * 1000;
          const yTop = plot.posToVal(cell.r * bins.cellH, 'y');
          const yBottom = plot.posToVal((cell.r + 1) * bins.cellH, 'y');
          tip.innerHTML = `<div class="t">${fmt.time(x0)} – ${fmt.time(x1)}</div>` +
            `<span class="k">Response time</span><span class="v">${durationRange(yBottom, yTop)}</span>` +
            `<span class="k">Requests</span><span class="v">${fmt.count(cell.count)}</span>` +
            (cell.errors ? `<span class="k">Errors</span><span class="v">${fmt.count(cell.errors)}</span>` : '');
          tip.classList.add('show');
          const tw = tip.offsetWidth;
          tip.style.left = tipLeft((cell.c + 0.5) * bins.cellW, tw, rect.width);
          tip.style.top = Math.max(4, cell.r * bins.cellH - tip.offsetHeight - 10) + 'px';
        };

        over.addEventListener('mousemove', (ev) => {
          if (view.mode === 'heatmap') { showHeatmapTip(ev); return; }
          const p = pick(ev);
          if (!p) { tip.classList.remove('show'); over.style.cursor = 'crosshair'; return; }
          over.style.cursor = 'pointer';
          tip.innerHTML = `<div class="t">${escapeHtml(p[POINT.ENDPOINT])}</div>` +
            `<span class="k"><i style="background:${serviceColor(p[POINT.SERVICE])}"></i>${escapeHtml(p[POINT.SERVICE])}</span><span class="v">${fmt.dur(p[POINT.MS])}</span>` +
            `<span class="k">Time</span><span class="v">${fmt.time(p[POINT.START])}</span>`;
          tip.classList.add('show');
          const rect = over.getBoundingClientRect();
          const left = plot.valToPos(p[POINT.START] / 1000, 'x');
          const topPos = yOf(plot, p);
          const tw = tip.offsetWidth;
          tip.style.left = tipLeft(left, tw, rect.width);
          tip.style.top = Math.max(4, topPos - tip.offsetHeight - 14) + 'px';
        });
        over.addEventListener('mouseleave', () => tip.classList.remove('show'));
        over.addEventListener('click', (ev) => {
          if (view.mode === 'heatmap') return;      // a cell is not one trace
          const p = pick(ev);
          if (p && opts.onPick) opts.onPick(p);
        });
      },
    };
  }, opts.height || 380);

  chart.setPoints = (points, window, yMax) => {
    view.points = points;
    if (window) view.window = window;
    if (yMax !== undefined) view.yMax = yMax;
    chart.rebuild();
  };
  chart.setMode = (mode) => { view.mode = mode === 'heatmap' ? 'heatmap' : 'dots'; chart.rebuild(); };
  chart.setLogScale = (on) => { view.logScale = on; chart.rebuild(); };
  chart.setHidden = (hidden) => { view.hidden = hidden; chart.rebuild(); };
  chart.setYMax = (v) => { view.yMax = v; chart.rebuild(); };
  chart.clearSelect = () => {
    view.select = null;
    if (chart.plot) chart.plot.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false);
  };
  chart.view = view;
  return chart;
}
