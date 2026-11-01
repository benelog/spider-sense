// Number, duration and time formatting. Rules live in ui.adoc#numbers-and-times.

const NUM = new Intl.NumberFormat('en-US');
const NUM1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const NUM2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * `text()` for a row that counted a request, and `-` for one that counted none: a quiet
 * service's rate, error rate and percentiles measure nothing, as its Apdex does (pages.adoc#services).
 */
export function ifRequests(row, text) {
  return row && row.requests ? text() : '-';
}

/**
 * Whether a service sent nothing from `from` on: no request, and no span, log or metric that moved
 * its last sighting. A worker has no request and is not quiet (pages.adoc#overview).
 */
export function isQuiet(service, from) {
  return !service.requests && service.lastSeen < from;
}

/** Counts with thousands separators. */
export function count(n) {
  if (n == null || Number.isNaN(n)) return '-';
  return NUM.format(Math.round(n));
}

/** `1 request`, `2 requests`: a count and its noun, singular for one alone. */
export function counted(n, one, many = one + 's') {
  return count(n) + ' ' + (n === 1 ? one : many);
}

/**
 * Durations in ms: 1 decimal under 100 ms, 0 decimals above, seconds above 10 s.
 * The unit is picked on the rounded value, so 99.96 ms reads as 100.0 ms does, "100 ms".
 */
export function dur(ms) {
  if (ms == null || Number.isNaN(ms)) return '-';
  if (Math.round(ms) >= 10000) return NUM1.format(ms / 1000) + ' s';
  return durBare(ms) + ' ms';
}

/**
 * Milliseconds without the unit, for the ticks of an axis labelled ms: never in seconds, so the
 * ticks of one axis are all in the unit its label names.
 */
export function durBare(ms) {
  if (ms == null || Number.isNaN(ms)) return '-';
  if (Math.round(ms * 10) >= 1000) return NUM.format(Math.round(ms));
  return NUM1.format(ms);
}

const SIG3 = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });

/** A value of no particular unit (a gauge, a mean, a rate): whole from 100, three significant digits below. */
export function num(n) {
  if (n == null || Number.isNaN(n)) return '-';
  if (Math.abs(n) >= 100) return NUM.format(Math.round(n));
  return SIG3.format(n);
}

/** Rates with 2 decimals. */
export function rate(n) {
  if (n == null || Number.isNaN(n)) return '-';
  return NUM2.format(n);
}

/** A fraction (0.0125) as a percentage with 1 decimal. */
export function pct(fraction) {
  if (fraction == null || Number.isNaN(fraction)) return '-';
  return NUM1.format(fraction * 100) + '%';
}

/** An Apdex with two decimals, one less than the API carries; '-' when there was no request. */
export function apdex(value) {
  if (value == null || Number.isNaN(value)) return '-';
  return value.toFixed(2);
}

export function bytes(n) {
  if (n == null || Number.isNaN(n)) return '-';
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = n, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return (v >= 100 || i === 0 ? NUM.format(Math.round(v)) : NUM1.format(v)) + ' ' + units[i];
}

function pad(n, width = 2) { return String(n).padStart(width, '0'); }

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** HH:mm:ss within the day of `now`, MMM d HH:mm:ss otherwise. */
export function time(ts, now = Date.now()) {
  if (ts == null) return '-';
  const d = new Date(ts);
  const clock = pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  if (sameDay(d, new Date(now))) return clock;
  return MONTHS[d.getMonth()] + ' ' + d.getDate() + ' ' + clock;
}

const SPANS = [[86400, 'd'], [3600, 'h'], [60, 'min'], [1, 's']];

/** How long a window is, in its two largest units: `7 s`, `1 min 8 s`, `2 h 5 min`. */
export function windowLength(ms) {
  if (ms == null || Number.isNaN(ms)) return '-';
  if (ms < 1000) return dur(ms);
  const seconds = Math.round(ms / 1000);
  const i = SPANS.findIndex(([size]) => seconds >= size);
  const [size, unit] = SPANS[i];
  const next = SPANS[i + 1];
  const rest = next ? Math.floor((seconds % size) / next[0]) : 0;
  return Math.floor(seconds / size) + ' ' + unit + (rest ? ' ' + rest + ' ' + next[1] : '');
}

/** Same, with milliseconds; the Logs table uses it. */
export function timeMs(ts, now = Date.now()) {
  if (ts == null) return '-';
  const d = new Date(ts);
  return time(ts, now) + '.' + pad(d.getMilliseconds(), 3);
}

/** The day alone, `MMM d`, which a chart's time axis puts under the first tick of each day. */
export function day(ts) {
  const d = new Date(ts);
  return MONTHS[d.getMonth()] + ' ' + d.getDate();
}

/** Clock only, for chart axes. */
export function clock(ts) {
  const d = new Date(ts);
  return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

export function clockShort(ts) {
  const d = new Date(ts);
  return pad(d.getHours()) + ':' + pad(d.getMinutes());
}

/** Full date and time, for tooltips. */
export function full(ts) {
  if (ts == null) return '-';
  const d = new Date(ts);
  return MONTHS[d.getMonth()] + ' ' + d.getDate() + ' ' + d.getFullYear() + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
}

/** "12 s ago". */
export function rel(ts, now = Date.now()) {
  if (ts == null) return '-';
  let s = Math.round((now - ts) / 1000);
  if (s < 0) s = 0;
  if (s < 1) return 'now';
  if (s < 60) return s + ' s ago';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' min ago';
  const h = Math.round(m / 60);
  if (h < 24) return h + ' h ago';
  return Math.round(h / 24) + ' d ago';
}

/** Both forms, for a title attribute. */
export function bothTimes(ts) {
  return full(ts) + ' (' + rel(ts) + ')';
}

/** A trace or span id shortened for a dense cell; the full id goes in the title. */
export function shortId(id, keep = 8) {
  if (!id) return '-';
  return id.length <= keep ? id : id.slice(0, keep);
}

/** Split a Java class name into package and simple name. */
export function splitType(type) {
  if (!type) return { pkg: '', name: '' };
  const i = type.lastIndexOf('.');
  return i < 0 ? { pkg: '', name: type } : { pkg: type.slice(0, i + 1), name: type.slice(i + 1) };
}

/** Whether the UTF-16 unit at `i` is the high (first) or the low (second) half of a surrogate pair. */
const highAt = (s, i) => { const c = s.charCodeAt(i); return c >= 0xd800 && c <= 0xdbff; };
const lowAt = (s, i) => { const c = s.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };

/** `s` cut to `max` units with an ellipsis; the cut stops before a surrogate pair it would split. */
export function truncate(s, max) {
  if (s == null) return '';
  if (s.length <= max) return s;
  const end = highAt(s, max - 2) ? max - 2 : max - 1;
  return s.slice(0, end) + '…';
}

/**
 * `truncate` from the other end, for a name whose tail tells it apart: a database file,
 * `h2:~/db/spider-sense/bookstore`, becomes `…/bookstore`, and with `.` for the separator a
 * logger, `com.acme.orders.service.OrderService`, becomes `…service.OrderService`. The cut moves
 * on to the next separator when there is one, so a segment is never shown half, and past the
 * second half of a surrogate pair it would split.
 */
export function truncateStart(s, max, separator = '/') {
  if (s == null) return '';
  if (s.length <= max) return s;
  const from = s.length - (max - 1);
  const start = lowAt(s, from) ? from + 1 : from;
  const stop = s.indexOf(separator, start - 1);
  // No separator left, or the cut already falls at the start of a segment.
  if (stop < 0 || stop === start - 1) return '…' + s.slice(start);
  return '…' + (s.slice(separator === '.' ? stop + 1 : stop) || s.slice(start));
}

/** A signed offset inside a trace: "+12.3 ms". */
export function offset(ms) {
  return (ms < 0 ? '-' : '+') + dur(Math.abs(ms));
}
