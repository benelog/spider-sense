// dev/replay.js: the recorded demo answers the lists from the recording's tables with the
// filters the API takes (ui.adoc#recording), here against a DoltHub that records the SQL.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './browser-env.js';

const asked = [];
const answers = { '/manifest': { keys: [], window: { from: 1000, to: 61000 } } };
const loggerRow = {
  id: '7', at_ms: '2000', service: 'silk-bookstore', severity: 'ERROR', severity_number: '17',
  body: 'Payment declined', logger: 'net.benelog.Checkout', trace_id: null, span_id: null, attributes: '{}',
};
/** A span row as DoltHub answers it: every value a string, a column with no value null. */
const spanRow = (span_id, parent_span_id, more) => ({
  trace_id: 'a'.repeat(32), span_id, parent_span_id, service: 'silk-bookstore', name: 'GET /books', kind: 'SERVER',
  start_ms: '2000', start_ns: '2000000000', duration_ns: '5000000', status: 'UNSET', status_message: null, category: 'internal',
  scope: 'test', attributes: '{}', events: '[]', slow: '0', error: '0', endpoint_id: null, query_id: null, error_id: null, ...more,
});
const spanRows = [
  spanRow('0000000000000001', null, { endpoint_id: 'e00000000001', error_id: 'x00000000001', error: '1' }),
  spanRow('0000000000000002', '0000000000000001', { query_id: 'q00000000001', category: 'db', db_operation: 'SELECT', db_table: 'book' }),
];

globalThis.fetch = async (input) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  const query = decodeURIComponent(url.search.slice('?q='.length));
  asked.push(query);
  let rows = [];
  const key = /FROM answer WHERE `key` = '([^']*)'/.exec(query);
  if (key) rows = answers[key[1]] ? [{ body: JSON.stringify(answers[key[1]]) }] : [];
  else if (/FROM log WHERE/.test(query)) {
    // the row matches only through its logger: the body does not repeat it
    const matches = /LOWER\(logger\) LIKE '%net\.benelog\.checkout%'/.test(query);
    rows = query.includes('COUNT(*)') ? [{ n: matches ? '1' : '0' }] : matches ? [loggerRow] : [];
  } else if (/FROM span WHERE trace_id = /.test(query)) rows = spanRows;
  return new Response(JSON.stringify({ query_execution_status: 'Success', rows }), { status: 200 });
};

await import('../../main/resources/public/assets/js/dev/replay.js');

test('q on the logs matches the logger, as the API does, so a log-error finding finds its records', async () => {
  const res = await fetch('/api/logs?severity=ERROR&q=net.benelog.Checkout');
  const body = await res.json();
  assert.equal(body.total, 1);
  assert.deepEqual(body.logs.map((l) => l.logger), ['net.benelog.Checkout']);
});

test('a span of one trace names its groups from the span table\'s columns, null where it has none', async () => {
  const res = await fetch('/api/traces/' + 'a'.repeat(32));
  const { spans } = await res.json();
  assert.deepEqual(spans.map((s) => [s.endpointId, s.queryId, s.errorId]), [
    ['e00000000001', null, 'x00000000001'],
    [null, 'q00000000001', null],
  ]);
});

test('by=entry lists the traces by one of their requests, as the API does (api.adoc#traces)', async () => {
  asked.length = 0;
  await fetch('/api/traces?by=entry&service=silk-bookstore&status=ok&minMs=29&maxMs=31&from=1040&to=1060');
  const list = asked.find((q) => q.startsWith('SELECT * FROM trace t WHERE'));
  assert.ok(list, asked.join('\n'));
  assert.ok(list.includes("t.trace_id IN (SELECT s.trace_id FROM span s WHERE s.entry AND s.start_ms BETWEEN 1040 AND 1060"
    + " AND s.service = 'silk-bookstore' AND s.duration_ns > 29 * 1000000 AND s.duration_ns <= 31 * 1000000 AND NOT s.error)"), list);
  assert.ok(!list.includes('t.duration_ns') && !list.includes('t.error') && !list.includes('t.start_ms BETWEEN'), list);
});
