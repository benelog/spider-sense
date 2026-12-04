// pages/map.js: the columns of the service map and the curve of an edge (pages.adoc#map).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layout, edgeCurve, crosses, curveAt, curveBounds, cubicAt, curvePath, fitScale, routeEdges, placeLabels, labelWidth,
  bandPath, endsShared, bandWidth, GAP_BUNDLE_AT, FAN_BUNDLE_AT,
} from '../../main/resources/public/assets/js/pages/map.js';

const node = (id, kind, name = id) => ({ id, kind, name });
const keyOf = (e) => e.from + '\u0000' + e.to;

/**
 * The demo's map: `user` and `load-gen` call the three web services, `spring-orders` calls
 * `silk-bookstore`, and `batch-worker` and each web service call a database of their own.
 */
function demoMap() {
  const web = ['servlet-warehouse', 'silk-bookstore', 'spring-orders'];
  const databases = { 'batch-worker': 'worker', 'servlet-warehouse': 'warehouse', 'silk-bookstore': 'bookstore', 'spring-orders': 'orders' };
  return {
    nodes: [
      node('user', 'user', 'Clients'),
      ...['batch-worker', 'load-gen', ...web].map((name) => node('svc:' + name, 'service', name)),
      ...Object.values(databases).map((name) => node('db:' + name, 'db', 'h2:~/db/spider-sense/' + name)),
    ],
    edges: [
      ...['load-gen', ...web].map((name) => ({ from: 'user', to: 'svc:' + name })),
      ...web.map((name) => ({ from: 'svc:load-gen', to: 'svc:' + name })),
      { from: 'svc:spring-orders', to: 'svc:silk-bookstore' },
      ...Object.entries(databases).map(([from, to]) => ({ from: 'svc:' + from, to: 'db:' + to })),
    ],
  };
}

/** The demo map with the management databases, as #479 measured it, each edge with a call count. */
function issueMap() {
  const map = demoMap();
  ['34623', '39563', '40603', '42845'].forEach((port) => map.nodes.push(node('db:m' + port, 'db', 'h2:management_db_' + port)));
  map.edges.push({ from: 'svc:batch-worker', to: 'db:m34623' }, { from: 'svc:servlet-warehouse', to: 'db:m39563' }, { from: 'svc:silk-bookstore', to: 'db:m40603' });
  map.edges.forEach((e) => { e.calls = 1200; e.errors = 0; });
  return map;
}

/** The answer of a real /api/map, on which `batch-worker` and `load-gen` shared a gap and read as one bar. */
function realMap() {
  const db = (name) => node('db:h2:' + name, 'db', 'h2:~/db/spider-sense/' + name);
  const call = (from, to, calls, errors = 0) => ({ from, to, calls, errors });
  return {
    nodes: [
      node('user', 'user', 'Clients'),
      ...['batch-worker', 'load-gen', 'servlet-warehouse', 'silk-bookstore', 'spring-orders'].map((name) => node('svc:' + name, 'service', name)),
      ...['bookstore', 'orders', 'warehouse', 'worker'].map(db),
      node('http:localhost:8083', 'http', 'localhost:8083'),
    ],
    edges: [
      call('svc:batch-worker', 'db:h2:worker', 38796),
      call('svc:silk-bookstore', 'db:h2:bookstore', 5712),
      call('svc:servlet-warehouse', 'db:h2:warehouse', 4995),
      call('svc:spring-orders', 'db:h2:orders', 2632),
      call('svc:load-gen', 'svc:spring-orders', 625, 4),
      call('svc:load-gen', 'svc:silk-bookstore', 595, 18),
      call('svc:load-gen', 'svc:servlet-warehouse', 472, 24),
      call('svc:spring-orders', 'svc:silk-bookstore', 348),
      call('user', 'svc:servlet-warehouse', 2),
      call('user', 'svc:silk-bookstore', 1),
      call('user', 'svc:spring-orders', 1),
      call('svc:load-gen', 'http:localhost:8083', 1, 1),
    ],
  };
}

/** Every edge of a map as the page routes it, with the boxes of all its nodes and the bands. */
function routed({ nodes, edges }) {
  const { placed, curves, bundles } = routeEdges(nodes, edges);
  return {
    positions: placed.positions,
    boxes: nodes.map((n) => ({ id: n.id, ...placed.positions.get(n.id) })),
    curves: edges.map((e) => curves.get(keyOf(e))),
    bundles,
  };
}

/** The curve as `count` points along it, each cubic of a chain sampled evenly. */
function pointsOf(curve, count) {
  const cubics = curve.cubics || [curve];
  const each = Math.ceil(count / cubics.length);
  return cubics.flatMap(({ p0, c1, c2, p3 }) => Array.from({ length: each + 1 }, (_, i) => cubicAt(p0, c1, c2, p3, i / each)));
}

/** The nodes an edge runs through, sampled finely against each exact box, leaving out the two it joins. */
function nodesUnder(edge, curve, boxes) {
  const points = pointsOf(curve, 2000);
  return boxes.filter((o) => o.id !== edge.from && o.id !== edge.to
    && points.some((p) => p.x > o.x && p.x < o.x + 200 && p.y > o.y && p.y < o.y + 64)).map((o) => o.id);
}

/** Pairs of edges with no node in common whose paths cross, each path as 120 points. */
function crossingPairs(edges, curves) {
  const lines = curves.map((curve) => pointsOf(curve, 120));
  const side = (p, q, r) => Math.sign((q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x));
  const cut = (a, b, c, d) => side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
  const meet = (first, second) => first.slice(1).some((p, i) => second.slice(1).some((q, j) => cut(first[i], p, second[j], q)));
  let pairs = 0;
  edges.forEach((e, i) => {
    for (let j = i + 1; j < edges.length; j++) {
      const shared = [e.from, e.to].some((id) => id === edges[j].from || id === edges[j].to);
      if (!shared && meet(lines[i], lines[j])) pairs++;
    }
  });
  return pairs;
}

const rowsOf = (positions, ids) => ids.map((id) => positions.get(id).y);

/** The two distances the map promises: edges closer than `APART` run level for `ALONG` at most. */
const APART = 8, ALONG = 60;

/** A curve's height at every 2 px of x. */
function profileOf(curve) {
  const heights = new Map();
  for (const p of pointsOf(curve, 1800)) heights.set(Math.round(p.x / 2) * 2, p.y);
  return heights;
}

/**
 * The pairs of edges that run level, one in four at most, closer than APART for further than ALONG.
 * Two edges of one band share its stretch by design, so such a pair is left out.
 */
function sharedStretches(edges, curves, bundles = new Map()) {
  const walks = edges.map((e, i) => (e.from === e.to ? null : profileOf(curves[i])));
  const level = (heights, x) => Math.abs(heights.get(x) - heights.get(x - 2)) <= 0.5;
  const banded = (a, b) => [...bundles.values()].some(({ members }) => members.includes(keyOf(a)) && members.includes(keyOf(b)));
  const shared = [];
  edges.forEach((e, i) => {
    for (let j = i + 1; j < edges.length; j++) {
      if (!walks[i] || !walks[j] || banded(e, edges[j])) continue;
      let run = 0, longest = 0;
      for (const x of [...walks[i].keys()].sort((p, q) => p - q)) {
        const together = walks[j].has(x) && walks[i].has(x - 2) && walks[j].has(x - 2)
          && Math.abs(walks[i].get(x) - walks[j].get(x)) < APART - 1e-6 && level(walks[i], x) && level(walks[j], x);
        run = together ? run + 2 : 0;
        longest = Math.max(longest, run);
      }
      if (longest > ALONG) shared.push(`${e.from} to ${e.to} and ${edges[j].from} to ${edges[j].to}: ${longest} px`);
    }
  });
  return shared;
}

/** The label boxes of a map, by edge, as the page would place them. */
function labelsOf({ nodes, edges }) {
  const { boxes, curves } = routed({ nodes, edges });
  const labels = edges.map((e, i) => ({ key: keyOf(e), curve: curves[i], width: labelWidth(e) }));
  const points = placeLabels(labels, boxes);
  return {
    boxes,
    curves,
    points,
    labels: labels.map(({ key, width }) => ({ key, width, ...points.get(key), left: points.get(key).x - width / 2, right: points.get(key).x + width / 2, top: points.get(key).y - 7, bottom: points.get(key).y + 7 })),
  };
}

const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

/** The lane an edge in lanes takes across a column. */
function laneOf(curve, column) {
  const middle = 22 + column * 260 + 100;
  return curve.cubics.find((cubic) => cubic.p0.x < middle && cubic.p3.x > middle).p0.y;
}

test('layout puts the user first, services by their longest path, externals last', () => {
  const nodes = [node('db:x', 'db'), node('svc:c', 'service'), node('svc:a', 'service'), node('user', 'user'), node('svc:b', 'service')];
  const edges = [
    { from: 'user', to: 'svc:a' }, { from: 'svc:a', to: 'svc:b' }, { from: 'svc:b', to: 'svc:c' },
    { from: 'svc:a', to: 'svc:c' }, { from: 'svc:c', to: 'db:x' },
  ];
  const { positions, columns } = layout(nodes, edges);
  assert.equal(columns, 5);
  assert.deepEqual(['user', 'svc:a', 'svc:b', 'svc:c', 'db:x'].map((id) => positions.get(id).column), [0, 1, 2, 3, 4]);
});

test('a destination a service consumes from sits between its producer and its consumer', () => {
  const nodes = [
    node('user', 'user'), node('svc:worker', 'service', 'worker'), node('svc:reader', 'service', 'reader'),
    node('messaging:events', 'messaging', 'events'), node('messaging:audit', 'messaging', 'audit'), node('db:r', 'db', 'r'),
  ];
  const edges = [
    { from: 'user', to: 'svc:worker' }, { from: 'svc:worker', to: 'messaging:events' }, { from: 'svc:worker', to: 'messaging:audit' },
    { from: 'messaging:events', to: 'svc:reader' }, { from: 'svc:reader', to: 'db:r' },
  ];
  const { positions, columns } = layout(nodes, edges);
  assert.equal(columns, 5);
  assert.deepEqual(['user', 'svc:worker', 'messaging:events', 'svc:reader', 'messaging:audit', 'db:r'].map((id) => positions.get(id).column),
    [0, 1, 2, 3, 4, 4], 'producer, queue, consumer, then the targets nobody consumes from');
});

test('layout sorts a column by name and survives a cycle', () => {
  const nodes = [node('svc:b', 'service', 'b'), node('svc:a', 'service', 'a'), node('db:z', 'db', 'z'), node('db:y', 'db', 'y')];
  const edges = [{ from: 'svc:a', to: 'svc:b' }, { from: 'svc:b', to: 'svc:a' }];
  const { positions, height } = layout(nodes, edges);
  assert.ok(positions.get('db:y').y < positions.get('db:z').y);
  assert.equal(positions.get('db:y').column, positions.get('db:z').column);
  assert.ok(height > 0);
});

test('a column is ordered by the mean row of its callers, then by name', () => {
  const nodes = [
    node('user', 'user'), node('svc:a', 'service', 'a'), node('svc:z', 'service', 'z'), node('svc:m', 'service', 'm'),
    node('db:1', 'db', 'zebra'), node('db:2', 'db', 'yak'), node('db:3', 'db', 'ant'), node('db:4', 'db', 'bee'),
  ];
  const edges = [
    { from: 'user', to: 'svc:z' }, { from: 'svc:z', to: 'db:1' },   // first row
    { from: 'svc:a', to: 'db:2' }, { from: 'svc:m', to: 'db:3' },   // the second and third
    { from: 'svc:z', to: 'db:4' }, { from: 'svc:m', to: 'db:4' },   // the mean of the first and the third
  ];
  const { positions } = layout(nodes, edges);
  assert.ok(positions.get('svc:z').y < positions.get('svc:a').y, 'a called service comes before the sources, whatever their names');
  assert.ok(positions.get('svc:a').y < positions.get('svc:m').y, 'the sources, by name');
  const rows = ['db:1', 'db:4', 'db:2', 'db:3'].map((id) => positions.get(id).y);
  assert.deepEqual(rows, [...rows].sort((a, b) => a - b), 'zebra under z, then bee between its callers and on a tie by name');
});

test('a tie on the mean row goes by name, and a node no earlier column calls comes after the ones with a caller', () => {
  const nodes = [node('svc:a', 'service', 'a'), node('db:z', 'db', 'z'), node('db:b', 'db', 'b'), node('db:lonely', 'db', 'a-lonely')];
  const { positions } = layout(nodes, [{ from: 'svc:a', to: 'db:z' }, { from: 'svc:a', to: 'db:b' }]);
  assert.deepEqual(rowsOf(positions, ['db:b', 'db:z', 'db:lonely']), [20, 116, 212]);
});

test('a caller in a later column does not order the column it calls back into', () => {
  const nodes = [
    node('user', 'user'), ...['p', 'q', 'r', 'z-called-by-q', 'a-called-by-r', 'late'].map((name) => node('svc:' + name, 'service', name)),
  ];
  const edges = [
    { from: 'user', to: 'svc:p' },
    { from: 'svc:q', to: 'svc:z-called-by-q' },
    { from: 'svc:r', to: 'svc:a-called-by-r' },
    { from: 'svc:a-called-by-r', to: 'svc:late' },
    { from: 'svc:late', to: 'svc:a-called-by-r' },   // closes a cycle from the column after
  ];
  const { positions } = layout(nodes, edges);
  assert.equal(positions.get('svc:late').column, positions.get('svc:a-called-by-r').column + 1);
  assert.deepEqual(rowsOf(positions, ['svc:p', 'svc:q', 'svc:r']), [20, 116, 212]);
  assert.ok(positions.get('svc:z-called-by-q').y < positions.get('svc:a-called-by-r').y, 'the mean of row 2 alone, not of 2 and the late caller');
});

test('a tie for the nearest node does not turn on the order the nodes are listed in', () => {
  const a = { x: 22, y: 20, column: 0 }, b = { x: 802, y: 212, column: 3 };
  const above = { x: 282, y: 20, column: 1 }, below = { x: 542, y: 212, column: 2 };
  assert.deepEqual(edgeCurve(a, b, [above, below]), edgeCurve(a, b, [below, above]));
});

test('the layout turns on the nodes and the edges alone, not on the order the API lists them', () => {
  const map = demoMap();
  const seen = routed(map);
  const reordered = { nodes: [...map.nodes].reverse(), edges: [...map.edges].reverse() };
  const again = routed(reordered);
  for (const n of map.nodes) assert.deepEqual(again.positions.get(n.id), seen.positions.get(n.id), n.id);
  map.edges.forEach((e, i) => {
    assert.deepEqual(again.curves[map.edges.length - 1 - i], seen.curves[i], e.from + ' to ' + e.to);
  });
});

test('the demo map puts a database level with its caller and runs no edge under a node', () => {
  const map = demoMap();
  const { positions, boxes, curves } = routed(map);
  assert.deepEqual(rowsOf(positions, ['svc:load-gen', 'svc:batch-worker']), [20, 116], 'the source nobody calls comes second');
  assert.deepEqual(rowsOf(positions, ['db:bookstore', 'db:warehouse', 'db:orders', 'db:worker']), [20, 116, 212, 308]);
  map.edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
  // 6 crossing pairs before the columns were ordered by their callers.
  assert.ok(crossingPairs(map.edges, curves) <= 2, 'crossing pairs: ' + crossingPairs(map.edges, curves));
});

test('the demo map with the management databases, as the issue measured it, runs no edge under a node', () => {
  const map = issueMap();
  const { boxes, curves } = routed(map);
  map.edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
  // 18 crossing pairs on this reconstruction before; the issue's own run measured 21.
  assert.ok(crossingPairs(map.edges, curves) <= 5, 'crossing pairs: ' + crossingPairs(map.edges, curves));
});

test('the edges of the real map that shared a gap each take a lane of their own', () => {
  const map = realMap();
  const { boxes, curves, positions } = routed(map);
  const curveOf = (from, to) => curves[map.edges.findIndex((e) => e.from === from && e.to === to)];
  const worker = laneOf(curveOf('svc:batch-worker', 'db:h2:worker'), 2);
  const silk = laneOf(curveOf('svc:load-gen', 'svc:silk-bookstore'), 2);
  const gapTop = positions.get('svc:servlet-warehouse').y + 64, gapBottom = positions.get('svc:spring-orders').y;
  assert.deepEqual([silk, worker], [gapTop + (gapBottom - gapTop) / 3, gapTop + (2 * (gapBottom - gapTop)) / 3], 'evenly across the gap');
  map.edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
  assert.deepEqual(sharedStretches(map.edges, curves), []);
});

test('no two edges of the issue map run together, and the map keeps its row pitch', () => {
  const map = issueMap();
  const { curves, positions } = routed(map);
  assert.deepEqual(sharedStretches(map.edges, curves), []);
  assert.equal(positions.get('svc:spring-orders').y - positions.get('svc:servlet-warehouse').y, 96);
});

test('a gap too low for its edges raises the pitch of its own row, the other rows keep theirs, and no two coincide', () => {
  const rows = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const nodes = [
    ...['a', 'b', 'c', 's'].map((name) => node('svc:' + name, 'service', name)),
    ...['m', 'n', 'o'].flatMap((column) => rows.map((i) => node('svc:' + column + i, 'service', column + i))),
    ...rows.map((i) => node('db:' + i, 'db', 'd' + i)),
  ];
  const edges = [
    ...rows.map((i) => ({ from: 'svc:a', to: 'svc:m' + i })),
    ...rows.map((i) => ({ from: 'svc:m' + i, to: 'svc:n' + i })),
    ...rows.map((i) => ({ from: 'svc:n' + i, to: 'svc:o' + i })),
    ...rows.slice(0, 4).map((i) => ({ from: 'svc:o' + i, to: 'db:' + i })),
    ...rows.slice(4).map((i) => ({ from: 'svc:s', to: 'db:' + i })),
  ];
  const { positions, curves, boxes } = routed({ nodes, edges });
  const crowded = edges.map((e, i) => ({ e, curve: curves[i] })).filter(({ e }) => e.from === 'svc:s');
  const lanes = crowded.map(({ curve }) => laneOf(curve, 2)).sort((a, b) => a - b);
  const pitchOf = (i) => positions.get('svc:m' + (i + 1)).y - positions.get('svc:m' + i).y;
  assert.equal(pitchOf(3), 112, 'five edges take 48 px of the gap under row 3: 64 + 8 × 6');
  assert.deepEqual(rows.slice(0, -1).filter((i) => i !== 3).map(pitchOf), [96, 96, 96, 96, 96, 96, 96], 'the other rows keep the ordinary pitch');
  const top = positions.get('svc:m3').y + 64;
  assert.deepEqual(lanes, [top + 8, top + 16, top + 24, top + 32, top + 40], 'each 8 px from the next, and from the nodes');
  for (const i of rows) assert.equal(positions.get('svc:n' + i).y, positions.get('svc:m' + i).y, 'a row is level across the columns');
  assert.equal(positions.get('db:7').y - positions.get('db:0').y, 7 * 96 + 16, 'the map is taller by what the one gap needs');
  assert.deepEqual(sharedStretches(edges, curves), []);
  edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
});

test('three edges fit a gap of the default pitch, 8 px apart and 8 px from the nodes', () => {
  const nodes = [
    ...['a', 'b', 's'].map((name) => node('svc:' + name, 'service', name)),
    ...[0, 1, 2, 3, 4, 5, 6].flatMap((i) => [node('svc:m' + i, 'service', 'm' + i), node('svc:n' + i, 'service', 'n' + i)]),
    ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => node('db:' + i, 'db', 'd' + i)),
  ];
  const edges = [
    ...[0, 1, 2, 3, 4, 5, 6].flatMap((i) => [{ from: 'svc:a', to: 'svc:m' + i }, { from: 'svc:m' + i, to: 'svc:n' + i }]),
    ...[0, 1, 2, 3].map((i) => ({ from: 'svc:n' + i, to: 'db:' + i })),
    ...[4, 5, 6, 7].map((i) => ({ from: 'svc:s', to: 'db:' + i })),
  ];
  const { positions, curves } = routed({ nodes, edges });
  assert.equal(positions.get('svc:m1').y - positions.get('svc:m0').y, 96);
  const lanes = edges.flatMap((e, i) => (e.from === 'svc:s' && curves[i].cubics ? [laneOf(curves[i], 2)] : [])).sort((a, b) => a - b);
  const gap = positions.get('svc:s').y + 64;
  assert.deepEqual(lanes.filter((y) => y > gap && y < gap + 32), [gap + 8, gap + 16, gap + 24]);
});

test('the lanes turn on the nodes and the edges alone, and on nothing the API changes', () => {
  const map = realMap();
  const seen = labelsOf(map);
  const reordered = { nodes: [...map.nodes].reverse(), edges: [...map.edges].reverse() };
  const again = labelsOf(reordered);
  map.edges.forEach((e, i) => {
    assert.deepEqual(again.curves[map.edges.length - 1 - i], seen.curves[i], keyOf(e));
    assert.deepEqual(again.points.get(keyOf(e)), seen.points.get(keyOf(e)), keyOf(e));
  });
});

for (const [name, map] of [['the real map', realMap()], ['the issue map', issueMap()]]) {
  test(`no two labels of ${name} overlap, and none sits on a node`, () => {
    const { labels, boxes } = labelsOf(map);
    labels.forEach((a, i) => {
      for (const b of labels.slice(i + 1)) assert.equal(overlap(a, b), false, a.key + ' and ' + b.key);
      for (const o of boxes) {
        const box = { left: o.x, right: o.x + 200, top: o.y, bottom: o.y + 64 };
        assert.equal(overlap(a, box), false, a.key + ' on ' + o.id);
      }
    });
  });
}

test('a label stays on its own edge, or just above it when the edge is too short to show beside it', () => {
  const map = realMap();
  const { labels, curves } = labelsOf(map);
  labels.forEach((label, i) => {
    const distance = Math.min(...pointsOf(curves[i], 3000).map((p) => Math.hypot(p.x - label.x, p.y - label.y)));
    const short = Math.hypot(curves[i].p3.x - curves[i].p0.x, curves[i].p3.y - curves[i].p0.y) < 2 * label.width;
    assert.ok(short ? distance < 11 : distance < 1, label.key + ' is ' + distance + ' px from its edge');
  });
});

test('a label moves off another edge when it can, as it would read as theirs there', () => {
  const level = { p0: { x: 0, y: 100 }, c1: { x: 150, y: 100 }, c2: { x: 250, y: 100 }, p3: { x: 400, y: 100 } };
  const across = { p0: { x: 130, y: 0 }, c1: { x: 160, y: 0 }, c2: { x: 160, y: 200 }, p3: { x: 190, y: 200 } };   // a channel's steep S
  const placed = placeLabels([{ key: 'level', curve: level, width: 40 }, { key: 'across', curve: across, width: 40 }], []);
  const { x } = placed.get('level');
  assert.ok(Math.abs(x - 160) > 20, 'it left the crossing at 40%: ' + x);
  assert.equal(placeLabels([{ key: 'level', curve: level, width: 40 }], []).get('level').x, cubicAt(level.p0, level.c1, level.c2, level.p3, 0.4).x, 'alone it stays there');
});

/** A level cubic, from x to x + width at height y. */
const levelCurve = (x, width, y) => ({ p0: { x, y }, c1: { x: x + width / 2, y }, c2: { x: x + width / 2, y }, p3: { x: x + width, y } });

test('two edges that want one place for their labels each get their own', () => {
  const above = levelCurve(0, 400, 100), below = levelCurve(0, 400, 110);
  const placed = placeLabels([{ key: 'above', curve: above, width: 40 }, { key: 'below', curve: below, width: 40 }], []);
  assert.ok(Math.abs(placed.get('above').x - placed.get('below').x) >= 40, 'they share no stretch of x');
});

test('an edge too short to show beside its label has it just above the curve', () => {
  const short = levelCurve(200, 60, 100);
  assert.equal(placeLabels([{ key: 'short', curve: short, width: 40 }], []).get('short').y, 90, '10 px above');
  assert.equal(placeLabels([{ key: 'long', curve: levelCurve(0, 400, 100), width: 40 }], []).get('long').y, 100, 'a long one has it on the line');
});

test('the shortest edge places its label first, having the fewest places, whatever the order listed', () => {
  const long = { key: 'long', curve: levelCurve(0, 560, 88), width: 40 };
  const short = { key: 'short', curve: levelCurve(190, 60, 100), width: 40 };
  for (const listed of [[long, short], [short, long]]) {
    const placed = placeLabels(listed, []);
    const a = placed.get('long'), b = placed.get('short');
    assert.ok(Math.abs(a.x - b.x) >= 40 || Math.abs(a.y - b.y) >= 14, 'the long edge gave way: ' + a.x + ' and ' + b.x);
    assert.ok(a.x > 240, 'the long edge has the room to move: ' + a.x);
  }
});

test('a label never takes a node or another label to keep off an edge', () => {
  const level = { p0: { x: 0, y: 100 }, c1: { x: 150, y: 100 }, c2: { x: 250, y: 100 }, p3: { x: 400, y: 100 } };
  const point = placeLabels([{ key: 'level', curve: level, width: 40 }], [{ x: 0, y: 68 }]).get('level');
  assert.ok(point.x - 20 >= 200, 'clear of the node over the first half: ' + point.x);
});

/** Rows of nodes in a column that an edge has to pass. */
const stack = (column, rows) => Array.from({ length: rows }, (_, i) => ({ x: 22 + column * 260, y: 20 + i * 96, column }));

test('an edge no bow clears runs through the gaps between the rows', () => {
  const a = { x: 22, y: 20, column: 0 }, b = { x: 802, y: 212, column: 3 };
  const edge = { from: 'a', to: 'b' };
  const boxes = [...stack(1, 8), ...stack(2, 8)];
  const curve = edgeCurve(a, b, boxes);
  assert.ok(curve.cubics.length > 1, 'a chain of cubics');
  assert.deepEqual(nodesUnder(edge, curve, boxes), []);
  assert.equal(crosses(curve, boxes), false);
  assert.deepEqual(curve.cubics[0].p0, { x: 222, y: 52 }, 'it leaves the middle of the caller right edge');
  assert.deepEqual(curve.cubics.at(-1).p3, { x: 802, y: 244 }, 'it reaches the middle of the callee left edge');
  curve.cubics.slice(1).forEach((cubic, i) => assert.deepEqual(cubic.p0, curve.cubics[i].p3, 'a chain has no break'));
  for (const cubic of curve.cubics) {
    assert.equal(cubic.c1.y, cubic.p0.y, 'each link leaves level, so the chain has no kink');
    assert.equal(cubic.c2.y, cubic.p3.y, 'and arrives level');
  }
});

test('a curve through the gaps draws, measures and places its label as a whole', () => {
  const a = { x: 22, y: 212, column: 0 }, b = { x: 542, y: 212, column: 2 };
  const curve = edgeCurve(a, b, stack(1, 8));
  assert.equal(curvePath(curve).match(/C/g).length, curve.cubics.length);
  assert.ok(curvePath(curve).startsWith('M222,244 C'));
  assert.deepEqual(curveAt(curve, 0), curve.p0);
  assert.deepEqual(curveAt(curve, 1), curve.p3);
  const box = curveBounds(curve);
  assert.equal(box.minX, 222);
  assert.equal(box.maxX, 542);
  const label = curveAt(curve, 0.4);
  assert.ok(label.x > 222 && label.x < 542, 'the label rides the chain');
  assert.ok(Math.abs(label.x - (222 + 0.4 * 320)) < 40, 'at about 40% of its length: ' + label.x);
});

test('curveAt reads a single cubic as cubicAt does', () => {
  const curve = edgeCurve({ x: 22, y: 20, column: 0 }, { x: 282, y: 116, column: 1 }, []);
  assert.deepEqual(curveAt(curve, 0.4), cubicAt(curve.p0, curve.c1, curve.c2, curve.p3, 0.4));
});

test('a back edge no bow clears runs through the gaps of the columns in between', () => {
  const caller = { x: 1062, y: 212, column: 4 }, callee = { x: 22, y: 212, column: 0 };
  const boxes = [...stack(1, 8), ...stack(2, 8), ...stack(3, 8)];
  const curve = edgeCurve(caller, callee, boxes);
  assert.deepEqual(nodesUnder({ from: 'a', to: 'b' }, curve, boxes), []);
  assert.equal(curve.p0.x, caller.x, 'it leaves the left edge of the caller');
  assert.equal(curve.p3.x, callee.x + 200, 'and arrives at the right edge of the callee');
  assert.notEqual(curve.p0.y, caller.y + 32, 'off the middle, so it shares no end with the forward edge');
});

test('a service calling itself in a full column stays in the gap beside its node', () => {
  const self = { x: 282, y: 212, column: 1 };
  const neighbours = stack(1, 8).filter((o) => o.y !== self.y);
  const curve = edgeCurve(self, self, neighbours);
  assert.deepEqual(nodesUnder({ from: 'a', to: 'b' }, curve, neighbours), []);
});

/** A map of random services and databases, with cycles and services that call themselves. */
function randomMap(random) {
  const pick = (n) => Math.floor(random() * n);
  const services = 2 + pick(14), databases = pick(8);
  const nodes = [node('user', 'user', 'Clients')];
  for (let i = 0; i < services; i++) nodes.push(node('svc:' + i, 'service', 'service-' + i));
  for (let i = 0; i < databases; i++) nodes.push(node('db:' + i, 'db', 'database-' + i));
  const edges = new Map();
  const add = (from, to) => edges.set(from + '>' + to, { from, to });
  const density = 0.08 + random() * 0.25;
  for (let i = 0; i < services; i++) {
    if (random() < 0.5) add('user', 'svc:' + i);
    if (databases && random() < 0.8) add('svc:' + i, 'db:' + pick(databases));
    for (let j = 0; j < services; j++) if (random() < density) add('svc:' + i, 'svc:' + j);
  }
  return { nodes, edges: [...edges.values()] };
}

test('on any map no edge runs under a node it does not join', () => {
  let state = 479;
  const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  let chains = 0;
  for (let i = 0; i < 120; i++) {
    const map = randomMap(random);
    const { boxes, curves } = routed(map);
    map.edges.forEach((e, k) => {
      if (curves[k].cubics) chains++;
      assert.deepEqual(nodesUnder(e, curves[k], boxes), [], 'map ' + i + ': ' + e.from + ' to ' + e.to);
    });
  }
  assert.ok(chains > 0, 'some of those maps need the gaps');
});

test('on any map no two edges read as one, whatever the pitch it takes, unless they are in one band', () => {
  let state = 489;
  const random = () => { state = (state * 1664525 + 1013904223) % 4294967296; return state / 4294967296; };
  let raised = 0, bands = 0;
  for (let i = 0; i < 30; i++) {
    const map = randomMap(random);
    const { curves, positions, bundles } = routed(map);
    bands += bundles.size;
    assert.deepEqual(sharedStretches(map.edges, curves, bundles), [], 'map ' + i);
    const listed = routed({ nodes: [...map.nodes].reverse(), edges: [...map.edges].reverse() });
    assert.deepEqual([...listed.curves].reverse(), curves, 'map ' + i + ', listed the other way round');
    const heights = [...new Set([...positions.values()].map((p) => p.y))].sort((a, b) => a - b);
    if (heights.some((y, i) => i && y - heights[i - 1] > 96)) raised++;
  }
  assert.ok(raised > 0, 'some of those maps need taller gaps');
  assert.equal(bands, 0, 'none of those maps is dense enough for a band, so every edge has a lane of its own');
});

/** A map of `count` services in one column, each called 1,234 times by `svc:a` in the column before. */
function fanMap(count) {
  const callees = Array.from({ length: count }, (_, i) => 'svc:b' + String(i).padStart(2, '0'));
  return {
    nodes: [node('svc:a', 'service', 'a'), ...callees.map((id) => node(id, 'service', id.slice(4)))],
    edges: callees.map((to) => ({ from: 'svc:a', to, calls: 1234, errors: 0 })),
  };
}

test('a node calling more than FAN_BUNDLE_AT nodes in the next column runs to them as one band, a bus in the channel', () => {
  const map = fanMap(FAN_BUNDLE_AT + 1);
  const { curves, bundles, positions } = routed(map);
  assert.equal(bundles.size, 1);
  const band = bundles.get('svc:a\u0000out');
  assert.equal(band.kind, 'out');
  assert.equal(band.members.length, FAN_BUNDLE_AT + 1);
  assert.equal(band.arrow, false, 'the edges reach their callees themselves, so they carry the arrowheads');
  const bottom = positions.get('svc:b12').y + 32;
  assert.deepEqual(band.lines, [[{ x: 482, y: 52 }, { x: 512, y: 52 }], [{ x: 512, y: 52 }, { x: 512, y: bottom }]], 'a stem to the middle of the channel, then the trunk down to the last callee');
  assert.equal(bandPath(band), `M482,52 L512,52 M512,52 L512,${bottom}`);
  map.edges.forEach((e, i) => {
    const curve = curves[i];
    const y = positions.get(e.to).y + 32;
    const own = curve.cubics.filter((c) => !c.shared);
    assert.equal(own.length, 1, e.to + ' keeps one stretch of its own');
    assert.deepEqual([own[0].p0, own[0].p3], [{ x: 512, y }, { x: 542, y }], e.to + ' leaves the trunk level');
    assert.equal(curvePath(curve), `M512,${y} C527,${y} 527,${y} 542,${y}`, e.to + ' draws its own stretch alone');
    assert.equal(endsShared(curve), false);
    if (y !== 52) assert.deepEqual(curve.cubics[1], { p0: { x: 512, y: 52 }, c1: { x: 512, y: 52 }, c2: { x: 512, y }, p3: { x: 512, y }, shared: 'svc:a\u0000out' }, 'a straight run down the trunk');
  });
  assert.equal(curvePath(curves[0]).match(/M/g).length, 1, 'the first callee is level with the caller, so it has no trunk to run');
  assert.deepEqual(sharedStretches(map.edges, curves, bundles), []);
});

test('a node calling FAN_BUNDLE_AT nodes in the next column keeps a plain curve to each', () => {
  const map = fanMap(FAN_BUNDLE_AT);
  const { curves, bundles } = routed(map);
  assert.equal(bundles.size, 0);
  for (const curve of curves) assert.equal(curve.cubics, undefined);
});

test('a node that more than FAN_BUNDLE_AT nodes of the column before call is reached by one band, which carries the arrowhead', () => {
  const callers = Array.from({ length: FAN_BUNDLE_AT + 1 }, (_, i) => 'svc:c' + String(i).padStart(2, '0'));
  const map = {
    nodes: [...callers.map((id) => node(id, 'service', id.slice(4))), node('db:z', 'db', 'z')],
    edges: callers.map((from) => ({ from, to: 'db:z' })),
  };
  const { curves, bundles, positions } = routed(map);
  const band = bundles.get('db:z\u0000in');
  assert.equal(band.kind, 'in');
  assert.equal(band.arrow, true);
  const top = 52, bottom = positions.get('svc:c12').y + 32;
  assert.deepEqual(band.lines, [[{ x: 512, y: top }, { x: 512, y: bottom }], [{ x: 512, y: 52 }, { x: 542, y: 52 }]], 'the trunk, then the stem into the callee, last so the arrowhead is there');
  map.edges.forEach((e, i) => {
    const y = positions.get(e.from).y + 32;
    assert.equal(curvePath(curves[i]), `M482,${y} C497,${y} 497,${y} 512,${y}`, e.from + ' runs level to the trunk');
    assert.equal(endsShared(curves[i]), true, e.from + ' ends in the band');
  });
});

test('an edge in a fan places its label on the stretch it draws itself, just above it', () => {
  const map = fanMap(FAN_BUNDLE_AT + 1);
  const { labels } = labelsOf(map);
  for (const label of labels) {
    const y = 20 + 96 * Number(label.key.slice(-2)) + 32;
    assert.ok(label.x >= 512 && label.x <= 542, label.key + ' sits over its stub: ' + label.x);
    assert.ok(Math.abs(label.y - (y - 10)) < 1e-9, label.key + ' sits just above it, as the stub is shorter than twice the label: ' + label.y);
  }
});

test('a band is as wide as the count asks, within what a gap of the ordinary pitch holds', () => {
  assert.deepEqual([13, 21, 60, 150].map(bandWidth), [7, 9, 12, 14]);
  assert.ok(64 + 2 * 8 + bandWidth(1000) <= 96);
});

/**
 * Thirty sources in the first column, each calling one target thirty columns away, through
 * twenty-nine columns of three-node chains: their lines converge on the target, so more than
 * GAP_BUNDLE_AT of them take the gap under the first row of the last columns, and fewer take
 * the gaps of the columns before.
 */
function convergingMap() {
  const sources = Array.from({ length: 30 }, (_, i) => 'svc:s' + String(i).padStart(2, '0'));
  const chain = (row, column) => 'svc:m' + row + '-' + String(column).padStart(2, '0');
  const nodes = [...sources.map((id) => node(id, 'service', id.slice(4))), node('svc:t', 'service', 't')];
  const edges = sources.map((from) => ({ from, to: 'svc:t' }));
  for (const row of [0, 1, 2]) {
    for (let column = 2; column <= 31; column++) {
      nodes.push(node(chain(row, column), 'service', chain(row, column).slice(4)));
      if (column > 2) edges.push({ from: chain(row, column - 1), to: chain(row, column) });
    }
  }
  edges.push({ from: chain(0, 31), to: 'svc:t' });   // the target is one column past the chains
  return { nodes, edges };
}

/** The gaps the edges in lanes cross, by column and gap: their heights, and the band each shares. */
function gapsOf({ curves, boxes }) {
  const rowsIn = new Map();
  for (const box of boxes) rowsIn.set(box.column, [...(rowsIn.get(box.column) || []), box.y].sort((a, b) => a - b));
  const gaps = new Map();
  for (const curve of curves) {
    for (const cubic of curve.cubics || []) {
      if (cubic.p0.y !== cubic.p3.y || Math.abs(Math.abs(cubic.p3.x - cubic.p0.x) - 216) > 1e-9) continue;
      const column = Math.round((Math.min(cubic.p0.x, cubic.p3.x) + 8 - 22) / 260);
      const rows = rowsIn.get(column);
      const index = rows.findIndex((y) => y > cubic.p0.y);
      if (index <= 0) continue;   // the open above or below the column
      const key = column + ':' + index;
      if (!gaps.has(key)) gaps.set(key, { top: rows[index - 1] + 64, bottom: rows[index], lanes: [] });
      gaps.get(key).lanes.push({ y: cubic.p0.y, shared: cubic.shared });
    }
  }
  return gaps;
}

test('more than GAP_BUNDLE_AT edges through one gap share it as one band at its middle, and fewer keep their lanes', () => {
  const map = convergingMap();
  const before = performance.now();
  const result = routed(map);
  assert.ok(performance.now() - before < 2000, 'the pass ends');
  const { curves, boxes, bundles, positions } = result;
  const gaps = gapsOf({ curves, boxes });
  const banded = [...gaps].filter(([, gap]) => gap.lanes.length > GAP_BUNDLE_AT);
  const laned = [...gaps].filter(([, gap]) => gap.lanes.length > 1 && gap.lanes.length <= GAP_BUNDLE_AT);
  assert.ok(banded.length > 0, 'some gap has more than the threshold');
  assert.ok(laned.length > 0, 'and some gap has lanes');
  for (const [key, gap] of banded) {
    const middle = (gap.top + gap.bottom) / 2;
    assert.deepEqual(new Set(gap.lanes.map((l) => l.y)), new Set([middle]), key + ' is one band at the gap\'s middle');
    assert.deepEqual(new Set(gap.lanes.map((l) => l.shared)), new Set([key]), key + ' is marked as that band');
    assert.equal(bundles.get(key).members.length, gap.lanes.length, key + ' lists every edge in it');
    assert.equal(bundles.get(key).kind, 'gap');
    // The row holds the lanes of its other columns, and is never as tall as the band's count would ask.
    const row = key.split(':')[1];
    const need = Math.max(32, ...laned.filter(([other]) => other.endsWith(':' + row)).map(([, other]) => 8 * (other.lanes.length + 1)));
    assert.ok(gap.bottom - gap.top >= need && gap.bottom - gap.top <= 8 * (GAP_BUNDLE_AT + 1), key + ' takes the gap its row has: ' + (gap.bottom - gap.top) + ' for ' + need);
  }
  for (const [key, gap] of laned) {
    const ys = gap.lanes.map((l) => l.y).sort((a, b) => a - b);
    assert.ok(gap.lanes.every((l) => !l.shared), key + ' is no band');
    assert.ok(ys.every((y, i) => (i ? y - ys[i - 1] : y - gap.top) >= 8 - 1e-9) && gap.bottom - ys.at(-1) >= 8 - 1e-9, key + ' has a lane for each, 8 px apart: ' + ys.join(' '));
  }
  const rows = [...new Set([...positions.values()].map((p) => p.y))].sort((a, b) => a - b);
  const pitches = rows.slice(1).map((y, i) => y - rows[i]);
  assert.ok(Math.max(...pitches) <= 64 + 8 * (GAP_BUNDLE_AT + 1), 'no row is taller than the lanes it may hold: ' + pitches.join(' '));
  assert.ok(pitches.filter((p) => p === 96).length >= 20, 'the rows no crowded gap touches keep the ordinary pitch');
  assert.deepEqual(sharedStretches(map.edges, curves, bundles), []);
  map.edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
});

test('a path leaves out the stretch a band draws and starts again after it', () => {
  const level = (x, y, width) => ({ p0: { x, y }, c1: { x: x + width / 2, y }, c2: { x: x + width / 2, y }, p3: { x: x + width, y } });
  const chain = { p0: { x: 0, y: 10 }, p3: { x: 300, y: 10 }, cubics: [level(0, 10, 100), { ...level(100, 10, 100), shared: 'b' }, level(200, 10, 100)] };
  assert.equal(curvePath(chain), 'M0,10 C50,10 50,10 100,10 M200,10 C250,10 250,10 300,10');
  assert.equal(endsShared(chain), false);
  assert.equal(endsShared({ ...chain, cubics: [chain.cubics[0], chain.cubics[1]] }), true);
  assert.equal(curvePath(level(0, 5, 40)), 'M0,5 C20,5 20,5 40,5', 'a single cubic as before');
});

test('a taller layout lowers the fit no further than the legible scale', () => {
  assert.equal(fitScale(1300, 603, 1182, 758), 1182 / 1300, 'the real map, held by its width at 1440');
  assert.equal(fitScale(1300, 2400, 1182, 758), 0.75, 'and a map too tall for that scrolls instead');
});

test('the map fits its panel, never grows past its natural size and stops at a legible scale', () => {
  assert.equal(fitScale(1000, 500, 800, 900), 0.8, 'held by the width');
  assert.equal(fitScale(1000, 800, 900, 640), 0.8, 'held by the height');
  assert.equal(fitScale(600, 300, 1200, 900), 1, 'a small map keeps its size');
  assert.equal(fitScale(1300, 500, 364, 700), 0.75, 'a narrow panel scrolls instead');
  assert.equal(fitScale(1300, 500, 0, 0), 1, 'a box not laid out yet says nothing');
  assert.equal(fitScale(1300, 500, 600, undefined), 1, 'nor does one that cannot be measured');
});

test('an edge between neighbouring columns is a plain curve', () => {
  const a = { x: 22, y: 20, column: 0 }, b = { x: 282, y: 20, column: 1 };
  const curve = edgeCurve(a, b, []);
  assert.equal(curve.c1.y, curve.p0.y);
  assert.equal(curve.c2.y, curve.p3.y);
  assert.equal(curvePath(curve), 'M222,52 C262,52 242,52 282,52');
});

test('an edge that skips columns bows around the nodes in between', () => {
  const a = { x: 282, y: 20, column: 1 };
  const b = { x: 1062, y: 20, column: 4 };
  const between = [{ x: 542, y: 20, column: 2 }, { x: 802, y: 20, column: 3 }];
  assert.ok(crosses(edgeCurve(a, b, []), between));
  const curve = edgeCurve(a, b, between);
  assert.equal(crosses(curve, between), false);
  assert.ok(curve.c1.y > curve.p0.y, 'bows below a row of blockers level with it');
  const box = curveBounds(curve);
  assert.ok(box.maxY > 20 + 64);
});

/** Is the point inside the 200x64 node at `o`? */
const inside = (p, o) => p.x > o.x && p.x < o.x + 200 && p.y > o.y && p.y < o.y + 64;

test('a cycle opens no empty column and does not depend on the order the API lists the services', () => {
  for (const order of [['svc:b', 'svc:a'], ['svc:a', 'svc:b']]) {
    const nodes = [node('user', 'user'), ...order.map((id) => node(id, 'service')), node('db:x', 'db')];
    const edges = [{ from: 'user', to: 'svc:a' }, { from: 'svc:a', to: 'svc:b' }, { from: 'svc:b', to: 'svc:a' }, { from: 'svc:b', to: 'db:x' }];
    const { positions, columns } = layout(nodes, edges);
    assert.equal(columns, 4, order.join(','));
    assert.deepEqual(['user', 'svc:a', 'svc:b', 'db:x'].map((id) => positions.get(id).column), [0, 1, 2, 3], order.join(','));
  }
});

test('a cycle with no caller from outside still starts in the first service column', () => {
  const nodes = [node('svc:b', 'service'), node('svc:a', 'service'), node('svc:c', 'service')];
  const edges = [{ from: 'svc:a', to: 'svc:b' }, { from: 'svc:b', to: 'svc:c' }, { from: 'svc:c', to: 'svc:a' }];
  const { positions } = layout(nodes, edges);
  assert.deepEqual(['svc:a', 'svc:b', 'svc:c'].map((id) => positions.get(id).column), [1, 2, 3]);
});

test('an edge back to an earlier column leaves the caller on the left and stays out of both nodes', () => {
  const callee = { x: 282, y: 20, column: 1 }, caller = { x: 542, y: 20, column: 2 };
  const curve = edgeCurve(caller, callee, []);
  assert.equal(curve.p0.x, caller.x, 'leaves the left edge of the caller');
  assert.equal(curve.p3.x, callee.x + 200, 'arrives at the right edge of the callee');
  for (let i = 1; i < 60; i++) {
    const p = cubicAt(curve.p0, curve.c1, curve.c2, curve.p3, i / 60);
    assert.ok(!inside(p, caller) && !inside(p, callee), 'sample ' + i + ' is inside a node');
  }
  const forward = edgeCurve(callee, caller, []);
  assert.notEqual(curve.p0.y, forward.p3.y, 'the back edge does not share an end with the forward one');
  assert.ok(Math.abs(curve.c1.y - curve.p0.y) >= 0.6 * 96, 'it bows off the row');
  const label = cubicAt(curve.p0, curve.c1, curve.c2, curve.p3, 0.4);
  assert.ok(!inside(label, caller) && !inside(label, callee), 'the label is clear of both nodes');
});

test('a back edge that skips a column bows around the node in between', () => {
  const callee = { x: 282, y: 20, column: 1 }, caller = { x: 802, y: 20, column: 3 };
  const middle = { x: 542, y: 20, column: 2 };
  const curve = edgeCurve(caller, callee, [middle]);
  assert.equal(crosses(curve, [middle]), false);
  assert.equal(crosses(curve, [caller, callee], 60, 0.1), false);
});

test('a service calling itself loops off its own node', () => {
  const self = { x: 282, y: 20, column: 1 };
  const curve = edgeCurve(self, self, []);
  for (let i = 1; i < 60; i++) {
    assert.ok(!inside(cubicAt(curve.p0, curve.c1, curve.c2, curve.p3, i / 60), self), 'sample ' + i + ' is inside the node');
  }
});

test('cubicAt starts and ends on the end points', () => {
  const p0 = { x: 0, y: 0 }, p3 = { x: 10, y: 5 };
  assert.deepEqual(cubicAt(p0, { x: 3, y: 9 }, { x: 7, y: 9 }, p3, 0), p0);
  assert.deepEqual(cubicAt(p0, { x: 3, y: 9 }, { x: 7, y: 9 }, p3, 1), p3);
});
