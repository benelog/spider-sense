// page.js: the newest load wins, a destroyed page paints nothing, and a failure shows the error box.
import './fake-dom.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageLoader, skeleton, liveRefresh } from '../../main/resources/public/assets/js/page.js';
import { getJSON, loadSignal } from '../../main/resources/public/assets/js/api.js';

/** A fetch whose answers the test hands out in any order. */
function deferred() {
  const calls = [];
  const fetch = (...args) => new Promise((resolve, reject) => calls.push({ args, resolve, reject }));
  return { fetch, calls };
}
const settle = () => new Promise((r) => setImmediate(r));

test('only the newest load paints', async () => {
  const { fetch, calls } = deferred();
  const painted = [];
  const loader = pageLoader({ fetch, paint: (res, arg) => painted.push([res, arg]), body: document.createElement('div') });
  loader.load('first');
  loader.load('second');
  calls[1].resolve('B');
  calls[0].resolve('A');
  await settle();
  assert.deepEqual(painted, [['B', 'second']]);
});

test('a destroyed page paints nothing, not even an error', async () => {
  const { fetch, calls } = deferred();
  const body = document.createElement('div');
  let painted = 0;
  const loader = pageLoader({ fetch, paint: () => painted++, body });
  loader.load();
  loader.load();
  loader.destroy();
  calls[0].resolve('A');
  calls[1].reject(new Error('gone'));
  await settle();
  assert.equal(painted, 0);
  assert.equal(body.childNodes.length, 0);
  assert.equal(loader.isDestroyed(), true);
});

test('a failure puts the error box in the body, and Try again loads again', async () => {
  const { fetch, calls } = deferred();
  const body = document.createElement('div');
  const errors = [];
  const loader = pageLoader({ fetch, paint: () => {}, body, onError: (e, arg) => errors.push([e.message, arg]) });
  loader.load('x');
  calls[0].reject(new Error('boom'));
  await settle();
  assert.deepEqual(errors, [['boom', 'x']]);
  const box = body.children[0];
  assert.equal(box.className, 'error-box');
  assert.ok(box.textContent.includes('boom'));
  box.all('button')[0].click();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, []);
});

test('a read the server stopped is a Request failed box in place of the spinner, and Try again loads the page', async () => {
  const sentence = 'The read took longer than 30 seconds and was stopped. Try again, or ask over a shorter range.';
  const answers = [
    { ok: false, status: 503, statusText: 'Service Unavailable', text: async () => JSON.stringify({ error: sentence }) },
    { ok: true, status: 200, statusText: 'OK', text: async () => '{"rows":[]}' },
  ];
  const realFetch = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = async () => { asked++; return answers.shift(); };
  try {
    const root = document.createElement('main');
    const panel = document.createElement('section');
    const layout = skeleton(root, () => [panel]);
    const painted = [];
    const paint = (res) => { painted.push(res); layout.build(); };
    const loader = pageLoader({ fetch: () => getJSON('/api/queries'), paint, body: layout });
    assert.equal(layout.page.children[0].className, 'loading');

    loader.load();
    await settle();
    assert.deepEqual(painted, []);
    const box = layout.page.children[0];
    assert.equal(box.className, 'error-box', 'no panel keeps loading');
    assert.ok(box.textContent.includes('Request failed'));
    assert.ok(box.textContent.includes(sentence));
    const [again] = box.all('button');
    assert.equal(again.textContent, 'Try again');

    again.click();
    await settle();
    assert.equal(asked, 2);
    assert.deepEqual(painted, [{ rows: [] }]);
    assert.deepEqual(layout.page.children, [panel]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('onError returning false keeps what is on screen', async () => {
  const { fetch, calls } = deferred();
  const body = document.createElement('div');
  const loader = pageLoader({ fetch, paint: () => {}, body, onError: () => false });
  loader.load();
  calls[0].reject(new Error('boom'));
  await settle();
  assert.equal(body.childNodes.length, 0);
});

test('a skeleton builds once, and again after something replaced it', async () => {
  const root = document.createElement('main');
  const a = document.createElement('section');
  const layout = skeleton(root, () => [a]);
  const page = root.children[0];
  assert.equal(page.children[0].className, 'loading');
  layout.build();
  layout.build();
  assert.deepEqual(page.children, [a]);
  assert.equal(layout.built, true);
  const { fetch, calls } = deferred();
  const loader = pageLoader({ fetch, paint: () => layout.build(), body: layout });
  loader.load();
  calls[0].reject(new Error('boom'));
  await settle();
  assert.equal(layout.built, false);
  assert.equal(page.children[0].className, 'error-box');
  loader.load();
  calls[1].resolve({});
  await settle();
  assert.deepEqual(page.children, [a]);
});

test('a newer load aborts the one it supersedes, and destroy aborts the one still out', async () => {
  const signals = [];
  const fetch = () => { signals.push(loadSignal()); return new Promise(() => {}); };
  const loader = pageLoader({ fetch, paint: () => {}, body: document.createElement('div') });
  loader.load();
  loader.load();
  assert.equal(signals.length, 2);
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0].aborted, true, 'nobody will paint the first answer');
  assert.equal(signals[1].aborted, false);
  loader.destroy();
  assert.equal(signals[1].aborted, true, 'the page is gone');
  await settle();
});

test('a Live tick leaves a load that is still out alone, so it is not aborted either', async () => {
  const signals = [];
  const fetch = () => { signals.push(loadSignal()); return new Promise(() => {}); };
  const loader = pageLoader({ fetch, paint: () => {}, body: document.createElement('div') });
  loader.load();
  liveRefresh(() => loader.load());
  assert.equal(signals.length, 1);
  assert.equal(signals[0].aborted, false);
});

test('a Live tick skips a loader whose last load is still out, and a filter change does not', async () => {
  const { fetch, calls } = deferred();
  const painted = [];
  const loader = pageLoader({ fetch, paint: (res) => painted.push(res), body: document.createElement('div') });
  loader.load();
  liveRefresh(() => loader.load());
  assert.equal(calls.length, 1, 'the tick waits for the answer still out');
  calls[0].resolve('A');
  await settle();
  liveRefresh(() => loader.load());
  assert.equal(calls.length, 2, 'the next tick loads once it has come');
  loader.load('filter');
  assert.equal(calls.length, 3, 'a change the person made loads at once');
  calls[2].resolve('C');
  await settle();
  assert.deepEqual(painted, ['A', 'C']);
  liveRefresh(() => loader.load());
  assert.equal(calls.length, 4, 'the superseded load does not hold the page busy');
});
