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
  let title = null;
  const instance = page.render(root, { params: { id: 'x1' }, initialQuery: {}, query: () => router.currentRoute().query || {}, setTitle: (text) => { title = text; }, setService() {}, navigate() {} });
  await settle();
  return { root, instance, title };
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
  const { root, instance, title } = await open({ type: '500', message: '' }, []);
  assert.ok(!root.textContent.includes('undefined'), root.textContent);
  assert.equal(title, '500');
  instance.destroy();
});

test('the title names the call a group is, after its type, and the tab reads the same title', async () => {
  const { instance, title } = await open({ type: '500', message: '', target: 'GET localhost:8081/api/flaky' }, []);
  assert.equal(title, '500 GET localhost:8081/api/flaky');
  instance.destroy();
});

test('a group that is a call keeps that title when it has a message too', async () => {
  const { instance, title } = await open({ type: 'java.net.ConnectException', message: 'refused', target: 'GET localhost:8081/api/flaky' }, CHAIN);
  assert.equal(title, 'ConnectException GET localhost:8081/api/flaky');
  instance.destroy();
});

test('a group that is no call is titled by its type, and one with neither says Error', async () => {
  const typed = await open({ type: 'java.lang.IllegalStateException', message: 'boom', target: null }, CHAIN);
  assert.equal(typed.title, 'IllegalStateException');
  typed.instance.destroy();
  const bare = await open({ type: null, message: 'boom', target: null }, CHAIN);
  assert.equal(bare.title, 'Error');
  bare.instance.destroy();
});
