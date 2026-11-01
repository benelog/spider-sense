#!/usr/bin/env node
// The pictures under manual/modules/ROOT/images, taken from a running Spider Sense.
// scripts/screenshots.sh starts the demo and calls this; it can also run alone:
//
//   node scripts/screenshots.mjs --url=http://127.0.0.1:4000 [--only=jvm,queries] [--skip=services-standalone]
//
// One width and one palette, so the pictures read as one set. Playwright is not a dependency of
// the repository: `npm install --no-save playwright && npx playwright install chromium`, or
// PLAYWRIGHT=<its index.mjs> and CHROME=<a Chrome binary> for ones already on the machine.

import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(root, 'manual/modules/ROOT/images');
const VIEWPORT = { width: 1512, height: 945 };
const RANGE = process.env.RANGE || '5m';

const options = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...value] = arg.replace(/^--/, '').split('=');
  return [key, value.join('=')];
}));
const list = (value) => (value ? value.split(',') : null);
const url = (options.url || 'http://127.0.0.1:4000').replace(/\/$/, '');
const only = list(options.only);
const skip = list(options.skip) || [];

/** What every page settles on: no spinner, no skeleton, and the charts drawn. */
async function settled(page, selector) {
  if (selector) await page.waitForSelector(selector, { state: 'visible', timeout: 30000 });
  await page.waitForFunction(() => !document.querySelector('.loading, .finding-skeleton'), null, { timeout: 30000 });
  await page.waitForTimeout(1200);
}

async function open(page, hash, selector) {
  await page.goto(url + '/#' + hash, { waitUntil: 'load' });
  await settled(page, selector);
}

/** The newest trace that crosses services and holds statements: the richest one to show. */
async function richTrace() {
  const to = Date.now();
  const from = to - 60 * 60 * 1000;
  const res = await fetch(url + '/api/traces?q=enriched&status=ok&limit=50&from=' + from + '&to=' + to);
  if (!res.ok) throw new Error('/api/traces answered ' + res.status);
  const { traces } = await res.json();
  const crossing = traces.filter((t) => t.services.length > 1 && t.dbCount > 2 && !t.rootName.startsWith('GET /api/health'));
  const trace = crossing.sort((a, b) => b.spanCount - a.spanCount || b.start - a.start)[0];
  if (!trace) throw new Error('no trace crosses two services yet; let the load generator run longer');
  return trace.traceId;
}

const onTrace = (id) => '/traces/' + id + '?range=' + RANGE;

const SHOTS = [
  ['overview', (page) => open(page, '/?range=' + RANGE, '.finding, .panel')],
  ['scatter', (page) => open(page, '/scatter?range=' + RANGE, 'canvas')],
  ['queries', (page) => open(page, '/queries?range=' + RANGE, 'tbody tr')],
  ['jvm', (page) => open(page, '/jvm?service=spring-orders&range=' + RANGE, 'canvas')],
  ['trace-waterfall', async (page, trace) => { await open(page, onTrace(trace), '.wf-row'); }],
  ['span-drawer', async (page, trace) => {
    await open(page, onTrace(trace), '.wf-row');
    await page.locator('.wf-row', { hasText: 'SELECT' }).first().click();
    await page.waitForTimeout(800);
  }],
  ['trace-profile', async (page, trace) => {
    await open(page, onTrace(trace), '.wf-row');
    await page.getByRole('button', { name: 'Profile' }).click();
    await page.waitForSelector('tbody tr', { state: 'visible' });
    await page.waitForTimeout(800);
  }],
  // Taken by the standalone that scripts/screenshots.sh starts once the applications have stopped.
  ['services-standalone', (page) => open(page, '/services?range=1h', 'tbody tr, .panel')],
];

const needsTrace = (name) => name.startsWith('trace-') || name === 'span-drawer';

const wanted = SHOTS.filter(([name]) => (!only || only.includes(name)) && !skip.includes(name));
if (!wanted.length) {
  console.error('no picture to take; the names are ' + SHOTS.map(([name]) => name).join(', '));
  process.exit(2);
}

const { chromium } = await import(process.env.PLAYWRIGHT || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROME || undefined });
try {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: 'dark' });
  await context.addInitScript(() => localStorage.setItem('spidersense.theme', 'dark'));
  const trace = wanted.some(([name]) => needsTrace(name)) ? await richTrace() : null;
  for (const [name, take] of wanted) {
    const page = await context.newPage();
    await take(page, trace);
    await page.screenshot({ path: resolve(OUT, name + '.jpg'), type: 'jpeg', quality: 82 });
    await page.close();
    console.log('took ' + name + '.jpg');
  }
} finally {
  await browser.close();
}
