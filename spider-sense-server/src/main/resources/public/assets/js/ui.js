// Small DOM helpers: h(), keyed list rendering, chips, sortable tables, the drawer,
// dialogs, copy-to-clipboard and empty states.

import * as api from './api.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * h('div.panel#main', { class: 'x', onclick: fn, dataset: {...} }, ...children)
 * `class` (a string or an array, empty entries dropped) adds to the spec's classes, each class once.
 * Children may be nodes, strings, numbers, arrays, null or undefined.
 */
export function h(spec, attrs, ...children) {
  let tag = spec, cls = [], id = null;
  const m = /^([a-zA-Z0-9-]+)((?:[.#][^.#]+)*)$/.exec(spec);
  if (m) {
    tag = m[1];
    for (const part of (m[2] || '').split(/(?=[.#])/)) {
      if (!part) continue;
      if (part[0] === '.') cls.push(part.slice(1));
      else id = part.slice(1);
    }
  }
  const node = document.createElement(tag);
  if (cls.length) node.className = cls.join(' ');
  if (id) node.id = id;
  if (attrs && (attrs.nodeType || Array.isArray(attrs) || typeof attrs !== 'object')) {
    children.unshift(attrs);
    attrs = null;
  }
  if (attrs) applyAttrs(node, attrs);
  append(node, children);
  return node;
}

function applyAttrs(node, attrs) {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') node.className = mergedClasses(node.className, v);
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, String(v));
  }
}

/** The spec's classes followed by the attribute's, each once. */
function mergedClasses(specClasses, value) {
  const added = Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value);
  return [...new Set((specClasses + ' ' + added).split(/\s+/).filter(Boolean))].join(' ');
}

export function append(node, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(node, child);
    else if (child.nodeType) node.appendChild(child);
    else node.appendChild(document.createTextNode(String(child)));
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Replace a node's children in one go. */
export function fill(node, ...children) {
  clear(node);
  append(node, children);
  return node;
}

/**
 * A select's options from `[value, label]` pairs, rebuilt only when they differ from the ones it
 * has: a browser closes an open list when its options change, so a Live tick that rebuilt them
 * would shut it under the pointer (ui.adoc#live-refresh).
 */
export function fillOptions(select, options) {
  const have = Array.from(select.children);
  const same = have.length === options.length
    && have.every((o, i) => o.getAttribute('value') === options[i][0] && o.textContent === options[i][1]);
  if (!same) fill(select, options.map(([value, label]) => h('option', { value }, label)));
  return select;
}

export function frag(...children) {
  const f = document.createDocumentFragment();
  append(f, children);
  return f;
}

/**
 * svgElement('path', { d, class: 'x' }, ...children): an SVG element, its attributes set in the
 * order given (undefined, null and false left out), its children nodes or text as h() takes them.
 */
export function svgElement(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    node.setAttribute(k, String(v));
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** A 16x16 icon from the sprite in index.html. */
export function icon(name, cls) {
  return svgElement('svg', { class: 'icon' + (cls ? ' ' + cls : ''), viewBox: '0 0 16 16', 'aria-hidden': 'true', focusable: 'false' },
    svgElement('use', { href: '#i-' + name }));
}

/** The icon of a kind of node, span or call: a service, a database, an HTTP call, messaging. */
const CATEGORY_ICON = { user: 'user', service: 'service', db: 'database', http: 'trace', messaging: 'log', rpc: 'service', internal: 'chart' };

/** The sprite name for a node kind or a span category, `fallback` for one it does not know. */
export function categoryIcon(kind, fallback = 'service') {
  return CATEGORY_ICON[kind] || fallback;
}

export function iconButton(name, label, onclick, extra = {}) {
  return h('button.icon-btn', { type: 'button', 'aria-label': label, title: label, onclick, ...extra }, icon(name));
}

// --- service colours ----------------------------------------------------

let seriesColors = [];
const serviceSlots = new Map();

/** Read the 8 series colours from CSS custom properties; call again after a theme change. */
export function readSeriesColors() {
  const cs = getComputedStyle(document.documentElement);
  seriesColors = [];
  for (let i = 1; i <= 8; i++) {
    const v = cs.getPropertyValue('--series-' + i).trim();
    if (v) seriesColors.push(v);
  }
  if (!seriesColors.length) seriesColors = ['#e2603f', '#8a93a6', '#5ec27f', '#f0b64b', '#5aa9e6', '#ef7fa3', '#9b8cf2', '#35c0b6'];
  return seriesColors;
}

/** A stable colour per service, assigned in first-seen order. */
export function serviceColor(name) {
  if (!seriesColors.length) readSeriesColors();
  if (!name) return seriesColors[1];
  if (!serviceSlots.has(name)) serviceSlots.set(name, serviceSlots.size % seriesColors.length);
  return seriesColors[serviceSlots.get(name)];
}

/**
 * A service's colour as the element's CSS form, `var(--series-n)`, so the browser recolours it
 * when the theme flips (ui.adoc#palette); a canvas cannot read a variable and takes serviceColor().
 */
export function serviceVar(name) {
  if (!name) return 'var(--series-2)';
  serviceColor(name);
  return 'var(--series-' + (serviceSlots.get(name) + 1) + ')';
}

/** Colour by index, for anything that is not a service. */
export function seriesColor(i) {
  if (!seriesColors.length) readSeriesColors();
  return seriesColors[i % seriesColors.length];
}

/** Seed the assignment so first-seen order follows the API, not click order. */
export function seedServices(names) {
  for (const n of names || []) serviceColor(n);
}

/** Forget every service's colour, so the next one seen takes the first slot again; for tests. */
export function resetServiceColors() {
  serviceSlots.clear();
}

// --- chips --------------------------------------------------------------

export function chip(text, opts = {}) {
  const node = h('span.chip', { class: opts.class, title: opts.title || null }, text);
  if (opts.color) {
    node.classList.add('chip-dot');
    node.prepend(h('span.dot', { style: { background: opts.color } }));
  }
  return node;
}

export function serviceChip(name, opts = {}) {
  if (!name) return null;
  return chip(name, { ...opts, color: serviceVar(name), class: 'chip-service' });
}

export function methodChip(method) {
  if (!method) return null;
  return h('span.method', { 'data-method': method }, method);
}

export function statusChip(code) {
  if (code == null) return h('span.muted', '-');
  const klass = code >= 500 ? 'bad' : code >= 400 ? 'warn' : 'ok';
  return h('span.status-code', { class: klass }, String(code));
}

export function severityChip(severity) {
  const s = (severity || 'INFO').toUpperCase();
  return h('span.sev', { 'data-sev': s }, s);
}

/** A trace or span id that copies itself when clicked. */
export function idButton(id, label = 'Copy id') {
  const btn = h('button.id-copy', { type: 'button', title: id + ' — click to copy', 'aria-label': label },
    h('span.mono', id), icon('copy'));
  btn.addEventListener('click', (e) => { e.stopPropagation(); copyText(id); });
  return btn;
}

export async function copyText(text) {
  let ok = true;
  try {
    if (navigator.clipboard && isSecureContext) await navigator.clipboard.writeText(text);
    else throw new Error('no clipboard');
  } catch (e) {
    const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }, text);
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
  }
  toast(ok ? 'Copied' : 'Copy failed');
  return ok;
}

let toastTimer = null;

/**
 * A short message in the page's live region (`#toast` in index.html). A screen reader reads a
 * change to a region already there, not one inserted with its text, so a page without the region
 * gets it empty first and the message a moment later.
 */
export function toast(message) {
  const node = document.getElementById('toast');
  if (!node) {
    const region = h('div#toast', { role: 'status', 'aria-live': 'polite' });
    document.body.appendChild(region);
    setTimeout(() => showToast(region, message), 50);
    return;
  }
  showToast(node, message);
}

function showToast(node, message) {
  node.textContent = message;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), 1600);
}

export function copyBlock(text, opts = {}) {
  const pre = h('pre.code', text);
  const btn = h('button.btn.btn-ghost.copy-block', { type: 'button' }, icon('copy'), 'Copy');
  btn.addEventListener('click', () => copyText(text));
  return h('div.code-block', { class: opts.class }, pre, btn);
}

/**
 * The "how to send data" snippets, used by the dialog and by empty states (ui.adoc#dialogs):
 * the jar the server was started from and its endpoint, from /api/status. A bare `-javaagent`
 * starts a Spider Sense of its own on :4000, so it leads only when that is this one; otherwise
 * the line that sends here, `-Dspidersense.collector=<endpoint>`, comes first. A command line
 * quotes an endpoint the shell would read as a pattern, an IPv6 one; an assignment is no pattern.
 */
export function snippetText(status = api.state.status) {
  const s = status || {};
  const base = s.endpoint || api.collectorBase();
  const jar = api.jarOf(s);
  const own = `java -javaagent:${jar} -jar your-app.jar`;
  const forward = `java -javaagent:${jar} \\\n  -Dspidersense.collector=${api.shellWord(base)} \\\n  -jar your-app.jar`;
  const sendsHere = s.mode === 'standalone' || !api.isDefaultUrl(base);
  return {
    agent: sendsHere
      ? `# send to this Spider Sense\n${forward}\n\n# or start a Spider Sense of its own, embedded in the app\n${own}`
      : `${own}\n\n# or point an app at a Spider Sense that is already running\n${forward}`,
    env: `OTEL_EXPORTER_OTLP_ENDPOINT=${base}\nOTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf\nOTEL_SERVICE_NAME=your-service`,
    curl: `curl -X POST ${api.shellWord((s.otlp || {}).traces || base + '/v1/traces')} \\\n  -H 'content-type: application/json' \\\n  -d '{"resourceSpans":[]}'`,
  };
}

/** The three snippets stacked, for an empty page. */
export function snippetBlocks(status = api.state.status) {
  const s = snippetText(status);
  return h('div.snippets', { style: { display: 'grid', gap: '10px', width: 'min(640px, 100%)' } },
    copyBlock(s.agent), copyBlock(s.env), copyBlock(s.curl));
}

// --- keyed list rendering ----------------------------------------------

/**
 * Render items into container, reusing existing nodes by key so scroll position,
 * text selection and focus survive a Live refresh. A child without a key is the
 * placeholder an empty list left behind, and goes. Two items of one key are told apart
 * by their order, `#2` after the second's key, so each keeps a node of its own.
 */
export function renderList(container, items, { key, create, update, enter } = {}) {
  const existing = new Map();
  for (const child of Array.from(container.children)) {
    const k = child.dataset.key;
    if (k !== undefined && !existing.has(k)) existing.set(k, child);
    else child.remove();
  }
  let prev = null;
  const seen = new Set();
  items.forEach((item, index) => {
    const base = String(key ? key(item, index) : index);
    let k = base;
    for (let n = 2; seen.has(k); n++) k = base + '#' + n;
    seen.add(k);
    let node = existing.get(k);
    const isNew = !node;
    if (isNew) {
      node = create(item, index);
      node.dataset.key = k;
    } else if (update) {
      update(node, item, index);
    }
    const next = prev ? prev.nextSibling : container.firstChild;
    if (node !== next) moveKeepingFocus(container, node, next);
    if (isNew && enter) enter(node, item, index);
    prev = node;
  });
  for (const [k, node] of existing) if (!seen.has(k)) node.remove();
  return container;
}

/** Puts `node` before `next`: a browser takes the focus off an element it moves, so it goes back. */
function moveKeepingFocus(container, node, next) {
  const active = document.activeElement;
  const held = active && within(node, active);
  container.insertBefore(node, next);
  if (held && document.activeElement !== active) active.focus({ preventScroll: true });
}

/**
 * Brings `node`'s children to those of `fresh`, the same node built anew from newer data: a child
 * equal to its counterpart stays, so a link focused in it or a text selected in it survives a Live
 * refresh (ui.adoc#live-refresh), and a child that differs is replaced, the focus it held moving to
 * the same place in its replacement. A child that carries `data-sig`, the data it was built from,
 * stays for a counterpart of the same signature, whatever it became since, as code frames do once
 * they resolve.
 */
function patchChildren(node, fresh) {
  const now = Array.from(node.childNodes);
  const next = Array.from(fresh.childNodes);
  next.forEach((child, i) => {
    const old = now[i];
    if (!old) { node.appendChild(child); return; }
    if (sameNode(old, child)) return;
    const focus = focusIn(old);
    node.insertBefore(child, old);
    old.remove();
    if (focus) refocus(child, focus);
  });
  for (const extra of now.slice(next.length)) extra.remove();
}

/** Whether `old` can stay for `fresh`: equal to it, or of the same tag and `data-sig`. */
function sameNode(old, fresh) {
  const sig = old.nodeType === 1 && fresh.nodeType === 1 ? old.getAttribute('data-sig') : null;
  if (sig === null || fresh.getAttribute('data-sig') === null) return old.isEqualNode(fresh);
  return old.tagName === fresh.tagName && sig === fresh.getAttribute('data-sig');
}

/**
 * An open detail row brought to its new cell. Content that is one element both times, as a
 * finding's evidence is, keeps the parts of it that did not change; other content is replaced.
 */
function patchDetail(row, cell) {
  const content = row.firstChild && row.firstChild.childNodes.length === 1 ? row.firstChild.firstChild : null;
  const next = cell.childNodes.length === 1 ? cell.firstChild : null;
  if (content && next && content.nodeType === 1 && next.nodeType === 1
      && content.tagName === next.tagName && content.className === next.className) {
    patchChildren(content, next);
  } else {
    row.replaceChildren(cell);
  }
}

/** The way from `root` down to the focused element, as child positions, and its tag; null when the focus is elsewhere. */
function focusIn(root) {
  const active = document.activeElement;
  if (!active) return null;
  const path = [];
  for (let n = active; n !== root; n = n.parentNode) {
    if (!n.parentNode) return null;
    path.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
  }
  return { path, tag: active.tagName };
}

/** Focuses what lies at `path` under `root`, when it is the element of the same tag. */
function refocus(root, { path, tag }) {
  let n = root;
  for (const i of path) n = n && n.childNodes[i];
  if (n && n.tagName === tag && typeof n.focus === 'function') n.focus({ preventScroll: true });
}

/** How far down the window the sticky top bar covers the page. */
export function topBarHeight() {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--top')) || 0;
}

// --- tables -------------------------------------------------------------

let detailSerial = 0;

/**
 * columns: [{ key, label, align, width, sortable, sortKey, render(row, index), title(row), cls }]
 * opts: { rows, sort: {key, dir}, onSort(key), onRowClick(row), rowKey(row), rowClass(row), empty,
 *         detail(row), expanded, detailKey(row), detailClass, detailLabel(row), roles }
 *
 * The node it returns keeps the options: `node.setRows(rows, sort)` renders new rows into the same
 * table, reusing each row by its key and each cell that did not change, so a Live refresh keeps
 * the scroll position, the focus and a text selection (ui.adoc#live-refresh), and a sort does the
 * same when `onSort` hands it the new `{key, dir}`. `empty` is the sentence of an empty table, or
 * a function returning it.
 *
 * With `detail`, a row opens and closes a detail row under it on a click, Enter or Space. A
 * disclosure button at the start of its first cell does the same and carries the state, since
 * ARIA defines `aria-expanded` on a row only in a treegrid (ui.adoc#accessibility). `detailLabel`
 * names that button, and the first column's width has to leave it room. `expanded` is the set of
 * the open rows' keys, which the caller may share. An open detail row is built once and left alone
 * by later rows, unless its `detailKey` changed; then it is built anew, and the parts of it that
 * did not change stay.
 *
 * With `roles`, every element states its table role, for a table a stylesheet lays out as
 * something else: some browsers drop the roles of what is no longer displayed as a table
 * (ui.adoc#accessibility).
 */
export function table(columns, opts = {}) {
  const role = (name) => (opts.roles ? name : null);
  const wrap = h('div.table-wrap');
  const scroller = h('div.table-scroll');
  const t = h('table.table', { role: role('table') });
  const thead = h('thead', { role: role('rowgroup') });
  let sort = opts.sort;
  const sortPainters = [];
  const headButtons = new Map();

  /**
   * The header row; a `copy` of it (wrap.headTable) keeps its buttons out of the tab order, and a
   * press on one leaves the focus on the header itself, since the keyboard never meets the copy.
   */
  function headRow(copy) {
    const tr = h('tr', { role: role('row') });
    for (const col of columns) {
      const th = h('th', {
        class: [alignClass(col), col.sortable !== false && opts.onSort ? 'sortable' : null,
          opts.detail && col === columns[0] ? 'th-toggled' : null].filter(Boolean).join(' ') || null,
        style: col.width ? { width: col.width } : null,
        scope: 'col',
        role: role('columnheader'),
      });
      const sortable = col.sortable !== false && opts.onSort;
      const sortKey = col.sortKey || col.key;
      if (sortable) {
        const mark = h('span.sort-mark');
        const paintSort = () => {
          const active = sort && sort.key === sortKey;
          const dir = active ? sort.dir : null;
          th.setAttribute('aria-sort', active ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
          mark.textContent = active ? (dir === 'asc' ? '▲' : '▼') : '';
        };
        paintSort();
        sortPainters.push(paintSort);
        const btn = h('button.th-btn', {
          type: 'button',
          tabindex: copy ? -1 : null,
          onclick: () => {
            opts.onSort(sortKey);
            if (copy) headButtons.get(sortKey).focus({ preventScroll: true });
          },
        }, col.label, mark);
        if (!copy) headButtons.set(sortKey, btn);
        th.appendChild(btn);
      } else {
        th.textContent = col.label;
      }
      tr.appendChild(th);
    }
    return tr;
  }

  thead.appendChild(headRow(false));
  t.appendChild(thead);
  const tbody = h('tbody', { role: role('rowgroup') });
  t.appendChild(tbody);
  scroller.appendChild(t);
  wrap.appendChild(scroller);

  const expanded = opts.expanded || new Set();
  const keyOf = (row, i) => String(opts.rowKey ? opts.rowKey(row, i) : i);
  let rows = [];

  function toggle(row, i) {
    const key = keyOf(row, i);
    if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
    paint();
  }
  const activate = opts.onRowClick || (opts.detail ? toggle : null);

  // A key can hold what an id cannot, so an open row's detail row has a number for its id.
  const detailIds = new Map();
  const detailId = (key) => {
    if (!detailIds.has(key)) detailIds.set(key, 'row-detail-' + ++detailSerial);
    return detailIds.get(key);
  };

  /** The button that opens a row. A closed row has no detail row, so nothing for it to control. */
  function disclosure(row, i, key) {
    const open = expanded.has(key);
    return h('button.wf-toggle.row-toggle', {
      type: 'button',
      'aria-expanded': String(open),
      'aria-controls': open ? detailId(key) : null,
      'aria-label': opts.detailLabel ? opts.detailLabel(row) : 'Details',
      onclick: () => toggle(row, i),
    }, icon('chevron'));
  }

  function buildRow(row, i, key) {
    const tr = h('tr', {
      class: opts.rowClass ? opts.rowClass(row) : null,
      // A row that only opens its detail leaves the tab order to its button, which does that and
      // says so; it still takes the focus from a click, and answers Enter and Space then.
      tabindex: activate ? (opts.onRowClick ? 0 : -1) : null,
      role: role('row'),
    });
    if (activate) {
      tr.classList.add('clickable');
      tr.onclick = (e) => { if (!e.target.closest('button, a')) activate(row, i, e); };
      // Only the row's own keys: an Enter on a link or button inside it is that control's, and
      // bubbles here too. A property, not a listener, so an update rebinds it to the new row.
      tr.onkeydown = (e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(row, i, e); }
      };
    }
    for (const col of columns) {
      const td = h('td', {
        class: [alignClass(col), col.cls].filter(Boolean).join(' ') || null,
        title: col.title ? col.title(row) : null,
        role: role('cell'),
      });
      if (opts.detail && col === columns[0]) td.appendChild(disclosure(row, i, key));
      const v = col.render(row, i);
      if (v !== null && v !== undefined) append(td, [v]);
      tr.appendChild(td);
    }
    return tr;
  }

  const detailCell = (row) => h('td', { colspan: columns.length, role: role('cell') }, opts.detail(row));
  const detailKeyOf = (row) => (opts.detailKey ? String(opts.detailKey(row)) : '');

  function paint() {
    if (!rows.length) {
      clear(tbody);
      const empty = typeof opts.empty === 'function' ? opts.empty() : opts.empty;
      tbody.appendChild(h('tr.empty-row', { role: role('row') }, h('td', { colspan: columns.length, role: role('cell') },
        h('span.muted', empty || 'Nothing in this window.'))));
      return;
    }
    const items = [];
    rows.forEach((row, i) => {
      const key = keyOf(row, i);
      items.push({ row, i, key });
      if (opts.detail && expanded.has(key)) items.push({ row, i, key: 'detail:' + key, detail: true });
    });
    renderList(tbody, items, {
      key: (item) => item.key,
      create: (item) => (item.detail
        ? h('tr', {
          id: detailId(keyOf(item.row, item.i)), class: opts.detailClass || null, role: role('row'), dataset: { detail: detailKeyOf(item.row) },
        }, detailCell(item.row))
        : buildRow(item.row, item.i, item.key)),
      update: (node, item) => {
        if (item.detail) {
          const signature = detailKeyOf(item.row);
          if (node.dataset.detail !== signature) {
            node.dataset.detail = signature;
            patchDetail(node, detailCell(item.row));
          }
          return;
        }
        const fresh = buildRow(item.row, item.i, item.key);
        node.className = fresh.className;
        // Only the cells that changed are replaced, so the focus and a selection in the rest stay.
        patchChildren(node, fresh);
        if (activate) { node.onclick = fresh.onclick; node.onkeydown = fresh.onkeydown; }
      },
    });
  }

  /**
   * Replace the rows in place: scroll position, focus and the sort header survive. A `nextSort` is
   * the sort they come in, which the header then shows, so a sort keeps its table too
   * (ui.adoc#accessibility).
   */
  wrap.setRows = (next, nextSort) => {
    rows = next || [];
    if (nextSort) {
      sort = nextSort;
      for (const paintSort of sortPainters) paintSort();
    }
    paint();
    return wrap;
  };
  wrap.setRows(opts.rows);
  /** The head alone in a table of its own, for the copy of it fitTable sticks to the page. */
  wrap.headTable = () => h('table.table', h('thead', headRow(true)));
  return wrap;
}

function alignClass(col) {
  return col.align === 'right' ? 'right' : col.align === 'center' ? 'center' : null;
}

/** A sortable table's `{ key, dir }` from the hash query's `sort` and `dir`, descending unless it says asc. */
export function sortFromQuery(query, fallbackKey) {
  return { key: (query || {}).sort || fallbackKey, dir: (query || {}).dir === 'asc' ? 'asc' : 'desc' };
}

/** The sort after a click on `key`'s header: descending first, and the other way on a second click. */
export function nextSort(sort, key) {
  return { key, dir: sort.key === key && sort.dir === 'desc' ? 'asc' : 'desc' };
}

/** Sort helper: returns a comparator for {key, dir} over numeric or string fields. */
export function comparator(sort, accessors = {}) {
  const get = accessors[sort.key] || ((row) => row[sort.key]);
  const sign = sort.dir === 'asc' ? 1 : -1;
  return (a, b) => {
    const x = get(a), y = get(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    if (typeof x === 'number' && typeof y === 'number') return (x - y) * sign;
    return String(x).localeCompare(String(y)) * sign;
  };
}

// --- panels -------------------------------------------------------------

export function panel(title, opts = {}, ...children) {
  if (title && typeof title === 'object' && !Array.isArray(title)) { children.unshift(opts); opts = title; title = opts.title; }
  const head = title || opts.actions
    ? h('div.panel-head', h('h2.panel-title', title || ''), opts.actions ? h('div.panel-actions', opts.actions) : null)
    : null;
  return h('section.panel', { class: opts.class }, head, ...children);
}

/** A stat tile; with `opts.href` the tile is a link to the page that lists what it counts. */
export function stat(value, unit, caption, opts = {}) {
  return h(opts.href ? 'a.stat.stat-link' : 'div.stat', { class: opts.class, title: opts.title || null, href: opts.href || null },
    h('div.stat-value', h('span.stat-number', value), unit ? h('span.stat-unit', unit) : null),
    h('div.stat-caption', caption));
}

export function spinner() { return h('div.loading', h('span.spin'), 'Loading'); }

export function errorBox(err, retry) {
  return h('div.error-box',
    icon('bolt'),
    h('div', h('div.error-title', api.isUnreachable(err) ? 'Not answering' : 'Request failed'), h('div.muted', errorText(err))),
    retry ? h('button.btn', { type: 'button', onclick: retry }, 'Try again') : null);
}

/** The empty state: a sentence and the snippet that makes data appear. */
export function emptyState(sentence, extra) {
  return h('div.empty-state',
    h('p.empty-sentence', sentence),
    extra);
}

/** The empty state of a page nothing has been sent to yet: the sentence and the three snippets. */
export function noDataYet(sentence) {
  return emptyState(sentence, snippetBlocks());
}

/** A muted line centred in an empty list. */
export function placeholder(text) {
  return h('div', { style: { padding: '18px', textAlign: 'center' } }, h('span.muted', text));
}

// --- drawer -------------------------------------------------------------

let drawerNode = null;
let drawerBodyNode = null;
let drawerCloser = null;
let drawerOpener = null;

/** Whether `el` is `node` or inside it. */
function within(node, el) {
  for (let n = el; n; n = n.parentNode) if (n === node) return true;
  return false;
}

/**
 * Opens the drawer and moves the focus into it; closing it gives the focus back to what had it
 * before, the row that opened it, when the focus was still in the drawer.
 */
export function drawer({ title, subtitle, actions, body, onClose }) {
  const active = document.activeElement;
  // a drawer opened from inside another returns to the first one's opener
  const opener = drawerNode && within(drawerNode, active) ? drawerOpener : active;
  dropDrawer(false, false);
  const close = () => closeDrawer();
  drawerBodyNode = h('div.drawer-body', body);
  drawerNode = h('aside.drawer', { role: 'dialog', 'aria-modal': 'false', 'aria-label': title || 'Details', tabindex: '-1' },
    h('header.drawer-head',
      h('div.drawer-titles', h('h2.drawer-title', title || ''), subtitle ? h('div.drawer-sub', subtitle) : null,
        actions && actions.length ? h('div.drawer-actions', actions) : null),
      iconButton('close', 'Close details', close)),
    drawerBodyNode);
  drawerCloser = onClose;
  drawerOpener = opener;
  document.body.appendChild(drawerNode);
  document.body.classList.add('drawer-open');
  drawerNode.focus({ preventScroll: true });
  requestAnimationFrame(() => drawerNode && drawerNode.classList.add('in'));
  return drawerNode;
}

/** Closes the drawer, and tells whoever opened it. */
export function closeDrawer() {
  return dropDrawer(true);
}

/** Closes the drawer without telling whoever opened it: the page is going, or another drawer is coming. */
export function closeDrawerSilently() {
  return dropDrawer(false);
}

function dropDrawer(notify, restoreFocus = true) {
  if (!drawerNode) return false;
  const node = drawerNode, onClose = drawerCloser, opener = drawerOpener;
  drawerNode = null; drawerBodyNode = null; drawerCloser = null; drawerOpener = null;
  // the focus goes back only when it was in the drawer, or lost; one moved elsewhere stays
  const active = document.activeElement;
  const focusInDrawer = !active || active === document.body || within(node, active);
  node.remove();
  document.body.classList.remove('drawer-open');
  if (restoreFocus && focusInDrawer && opener && opener.isConnected && typeof opener.focus === 'function') {
    opener.focus({ preventScroll: true });
  }
  if (notify && onClose) onClose();
  return true;
}

export function drawerOpen() { return !!drawerNode; }

/** The open drawer's body, to repaint in place, or null when no drawer is open. */
export function drawerBody() { return drawerBodyNode; }

// --- dialog -------------------------------------------------------------

export function dialog({ title, body, actions, onClose }) {
  const dlg = h('dialog.dialog', { 'aria-label': title },
    h('header.dialog-head', h('h2', title), iconButton('close', 'Close dialog', () => dlg.close())),
    h('div.dialog-body', body),
    actions ? h('footer.dialog-foot', actions) : null);
  dlg.addEventListener('close', () => { if (onClose) onClose(dlg.returnValue); dlg.remove(); });
  // A click on the backdrop closes the dialog, but only when it also began there: a drag
  // from a field inside to the backdrop fires its click on the dialog too, and would lose the text.
  let pressedOnBackdrop = false;
  dlg.addEventListener('pointerdown', (e) => { pressedOnBackdrop = e.target === dlg; });
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg && pressedOnBackdrop) dlg.close();
    pressedOnBackdrop = false;
  });
  document.body.appendChild(dlg);
  dlg.showModal();
  return dlg;
}

/** What a failure says: an Error's message, or the thrown value itself. */
export function errorText(e) {
  return String(e && e.message ? e.message : e);
}

/**
 * A small form in a dialog (ui.adoc#dialogs): a line of text, the fields, another line, and one
 * button that submits. Enter in a field submits too. A submit in flight ignores another one, since
 * a held Enter repeats; a field whose `validate` returns a sentence, or a refusal from `submit`,
 * shows that sentence under the fields and keeps the dialog open. After `submit` resolves the
 * dialog closes and `done(result, values)` runs.
 *
 * fields: [{ name, label, value, placeholder, attrs }]
 */
export function formDialog({ title, intro, outro, fields, submitLabel, submit, done, onClose }) {
  const inputs = fields.map((f) => h('input', {
    type: 'text', value: f.value || null, placeholder: f.placeholder || null, autocomplete: 'off',
    'aria-label': f.label, style: { width: '100%' }, ...(f.attrs || {}),
  }));
  const problem = h('div.form-error', { role: 'alert' });
  problem.hidden = true;
  const ok = h('button.btn.btn-primary', { type: 'button' }, submitLabel);
  const dlg = dialog({
    title,
    body: h('div.mark-form',
      intro ? h('p.muted', intro) : null,
      fields.map((f, i) => h('label', h('span', f.label), inputs[i])),
      outro ? h('p.muted', outro) : null,
      problem),
    actions: [h('button.btn', { type: 'button', onclick: () => dlg.close() }, 'Cancel'), ok],
    onClose,
  });

  const refuse = (sentence) => {
    problem.hidden = false;
    problem.textContent = sentence;
  };

  async function run() {
    if (ok.disabled) return;
    const values = {};
    for (let i = 0; i < fields.length; i++) {
      const value = inputs[i].value.trim();
      const invalid = fields[i].validate ? fields[i].validate(value) : null;
      if (invalid) {
        refuse(invalid);
        inputs[i].focus();
        return;
      }
      values[fields[i].name] = value;
    }
    ok.disabled = true;
    try {
      const result = await submit(values);
      dlg.close();
      if (done) done(result, values);
    } catch (e) {
      ok.disabled = false;
      refuse(errorText(e));
    }
  }

  ok.addEventListener('click', run);
  for (const input of inputs) {
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  }
  requestAnimationFrame(() => { inputs[0].focus(); inputs[0].select(); });
  return dlg;
}

/** A mark's name: 1 to 64 letters, digits, dots, underscores and dashes, as store/Marks.java allows. */
const MARK_NAME_CHARS = '[A-Za-z0-9._-]{1,64}';
const MARK_NAME = new RegExp('^' + MARK_NAME_CHARS + '$');

/**
 * The Mark dialog (ui.adoc#dialogs): a named moment, the person's half of the agent's
 * loop. The name is prefilled `before` until the window already has one, so the
 * usual pair costs two clicks; the top bar's service filter becomes the mark's
 * service, because a mark of one service is what `since=start` of that service means.
 */
let openMarkDialog = null;

export function markDialog(opts = {}) {
  // One at a time: a second one stacked over the first would create a second mark.
  if (openMarkDialog && openMarkDialog.open) return openMarkDialog;
  const window_ = api.windowFor();
  const named = (api.state.marks || []).some(
    (m) => m.name === 'before' && m.at >= window_.from && m.at <= window_.to);
  const service = api.state.service || '';
  const dlg = formDialog({
    title: 'Mark this moment',
    fields: [
      {
        name: 'name', label: 'Name', value: named ? 'after' : 'before',
        attrs: { required: true, pattern: MARK_NAME_CHARS, maxlength: '64', spellcheck: 'false', 'aria-label': 'Mark name' },
        validate: (name) => (MARK_NAME.test(name) ? null
          : 'A name is 1 to 64 of the characters A-Z, a-z, 0-9, dot, underscore and dash.'),
      },
      { name: 'note', label: 'Note', placeholder: 'optional' },
    ],
    outro: service
      ? 'The mark is recorded for ' + service + ', the service the top bar filters by.'
      : 'The mark is recorded for every service. Filter by a service to mark only that one.',
    submitLabel: 'Mark',
    submit: ({ name, note }) => api.createMark({ name, note, service }),
    done: (mark, { name }) => {
      toast('Marked ' + name);
      if (opts.onDone) opts.onDone(mark);
    },
    onClose: () => { if (openMarkDialog === dlg) openMarkDialog = null; },
  });
  openMarkDialog = dlg;
  return dlg;
}

export function tabs(items, opts = {}) {
  const list = h('div.tabs', { role: 'tablist' });
  const panelNode = h('div.tab-panel', { role: 'tabpanel' });
  let activeId = opts.active || (items[0] && items[0].id);
  // onSelect hears the viewer's choice, not the first paint: a page that writes the tab
  // to the URL would otherwise re-render itself, paint the tabs again, and loop.
  function select(id, notify = true) {
    activeId = id;
    for (const btn of list.children) btn.setAttribute('aria-selected', String(btn.dataset.tab === id));
    const item = items.find((t) => t.id === id);
    fill(panelNode, item ? item.render() : null);
    if (notify && opts.onSelect) opts.onSelect(id);
  }
  for (const item of items) {
    list.appendChild(h('button.tab', {
      type: 'button', role: 'tab', 'data-tab': item.id,
      'aria-selected': String(item.id === activeId),
      onclick: () => select(item.id),
    }, item.label, item.count != null ? h('span.tab-count', String(item.count)) : null));
  }
  select(activeId, false);
  const node = h('div.tabs-wrap', list, panelNode);
  node.select = select;
  return node;
}

/**
 * Buttons of which one is pressed, for a choice between views in a panel head: Requests | Load,
 * App frames | All, Dots | Heatmap, Waterfall | Profile. `options` is [[value, text]]; a click on
 * another button presses it and calls onChange, and `set(value)` presses one without calling it.
 */
export function segmented({ label, options, value, onChange }) {
  const node = h('div.row', { style: { gap: '2px' }, role: 'group', 'aria-label': label });
  let current = value;
  const buttons = options.map(([id, text]) => h('button.btn', {
    type: 'button',
    onclick: () => {
      if (id === current) return;
      node.set(id);
      onChange(id);
    },
  }, text));
  append(node, buttons);
  node.set = (next) => {
    current = next;
    options.forEach(([id], i) => buttons[i].setAttribute('aria-pressed', String(id === next)));
  };
  node.value = () => current;
  node.set(value);
  return node;
}

export function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
  wrapped.cancel = () => clearTimeout(t);
  wrapped.flush = (...args) => { clearTimeout(t); fn(...args); };
  return wrapped;
}

/** A proportional bar for a duration cell. */
export function durationBar(value, max, klass) {
  const w = max > 0 ? Math.max(1, Math.min(100, (value / max) * 100)) : 0;
  return h('span.dbar', { class: klass },
    h('span.dbar-fill', { style: { width: w + '%' } }));
}

/** The four buckets a breakdown splits the time into, in the order every bar draws them (Queries.java). */
export const BREAKDOWN_BUCKETS = ['db', 'http', 'internal', 'self'];

/**
 * Where an endpoint's or a job's time went, as one stacked bar (pages.adoc#time-breakdown):
 * `db`, `http`, `internal` and `self`, each segment sized by its share.
 *
 * <p>The order and the colours are fixed, so two bars can be compared at a
 * glance; the shares are in the title and the largest bucket is named in words
 * beside it, so the colour is never the only carrier.
 *
 * @returns null when there is no breakdown to draw
 */
export function breakdownBar(breakdown) {
  const buckets = BREAKDOWN_BUCKETS;
  const total = buckets.reduce((sum, b) => sum + (Number(breakdown && breakdown[b]) || 0), 0);
  if (!total) return null;
  const title = buckets
    .map((b) => b + ' ' + ((breakdown[b] || 0) * 100).toFixed(1) + '%')
    .join(' · ');
  return h('span.breakdown', { title },
    buckets.map((b) => ((breakdown[b] || 0) > 0
      ? h('span', { class: 'seg seg-' + b, style: { width: ((breakdown[b] / total) * 100) + '%' } })
      : null)));
}

/** The bucket the most time went to, so the bar is readable without its colours. */
export function breakdownLead(breakdown) {
  let lead = null;
  for (const bucket of BREAKDOWN_BUCKETS) {
    const share = Number(breakdown && breakdown[bucket]) || 0;
    if (!lead || share > lead[1]) lead = [bucket, share];
  }
  return lead && lead[1] > 0 ? lead : null;
}

/** 2xx / 4xx / 5xx mini bar. */
export function statusBar(statusCodes) {
  const entries = Object.entries(statusCodes || {});
  const total = entries.reduce((s, [, n]) => s + n, 0);
  if (!total) return h('span.muted', '-');
  const groups = { ok: 0, warn: 0, bad: 0 };
  for (const [code, n] of entries) {
    const c = parseInt(code, 10);
    if (c >= 500) groups.bad += n; else if (c >= 400) groups.warn += n; else groups.ok += n;
  }
  const title = entries.sort((a, b) => b[1] - a[1]).map(([c, n]) => c + ': ' + n).join(', ');
  return h('span.statusbar', { title },
    ['ok', 'warn', 'bad'].map((g) => (groups[g] ? h('span', { class: 'seg seg-' + g, style: { width: (groups[g] / total) * 100 + '%' } }) : null)));
}
