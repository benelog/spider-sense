// pages/error.js against groups the test controls: what the header says of a group with no
// message, and the stack panel of a group with no chain (pages.adoc#error).
import './browser-env.js';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const JS = '../../main/resources/public/assets/js/';
const settle = (ms = 20) => new Promise((r) => setTimeout(r, ms));
let page, router;

/** What the server answers for one error group. */
let answer = {};

globalThis.fetch = async () => new Response(JSON.stringify(answer), { status: 200 });

before(async () => {
  router = await import(JS + 'router.js');
  page = await import(JS + 'pages/error.js');
  router.register('/errors/:id');
});

async function open(error, chain) {
  answer = {
    error: { errorId: 'x1', service: 'load-gen', count: 2, firstSeen: 1, lastSeen: 2, endpoints: [], sample: null, ...error },
    code: [], chain, series: { t: [], count: [] }, traces: [],
  };
  router.replace('/errors/x1');
  const root = document.createElement('main');
  document.body.replaceChildren(root);
  const instance = page.render(root, { params: { id: 'x1' }, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle() {}, setService() {}, navigate() {} });
  await settle();
  return { root, instance };
}

const framesSwitch = (root) => root.querySelectorAll('div').find((d) => d.getAttribute('aria-label') === 'Stack frames');
const CHAIN = [{ type: 'java.lang.IllegalStateException', message: 'boom', frames: ['orders.Ship.run(Ship.java:7)'], more: 0 }];

test('a group with no message names the call that failed in the header, and has no frames to toggle', async () => {
  const { root, instance } = await open({ type: '500', message: '', target: 'GET localhost:8081/api/flaky' }, []);
  assert.ok(root.textContent.includes('GET localhost:8081/api/flaky'), root.textContent);
  assert.ok(root.textContent.includes('This error carried no stack trace.'));
  assert.equal(framesSwitch(root).hidden, true);
  instance.destroy();
});

test('a group with a message keeps it, and a group with a chain keeps the toggle', async () => {
  const { root, instance } = await open({ type: 'java.lang.IllegalStateException', message: 'boom', target: 'GET localhost:8081/api/flaky' }, CHAIN);
  assert.ok(root.textContent.includes('boom'));
  assert.ok(!root.textContent.includes('GET localhost:8081/api/flaky'), 'the message wins');
  assert.equal(framesSwitch(root).hidden, false);
  instance.destroy();
});

test('an answer recorded before the target reads as it did', async () => {
  const { root, instance } = await open({ type: '500', message: '' }, []);
  assert.ok(!root.textContent.includes('undefined'), root.textContent);
  instance.destroy();
});
