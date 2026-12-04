// Service map: the topology of the window as one hand-drawn SVG, over /api/map.
// pages.adoc#map, api.adoc#map.

import * as api from '../api.js';
import * as router from '../router.js';
import {
  h, fill, panel, stat, spinner, noDataYet,
  drawer, closeDrawer, closeDrawerSilently, seedServices, categoryIcon, svgElement,
} from '../ui.js';
import { pageLoader } from '../page.js';
import { timeSeries } from '../charts.js';
import { throughputSpec } from '../throughput.js';
import { histogramBars, bucketVars, apdexClass, ERROR_RATE_BAD } from '../buckets.js';
import { dur, count, counted, rate, pct, apdex, truncate, truncateStart, ifRequests } from '../format.js';

const NODE_W = 200, NODE_H = 64, COL_PITCH = 260, ROW_PITCH = 96, PAD_X = 22, PAD_Y = 20;
const HIST_W = 40, HIST_H = 14, HIST_X = NODE_W - HIST_W - 12, HIST_Y = NODE_H - HIST_H - 10;

/** The smallest scale the map fits at: a node's name reads at 9 px and its second line just under 8. */
const MIN_SCALE = 0.75;

/** Characters that fit in `px` of the UI font at `size`, near enough for a label. */
function fits(px, size) {
  return Math.max(3, Math.floor(px / (size * 0.55)));
}

/** A point on the cubic P0 C1 C2 P3 at t. */
export function cubicAt(p0, c1, c2, p3, t) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return { x: a * p0.x + b * c1.x + c * c2.x + d * p3.x, y: a * p0.y + b * c1.y + c * c2.y + d * p3.y };
}

/** Does the straight segment cross this node's rectangle? The segment is a function of x. */
function segmentHitsRect(x1, y1, x2, y2, rect, margin = 4) {
  const left = Math.max(Math.min(x1, x2), rect.x - margin);
  const right = Math.min(Math.max(x1, x2), rect.x + NODE_W + margin);
  if (left > right) return false;
  const at = (x) => (x2 === x1 ? y1 : y1 + ((y2 - y1) * (x - x1)) / (x2 - x1));
  const ya = at(left), yb = at(right);
  const top = Math.min(ya, yb), bottom = Math.max(ya, yb);
  return bottom >= rect.y - margin && top <= rect.y + NODE_H + margin;
}

function pointInRect(p, rect, margin = 2) {
  return p.x > rect.x - margin && p.x < rect.x + NODE_W + margin
    && p.y > rect.y - margin && p.y < rect.y + NODE_H + margin;
}

/** A bow's step, as a share of the ordinary row pitch. */
const BOW_SHARE = 0.6;

/** The least distance between two lanes, or a lane and a node: the widest stroke and 3 px of panel. */
const LANE = 8;

/** The width of a channel, between two columns: the furthest two edges may run level closer than LANE, where lanes change. */
const CHANNEL = COL_PITCH - NODE_W;

/** The steepest a stretch counts as level, and how often along x a curve's height is read. */
const LEVEL_SLOPE = 0.25, SAMPLE = 16;

/**
 * More edges than this through one gap, or between one node and the column beside it, are drawn
 * as one band (pages.adoc#map-edges). The random maps of the tests reach 18 in a gap and 4 in a fan.
 */
export const GAP_BUNDLE_AT = 20, FAN_BUNDLE_AT = 12;

/** A band's stroke width, wider with its edges, which a gap of the ordinary pitch always holds. */
export const bandWidth = (n) => Math.min(14, Math.round(2 * Math.log2(n)));

const edgeKey = (e) => e.from + '\u0000' + e.to;

/**
 * What an edge does alone. One that skips a column bows around the nodes in between: its control
 * points move 0.6 row pitches away from the nearest node it would cross, a further 0.6 each time
 * that is not enough, four times at most. That gives a `curve`. Otherwise, or with `gapsOnly`, it
 * gives `p0` and `p3`, for the lanes to carry. `between` holds the nodes of the columns it skips.
 * An edge to the same or an earlier column is a back edge. pages.adoc#map.
 */
function edgeShape(a, b, obstacles, gapsOnly = false) {
  return (b.column <= a.column ? backShape : forwardShape)(a, b, obstacles, BOW_SHARE * ROW_PITCH, gapsOnly);
}

function forwardShape(a, b, obstacles, bow, gapsOnly) {
  const p0 = { x: a.x + NODE_W, y: a.y + NODE_H / 2 };
  const p3 = { x: b.x, y: b.y + NODE_H / 2 };
  const dx = Math.max(40, (p3.x - p0.x) / 2);
  // In a fixed order, so a tie for the nearest node does not turn on the order the API lists them.
  const between = obstacles.filter((o) => o.column > a.column && o.column < b.column).sort((p, q) => p.x - q.x || p.y - q.y);
  const bowed = (dir, steps) => ({
    p0,
    p3,
    c1: { x: p0.x + dx, y: p0.y + dir * steps * bow },
    c2: { x: p3.x - dx, y: p3.y + dir * steps * bow },
  });
  const plain = bowed(1, 0);
  if (!between.length) return { curve: plain, between };
  if (gapsOnly) return { p0, p3, between };
  const blockers = between.filter((o) => segmentHitsRect(p0.x, p0.y, p3.x, p3.y, o));
  if (!blockers.length && !crosses(plain, between)) return { curve: plain, between };
  const mid = (p0.y + p3.y) / 2;
  const nearest = (blockers.length ? blockers : between).reduce((best, o) =>
    (best === null || Math.abs(o.y + NODE_H / 2 - mid) < Math.abs(best.y + NODE_H / 2 - mid) ? o : best), null);
  const away = nearest && nearest.y + NODE_H / 2 <= mid ? 1 : -1;   // the blocker is above, so bow below
  for (let steps = 1; steps <= 4; steps++) {
    for (const dir of [away, -away]) {
      const curve = bowed(dir, steps);
      if (!crosses(curve, between)) return { curve, between };
    }
  }
  return { p0, p3, between };
}

/**
 * An edge closing a cycle, from a caller in a later column (or the same node) back to its callee:
 * from the caller's left edge to the callee's right edge, a quarter of a node off the middle so
 * it shares no end with the forward edge, bowed below the row, then above, as far as clears both
 * ends and every node it spans. Failing that it runs through the gaps, as a forward edge does.
 */
function backShape(a, b, obstacles, bow, gapsOnly) {
  const isEnd = (o) => (o.x === a.x && o.y === a.y) || (o.x === b.x && o.y === b.y);
  const spanned = obstacles.filter((o) => o.column >= b.column && o.column <= a.column && !isEnd(o));
  const between = spanned.filter((o) => o.column > b.column && o.column < a.column);
  const ends = [a, b];
  const bowed = (dir, steps) => {
    const p0 = { x: a.x, y: a.y + NODE_H / 2 + dir * NODE_H / 4 };
    const p3 = { x: b.x + NODE_W, y: b.y + NODE_H / 2 + dir * NODE_H / 4 };
    const dx = Math.max(40, (p0.x - p3.x) / 2);
    return {
      p0,
      p3,
      c1: { x: p0.x - dx, y: p0.y + dir * steps * bow },
      c2: { x: p3.x + dx, y: p3.y + dir * steps * bow },
    };
  };
  if (!gapsOnly || !between.length) {
    for (let steps = 1; steps <= 4; steps++) {
      for (const dir of [1, -1]) {
        const curve = bowed(dir, steps);
        // The curve starts on the end nodes' edges, so only its run between them is tested against them.
        if (!crosses(curve, spanned) && !crosses(curve, ends, 60, 0.1)) return { curve, between };
      }
    }
  }
  // With nothing in between, as for a self-call in a full column, the smallest bow stays in the gap.
  const last = bowed(1, 1);
  return between.length ? { p0: last.p0, p3: last.p3, between } : { curve: last, between };
}

/** A cubic that leaves `from` and reaches `to` level, so it stays between their two heights. */
function levelCubic(from, to) {
  const dx = (to.x - from.x) / 2;
  return { p0: from, c1: { x: from.x + dx, y: from.y }, c2: { x: to.x - dx, y: to.y }, p3: to };
}

/** What a column leaves free: above its first box, between each two, and below its last. */
function bandsOf(boxes) {
  return [-1, ...boxes.keys()].map((i) => ({
    top: i < 0 ? -Infinity : boxes[i].y + NODE_H,
    bottom: i + 1 < boxes.length ? boxes[i + 1].y : Infinity,
  }));
}

/** How far `y` lies from the part of a band a lane can use. */
const outsideBand = (band, y) => Math.max(band.top + LANE - y, y - band.bottom + LANE, 0);

const isGap = (band) => Number.isFinite(band.top + band.bottom);

/**
 * The columns an edge crosses, each with the band nearest the line to its end, and the height it
 * would take there alone: a gap's middle, or the line itself in the open above or below a column.
 * `known` keeps a column's bands from one edge to the next, since every edge sees the same columns.
 */
function stopsOf({ p0, p3, between }, known = new Map()) {
  const dir = Math.sign(p3.x - p0.x);
  const columns = new Map();
  for (const o of between) columns.set(o.column, [...(columns.get(o.column) || []), o]);
  const stops = [];
  let at = p0;
  for (const [column, boxes] of [...columns].sort((a, b) => dir * (a[1][0].x - b[1][0].x))) {
    const left = boxes[0].x - LANE, right = boxes[0].x + NODE_W + LANE;
    const [inX, outX] = dir > 0 ? [left, right] : [right, left];
    const line = at.y + ((p3.y - at.y) * ((inX + outX) / 2 - at.x)) / (p3.x - at.x);
    if (!known.has(column)) known.set(column, bandsOf([...boxes].sort((a, b) => a.y - b.y)));
    const bands = known.get(column);
    const index = bands.reduce((best, band, i) => (outsideBand(band, line) < outsideBand(bands[best], line) ? i : best), 0);
    const band = bands[index];
    const y = isGap(band) ? (band.top + band.bottom) / 2 : Math.min(Math.max(line, band.top + LANE), band.bottom - LANE);
    // A gap below the column's box `index - 1` is that row's pitch.
    stops.push({ band: column + ':' + index, row: index - 1, ...band, inX, outX, y });
    at = { x: outX, y };
  }
  return stops;
}

/**
 * Gives each edge of a band its own lane, in place, and returns the pitch each row's gaps need.
 * A gap's `n` edges spread evenly, in the order they come from and go to, which crosses fewer of
 * them: `n + 1` equal spaces of at least LANE hold them apart and off the nodes alike. More than
 * GAP_BUNDLE_AT share the gap's middle as one band. In the open above or below a column an edge keeps
 * its height, moved only as far as clears the edge beside it.
 */
function spreadLanes(routes) {
  const bands = new Map();
  for (const { key, stops, p0, p3 } of routes) {
    stops.forEach((stop, i) => {
      const from = i ? stops[i - 1].y : p0.y;
      const to = i + 1 < stops.length ? stops[i + 1].y : p3.y;
      bands.set(stop.band, [...(bands.get(stop.band) || []), { stop, key, from, trend: from + to }]);
    });
  }
  const needed = new Map();
  for (const users of bands.values()) {
    const { top, bottom, row } = users[0].stop;
    if (isGap(users[0].stop)) {
      if (users.length > GAP_BUNDLE_AT) {
        users.forEach(({ stop }) => { stop.y = (top + bottom) / 2; stop.bundle = stop.band; });
        needed.set(row, Math.max(needed.get(row) || 0, NODE_H + 2 * LANE + bandWidth(users.length)));
        continue;
      }
      users.sort((p, q) => p.trend - q.trend || p.from - q.from || p.key.localeCompare(q.key));
      const space = (bottom - top) / (users.length + 1);
      users.forEach(({ stop }, i) => { stop.y = top + space * (i + 1); });
      needed.set(row, Math.max(needed.get(row) || 0, NODE_H + LANE * (users.length + 1)));
      continue;
    }
    users.sort((p, q) => p.stop.y - q.stop.y || p.key.localeCompare(q.key));
    const down = Number.isFinite(top);
    let limit = down ? top : bottom;
    for (const { stop } of down ? users : [...users].reverse()) {
      limit = stop.y = down ? Math.max(stop.y, limit + LANE) : Math.min(stop.y, limit - LANE);
    }
  }
  return needed;
}

/**
 * The chain of cubics of an edge in lanes. One smooth curve cannot thread a low gap across a full
 * column, so it crosses each column level and changes height only in the channels between them.
 * A crossing the edge shares with a band is marked `shared`, and the band is drawn in its place.
 */
function chainOf({ p0, p3, stops }) {
  const cubics = [];
  let at = p0;
  for (const { inX, outX, y, bundle } of stops) {
    const enter = { x: inX, y }, leave = { x: outX, y };
    const across = levelCubic(enter, leave);
    cubics.push(levelCubic(at, enter), bundle ? { ...across, shared: bundle } : across);
    at = leave;
  }
  cubics.push(levelCubic(at, p3));
  return { p0, p3, cubics };
}

/** The curve of one edge alone, with every gap to itself. */
export function edgeCurve(a, b, obstacles = []) {
  const shape = edgeShape(a, b, obstacles);
  return shape.curve || chainOf({ ...shape, stops: stopsOf(shape) });
}

/**
 * The fans: a node's edges to the column after it, or from the one before, when they are more
 * than FAN_BUNDLE_AT. Each is the id of a band, by edge key; an edge in two fans joins the larger.
 * The columns never change between passes, so the fans are found once.
 */
function fansOf(edges, positions) {
  const groups = new Map();
  for (const e of edges) {
    const a = positions.get(e.from), b = positions.get(e.to);
    if (!a || !b || b.column !== a.column + 1) continue;
    for (const id of [e.from + '\u0000out', e.to + '\u0000in']) groups.set(id, [...(groups.get(id) || []), e]);
  }
  const fans = new Map();
  for (const [id, members] of [...groups].sort((p, q) => q[1].length - p[1].length || p[0].localeCompare(q[0]))) {
    const free = members.filter((e) => !fans.has(edgeKey(e)));
    if (free.length <= FAN_BUNDLE_AT) continue;
    for (const e of free) fans.set(edgeKey(e), id);
  }
  return fans;
}

/** A straight cubic, so a chain can hold a vertical stretch. */
const straight = (p0, p3) => ({ p0, c1: p0, c2: p3, p3 });

/**
 * The curves of the edges in fans, and their bands. A fan runs as a bus: its node joins a trunk
 * in the channel level, the trunk runs up and down the channel as far as the fan's other ends,
 * and each of them leaves it level. The fans of one channel spread across its width, in the
 * order of their nodes' rows. The trunk and the node's own stub are the band, drawn once.
 */
function fanShapes(fans, edges, positions) {
  const byFan = new Map();
  for (const e of edges) {
    const id = fans.get(edgeKey(e));
    if (id) byFan.set(id, [...(byFan.get(id) || []), e]);
  }
  const channels = new Map();
  for (const [id, members] of byFan) {
    const [node, side] = id.split('\u0000');
    const at = positions.get(node);
    const channel = side === 'out' ? at.column : at.column - 1;
    channels.set(channel, [...(channels.get(channel) || []), { id, node, side, at, members }]);
  }
  const curves = new Map(), bundles = new Map();
  for (const [channel, list] of channels) {
    list.sort((p, q) => p.at.y - q.at.y || p.id.localeCompare(q.id));
    const left = PAD_X + channel * COL_PITCH + NODE_W;
    list.forEach((fan, i) => {
      const x = left + (CHANNEL * (i + 1)) / (list.length + 1);
      const out = fan.side === 'out';
      const own = { x: out ? fan.at.x + NODE_W : fan.at.x, y: fan.at.y + NODE_H / 2 };
      const joint = { x, y: own.y };
      const stem = { ...(out ? levelCubic(own, joint) : levelCubic(joint, own)), shared: fan.id };
      let top = own.y, bottom = own.y;
      for (const e of fan.members) {
        const other = positions.get(out ? e.to : e.from);
        const p = { x: out ? other.x : other.x + NODE_W, y: other.y + NODE_H / 2 };
        top = Math.min(top, p.y);
        bottom = Math.max(bottom, p.y);
        const end = { x, y: p.y };
        const trunk = p.y === own.y ? [] : [{ ...(out ? straight(joint, end) : straight(end, joint)), shared: fan.id }];
        const cubics = out ? [stem, ...trunk, levelCubic(end, p)] : [levelCubic(p, end), ...trunk, stem];
        curves.set(edgeKey(e), { p0: cubics[0].p0, p3: cubics.at(-1).p3, cubics });
      }
      const trunk = [{ x, y: top }, { x, y: bottom }];
      bundles.set(fan.id, {
        id: fan.id, kind: fan.side, node: fan.node, members: fan.members.map(edgeKey),
        // The band ends on the node when the edges arrive there, so it carries their arrowhead.
        lines: out ? [[own, joint], trunk] : [trunk, [joint, own]], arrow: !out,
      });
    });
  }
  return { curves, bundles };
}

/** A curve's height every SAMPLE px of x, a map from x / SAMPLE. */
function heightsOf(curve) {
  const heights = new Map();
  for (const cubic of cubicsOf(curve)) {
    const steps = Math.ceil((2 * span(cubic)) / SAMPLE);
    for (let i = 0; i <= steps; i++) {
      const p = cubicAt(cubic.p0, cubic.c1, cubic.c2, cubic.p3, i / steps);
      heights.set(Math.round(p.x / SAMPLE), p.y);
    }
  }
  return heights;
}

/** Whether a curve is level at sample `x`, whose height is `y`. */
function isLevel(heights, x, y) {
  return Math.abs(y - (heights.get(x - 1) ?? Infinity)) <= SAMPLE * LEVEL_SLOPE;
}

/**
 * The pairs of curves that run level, closer than LANE, for further than a channel: every curve's
 * heights are indexed by x, so each is compared with its neighbours at that x alone.
 */
function pairsTogether(heights) {
  const byX = new Map();
  heights.forEach((curve, i) => {
    for (const [x, y] of curve) {
      const at = byX.get(x);
      if (at) at.push({ y, i }); else byX.set(x, [{ y, i }]);
    }
  });
  const runs = new Map(), pairs = new Set();
  for (const x of [...byX.keys()].sort((p, q) => p - q)) {
    const at = byX.get(x).sort((p, q) => p.y - q.y);
    for (let a = 0; a < at.length; a++) {
      for (let b = a + 1; b < at.length && at[b].y - at[a].y < LANE; b++) {
        if (!isLevel(heights[at[a].i], x, at[a].y) || !isLevel(heights[at[b].i], x, at[b].y)) continue;
        const pair = Math.min(at[a].i, at[b].i) * heights.length + Math.max(at[a].i, at[b].i);
        const run = runs.get(pair);
        const length = run && run.x === x - 1 ? run.length + SAMPLE : SAMPLE;
        runs.set(pair, { x, length });
        if (length + 2 * SAMPLE > CHANNEL) pairs.add(pair);   // A run can be a sample longer at either end.
      }
    }
  }
  return pairs;
}

/**
 * The keys of the bows and plain curves that run along another edge, one of each pair. The
 * stretches the edges share with a band are left out: there they run together by design.
 */
function curvesToMove(shapes) {
  const together = pairsTogether(shapes.map((shape) => heightsOf(ownPart(shape.curve))));
  const moved = new Set();
  shapes.forEach((shape, i) => {
    if (shape.stops || !shape.between.length) return;
    const along = (j) => together.has(Math.min(i, j) * shapes.length + Math.max(i, j));
    if (shapes.some((other, j) => j !== i && !moved.has(other.key) && along(j))) moved.add(shape.key);
  });
  return moved;
}

/**
 * The curves of all the edges, their bands and the layout they fit: one pass over the map, since
 * a lane depends on who else is in the gap. The fans are bands from the start. Every other edge
 * first does what it would alone. A gap too low for the edges left over raises the pitch of its
 * row and starts again, and so does a bow or a plain curve running along another edge, which takes
 * a lane. Edges go in key order, whatever the API lists.
 */
export function routeEdges(nodes, edges) {
  const inLanes = new Set();
  const ordered = [...edges].sort((p, q) => edgeKey(p).localeCompare(edgeKey(q)));
  const pitches = [];
  let fans = null;
  for (;;) {
    const placed = layout(nodes, edges, pitches);
    const boxes = nodes.map((n) => ({ id: n.id, ...placed.positions.get(n.id) }));
    const drawable = ordered.filter((e) => placed.positions.has(e.from) && placed.positions.has(e.to));
    if (!fans) fans = fansOf(drawable, placed.positions);
    const fanned = fanShapes(fans, drawable, placed.positions);
    const shapes = drawable.map((e) => {
      const key = edgeKey(e);
      if (fanned.curves.has(key)) return { key, curve: fanned.curves.get(key), between: [] };
      return {
        key,
        ...edgeShape(placed.positions.get(e.from), placed.positions.get(e.to),
          boxes.filter((o) => o.id !== e.from && o.id !== e.to), inLanes.has(key)),
      };
    });
    const routes = shapes.filter((shape) => !shape.curve);
    const known = new Map();
    for (const route of routes) route.stops = stopsOf(route, known);
    let raised = false;
    for (const [row, pitch] of spreadLanes(routes)) {
      if (pitch <= (pitches[row] ?? ROW_PITCH)) continue;
      pitches[row] = pitch;
      raised = true;
    }
    if (raised) continue;
    const bundles = new Map(fanned.bundles);
    for (const route of routes) {
      route.curve = chainOf(route);
      for (const { bundle, inX, outX, y } of route.stops) {
        if (!bundle) continue;
        if (!bundles.has(bundle)) bundles.set(bundle, { id: bundle, kind: 'gap', members: [], lines: [[{ x: inX, y }, { x: outX, y }]], arrow: false });
        bundles.get(bundle).members.push(route.key);
      }
    }
    // Each pass raises a row's pitch or adds to the lanes, or it is the last: this cannot spin in a tab.
    const before = inLanes.size;
    for (const key of curvesToMove(shapes)) inLanes.add(key);
    if (inLanes.size === before) return { placed, curves: new Map(shapes.map((shape) => [shape.key, shape.curve])), bundles };
  }
}

/** A curve's cubics: one, or the chain of one in lanes. */
const cubicsOf = (curve) => curve.cubics || [curve];

/** The straight distance a cubic or a curve covers. */
const span = (cubic) => Math.hypot(cubic.p3.x - cubic.p0.x, cubic.p3.y - cubic.p0.y);

/** The point of a curve at `t`, which runs along the length of a chain. */
export function curveAt(curve, t) {
  if (!curve.cubics) return cubicAt(curve.p0, curve.c1, curve.c2, curve.p3, t);
  const cubics = curve.cubics;
  let left = t * cubics.reduce((sum, cubic) => sum + span(cubic), 0);
  for (const cubic of cubics) {
    if (left <= span(cubic) || cubic === cubics.at(-1)) return cubicAt(cubic.p0, cubic.c1, cubic.c2, cubic.p3, left / span(cubic));
    left -= span(cubic);
  }
}

/** The box a curve occupies, so the drawing can grow the viewBox around it. */
export function curveBounds(curve, steps = 24) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const cubic of cubicsOf(curve)) {
    for (let i = 0; i <= steps; i++) {
      const p = cubicAt(cubic.p0, cubic.c1, cubic.c2, cubic.p3, i / steps);
      minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
      minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    }
  }
  return { minX, minY, maxX, maxY };
}

/** Samples every 2 px of a curve's span, so a corner of a node cannot slip between two of them. */
const sampleCount = (curve) => Math.max(60, Math.ceil(span(curve) / 2));

/**
 * Samples the curve and reports whether any sample lands inside one of the rects. `skip` is
 * the share of the curve at either end left out of the test. The rects are grouped by their
 * left edge, so a sample is tested against the one column it can be in.
 */
export function crosses(curve, rects, steps = sampleCount(curve), skip = 0) {
  if (!rects.length) return false;
  const columns = new Map();
  for (const rect of rects) columns.set(rect.x, [...(columns.get(rect.x) || []), rect]);
  const lefts = [...columns.keys()].sort((a, b) => a - b);
  for (let i = 0; i <= steps; i++) {
    if (i / steps < skip || i / steps > 1 - skip) continue;
    const p = curveAt(curve, i / steps);
    let lo = 0, hi = lefts.length;   // the first left edge at or past the point
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lefts[mid] < p.x + 2) lo = mid + 1; else hi = mid;
    }
    for (let k = lo - 1; k >= 0 && lefts[k] > p.x - NODE_W - 2; k--) {
      for (const rect of columns.get(lefts[k])) if (pointInRect(p, rect)) return true;
    }
  }
  return false;
}

/** The path of a curve. A stretch shared with a band is left out, and the path starts again after it. */
export function curvePath(curve) {
  let d = '', at = null;
  for (const { p0, c1, c2, p3, shared } of cubicsOf(curve)) {
    if (shared) { at = null; continue; }
    if (!at) d += `M${p0.x},${p0.y} `;
    d += `C${c1.x},${c1.y} ${c2.x},${c2.y} ${p3.x},${p3.y} `;
    at = p3;
  }
  return d.trim();
}

/** Whether a curve ends in a band, which then carries the arrowhead. */
export const endsShared = (curve) => !!cubicsOf(curve).at(-1).shared;

/** The path of a band: its straight lines, each its own subpath. */
export function bandPath(bundle) {
  return bundle.lines.map(([p, q]) => `M${p.x},${p.y} L${q.x},${q.y}`).join(' ');
}

/**
 * How far the drawing shrinks to fit its box: to MIN_SCALE at most, where the box scrolls
 * instead. An unmeasured box leaves it at its natural size.
 */
export function fitScale(width, height, boxWidth, boxHeight) {
  const room = Math.min(boxWidth / width, boxHeight / height);
  return room > 0 ? Math.min(1, Math.max(MIN_SCALE, room)) : 1;
}

/** A label's height, which fits a lane of a full gap and stays off the nodes beside it. */
const LABEL_H = 14;

/** The places along an edge a label may take, as shares of its length, the best first. */
const LABEL_PLACES = [0.4, 0.45, 0.35, 0.5, 0.3, 0.55, 0.25, 0.6, 0.2, 0.65, 0.15, 0.7, 0.1];

/** A label's width with its halo: the UI font at 10.5 px, and a little over. */
export function labelWidth(e) {
  return (count(e.calls) + (e.errors ? ' ' + count(e.errors) + ' err' : '')).length * 6 + 6;
}

const overlapOf = (a, b) => Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** How many stretches of the curves in `heights` pass through a box. */
function curvesIn(box, heights) {
  let hits = 0;
  for (const curve of heights) {
    for (let x = Math.floor(box.x / SAMPLE); x <= (box.x + box.width) / SAMPLE; x++) {
      const a = curve.get(x), b = curve.get(x + 1) ?? a;
      if (a !== undefined && Math.max(a, b) > box.y && Math.min(a, b) < box.y + LABEL_H) hits++;
    }
  }
  return hits;
}

/** The part of a curve drawn as its own: all of it, or what is left out of the bands. */
function ownPart(curve) {
  const own = cubicsOf(curve).filter((cubic) => !cubic.shared);
  return own.length === cubicsOf(curve).length ? curve : { p0: own[0].p0, p3: own.at(-1).p3, cubics: own };
}

/**
 * The middle of each label `{ key, curve, width }`: on its curve, at the place nearest 40% of its
 * length clear of the nodes and the labels placed so far, or overlapping them least. It keeps off
 * other edges where it can, as a label on a crossing reads as theirs, and off the bands, where
 * it would read as the band's. An edge too short to show beside its label has it just above.
 * The shortest go first, having the fewest places.
 */
export function placeLabels(labels, nodes) {
  const taken = nodes.map((o) => ({ x: o.x, y: o.y, width: NODE_W, height: NODE_H }));
  const heights = new Map(labels.map(({ key, curve }) => [key, heightsOf(curve)]));
  const points = new Map();
  const own = new Map(labels.map(({ key, curve }) => [key, ownPart(curve)]));
  const length = (key) => span(own.get(key));
  for (const { key, width } of [...labels].sort((p, q) => length(p.key) - length(q.key) || p.key.localeCompare(q.key))) {
    const curve = own.get(key);
    const others = [...heights].filter(([other]) => other !== key).map(([, curveHeights]) => curveHeights);
    const lift = span(curve) < 2 * width ? LABEL_H / 2 + 3 : 0;
    let best = null;
    for (const t of LABEL_PLACES) {
      const on = curveAt(curve, t);
      const point = { x: on.x, y: on.y - lift };
      const box = { x: point.x - width / 2, y: point.y - LABEL_H / 2, width, height: LABEL_H };
      const cost = taken.reduce((sum, other) => sum + overlapOf(box, other), 0) * 1000 + curvesIn(box, others);
      if (!best || cost < best.cost) best = { point, box, cost };
      if (!cost) break;
    }
    taken.push(best.box);
    points.set(key, best.point);
  }
  return points;
}

/** By name, then by id, which is unique, so an order never turns on the order the API lists them. */
function compareNodes(a, b) {
  return String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id));
}

/**
 * Columns left to right: the user, the services ordered by the longest path from a
 * source, then every external target. A destination a service consumes from is on that path, in
 * the column after its producers, so a message reads producer → queue → consumer. Inside a column, nodes are ordered by the mean row of
 * their callers in earlier columns, then by name, and a node no earlier column calls comes after
 * the ones that have a caller. The columns are ordered from the left, so each one has its
 * callers' rows to read. `pitches` holds, by row, the distance to the next row where routeEdges
 * raised it for the lanes of a gap; any other row is ROW_PITCH from the next.
 */
export function layout(nodes, edges, pitches = []) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kindOf = (id) => (byId.get(id) || {}).kind;
  const parents = new Map(), children = new Map();
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  // What the longest path runs through: the services, and the destinations an edge leaves for one.
  const relays = new Set(edges.filter((e) => kindOf(e.to) === 'service' && kindOf(e.from) !== 'service'
    && kindOf(e.from) !== 'user' && byId.has(e.from)).map((e) => e.from));
  const onTheWay = (id) => kindOf(id) === 'service' || relays.has(id);
  for (const e of edges) {
    if (!onTheWay(e.from) || !onTheWay(e.to)) continue;
    add(parents, e.to, e.from);
    add(children, e.from, e.to);
  }
  const byName = (a, b) => compareNodes(byId.get(a), byId.get(b));
  const ranked = nodes.filter((n) => onTheWay(n.id)).map((n) => n.id).sort(byName);

  // A cycle has no longest path, so the edge that closes it is set aside. A walk from the
  // sources, then from the services the user calls, then from the rest, all by name, finds
  // that edge whatever order the API lists the nodes in, and a cycle starts where traffic enters.
  const fromUser = new Set(edges.filter((e) => kindOf(e.from) === 'user' && kindOf(e.to) === 'service').map((e) => e.to));
  const starts = [...ranked.filter((id) => !parents.has(id)), ...ranked.filter((id) => fromUser.has(id)), ...ranked];
  const closing = new Set();
  const onPath = new Set(), walked = new Set();
  const walk = (id) => {
    onPath.add(id);
    walked.add(id);
    for (const c of [...(children.get(id) || [])].sort(byName)) {
      if (onPath.has(c)) closing.add(id + '\u0000' + c);
      else if (!walked.has(c)) walk(c);
    }
    onPath.delete(id);
  };
  for (const id of starts) if (!walked.has(id)) walk(id);

  const depths = new Map();
  const depthOf = (id) => {
    if (depths.has(id)) return depths.get(id);
    const ps = [...(parents.get(id) || [])].filter((p) => !closing.has(p + '\u0000' + id));
    const d = ps.length ? Math.max(...ps.map((p) => depthOf(p) + 1)) : 0;
    depths.set(id, d);
    return d;
  };
  for (const id of ranked) depthOf(id);

  const maxDepth = nodes.reduce((m, n) => (onTheWay(n.id) ? Math.max(m, depths.get(n.id) || 0) : m), 0);
  const columnOf = (n) => {
    if (n.kind === 'user') return 0;
    if (onTheWay(n.id)) return 1 + (depths.get(n.id) || 0);
    return maxDepth + 2;
  };
  const columns = new Map();
  for (const n of nodes) {
    const c = columnOf(n);
    if (!columns.has(c)) columns.set(c, []);
    columns.get(c).push(n);
  }
  const callers = new Map();
  for (const e of edges) add(callers, e.to, e.from);
  const rowOf = new Map();
  const meanCallerRow = (id) => {
    const placedRows = [...(callers.get(id) || [])].filter((c) => rowOf.has(c)).map((c) => rowOf.get(c));
    return placedRows.length ? placedRows.reduce((sum, row) => sum + row, 0) / placedRows.length : Infinity;
  };
  const positions = new Map();
  const rowY = [PAD_Y];
  const yOf = (row) => {
    while (rowY.length <= row) rowY.push(rowY.at(-1) + (pitches[rowY.length - 1] ?? ROW_PITCH));
    return rowY[row];
  };
  for (const c of [...columns.keys()].sort((a, b) => a - b)) {
    const list = columns.get(c);
    const means = new Map(list.map((n) => [n.id, meanCallerRow(n.id)]));
    list.sort((a, b) => (means.get(a.id) === means.get(b.id) ? compareNodes(a, b) : means.get(a.id) - means.get(b.id)));
    list.forEach((n, i) => {
      rowOf.set(n.id, i);
      positions.set(n.id, { x: PAD_X + c * COL_PITCH, y: yOf(i), column: c });
    });
  }
  const columnCount = Math.max(1, columns.size ? Math.max(...columns.keys()) + 1 : 1);
  return {
    positions,
    width: Math.max(columnCount * COL_PITCH, PAD_X * 2 + (columnCount - 1) * COL_PITCH + NODE_W),
    height: rowY.at(-1) + NODE_H + PAD_Y,
    columns: columnCount,
  };
}

export function render(root, ctx) {
  let data = null;
  let layoutKey = null;
  let placed = null;
  let labelled = [];   // the labels on their curves, each with the width it was last placed for
  let drawerChart = null;
  const nodeRefs = new Map();
  const edgeRefs = new Map();
  const bandRefs = new Map();
  let highlighted = null;
  let drawing = null;   // the SVG on the page and its natural size, or null when none is
  let natural = false;

  ctx.setTitle('Service map');

  const svgBox = h('div.map-scroll');
  const sizeToggle = h('button.btn', {
    type: 'button', 'aria-pressed': 'false',
    title: 'Draw the map at its natural size and scroll, rather than fitting it to the panel',
    onclick: () => {
      natural = !natural;
      sizeToggle.setAttribute('aria-pressed', String(natural));
      sizeSvg();
    },
  }, 'Natural size');
  sizeToggle.hidden = true;
  const view = panel({ title: 'Service map', actions: sizeToggle }, svgBox);
  const page = h('div', { style: { display: 'grid', gap: 'var(--gap)' } }, view);
  root.appendChild(page);
  fill(svgBox, spinner());
  sizePanel();

  function sizePanel() {
    const top = 52, gaps = 90;
    svgBox.style.height = Math.max(420, innerHeight - top - gaps) + 'px';
  }

  /**
   * Sizes the SVG, whose viewBox scales what it holds: fitted to the panel, or at its own size.
   * The minimum width follows the same scale, so a narrow screen scrolls.
   */
  function sizeSvg() {
    if (!drawing) return;
    const { svg, width, height, columns } = drawing;
    const fit = fitScale(width, height, svgBox.clientWidth, svgBox.clientHeight);
    const scale = natural ? 1 : fit;
    svg.setAttribute('width', Math.round(width * scale));
    svg.setAttribute('height', Math.round(height * scale));
    svg.style.minWidth = Math.round(Math.max(columns * COL_PITCH, width) * scale) + 'px';
    // A map that fits at its natural size has no other size to toggle to.
    sizeToggle.hidden = !natural && fit === 1;
  }

  function resized() {
    sizePanel();
    sizeSvg();
  }
  addEventListener('resize', resized);

  /** What is on the page is no map: an empty state or an error. */
  function noDrawing() {
    layoutKey = null;
    drawing = null;
    sizeToggle.hidden = true;
  }

  // --- neighbours -------------------------------------------------------

  function neighboursOf(id) {
    const set = new Set([id]);
    for (const e of (data.edges || [])) {
      if (e.from === id) set.add(e.to);
      if (e.to === id) set.add(e.from);
    }
    return set;
  }

  /**
   * Dims what is not highlighted. `highlighted` is a node, which keeps its neighbours and the
   * edges among them, an edge, which keeps itself and its two nodes, or a band, which keeps its
   * edges and their nodes; with none, the service filter keeps the chosen service and its
   * neighbours. A band dims when every edge in it does.
   */
  function applyDim() {
    const svg = svgBox.querySelector('svg');
    if (!svg) return;
    let keep = null;
    let keepEdges = null;
    if (highlighted && highlighted.edge) {
      keepEdges = new Set([highlighted.edge]);
      keep = new Set(highlighted.edge.split('\u0000'));
    } else if (highlighted && highlighted.band) {
      keepEdges = new Set(bandRefs.get(highlighted.band).members);
      keep = new Set([...keepEdges].flatMap((key) => key.split('\u0000')));
    } else if (highlighted) keep = neighboursOf(highlighted.node);
    else if (api.state.service) {
      const id = 'svc:' + api.state.service;
      if (nodeRefs.has(id)) keep = neighboursOf(id);
    }
    const dimEdge = (key) => {
      const [from, to] = key.split('\u0000');
      return keepEdges ? !keepEdges.has(key) : !!keep && !(keep.has(from) && keep.has(to));
    };
    for (const [id, ref] of nodeRefs) ref.g.classList.toggle('dim', !!keep && !keep.has(id));
    for (const [key, ref] of edgeRefs) {
      const dim = dimEdge(key);
      ref.g.classList.toggle('dim', dim);
      ref.labelG.classList.toggle('dim', dim);
    }
    for (const ref of bandRefs.values()) ref.g.classList.toggle('dim', ref.members.every(dimEdge));
  }

  // --- drawing ----------------------------------------------------------

  function draw() {
    const nodes = data.nodes || [];
    const edges = data.edges || [];
    nodeRefs.clear();
    edgeRefs.clear();
    bandRefs.clear();
    // The curves come first: their lanes set the row pitches, and the viewBox grows around a bow.
    const routed = routeEdges(nodes, edges);
    const { curves, bundles } = routed;
    placed = routed.placed;
    seedServices(nodes.filter((n) => n.kind === 'service').map((n) => n.name));

    let minX = 0, minY = 0, maxX = placed.width, maxY = placed.height;
    for (const curve of curves.values()) {
      const box = curveBounds(curve);
      minX = Math.min(minX, box.minX);
      maxX = Math.max(maxX, box.maxX);
      minY = Math.min(minY, box.minY - 18);
      maxY = Math.max(maxY, box.maxY + 18);
    }
    const width = Math.round(maxX - minX), height = Math.round(maxY - minY);

    const svg = svgElement('svg', {
      class: 'map-svg',
      viewBox: `${Math.round(minX)} ${Math.round(minY)} ${width} ${height}`,
      role: 'group',
      'aria-label': 'Service map',
    });
    // Sized before it goes in, so the box is measured without a new SVG's scroll bars.
    drawing = { svg, width, height, columns: placed.columns };
    sizeSvg();
    const defs = svgElement('defs', {},
      svgElement('marker', { id: 'map-arrow', viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' },
        svgElement('path', { d: 'M0 1 L7 4 L0 7 z', class: 'map-arrow-head' })));
    svg.appendChild(defs);

    const edgeLayer = svgElement('g', { class: 'map-edges' });
    // The bands ride over the edges, whose own paths leave out the stretch each band draws.
    const bandLayer = svgElement('g', { class: 'map-bands' });
    const nodeLayer = svgElement('g', { class: 'map-nodes' });
    // The labels ride above the nodes, so a halo that reaches over a node edge is
    // still readable instead of being painted over.
    const labelLayer = svgElement('g', { class: 'map-labels' });
    svg.appendChild(edgeLayer);
    svg.appendChild(bandLayer);
    svg.appendChild(nodeLayer);
    svg.appendChild(labelLayer);

    labelled = edges.filter((e) => curves.has(edgeKey(e)))
      .map((e) => ({ key: edgeKey(e), curve: curves.get(edgeKey(e)), width: labelWidth(e) }));
    const labels = placeLabels(labelled, nodeBoxes());
    for (const e of edges) {
      const drawn = drawEdge(e, curves.get(edgeKey(e)), labels.get(edgeKey(e)));
      if (!drawn) continue;
      edgeLayer.appendChild(drawn.edge);
      labelLayer.appendChild(drawn.label);
    }
    for (const bundle of bundles.values()) bandLayer.appendChild(drawBand(bundle));
    for (const n of nodes) {
      const g = drawNode(n);
      if (g) nodeLayer.appendChild(g);
    }
    fill(svgBox, svg);
    for (const ref of edgeRefs.values()) sizeHalo(ref);
    applyDim();
  }

  /** Where each node stands, which the labels keep off. */
  function nodeBoxes() {
    return (data.nodes || []).map((n) => placed.positions.get(n.id)).filter(Boolean);
  }

  function drawEdge(e, curve, at) {
    if (!curve) return null;
    const width = Math.min(5, 1 + Math.log10(Math.max(1, e.calls || 1)));
    const g = svgElement('g', { class: 'map-edge' + (e.errors ? ' is-bad' : ''), 'data-from': e.from, 'data-to': e.to });
    g.addEventListener('mouseenter', () => { highlighted = { edge: edgeKey(e) }; applyDim(); });
    g.addEventListener('mouseleave', () => { highlighted = null; applyDim(); });
    const path = svgElement('path', {
      class: 'map-edge-path', d: curvePath(curve), 'stroke-width': width.toFixed(2),
      // An edge that ends in a band leaves the arrowhead to it.
      ...(endsShared(curve) ? {} : { 'marker-end': 'url(#map-arrow)' }),
    }, svgElement('title', {}, edgeTitle(e)));
    g.appendChild(path);
    const labelG = svgElement('g', { class: 'map-edge-label-g' + (e.errors ? ' is-bad' : '') });
    const halo = svgElement('rect', { class: 'map-edge-halo', width: 40, height: LABEL_H, rx: 3 });
    const label = svgElement('text', { class: 'map-edge-label', 'text-anchor': 'middle' },
      svgElement('tspan', {}, count(e.calls)),
      e.errors ? svgElement('tspan', { class: 'map-edge-err', dx: '5' }, count(e.errors) + ' err') : null);
    labelG.appendChild(halo);
    labelG.appendChild(label);
    const ref = { g, labelG, path, label, halo };
    moveLabel(ref, at);
    edgeRefs.set(edgeKey(e), ref);
    return { edge: g, label: labelG };
  }

  /** Puts a label's text and halo at `at`, the middle of the text on its edge. */
  function moveLabel(ref, at) {
    ref.label.setAttribute('x', at.x);
    ref.label.setAttribute('y', at.y + 3.5);
    ref.halo.setAttribute('x', at.x - 20);
    ref.halo.setAttribute('y', at.y - LABEL_H / 2);
  }

  /**
   * Places every label again, on the curves it has, when one has outgrown the width it was placed
   * for, as a count gains a digit or an edge its first errors: the text would touch a neighbour
   * where it was. No node moves. A refresh that widens no label leaves them all where they are.
   */
  function replaceLabels(edges) {
    const widths = new Map(edges.map((e) => [edgeKey(e), labelWidth(e)]));
    if (!labelled.some(({ key, width }) => widths.get(key) > width)) return;
    for (const label of labelled) label.width = widths.get(label.key) ?? label.width;
    const points = placeLabels(labelled, nodeBoxes());
    for (const [key, at] of points) if (edgeRefs.has(key)) moveLabel(edgeRefs.get(key), at);
  }

  /** The halo is as wide as the laid-out text needs, and only as high as a lane allows. */
  function sizeHalo(ref) {
    let box = null;
    try { box = ref.label.getBBox(); } catch (err) { box = null; }
    if (!box || !box.width) return;
    ref.halo.setAttribute('x', box.x - 3);
    ref.halo.setAttribute('width', box.width + 6);
  }

  function edgeTitle(e) {
    return [
      counted(e.calls, 'call'),
      e.errors ? counted(e.errors, 'error') : null,
      'avg ' + dur(e.avgMs),
      'p95 ' + dur(e.p95Ms),
    ].filter(Boolean).join(' · ');
  }

  /**
   * A band: one stroke for the edges that share a gap, or a node's fan to the column beside it,
   * with the detail in its tooltip, and read out when it has the focus. Hovering or focusing it
   * highlights its edges and their nodes, as hovering an edge highlights its two.
   */
  function drawBand(bundle) {
    const g = svgElement('g', { class: 'map-band', 'data-band': bundle.id, tabindex: '0', role: 'img' });
    const title = svgElement('title', {});
    const path = svgElement('path', {
      class: 'map-band-path', d: bandPath(bundle), 'stroke-width': bandWidth(bundle.members.length),
      ...(bundle.arrow ? { 'marker-end': 'url(#map-arrow)' } : {}),
    }, title);
    g.appendChild(path);
    g.addEventListener('mouseenter', () => { highlighted = { band: bundle.id }; applyDim(); });
    g.addEventListener('mouseleave', () => { highlighted = null; applyDim(); });
    g.addEventListener('focus', () => { highlighted = { band: bundle.id }; applyDim(); });
    g.addEventListener('blur', () => { highlighted = null; applyDim(); });
    const ref = { g, title, bundle, members: bundle.members };
    bandRefs.set(bundle.id, ref);
    describeBand(ref);
    return g;
  }

  /** The band's text: what it bundles, then each edge with its calls, twelve at most. */
  function describeBand(ref) {
    const { bundle } = ref;
    const byKey = new Map((data.edges || []).map((e) => [edgeKey(e), e]));
    const members = bundle.members.map((key) => byKey.get(key)).filter(Boolean);
    const head = bundle.kind === 'gap' ? counted(members.length, 'edge') + ' through this gap, as one band'
      : bundle.kind === 'out' ? counted(members.length, 'call') + ' from ' + nameOf(bundle.node) + ' to the next column, as one band'
        : counted(members.length, 'call') + ' into ' + nameOf(bundle.node) + ' from the column before, as one band';
    const lines = members.slice(0, 12).map((e) => nameOf(e.from) + ' → ' + nameOf(e.to) + ': ' + counted(e.calls, 'call') + (e.errors ? ', ' + counted(e.errors, 'error') : ''));
    if (members.length > lines.length) lines.push('… and ' + (members.length - lines.length) + ' more');
    const text = [head, ...lines].join('\n');
    ref.title.textContent = text;
    ref.g.setAttribute('aria-label', text);
  }

  function drawNode(n) {
    const p = placed.positions.get(n.id);
    if (!p) return null;
    const g = svgElement('g', {
      class: 'map-node ' + nodeClass(n),
      transform: `translate(${p.x},${p.y})`,
      'data-kind': n.kind,
      'data-id': n.id,
      tabindex: '0',
      role: 'button',
      'aria-label': n.name + ', ' + n.kind,
    });
    const rect = svgElement('rect', { class: 'map-node-box', width: NODE_W, height: NODE_H, rx: 8 });
    const use = svgElement('use', { class: 'map-node-icon', href: '#i-' + categoryIcon(n.kind), x: 12, y: 12, width: 16, height: 16 });
    const name = svgElement('text', { class: 'map-node-name', x: 36, y: 25 },
      nodeName(n, fits(NODE_W - 36 - 12, 12)), svgElement('title', {}, n.name));
    g.appendChild(rect);
    g.appendChild(use);
    g.appendChild(name);
    const full = n.kind === 'service' ? serviceLine(n) : externalLine(n);
    const line = svgElement('text', { class: 'map-node-line', x: 12, y: 46 },
      truncate(full, lineChars(n)), svgElement('title', {}, full));
    g.appendChild(line);
    if (n.kind === 'service') g.appendChild(miniHistogram(n.histogram, HIST_X, HIST_Y));
    g.addEventListener('click', () => openNode(n));
    g.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openNode(n); } });
    g.addEventListener('mouseenter', () => { highlighted = { node: n.id }; applyDim(); });
    g.addEventListener('mouseleave', () => { highlighted = null; applyDim(); });
    g.addEventListener('focus', () => { highlighted = { node: n.id }; applyDim(); });
    g.addEventListener('blur', () => { highlighted = null; applyDim(); });
    nodeRefs.set(n.id, { g, name, line, node: n });
    return g;
  }

  function nodeClass(n) {
    if (n.kind !== 'service') return '';
    if (n.errorRate > ERROR_RATE_BAD) return 'is-bad';
    if (apdexClass(n.apdex)) return 'is-warn';
    return '';
  }

  /**
   * A node's name in `max` characters. An external name with a path in it, a database file or
   * a URL, is told apart by its tail, so it is ellipsised from the start (pages.adoc#map-nodes).
   */
  function nodeName(n, max) {
    return n.kind !== 'service' && n.kind !== 'user' && String(n.name || '').includes('/') ? truncateStart(n.name, max) : truncate(n.name, max);
  }

  /** A service line stops short of the mini histogram; anything else runs the full width. */
  function lineChars(n) {
    const avail = (n.kind === 'service' ? HIST_X - 8 : NODE_W - 12) - 12;
    return fits(avail, 10.5);
  }

  /** A service with no request in the window says so rather than 0/s · 0.0 ms · 0.0%. */
  function serviceLine(n) {
    return ifRequests(n, () => rate(n.rps || 0) + '/s · ' + dur(n.p95Ms) + ' · ' + pct(n.errorRate || 0));
  }

  function externalLine(n) {
    if (n.kind === 'user') return counted(totalUserCalls(), 'request');
    return counted(n.calls, 'call') + ' · ' + dur(n.p95Ms);
  }

  function totalUserCalls() {
    return (data.edges || []).filter((e) => e.from === 'user').reduce((s, e) => s + (e.calls || 0), 0);
  }

  /** The 5-bar mini histogram in the node's bottom-right corner, 40x14. */
  function miniHistogram(histogram, x, y) {
    const g = svgElement('g', { class: 'map-hist', transform: `translate(${x},${y})` });
    const values = (histogram || []).slice(0, 5);
    while (values.length < 5) values.push(0);
    const max = Math.max(1, ...values.map((v) => v || 0));
    const colors = bucketVars();
    const pitch = HIST_W / 5;
    values.forEach((v, i) => {
      const hgt = Math.max(v ? 1 : 0, ((v || 0) / max) * HIST_H);
      g.appendChild(svgElement('rect', {
        x: i * pitch, y: HIST_H - hgt, width: pitch - 2, height: hgt, rx: 1, fill: colors[i],
      }));
    });
    return g;
  }

  // --- live update ------------------------------------------------------

  function update() {
    for (const n of (data.nodes || [])) {
      const ref = nodeRefs.get(n.id);
      if (!ref) continue;
      ref.node = n;
      ref.g.setAttribute('class', 'map-node ' + nodeClass(n));
      if (ref.line) {
        const full = n.kind === 'service' ? serviceLine(n) : externalLine(n);
        ref.line.replaceChildren(document.createTextNode(truncate(full, lineChars(n))), svgElement('title', {}, full));
      }
      if (n.kind === 'service') {
        const old = ref.g.querySelector('.map-hist');
        if (old) old.replaceWith(miniHistogram(n.histogram, HIST_X, HIST_Y));
      }
    }
    for (const e of (data.edges || [])) {
      const ref = edgeRefs.get(edgeKey(e));
      if (!ref) continue;
      ref.g.setAttribute('class', 'map-edge' + (e.errors ? ' is-bad' : ''));
      ref.labelG.setAttribute('class', 'map-edge-label-g' + (e.errors ? ' is-bad' : ''));
      ref.path.setAttribute('stroke-width', Math.min(5, 1 + Math.log10(Math.max(1, e.calls || 1))).toFixed(2));
      fill(ref.path, svgElement('title', {}, edgeTitle(e)));
      ref.label.replaceChildren(
        svgElement('tspan', {}, count(e.calls)),
        ...(e.errors ? [svgElement('tspan', { class: 'map-edge-err', dx: '5' }, count(e.errors) + ' err')] : []));
    }
    replaceLabels(data.edges || []);
    for (const ref of edgeRefs.values()) sizeHalo(ref);
    for (const ref of bandRefs.values()) describeBand(ref);
    applyDim();
  }

  // --- the drawer -------------------------------------------------------

  function openNode(n) {
    if (drawerChart) { drawerChart.destroy(); drawerChart = null; }
    const body = n.kind === 'service' ? serviceDrawer(n) : n.kind === 'user' ? userDrawer(n) : externalDrawer(n);
    drawer({
      title: n.name,
      subtitle: n.kind === 'user' ? 'traffic from outside every traced service' : n.kind,
      body,
      onClose: () => { if (drawerChart) { drawerChart.destroy(); drawerChart = null; } },
    });
  }

  function serviceDrawer(n) {
    const chartBody = h('div.chart');
    const own = { service: n.name };
    loadDrawerChart(n.name, chartBody);
    return [
      h('div.stat-row',
        stat(count(n.requests), 'total', 'requests'),
        stat(apdex(n.apdex), '', 'apdex', { class: apdexClass(n.apdex) }),
        stat(ifRequests(n, () => pct(n.errorRate || 0)), '', 'error rate', { class: n.errorRate > ERROR_RATE_BAD ? 'is-bad' : '' }),
        stat(ifRequests(n, () => dur(n.p95Ms)), '', 'p95'),
        stat(ifRequests(n, () => rate(n.rps || 0)), '/s', 'requests per second')),
      h('div', h('div.sub-head', { style: { marginBottom: '6px' } }, 'Response summary'), histogramBars(n.histogram)),
      h('div', h('div.sub-head', { style: { marginBottom: '6px' } }, 'Load'), chartBody),
      h('div.row', { style: { gap: '8px' } },
        h('a.btn', router.link(router.detailPath('services', n.name), own), 'Service'),
        h('a.btn', router.link('/scatter', own), 'Scatter'),
        h('a.btn', router.link('/traces', own), 'Traces')),
    ];
  }

  async function loadDrawerChart(name, container) {
    try {
      const res = await api.service(name);
      if (loader.isDestroyed() || !container.isConnected) return;
      // The drawer slides in on the next frame; the chart is measured after that,
      // so it is built against the drawer's real width rather than a default.
      await new Promise((r) => requestAnimationFrame(() => r()));
      if (loader.isDestroyed() || !container.isConnected) return;
      drawerChart = timeSeries(container, throughputSpec(res.series || {}, 'load', { height: 160 }));
    } catch (e) {
      if (container.isConnected) fill(container, h('span.muted', 'The load chart could not be read.'));
    }
  }

  /** A node's name by its id, or the id when the map has no such node. */
  function nameOf(id) {
    return ((data.nodes || []).find((x) => x.id === id) || {}).name || id;
  }

  /**
   * The `user` node carries no numbers of its own and is called by nothing: its drawer gives the
   * requests its edges carry, as its node line does, and the services those requests reach.
   */
  function userDrawer(n) {
    const calls = (data.edges || []).filter((e) => e.from === n.id);
    const errors = calls.reduce((sum, e) => sum + (e.errors || 0), 0);
    return [
      h('dl.kv',
        h('dt', 'requests'), h('dd', count(totalUserCalls())),
        h('dt', 'errors'), h('dd', { class: errors ? 'bad' : '' }, count(errors))),
      h('div',
        h('div.sub-head', { style: { marginBottom: '6px' } }, 'Calls'),
        h('dl.kv', calls.length
          ? calls.map((e) => [h('dt', nameOf(e.to)),
            h('dd', counted(e.calls, 'request') + (e.errors ? ', ' + counted(e.errors, 'error') : '') + ' · p95 ' + dur(e.p95Ms))])
          : [h('dt', '—'), h('dd', 'nothing in this window')])),
    ];
  }

  function externalDrawer(n) {
    const callers = (data.edges || []).filter((e) => e.to === n.id);
    return [
      h('dl.kv',
        h('dt', 'calls'), h('dd', count(n.calls)),
        h('dt', 'errors'), h('dd', { class: n.errors ? 'bad' : '' }, count(n.errors || 0)),
        h('dt', 'avg'), h('dd', dur(n.avgMs)),
        h('dt', 'p95'), h('dd', dur(n.p95Ms))),
      h('div',
        h('div.sub-head', { style: { marginBottom: '6px' } }, 'Called by'),
        h('dl.kv', callers.length
          ? callers.map((e) => [h('dt', nameOf(e.from)), h('dd', counted(e.calls, 'call') + (e.errors ? ', ' + counted(e.errors, 'error') : ''))])
          : [h('dt', '—'), h('dd', 'nothing in this window')])),
    ];
  }

  // --- loading ----------------------------------------------------------

  function paint(res) {
    data = res;
    const nodes = data.nodes || [];
    const edges = data.edges || [];
    if (!edges.length) {
      noDrawing();
      nodeRefs.clear();
      edgeRefs.clear();
      bandRefs.clear();
      fill(svgBox, noDataYet(nodes.length
        ? 'No call has been traced between these nodes in this window. Send some traffic, or widen the range in the top bar.'
        : 'Nothing has been traced yet. Attach Spider Sense to an application, or point any OTLP/HTTP sender at this collector.'));
      return;
    }
    // The edges are part of the layout: a call between services moves a node to a later
    // column, and an edge that comes or goes is drawn or removed. Live only renumbers the rest.
    const key = nodes.map((n) => n.id).sort().join('|') + '#' + edges.map(edgeKey).sort().join('|');
    if (key !== layoutKey) {
      layoutKey = key;
      draw();
    } else {
      update();
    }
  }

  const loader = pageLoader({ fetch: () => api.map(), paint, body: svgBox, onError: noDrawing });

  loader.load();

  return {
    refresh: loader.load,
    onEscape: () => closeDrawer(),
    destroy: () => {
      loader.destroy();
      removeEventListener('resize', resized);
      if (drawerChart) drawerChart.destroy();
      closeDrawerSilently();
    },
  };
}
