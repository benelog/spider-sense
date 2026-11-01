// pages/map.js: the columns of the service map and the curve of an edge (pages.adoc#map).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, edgeCurve, crosses, curveAt, curveBounds, cubicAt, curvePath, fitScale } from '../../main/resources/public/assets/js/pages/map.js';

const node = (id, kind, name = id) => ({ id, kind, name });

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

/** Every edge of a map as the page routes it, with the boxes of all its nodes. */
function routed({ nodes, edges }) {
  const { positions } = layout(nodes, edges);
  const boxes = nodes.map((n) => ({ id: n.id, ...positions.get(n.id) }));
  const curves = edges.map((e) => edgeCurve(positions.get(e.from), positions.get(e.to), boxes.filter((o) => o.id !== e.from && o.id !== e.to)));
  return { positions, boxes, curves };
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
  const map = demoMap();
  ['34623', '39563', '40603', '42845'].forEach((port) => map.nodes.push(node('db:m' + port, 'db', 'h2:management_db_' + port)));
  map.edges.push({ from: 'svc:batch-worker', to: 'db:m34623' }, { from: 'svc:servlet-warehouse', to: 'db:m39563' }, { from: 'svc:silk-bookstore', to: 'db:m40603' });
  const { boxes, curves } = routed(map);
  map.edges.forEach((e, i) => assert.deepEqual(nodesUnder(e, curves[i], boxes), [], e.from + ' to ' + e.to));
  // 18 crossing pairs on this reconstruction before; the issue's own run measured 21.
  assert.ok(crossingPairs(map.edges, curves) <= 5, 'crossing pairs: ' + crossingPairs(map.edges, curves));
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
