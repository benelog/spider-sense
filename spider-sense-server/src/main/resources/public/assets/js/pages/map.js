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

const BOW = 0.6 * ROW_PITCH;

/** How far an edge routed through a gap stays from the boxes on either side of it. */
const CLEAR = 8;

/**
 * The curve of one edge. An edge that skips a column bows around the nodes in
 * between: its control points move 0.6 row pitches away from the nearest node it
 * would otherwise cross, and a further 0.6 each time that is not yet enough to
 * keep the whole curve out of the nodes. After four tries it runs through the gaps
 * between the rows instead (throughGaps). An edge to the same or an earlier column is
 * a back edge (backCurve). pages.adoc#map.
 */
export function edgeCurve(a, b, obstacles = []) {
  if (b.column <= a.column) return backCurve(a, b, obstacles);
  const p0 = { x: a.x + NODE_W, y: a.y + NODE_H / 2 };
  const p3 = { x: b.x, y: b.y + NODE_H / 2 };
  const dx = Math.max(40, (p3.x - p0.x) / 2);
  const lo = Math.min(a.column, b.column), hi = Math.max(a.column, b.column);
  // In a fixed order, so a tie for the nearest node does not turn on the order the API lists them.
  const between = obstacles.filter((o) => o.column > lo && o.column < hi).sort((p, q) => p.x - q.x || p.y - q.y);
  const bowed = (dir, steps) => ({
    p0,
    p3,
    c1: { x: p0.x + dx, y: p0.y + dir * steps * BOW },
    c2: { x: p3.x - dx, y: p3.y + dir * steps * BOW },
  });
  const plain = bowed(1, 0);
  const blockers = between.filter((o) => segmentHitsRect(p0.x, p0.y, p3.x, p3.y, o));
  if (!blockers.length && !crosses(plain, between)) return plain;
  const mid = (p0.y + p3.y) / 2;
  const nearest = (blockers.length ? blockers : between).reduce((best, o) =>
    (best === null || Math.abs(o.y + NODE_H / 2 - mid) < Math.abs(best.y + NODE_H / 2 - mid) ? o : best), null);
  const away = nearest && nearest.y + NODE_H / 2 <= mid ? 1 : -1;   // the blocker is above, so bow below
  for (let steps = 1; steps <= 4; steps++) {
    for (const dir of [away, -away]) {
      const curve = bowed(dir, steps);
      if (!crosses(curve, between)) return curve;
    }
  }
  return throughGaps(p0, p3, between);
}

/** A cubic that leaves `from` and reaches `to` level, so it stays between their two heights. */
function levelCubic(from, to) {
  const dx = (to.x - from.x) / 2;
  return { p0: from, c1: { x: from.x + dx, y: from.y }, c2: { x: to.x - dx, y: to.y }, p3: to };
}

/** The height nearest `y` that stays CLEAR of every one of a column's boxes. */
function freeHeight(boxes, y) {
  const blocked = (height) => boxes.some((o) => height > o.y - CLEAR && height < o.y + NODE_H + CLEAR);
  return [y, ...boxes.flatMap((o) => [o.y - CLEAR, o.y + NODE_H + CLEAR])]
    .filter((height) => !blocked(height))
    .reduce((best, height) => (Math.abs(height - y) < Math.abs(best - y) ? height : best));
}

/**
 * The chain of cubics of an edge no bow clears. A bow is one smooth curve, and the 32 px between
 * two rows is too little for one to thread a full column: it would have to clear the stack
 * instead, hundreds of pixels off the map. So the edge crosses each column level, at the free
 * height nearest the line to where it is going, and changes height only in the channels between
 * the columns, where there is nothing to hit. It therefore clears every node whatever the map.
 */
function throughGaps(p0, p3, between) {
  const dir = Math.sign(p3.x - p0.x);
  const columns = new Map();
  for (const o of between) columns.set(o.column, [...(columns.get(o.column) || []), o]);
  const cubics = [];
  let at = p0;
  for (const boxes of [...columns.values()].sort((a, b) => dir * (a[0].x - b[0].x))) {
    const inX = dir > 0 ? boxes[0].x - CLEAR : boxes[0].x + NODE_W + CLEAR;
    const outX = dir > 0 ? boxes[0].x + NODE_W + CLEAR : boxes[0].x - CLEAR;
    const line = at.y + ((p3.y - at.y) * ((inX + outX) / 2 - at.x)) / (p3.x - at.x);
    const y = freeHeight([...boxes].sort((a, b) => a.y - b.y), line);
    const enter = { x: inX, y }, leave = { x: outX, y };
    cubics.push(levelCubic(at, enter), levelCubic(enter, leave));
    at = leave;
  }
  cubics.push(levelCubic(at, p3));
  return { p0, p3, cubics };
}

/**
 * The curve of an edge that closes a cycle, from a caller in a later column (or the same
 * node) back to its callee. It leaves the caller's left edge and arrives at the callee's
 * right edge, a quarter of the node's height off the middle so it shares no end with the
 * forward edge, and always bows off the row: below first, then above, 0.6 row pitches more
 * each time, until it clears both end nodes and every node in the columns it spans. After
 * four tries it runs through the gaps of the columns in between, as a forward edge does.
 */
function backCurve(a, b, obstacles) {
  const isEnd = (o) => (o.x === a.x && o.y === a.y) || (o.x === b.x && o.y === b.y);
  const spanned = obstacles.filter((o) => o.column >= b.column && o.column <= a.column && !isEnd(o));
  const ends = [a, b];
  const bowed = (dir, steps) => {
    const p0 = { x: a.x, y: a.y + NODE_H / 2 + dir * NODE_H / 4 };
    const p3 = { x: b.x + NODE_W, y: b.y + NODE_H / 2 + dir * NODE_H / 4 };
    const dx = Math.max(40, (p0.x - p3.x) / 2);
    return {
      p0,
      p3,
      c1: { x: p0.x - dx, y: p0.y + dir * steps * BOW },
      c2: { x: p3.x + dx, y: p3.y + dir * steps * BOW },
    };
  };
  for (let steps = 1; steps <= 4; steps++) {
    for (const dir of [1, -1]) {
      const curve = bowed(dir, steps);
      // The curve starts on the end nodes' edges, so only its run between them is tested against them.
      if (!crosses(curve, spanned) && !crosses(curve, ends, 60, 0.1)) return curve;
    }
  }
  // With nothing in between, as for a service calling itself in a full column, a bigger bow only
  // lands on a neighbour: the smallest one stays in the gap beside the node.
  const last = bowed(1, 1);
  const between = spanned.filter((o) => o.column > b.column && o.column < a.column);
  return between.length ? throughGaps(last.p0, last.p3, between) : last;
}

/** The cubics of a curve: one, or the chain of one routed through the gaps. */
const cubicsOf = (curve) => curve.cubics || [curve];

/** The straight distance a cubic covers, near enough to share a chain out by length. */
const span = (cubic) => Math.hypot(cubic.p3.x - cubic.p0.x, cubic.p3.y - cubic.p0.y);

/** A point on a curve at `t`, which runs along the length of a chain and along the cubic of a single one. */
export function curveAt(curve, t) {
  const cubics = cubicsOf(curve);
  let left = t * cubics.reduce((sum, cubic) => sum + span(cubic), 0);
  for (const cubic of cubics.slice(0, -1)) {
    if (left <= span(cubic)) return cubicAt(cubic.p0, cubic.c1, cubic.c2, cubic.p3, left / span(cubic));
    left -= span(cubic);
  }
  const final = cubics[cubics.length - 1];
  return cubicAt(final.p0, final.c1, final.c2, final.p3, cubics.length > 1 ? left / span(final) : t);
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

/** Samples every few pixels of a curve, so a corner of a node cannot slip between two of them. */
function sampleCount(curve) {
  const length = cubicsOf(curve).reduce((sum, { p0, c1, c2, p3 }) =>
    sum + Math.hypot(c1.x - p0.x, c1.y - p0.y) + Math.hypot(c2.x - c1.x, c2.y - c1.y) + Math.hypot(p3.x - c2.x, p3.y - c2.y), 0);
  return Math.max(60, Math.ceil(length / 3));
}

/**
 * Samples the curve and reports whether any sample lands inside one of the rects. `skip` is
 * the share of the curve at either end left out of the test.
 */
export function crosses(curve, rects, steps = sampleCount(curve), skip = 0) {
  for (let i = 0; i <= steps; i++) {
    if (i / steps < skip || i / steps > 1 - skip) continue;
    const p = curveAt(curve, i / steps);
    for (const rect of rects) if (pointInRect(p, rect)) return true;
  }
  return false;
}

export function curvePath(curve) {
  return `M${curve.p0.x},${curve.p0.y} ` + cubicsOf(curve)
    .map(({ c1, c2, p3 }) => `C${c1.x},${c1.y} ${c2.x},${c2.y} ${p3.x},${p3.y}`).join(' ');
}

/**
 * How far the drawing shrinks to fit its box: never above its natural size, and never below
 * MIN_SCALE, where the box scrolls instead. An unmeasured box leaves it at its natural size.
 */
export function fitScale(width, height, boxWidth, boxHeight) {
  const room = Math.min(boxWidth / width, boxHeight / height);
  return room > 0 ? Math.min(1, Math.max(MIN_SCALE, room)) : 1;
}

/** By name, then by id, which is unique, so an order never turns on the order the API lists them. */
function compareNodes(a, b) {
  return String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id));
}

/**
 * Columns left to right: the user, the services ordered by the longest path from a
 * source, then every external target. Inside a column, nodes are ordered by the mean row of
 * their callers in earlier columns, then by name, and a node no earlier column calls comes after
 * the ones that have a caller. The columns are ordered from the left, so each one has its
 * callers' rows to read, and the order depends on the nodes and the edges alone.
 */
export function layout(nodes, edges) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kindOf = (id) => (byId.get(id) || {}).kind;
  const parents = new Map(), children = new Map();
  const add = (map, key, value) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(value);
  };
  for (const e of edges) {
    if (kindOf(e.from) !== 'service' || kindOf(e.to) !== 'service') continue;
    add(parents, e.to, e.from);
    add(children, e.from, e.to);
  }
  const byName = (a, b) => compareNodes(byId.get(a), byId.get(b));
  const services = nodes.filter((n) => n.kind === 'service').map((n) => n.id).sort(byName);

  // A cycle has no longest path, so the edge that closes it is set aside. A walk from the
  // sources, then from the services the user calls, then from the rest, all by name, finds
  // that edge whatever order the API lists the nodes in, and a cycle starts where traffic enters.
  const fromUser = new Set(edges.filter((e) => kindOf(e.from) === 'user' && kindOf(e.to) === 'service').map((e) => e.to));
  const starts = [...services.filter((id) => !parents.has(id)), ...services.filter((id) => fromUser.has(id)), ...services];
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
  for (const id of services) depthOf(id);

  const maxDepth = nodes.reduce((m, n) => (n.kind === 'service' ? Math.max(m, depths.get(n.id) || 0) : m), 0);
  const columnOf = (n) => {
    if (n.kind === 'user') return 0;
    if (n.kind === 'service') return 1 + (depths.get(n.id) || 0);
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
  let rows = 1;
  for (const c of [...columns.keys()].sort((a, b) => a - b)) {
    const list = columns.get(c);
    const means = new Map(list.map((n) => [n.id, meanCallerRow(n.id)]));
    list.sort((a, b) => (means.get(a.id) === means.get(b.id) ? compareNodes(a, b) : means.get(a.id) - means.get(b.id)));
    rows = Math.max(rows, list.length);
    list.forEach((n, i) => {
      rowOf.set(n.id, i);
      positions.set(n.id, { x: PAD_X + c * COL_PITCH, y: PAD_Y + i * ROW_PITCH, column: c });
    });
  }
  const columnCount = Math.max(1, columns.size ? Math.max(...columns.keys()) + 1 : 1);
  return {
    positions,
    width: Math.max(columnCount * COL_PITCH, PAD_X * 2 + (columnCount - 1) * COL_PITCH + NODE_W),
    height: PAD_Y * 2 + (rows - 1) * ROW_PITCH + NODE_H,
    columns: columnCount,
  };
}

export function render(root, ctx) {
  let data = null;
  let layoutKey = null;
  let placed = null;
  let drawerChart = null;
  const nodeRefs = new Map();
  const edgeRefs = new Map();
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
   * Sizes the SVG on the page, whose viewBox scales what it holds: fitted to the panel, or at the
   * drawing's own size. The minimum width follows the same scale, so a narrow screen scrolls.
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
   * edges among them, or an edge, which keeps itself and its two nodes; with neither, the
   * service filter keeps the chosen service and its neighbours.
   */
  function applyDim() {
    const svg = svgBox.querySelector('svg');
    if (!svg) return;
    let keep = null;
    let keepEdge = null;
    if (highlighted && highlighted.edge) {
      keepEdge = highlighted.edge;
      keep = new Set(keepEdge.split('\u0000'));
    } else if (highlighted) keep = neighboursOf(highlighted.node);
    else if (api.state.service) {
      const id = 'svc:' + api.state.service;
      if (nodeRefs.has(id)) keep = neighboursOf(id);
    }
    for (const [id, ref] of nodeRefs) ref.g.classList.toggle('dim', !!keep && !keep.has(id));
    for (const [key, ref] of edgeRefs) {
      const [from, to] = key.split('\u0000');
      const dim = keepEdge ? key !== keepEdge : !!keep && !(keep.has(from) && keep.has(to));
      ref.g.classList.toggle('dim', dim);
      ref.labelG.classList.toggle('dim', dim);
    }
  }

  // --- drawing ----------------------------------------------------------

  function draw() {
    const nodes = data.nodes || [];
    const edges = data.edges || [];
    nodeRefs.clear();
    edgeRefs.clear();
    placed = layout(nodes, edges);
    seedServices(nodes.filter((n) => n.kind === 'service').map((n) => n.name));

    // The curves come first: a bowed edge may need room above or below the nodes,
    // and the viewBox grows around it rather than clipping it.
    const rects = obstacles();
    const curves = new Map();
    for (const e of edges) {
      const a = placed.positions.get(e.from), b = placed.positions.get(e.to);
      if (!a || !b) continue;
      curves.set(edgeKey(e), edgeCurve(a, b, rects.filter((o) => o.id !== e.from && o.id !== e.to)));
    }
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
    // Sized before it goes in, so the box is measured without the scroll bars a new SVG would give it.
    drawing = { svg, width, height, columns: placed.columns };
    sizeSvg();
    const defs = svgElement('defs', {},
      svgElement('marker', { id: 'map-arrow', viewBox: '0 0 8 8', refX: '7', refY: '4', markerWidth: '7', markerHeight: '7', orient: 'auto-start-reverse' },
        svgElement('path', { d: 'M0 1 L7 4 L0 7 z', class: 'map-arrow-head' })));
    svg.appendChild(defs);

    const edgeLayer = svgElement('g', { class: 'map-edges' });
    const nodeLayer = svgElement('g', { class: 'map-nodes' });
    // The labels ride above the nodes, so a halo that reaches over a node edge is
    // still readable instead of being painted over.
    const labelLayer = svgElement('g', { class: 'map-labels' });
    svg.appendChild(edgeLayer);
    svg.appendChild(nodeLayer);
    svg.appendChild(labelLayer);

    for (const e of edges) {
      const drawn = drawEdge(e, curves.get(edgeKey(e)));
      if (!drawn) continue;
      edgeLayer.appendChild(drawn.edge);
      labelLayer.appendChild(drawn.label);
    }
    for (const n of nodes) {
      const g = drawNode(n);
      if (g) nodeLayer.appendChild(g);
    }
    fill(svgBox, svg);
    for (const ref of edgeRefs.values()) sizeHalo(ref);
    applyDim();
  }

  const edgeKey = (e) => e.from + '\u0000' + e.to;

  /** Every node rectangle, with its column, for the bowing test. */
  function obstacles() {
    return (data.nodes || [])
      .map((n) => ({ id: n.id, ...(placed.positions.get(n.id) || {}) }))
      .filter((o) => o.x !== undefined);
  }

  function drawEdge(e, curve) {
    if (!curve) return null;
    const width = Math.min(5, 1 + Math.log10(Math.max(1, e.calls || 1)));
    const g = svgElement('g', { class: 'map-edge' + (e.errors ? ' is-bad' : ''), 'data-from': e.from, 'data-to': e.to });
    g.addEventListener('mouseenter', () => { highlighted = { edge: edgeKey(e) }; applyDim(); });
    g.addEventListener('mouseleave', () => { highlighted = null; applyDim(); });
    const path = svgElement('path', {
      class: 'map-edge-path', d: curvePath(curve),
      'stroke-width': width.toFixed(2), 'marker-end': 'url(#map-arrow)',
    }, svgElement('title', {}, edgeTitle(e)));
    g.appendChild(path);
    // The label rides the curve at 40% of its length, clear of the arrowhead.
    const at = curveAt(curve, 0.4);
    const labelG = svgElement('g', { class: 'map-edge-label-g' + (e.errors ? ' is-bad' : '') });
    const halo = svgElement('rect', { class: 'map-edge-halo', x: at.x - 20, y: at.y - 18, width: 40, height: 14, rx: 3 });
    const label = svgElement('text', { class: 'map-edge-label', x: at.x, y: at.y - 6, 'text-anchor': 'middle' },
      svgElement('tspan', {}, count(e.calls)),
      e.errors ? svgElement('tspan', { class: 'map-edge-err', dx: '5' }, count(e.errors) + ' err') : null);
    labelG.appendChild(halo);
    labelG.appendChild(label);
    edgeRefs.set(edgeKey(e), { g, labelG, path, label, halo });
    return { edge: g, label: labelG };
  }

  /** The halo is sized from the laid-out text, so it never clips the label. */
  function sizeHalo(ref) {
    let box = null;
    try { box = ref.label.getBBox(); } catch (err) { box = null; }
    if (!box || !box.width) return;
    ref.halo.setAttribute('x', box.x - 3);
    ref.halo.setAttribute('y', box.y - 3);
    ref.halo.setAttribute('width', box.width + 6);
    ref.halo.setAttribute('height', box.height + 6);
  }

  function edgeTitle(e) {
    return [
      counted(e.calls, 'call'),
      e.errors ? counted(e.errors, 'error') : null,
      'avg ' + dur(e.avgMs),
      'p95 ' + dur(e.p95Ms),
    ].filter(Boolean).join(' · ');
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
      sizeHalo(ref);
    }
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
