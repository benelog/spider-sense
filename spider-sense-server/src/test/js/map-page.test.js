// pages/map.js against a map the test controls: what the nodes, the edges and the drawers say
// (pages.adoc#map).
import './browser-env.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const JS = '../../main/resources/public/assets/js/';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let api, ui, page;

/** What the page registered for the window's resize, which the tests fire. */
let resized = () => {};
globalThis.addEventListener = (type, listener) => { if (type === 'resize') resized = listener; };

/** One request from outside reaches orders, which calls example.com once, and that call fails. */
const MAP = {
  window: { from: 0, to: 60_000 },
  nodes: [
    { id: 'user', kind: 'user', name: 'Clients' },
    {
      id: 'svc:orders', kind: 'service', name: 'orders', requests: 1, errors: 0, errorRate: 0, rps: 0.02,
      p50Ms: 40, p95Ms: 40, p99Ms: 40, maxMs: 40, apdex: 1, histogram: [1, 0, 0, 0, 0], hasJvm: false,
    },
    { id: 'http:example.com:443', kind: 'http', name: 'example.com:443', calls: 1, errors: 1, avgMs: 20, p95Ms: 20 },
  ],
  edges: [
    { from: 'user', to: 'svc:orders', calls: 1, errors: 0, avgMs: 40, p95Ms: 40 },
    { from: 'svc:orders', to: 'http:example.com:443', calls: 1, errors: 1, avgMs: 20, p95Ms: 20 },
  ],
};

let answer = MAP;

globalThis.fetch = async (input) => {
  const url = new URL(input, 'http://localhost:4000');
  return new Response(JSON.stringify(url.pathname === '/api/map' ? answer : {}), { status: 200 });
};

before(async () => {
  api = await import(JS + 'api.js');
  ui = await import(JS + 'ui.js');
  page = await import(JS + 'pages/map.js');
  api.state.status = { counts: { spans: 3, traces: 1 } };
});

async function open(map = MAP) {
  answer = map;
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, { params: {}, initialQuery: {}, query: () => ({}), setTitle() {}, navigate() {} });
  await settle();
  return { root, instance };
}

const nodeOf = (root, id) => root.querySelectorAll('g.map-node').find((g) => g.getAttribute('data-id') === id);
/** A node's second line, whole, as its <title> keeps it. */
const lineOf = (root, id) => nodeOf(root, id).querySelector('text.map-node-line').querySelector('title').textContent;
const edgeTitleOf = (root, from, to) => root.querySelectorAll('g.map-edge')
  .find((g) => g.getAttribute('data-from') === from && g.getAttribute('data-to') === to)
  .querySelector('path').querySelector('title').textContent;

test('a count of one reads in the singular on a node, an edge and a drawer', async () => {
  const { root, instance } = await open();
  assert.equal(lineOf(root, 'http:example.com:443'), '1 call · 20.0 ms');
  assert.equal(lineOf(root, 'user'), '1 request');
  assert.equal(edgeTitleOf(root, 'svc:orders', 'http:example.com:443'), '1 call · 1 error · avg 20.0 ms · p95 20.0 ms');
  nodeOf(root, 'http:example.com:443').dispatch('click');
  const called = ui.drawerBody().querySelectorAll('dd').map((dd) => dd.textContent);
  assert.ok(called.includes('1 call, 1 error'), called.join(' | '));
  instance.destroy();
});

/** A drawer's `dl` as [term, description] pairs. */
const pairsOf = (dl) => {
  const items = dl.children.map((c) => c.textContent);
  return items.filter((_, i) => i % 2 === 0).map((dt, i) => [dt, items[2 * i + 1]]);
};

/** The demo's map, as the issue measured it, with every number the page reads. */
function demoMap() {
  const service = (name) => ({ ...MAP.nodes[1], id: 'svc:' + name, name });
  const database = (name) => ({ id: 'db:' + name, kind: 'db', name: 'h2:~/db/spider-sense/' + name, calls: 3, errors: 0, avgMs: 2, p95Ms: 4 });
  const call = (from, to) => ({ from, to, calls: 3, errors: 0, avgMs: 2, p95Ms: 4 });
  const web = ['servlet-warehouse', 'silk-bookstore', 'spring-orders'];
  const own = { 'batch-worker': 'worker', 'servlet-warehouse': 'warehouse', 'silk-bookstore': 'bookstore', 'spring-orders': 'orders' };
  return {
    window: MAP.window,
    nodes: [MAP.nodes[0], ...['batch-worker', 'load-gen', ...web].map(service), ...Object.values(own).map(database)],
    edges: [
      ...['load-gen', ...web].map((name) => call('user', 'svc:' + name)),
      ...web.map((name) => call('svc:load-gen', 'svc:' + name)),
      call('svc:spring-orders', 'svc:silk-bookstore'),
      ...Object.entries(own).map(([from, to]) => call('svc:' + from, 'db:' + to)),
    ],
  };
}

/** The points of a drawn path, sampled finely: it is `M x,y` and one `C` per cubic. */
function pointsOfPath(d) {
  const numbers = d.match(/-?[\d.]+/g).map(Number);
  const out = [];
  for (let i = 2; i + 5 < numbers.length; i += 6) {
    const [ax, ay, bx, by, cx, cy] = numbers.slice(i, i + 6);
    const [sx, sy] = numbers.slice(i - 2, i);
    for (let k = 0; k <= 500; k++) {
      const t = k / 500, u = 1 - t;
      out.push({
        x: u * u * u * sx + 3 * u * u * t * ax + 3 * u * t * t * bx + t * t * t * cx,
        y: u * u * u * sy + 3 * u * u * t * ay + 3 * u * t * t * by + t * t * t * cy,
      });
    }
  }
  return out;
}

const boxOf = (g) => {
  const [, x, y] = /translate\((-?[\d.]+),(-?[\d.]+)\)/.exec(g.getAttribute('transform')).map(Number);
  return { id: g.getAttribute('data-id'), x, y };
};

test('no edge drawn on the demo map runs under a node it does not join', async () => {
  const { root, instance } = await open(demoMap());
  const boxes = root.querySelectorAll('g.map-node').map(boxOf);
  assert.equal(boxes.length, 10);
  const edges = root.querySelectorAll('g.map-edge');
  assert.equal(edges.length, 12);
  for (const edge of edges) {
    const points = pointsOfPath(edge.querySelector('path').getAttribute('d'));
    const joined = [edge.getAttribute('data-from'), edge.getAttribute('data-to')];
    const under = boxes.filter((o) => !joined.includes(o.id)
      && points.some((p) => p.x > o.x && p.x < o.x + 200 && p.y > o.y && p.y < o.y + 64));
    assert.deepEqual(under.map((o) => o.id), [], joined.join(' to '));
  }
  instance.destroy();
});

test('a database is drawn level with the service that calls it, in the order of its callers', async () => {
  const { root, instance } = await open(demoMap());
  const rowOf = (id) => boxOf(nodeOf(root, id)).y;
  assert.ok(rowOf('db:bookstore') < rowOf('db:orders'), 'silk-bookstore is above spring-orders');
  assert.equal(rowOf('svc:load-gen'), rowOf('user'), 'the service the user calls sits on the row of the user');
  assert.ok(rowOf('db:worker') > rowOf('db:orders'), 'batch-worker comes last, and so does its database');
  instance.destroy();
});

/** The answer of a real /api/map: three edges through gaps, two of them through the same one. */
function realMap() {
  const service = (name) => ({ ...MAP.nodes[1], id: 'svc:' + name, name });
  const database = (name) => ({ id: 'db:h2:' + name, kind: 'db', name: 'h2:~/db/spider-sense/' + name, calls: 5, errors: 0, avgMs: 2, p95Ms: 4 });
  const call = (from, to, calls, errors = 0) => ({ from, to, calls, errors, avgMs: 2, p95Ms: 4 });
  return {
    window: MAP.window,
    nodes: [
      MAP.nodes[0],
      ...['batch-worker', 'load-gen', 'servlet-warehouse', 'silk-bookstore', 'spring-orders'].map(service),
      ...['bookstore', 'orders', 'warehouse', 'worker'].map(database),
      { id: 'http:localhost:8083', kind: 'http', name: 'localhost:8083', calls: 1, errors: 1, avgMs: 2, p95Ms: 4 },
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

test('the real map draws the two edges of a gap on two lanes, and the bar is gone', async () => {
  const { root, instance } = await open(realMap());
  const heightAt = (from, to, x) => {
    const edge = root.querySelectorAll('g.map-edge').find((g) => g.getAttribute('data-from') === from && g.getAttribute('data-to') === to);
    return pointsOfPath(edge.querySelector('path').getAttribute('d')).find((p) => Math.abs(p.x - x) < 1).y;
  };
  const middleOfColumn = boxOf(nodeOf(root, 'svc:servlet-warehouse')).x + 100;
  const worker = heightAt('svc:batch-worker', 'db:h2:worker', middleOfColumn);
  const silk = heightAt('svc:load-gen', 'svc:silk-bookstore', middleOfColumn);
  assert.ok(Math.abs(worker - silk) >= 8, 'the lanes are ' + Math.abs(worker - silk) + ' px apart');
  instance.destroy();
});

test('no two labels drawn on the real map overlap, whatever the numbers they carry', async () => {
  const map = realMap();
  const { root, instance } = await open(map);
  const texts = root.querySelectorAll('text.map-edge-label');
  assert.equal(texts.length, map.edges.length);
  const boxes = map.edges.map((e, i) => {
    const x = Number(texts[i].getAttribute('x')), y = Number(texts[i].getAttribute('y')) - 3.5, half = page.labelWidth(e) / 2;
    return { left: x - half, right: x + half, top: y - 7, bottom: y + 7 };
  });
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b, k) => {
    const hit = a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    assert.equal(hit, false, texts[i].textContent + ' and ' + texts[i + 1 + k].textContent);
  }));
  instance.destroy();
});

/** Lays the panel out at a size and fires the window's resize. */
function panelSize(root, width, height) {
  const box = root.querySelector('.map-scroll');
  Object.defineProperty(box, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(box, 'clientHeight', { value: height, configurable: true });
  resized();
}

const svgOf = (root) => root.querySelector('svg.map-svg');
const sizeOf = (svg) => [Number(svg.getAttribute('width')), Number(svg.getAttribute('height'))];
const naturalSize = (svg) => svg.getAttribute('viewBox').split(' ').slice(2).map(Number);
const toggleOf = (root) => root.querySelector('.panel-actions .btn');

test('the map fits its panel by default, keeping the shape of its viewBox', async () => {
  const { root, instance } = await open(demoMap());
  panelSize(root, 1022, 658);
  const svg = svgOf(root);
  const [width, height] = naturalSize(svg);
  assert.equal(width, 1300, 'the drawing is wider than the panel');
  assert.deepEqual(sizeOf(svg), [1022, Math.round((height * 1022) / 1300)]);
  assert.equal(svg.style.minWidth, '1022px', 'the minimum width does not hold the fit back');
  assert.equal(toggleOf(root).getAttribute('aria-pressed'), 'false');
  instance.destroy();
});

test('the toggle draws the map at its natural size and back', async () => {
  const { root, instance } = await open(demoMap());
  panelSize(root, 1022, 658);
  const svg = svgOf(root);
  const toggle = toggleOf(root);
  assert.equal(toggle.textContent, 'Natural size');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'true');
  assert.deepEqual(sizeOf(svg), naturalSize(svg));
  assert.equal(svg.style.minWidth, '1300px', 'columns × 260');
  panelSize(root, 800, 600);
  assert.deepEqual(sizeOf(svg), naturalSize(svg), 'a resize keeps the choice');
  toggle.click();
  assert.equal(toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(sizeOf(svg)[0], 975, 'fitted again, and held at the legible scale');
  instance.destroy();
});

test('a resize fits the map again, and a narrow panel scrolls at a legible scale', async () => {
  const { root, instance } = await open(demoMap());
  const svg = svgOf(root);
  panelSize(root, 1182, 758);
  assert.equal(sizeOf(svg)[0], 1182);
  panelSize(root, 364, 702);
  assert.equal(sizeOf(svg)[0], 975, 'three quarters of 1300, wider than the panel');
  assert.equal(svg.style.minWidth, '975px', 'so the panel scrolls rather than squeezing the drawing');
  instance.destroy();
});

test('a map that fits at its natural size is not scaled up and offers no toggle', async () => {
  const { root, instance } = await open();
  panelSize(root, 1600, 900);
  const svg = svgOf(root);
  assert.deepEqual(sizeOf(svg), naturalSize(svg));
  assert.equal(toggleOf(root).hidden, true);
  panelSize(root, 500, 300);
  assert.equal(toggleOf(root).hidden, false, 'a narrower panel gives it something to do');
  instance.destroy();
});

test('Live keeps the layout and the size, and renumbers what it drew', async () => {
  const map = demoMap();
  const { root, instance } = await open(map);
  panelSize(root, 1022, 658);
  const svg = svgOf(root);
  const before = root.querySelectorAll('g.map-node').map((g) => g.getAttribute('transform'));
  const size = sizeOf(svg);
  const drawnEdges = () => root.querySelectorAll('g.map-edge').map((g) => g.querySelector('path').getAttribute('d'));
  const labelPlaces = () => root.querySelectorAll('text.map-edge-label').map((t) => t.getAttribute('x') + ',' + t.getAttribute('y'));
  const [paths, places] = [drawnEdges(), labelPlaces()];
  // Counts that keep their digits, so no label is wider than it was placed for.
  answer = {
    ...map,
    nodes: [...map.nodes].reverse(),
    edges: map.edges.map((e) => ({ ...e, calls: e.calls + 4 })).reverse(),
  };
  await instance.refresh();
  await settle();
  assert.equal(svgOf(root), svg, 'the same drawing, not a new one');
  assert.deepEqual(root.querySelectorAll('g.map-node').map((g) => g.getAttribute('transform')), before);
  assert.deepEqual(sizeOf(svg), size);
  assert.deepEqual(drawnEdges(), paths, 'every lane stays where it was');
  assert.deepEqual(labelPlaces(), places, 'and so does every label');
  assert.match(edgeTitleOf(root, 'user', 'svc:load-gen'), /^7 calls/);
  instance.destroy();
});

/**
 * Clients call thirteen services, more than a fan holds apart, and every one of them calls the
 * one database, which is a fan the other way; the first also calls a host of its own.
 */
function fanMap() {
  const service = (name) => ({ ...MAP.nodes[1], id: 'svc:' + name, name });
  const names = Array.from({ length: 13 }, (_, i) => 's' + String(i).padStart(2, '0'));
  const call = (from, to, calls = 3, errors = 0) => ({ from, to, calls, errors, avgMs: 2, p95Ms: 4 });
  return {
    window: MAP.window,
    nodes: [MAP.nodes[0], ...names.map(service),
      { id: 'http:x', kind: 'http', name: 'x:443', calls: 3, errors: 0, avgMs: 2, p95Ms: 4 },
      { id: 'db:z', kind: 'db', name: 'h2:~/db/z', calls: 39, errors: 0, avgMs: 2, p95Ms: 4 }],
    edges: [...names.map((name, i) => call('user', 'svc:' + name, 100 + i, i === 1 ? 2 : 0)), call('svc:s00', 'http:x'), ...names.map((name) => call('svc:' + name, 'db:z'))],
  };
}

const bandsOf = (root) => root.querySelectorAll('g.map-band');
const bandOf = (root, id) => bandsOf(root).find((g) => g.getAttribute('data-band') === id);
const edgeOf = (root, from, to) => root.querySelectorAll('g.map-edge').find((g) => g.getAttribute('data-from') === from && g.getAttribute('data-to') === to);

test('a fan is drawn as one band that can be reached with the keyboard and tells what it bundles', async () => {
  const { root, instance } = await open(fanMap());
  assert.equal(bandsOf(root).length, 2);
  const out = bandOf(root, 'user\u0000out');
  assert.equal(out.getAttribute('tabindex'), '0');
  assert.equal(out.getAttribute('role'), 'img');
  const lines = out.getAttribute('aria-label').split('\n');
  assert.equal(lines[0], '13 calls from Clients to the next column, as one band');
  assert.equal(lines[1], 'Clients → s00: 100 calls');
  assert.equal(lines[2], 'Clients → s01: 101 calls, 2 errors');
  assert.equal(lines.at(-1), '… and 1 more');
  assert.equal(lines.length, 14, 'twelve edges, then the rest counted');
  assert.equal(out.querySelector('path').querySelector('title').textContent, out.getAttribute('aria-label'), 'the tooltip says the same');
  const bottom = boxOf(nodeOf(root, 'svc:s12')).y + 32;
  assert.equal(out.querySelector('path').getAttribute('d'), `M222,52 L252,52 M252,52 L252,${bottom}`, 'a stem to the channel, then the trunk');
  assert.equal(out.querySelector('path').getAttribute('marker-end'), null, 'the edges carry their own arrowheads');
  const path = edgeOf(root, 'user', 'svc:s05').querySelector('path');
  const y = boxOf(nodeOf(root, 'svc:s05')).y + 32;
  assert.equal(path.getAttribute('d'), `M252,${y} C267,${y} 267,${y} 282,${y}`, 'an edge draws its own stub from the trunk');
  assert.equal(path.getAttribute('marker-end'), 'url(#map-arrow)');
  const into = bandOf(root, 'db:z\u0000in');
  assert.equal(into.getAttribute('aria-label').split('\n')[0], '13 calls into h2:~/db/z from the column before, as one band');
  assert.equal(into.querySelector('path').getAttribute('marker-end'), 'url(#map-arrow)', 'the band ends on the database, so it carries the arrowhead');
  assert.equal(edgeOf(root, 'svc:s05', 'db:z').querySelector('path').getAttribute('marker-end'), null);
  instance.destroy();
});

test('hovering or focusing a band highlights its edges and their nodes and dims the rest', async () => {
  const { root, instance } = await open(fanMap());
  const out = bandOf(root, 'user\u0000out');
  const dimmed = () => ({
    nodes: root.querySelectorAll('g.map-node.dim').map((g) => g.getAttribute('data-id')),
    edges: root.querySelectorAll('g.map-edge.dim').length,
    bands: bandsOf(root).filter((g) => g.classList.contains('dim')).map((g) => g.getAttribute('data-band')).sort(),
  });
  assert.deepEqual(dimmed(), { nodes: [], edges: 0, bands: [] });
  out.dispatch('mouseenter');
  assert.deepEqual(dimmed(), { nodes: ['http:x', 'db:z'], edges: 14, bands: ['db:z\u0000in'] }, 'all but the fan and its nodes');
  out.dispatch('mouseleave');
  assert.deepEqual(dimmed(), { nodes: [], edges: 0, bands: [] });
  out.dispatch('focus');
  assert.deepEqual(dimmed().nodes, ['http:x', 'db:z'], 'the keyboard reaches the same highlight');
  out.dispatch('blur');
  assert.deepEqual(dimmed(), { nodes: [], edges: 0, bands: [] });
  nodeOf(root, 'http:x').dispatch('mouseenter');
  assert.deepEqual(dimmed().bands, ['db:z\u0000in', 'user\u0000out'], 'a band dims when every edge in it does');
  nodeOf(root, 'http:x').dispatch('mouseleave');
  edgeOf(root, 'user', 'svc:s05').dispatch('mouseenter');
  assert.deepEqual(dimmed().bands, ['db:z\u0000in'], 'an edge keeps the band it runs in');
  instance.destroy();
});

test('Live keeps a band where it is and renumbers what it says', async () => {
  const map = fanMap();
  const { root, instance } = await open(map);
  const out = bandOf(root, 'user\u0000out');
  const d = out.querySelector('path').getAttribute('d');
  answer = { ...map, edges: map.edges.map((e) => ({ ...e, calls: e.calls + 7 })) };
  await instance.refresh();
  await settle();
  assert.equal(bandOf(root, 'user\u0000out'), out, 'the same band');
  assert.equal(out.querySelector('path').getAttribute('d'), d);
  assert.equal(out.getAttribute('aria-label').split('\n')[1], 'Clients → s00: 107 calls');
  instance.destroy();
});

/** The boxes of the labels on the page, each as wide as its edge's text, and of the nodes. */
function labelBoxes(root, map) {
  const texts = root.querySelectorAll('text.map-edge-label');
  const nodes = root.querySelectorAll('g.map-node').map(boxOf).map((o) => ({ id: o.id, left: o.x, right: o.x + 200, top: o.y, bottom: o.y + 64 }));
  const labels = map.edges.map((e, i) => {
    const x = Number(texts[i].getAttribute('x')), y = Number(texts[i].getAttribute('y')) - 3.5, half = page.labelWidth(e) / 2;
    return { id: e.from + ' to ' + e.to, left: x - half, right: x + half, top: y - 7, bottom: y + 7 };
  });
  return { labels, nodes };
}

const touches = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

test('a label that outgrows the width it was placed for is placed again, clear of its neighbours, and no node moves', async () => {
  const map = realMap();
  const { root, instance } = await open(map);
  const svg = svgOf(root);
  const nodesBefore = root.querySelectorAll('g.map-node').map((g) => g.getAttribute('transform'));
  const labelPlaces = () => root.querySelectorAll('text.map-edge-label').map((t) => t.getAttribute('x') + ',' + t.getAttribute('y'));
  const before = labelPlaces();
  const grow = (e) => (e.from === 'svc:spring-orders' && e.to === 'svc:silk-bookstore' ? { ...e, calls: 34800, errors: 1234 } : e);
  answer = { ...map, edges: map.edges.map(grow) };
  await instance.refresh();
  await settle();
  const grown = { ...map, edges: map.edges.map(grow) };
  assert.equal(svgOf(root), svg, 'the same drawing');
  assert.deepEqual(root.querySelectorAll('g.map-node').map((g) => g.getAttribute('transform')), nodesBefore, 'no node moves');
  const { labels, nodes } = labelBoxes(root, grown);
  labels.forEach((a, i) => {
    for (const b of labels.slice(i + 1)) assert.equal(touches(a, b), false, a.id + ' touches ' + b.id);
    for (const o of nodes) assert.equal(touches(a, o), false, a.id + ' touches ' + o.id);
  });
  const moved = labelPlaces().filter((place, i) => place !== before[i]).length;
  assert.ok(moved > 0, 'the wider label, or a neighbour, took another place');
  const halo = root.querySelectorAll('g.map-edge-label-g')[map.edges.findIndex((e) => e.from === 'svc:spring-orders' && e.to === 'svc:silk-bookstore')].querySelector('rect');
  const text = root.querySelectorAll('text.map-edge-label')[map.edges.findIndex((e) => e.from === 'svc:spring-orders' && e.to === 'svc:silk-bookstore')];
  assert.equal(Number(halo.getAttribute('y')), Number(text.getAttribute('y')) - 3.5 - 7, 'the halo moved with its text');
  // The same numbers again, and a count that gains no digit: nothing moves.
  const placed = labelPlaces();
  await instance.refresh();
  await settle();
  assert.deepEqual(labelPlaces(), placed, 'a refresh that changes nothing moves no label');
  answer = { ...grown, edges: grown.edges.map((e) => ({ ...e, calls: e.calls + 1 })) };
  await instance.refresh();
  await settle();
  assert.deepEqual(labelPlaces(), placed, 'a count that keeps its width moves no label');
  assert.match(edgeTitleOf(root, 'svc:spring-orders', 'svc:silk-bookstore'), /^34,801 calls/);
  instance.destroy();
});

test('with nothing drawn the toggle is gone and a resize leaves the page alone', async () => {
  const { root, instance } = await open({ window: MAP.window, nodes: MAP.nodes, edges: [] });
  assert.equal(svgOf(root), null);
  assert.equal(toggleOf(root).hidden, true);
  panelSize(root, 800, 600);
  answer = demoMap();
  await instance.refresh();
  await settle();
  assert.equal(toggleOf(root).hidden, false);
  assert.ok(svgOf(root));
  answer = { window: MAP.window, nodes: [], edges: [] };
  await instance.refresh();
  await settle();
  assert.equal(toggleOf(root).hidden, true, 'and it leaves with the drawing');
  panelSize(root, 400, 300);
  instance.destroy();
});

test('the Clients node\'s drawer gives the requests its node line counts and the services they reach', async () => {
  const books = { ...MAP.nodes[1], id: 'svc:books', name: 'books', requests: 159 };
  const map = {
    ...MAP,
    nodes: [...MAP.nodes, books],
    edges: [...MAP.edges, { from: 'user', to: 'svc:books', calls: 159, errors: 2, avgMs: 12, p95Ms: 30 }],
  };
  const { root, instance } = await open(map);
  assert.equal(lineOf(root, 'user'), '160 requests');
  nodeOf(root, 'user').dispatch('click');
  const body = ui.drawerBody();
  const [totals, reached] = body.querySelectorAll('dl');
  assert.deepEqual(pairsOf(totals), [['requests', '160'], ['errors', '2']]);
  assert.equal(body.querySelector('.sub-head').textContent, 'Calls');
  assert.deepEqual(pairsOf(reached), [['orders', '1 request · p95 40.0 ms'], ['books', '159 requests, 2 errors · p95 30.0 ms']]);
  instance.destroy();
});
