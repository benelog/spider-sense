// ui.table(): rows by key, setRows, keyboard activation and detail rows (ui.adoc#accessibility).
import './fake-dom.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { h, table, renderList, sortFromQuery, nextSort, categoryIcon } from '../../main/resources/public/assets/js/ui.js';

const columns = [
  { key: 'name', label: 'Name', render: (r) => r.name },
  { key: 'n', label: 'N', align: 'right', render: (r, i) => String(i + 1) },
];
const rowsOf = (node) => node.all('tbody')[0].children;

test('setRows renders the rows and reuses a row by its key', () => {
  const node = table(columns, { rowKey: (r) => r.id, rows: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }] });
  const [first] = rowsOf(node);
  assert.equal(first.textContent, 'A1');
  node.setRows([{ id: 'c', name: 'C' }, { id: 'a', name: 'A2' }]);
  const rows = rowsOf(node);
  assert.deepEqual(rows.map((r) => r.textContent), ['C1', 'A22']);
  assert.equal(rows[1], first, 'the row keyed a is the same node');
  assert.equal(rows[0].all('td')[1].className, 'right');
});

test('two items of one key keep a node each, in their order, and none stays after they go', () => {
  const box = h('div');
  const list = (...items) => {
    renderList(box, items, { key: (t) => t.k, create: (t) => h('div', t.title) });
    return box.children.map((c) => c.textContent);
  };
  assert.deepEqual(list({ k: 'x', title: 'first' }, { k: 'x', title: 'second' }, { k: 'y', title: 'third' }), ['first', 'second', 'third']);
  assert.deepEqual(list({ k: 'z', title: 'new' }, { k: 'x', title: 'first' }, { k: 'x', title: 'second' }), ['new', 'first', 'second']);
  assert.deepEqual(list({ k: 'z', title: 'new' }), ['new']);
});

test('a refresh keeps the cells that did not change, with the focus in them, and moves the focus into a cell it replaces (ui.adoc#live-refresh)', () => {
  const linked = [
    { key: 'name', label: 'Name', render: (r) => h('a', { href: '#/things/' + r.id }, r.name) },
    { key: 'n', label: 'N', render: (r) => String(r.n) },
  ];
  const node = table(linked, { rowKey: (r) => r.id, rows: [{ id: 'a', name: 'A', n: 1 }] });
  const [nameCell, nCell] = rowsOf(node)[0].all('td');
  const link = nameCell.all('a')[0];
  link.focus();
  node.setRows([{ id: 'a', name: 'A', n: 1 }]);
  assert.equal(rowsOf(node)[0].all('td')[0], nameCell, 'a Live tick with the same data keeps the cell');
  assert.equal(nameCell.all('a')[0], link);
  node.setRows([{ id: 'a', name: 'A', n: 2 }]);
  const [keptCell, newCell] = rowsOf(node)[0].all('td');
  assert.equal(keptCell, nameCell, 'a change in another cell leaves this one');
  assert.notEqual(newCell, nCell);
  assert.equal(newCell.textContent, '2');
  assert.equal(document.activeElement, link);
  node.setRows([{ id: 'a', name: 'B', n: 2 }]);
  const moved = rowsOf(node)[0].all('td')[0].all('a')[0];
  assert.equal(moved.textContent, 'B');
  assert.equal(document.activeElement, moved, 'the focus goes to the same link in the new cell');
});

test('an empty table says so, in the words it was given', () => {
  let window = 'in the last 15 min';
  const node = table(columns, { empty: () => 'Nothing ' + window + '.' });
  assert.equal(rowsOf(node)[0].textContent, 'Nothing in the last 15 min.');
  window = 'in all the data';
  node.setRows([]);
  assert.equal(rowsOf(node)[0].textContent, 'Nothing in all the data.');
  node.setRows([{ name: 'x' }]);
  assert.equal(rowsOf(node).length, 1);
  assert.equal(rowsOf(node)[0].className, '');
});

test('a clickable row answers Enter and Space on itself, not on a control inside it', () => {
  const opened = [];
  const node = table(columns, { rows: [{ name: 'A' }], onRowClick: (r) => opened.push(r.name) });
  const [row] = rowsOf(node);
  assert.equal(row.getAttribute('tabindex'), '0');
  assert.ok(row.classList.contains('clickable'));
  row.dispatch('keydown', { key: 'Enter' });
  row.dispatch('keydown', { key: ' ' });
  row.dispatch('keydown', { key: 'x' });
  assert.deepEqual(opened, ['A', 'A']);
  const link = document.createElement('a');
  row.all('td')[0].appendChild(link);
  link.dispatch('keydown', { key: 'Enter' });
  link.click();
  assert.deepEqual(opened, ['A', 'A']);
});

test('a detail row opens and closes under its row, by click and by keyboard', () => {
  const expanded = new Set();
  const node = table(columns, {
    rowKey: (r) => r.id, expanded, detailClass: 'log-detail',
    detail: (r) => 'detail of ' + r.name,
    rows: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
  });
  let rows = rowsOf(node);
  rows[0].dispatch('keydown', { key: 'Enter' });
  rows = rowsOf(node);
  assert.deepEqual(rows.map((r) => r.textContent), ['A1', 'detail of A', 'B2']);
  assert.equal(rows[1].className, 'log-detail');
  assert.equal(rows[1].all('td')[0].getAttribute('colspan'), '2');
  assert.deepEqual([...expanded], ['1']);
  rows[0].click();
  assert.deepEqual(rowsOf(node).map((r) => r.textContent), ['A1', 'B2']);
});

const toggleOf = (row) => row.all('td')[0].children[0];

test('a row with a detail says its state on a button in its first cell, not on the row (ui.adoc#accessibility)', () => {
  const node = table(columns, {
    rowKey: (r) => r.id, detail: (r) => 'detail of ' + r.name, detailLabel: (r) => 'Details of ' + r.name,
    rows: [{ id: 'a b', name: 'A' }, { id: 'c', name: 'B' }],
  });
  const [row] = rowsOf(node);
  const button = toggleOf(row);
  assert.equal(row.hasAttribute('aria-expanded'), false, 'ARIA defines it on a row only in a treegrid');
  assert.equal(button.tagName, 'BUTTON');
  assert.equal(button.getAttribute('type'), 'button');
  assert.equal(button.getAttribute('aria-label'), 'Details of A');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.equal(button.hasAttribute('aria-controls'), false, 'a closed row has no detail row to point at');
  button.click();
  const [open, detail] = rowsOf(node);
  assert.equal(toggleOf(open).getAttribute('aria-expanded'), 'true');
  assert.ok(detail.id, 'the detail row has an id');
  assert.doesNotMatch(detail.id, /\s/, 'whatever the key holds: aria-controls is a list of ids');
  assert.equal(toggleOf(open).getAttribute('aria-controls'), detail.id);
  toggleOf(open).click();
  assert.equal(rowsOf(node).length, 2);
  assert.equal(toggleOf(rowsOf(node)[0]).getAttribute('aria-expanded'), 'false');
  assert.equal(toggleOf(rowsOf(node)[0]).hasAttribute('aria-controls'), false, 'and goes with the detail row');
});

test('the detail rows of two tables have ids of their own, and a row keeps its id as it opens again', () => {
  const twoTables = [1, 2].map(() => table(columns, { rowKey: (r) => r.id, detail: () => 'detail', rows: [{ id: 'a', name: 'A' }] }));
  const ids = twoTables.map((node) => { rowsOf(node)[0].click(); return rowsOf(node)[1].id; });
  assert.notEqual(ids[0], ids[1]);
  rowsOf(twoTables[0])[0].click();
  rowsOf(twoTables[0])[0].click();
  assert.equal(rowsOf(twoTables[0])[1].id, ids[0]);
});

test('a press on the button opens the row once, by click or by keyboard, and the row is one stop for the keyboard (ui.adoc#accessibility)', () => {
  const expanded = new Set();
  const node = table(columns, { rowKey: (r) => r.id, expanded, detail: (r) => 'detail of ' + r.name, rows: [{ id: 1, name: 'A' }] });
  const [row] = rowsOf(node);
  assert.equal(row.getAttribute('tabindex'), '-1', 'out of the tab order, and it still takes the focus from a click');
  assert.ok(row.classList.contains('clickable'));
  toggleOf(row).dispatch('keydown', { key: 'Enter' });
  assert.deepEqual([...expanded], [], 'the key is the button\'s, whose click follows');
  toggleOf(row).click();
  assert.deepEqual([...expanded], ['1'], 'its click reaches the row too, and the row does not act on it');
  row.click();
  assert.deepEqual([...expanded], [], 'the row keeps its click');
  row.dispatch('keydown', { key: ' ' });
  assert.deepEqual([...expanded], ['1'], 'and its keys');
});

test('a row that navigates has no button and stays in the tab order', () => {
  const node = table(columns, { rows: [{ name: 'A' }], onRowClick: () => {} });
  assert.equal(rowsOf(node)[0].all('button').length, 0);
  assert.equal(rowsOf(node)[0].getAttribute('tabindex'), '0');
});

test('a refresh keeps an open row open and the focus on its button, in a changed cell and at a new place (ui.adoc#live-refresh)', () => {
  const ranked = [
    { key: 'rank', label: '#', render: (r) => String(r.rank) },
    { key: 'name', label: 'Name', render: (r) => r.name },
  ];
  const node = table(ranked, {
    rowKey: (r) => r.id, detail: (r) => 'detail of ' + r.name,
    rows: [{ id: 'a', name: 'A', rank: 1 }, { id: 'b', name: 'B', rank: 2 }],
  });
  const tbody = node.all('tbody')[0];
  // A browser takes the focus off an element it moves.
  const insertBefore = tbody.insertBefore;
  tbody.insertBefore = function (child, ref) {
    if (child.all('button').includes(document.activeElement)) document.activeElement = document.body;
    return insertBefore.call(this, child, ref);
  };
  const open = (rows) => rows.find((r) => r.dataset.key === 'b');
  toggleOf(open(rowsOf(node))).click();
  toggleOf(open(rowsOf(node))).focus();
  node.setRows([{ id: 'a', name: 'A', rank: 1 }, { id: 'b', name: 'B', rank: 5 }]);
  assert.equal(document.activeElement, toggleOf(open(rowsOf(node))), 'the same place in the new cell');
  assert.equal(document.activeElement.getAttribute('aria-expanded'), 'true');
  node.setRows([{ id: 'b', name: 'B', rank: 1 }, { id: 'a', name: 'A', rank: 2 }]);
  assert.deepEqual(rowsOf(node).map((r) => r.textContent), ['1B', 'detail of B', '2A']);
  assert.equal(document.activeElement, toggleOf(open(rowsOf(node))), 'and a row that moved keeps it');
  assert.equal(document.activeElement.getAttribute('aria-controls'), rowsOf(node)[1].id);
});

test('an open detail row survives new rows and is rebuilt only when its key changes', () => {
  let built = 0;
  const node = table(columns, {
    rowKey: (r) => r.id, detailKey: (r) => r.version,
    detail: (r) => { built++; return 'v' + r.version; },
    rows: [{ id: 1, name: 'A', version: 1 }],
  });
  rowsOf(node)[0].click();
  const detail = rowsOf(node)[1];
  node.setRows([{ id: 1, name: 'A', version: 1 }]);
  assert.equal(rowsOf(node)[1], detail);
  assert.equal(built, 1);
  node.setRows([{ id: 1, name: 'A', version: 2 }]);
  assert.equal(rowsOf(node)[1].textContent, 'v2');
  assert.equal(built, 2);
});

test('an open detail row whose key changed keeps the parts that did not, a part with data-sig by its signature', () => {
  const node = table(columns, {
    rowKey: (r) => r.id, detailKey: (r) => r.why + '|' + r.code,
    detail: (r) => h('div.ev', h('p', r.why), h('div.code', { dataset: { sig: r.code } }, r.code), h('a', { href: '#/x' }, 'link')),
    rows: [{ id: 1, name: 'A', why: 'one', code: 'f()' }],
  });
  rowsOf(node)[0].click();
  const [why, code, link] = rowsOf(node)[1].all('td')[0].children[0].children;
  code.appendChild(h('span', 'resolved later'));    // as a code frame fills itself in
  link.focus();
  node.setRows([{ id: 1, name: 'A', why: 'two', code: 'f()' }]);
  const parts = rowsOf(node)[1].all('td')[0].children[0].children;
  assert.notEqual(parts[0], why);
  assert.equal(parts[0].textContent, 'two');
  assert.equal(parts[1], code, 'the same signature keeps what the part became');
  assert.equal(parts[2], link);
  assert.equal(document.activeElement, link);
  node.setRows([{ id: 1, name: 'A', why: 'two', code: 'g()' }]);
  assert.equal(rowsOf(node)[1].all('td')[0].children[0].children[1].textContent, 'g()');
});

test('with `roles` every element states its table role, also in a row a refresh or an opened detail adds (ui.adoc#accessibility)', () => {
  const roleOf = (node) => node.getAttribute('role');
  const node = table(columns, {
    roles: true, rowKey: (r) => r.id, detail: (r) => 'detail of ' + r.name, rows: [{ id: 1, name: 'A' }],
  });
  const [t] = node.all('table');
  assert.equal(roleOf(t), 'table');
  assert.deepEqual(t.children.map(roleOf), ['rowgroup', 'rowgroup'], 'the head and the body');
  assert.deepEqual(node.all('thead')[0].children.map(roleOf), ['row']);
  assert.deepEqual(node.all('th').map(roleOf), ['columnheader', 'columnheader']);
  rowsOf(node)[0].click();
  node.setRows([{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
  assert.deepEqual(rowsOf(node).map(roleOf), ['row', 'row', 'row'], 'the row, its open detail and a new one');
  assert.deepEqual(node.all('td').map(roleOf), ['cell', 'cell', 'cell', 'cell', 'cell']);
  node.setRows([]);
  assert.deepEqual(rowsOf(node).map(roleOf), ['row'], 'and the row that says it is empty');
  assert.equal(roleOf(node.all('td')[0]), 'cell');
});

test('a table without `roles` leaves them to the browser', () => {
  const node = table(columns, { rows: [{ name: 'A' }] });
  for (const tag of ['table', 'thead', 'tbody', 'tr', 'th', 'td']) {
    assert.deepEqual(node.all(tag).filter((n) => n.hasAttribute('role')), [], tag);
  }
});

test('a segmented switch presses one button and reports a change of choice only', async () => {
  const { segmented } = await import('../../main/resources/public/assets/js/ui.js');
  const chosen = [];
  const node = segmented({ label: 'Chart mode', options: [['requests', 'Requests'], ['load', 'Load']], value: 'load', onChange: (v) => chosen.push(v) });
  const [requests, load] = node.all('button');
  assert.equal(node.getAttribute('role'), 'group');
  assert.equal(node.getAttribute('aria-label'), 'Chart mode');
  assert.deepEqual([requests.getAttribute('aria-pressed'), load.getAttribute('aria-pressed')], ['false', 'true']);
  load.click();
  requests.click();
  assert.deepEqual(chosen, ['requests']);
  assert.equal(node.value(), 'requests');
  node.set('load');
  assert.deepEqual(chosen, ['requests']);
  assert.equal(load.getAttribute('aria-pressed'), 'true');
});

test('a sort comes from the hash query, and a second click on its header turns it', () => {
  assert.deepEqual(sortFromQuery({}, 'requests'), { key: 'requests', dir: 'desc' });
  assert.deepEqual(sortFromQuery({ sort: 'p95Ms', dir: 'asc' }, 'requests'), { key: 'p95Ms', dir: 'asc' });
  const sort = { key: 'p95Ms', dir: 'desc' };
  assert.deepEqual(nextSort(sort, 'p95Ms'), { key: 'p95Ms', dir: 'asc' });
  assert.deepEqual(nextSort({ key: 'p95Ms', dir: 'asc' }, 'p95Ms'), { key: 'p95Ms', dir: 'desc' });
  assert.deepEqual(nextSort(sort, 'name'), { key: 'name', dir: 'desc' });
});

test('a node kind or a span category has one icon everywhere', () => {
  assert.equal(categoryIcon('db'), 'database');
  assert.equal(categoryIcon('http'), 'trace');
  assert.equal(categoryIcon('messaging'), 'log');
  assert.equal(categoryIcon('unknown'), 'service');
  assert.equal(categoryIcon('unknown', 'chart'), 'chart');
});
