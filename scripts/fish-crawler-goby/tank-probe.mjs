// 缸内验证：打包 tank-probe，用 Edge 无头打开，等鱼全部就位后读数并截图。
//   node scripts/fish-crawler-goby/tank-probe.mjs
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import assert from 'node:assert/strict';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const out = path.join(ROOT, '.screenshots');
await mkdir(out, { recursive: true });

const result = await build({
  absWorkingDir: ROOT,
  entryPoints: ['scripts/fish-crawler-goby/tank-probe.js'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome130',
  loader: { '.css': 'text', '.glb': 'binary', '.json': 'json' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
await writeFile(path.join(out, 'tank-probe.js'), result.outputFiles[0].text);
await writeFile(path.join(out, 'tank-probe.html'), `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:#101718}
  #root{width:100vw;height:100vh}
</style></head><body><div id="root"></div><script src="tank-probe.js"></script></body></html>`);

const edge = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find(c => existsSync(c));

const browser = await chromium.launch(edge ? { executablePath: edge, headless: true } : { channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1500, height: 900 }, deviceScaleFactor: 1 });
const messages = [];
page.on('console', m => messages.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => messages.push(`[pageerror] ${e}`));
await page.goto(pathToFileURL(path.join(out, 'tank-probe.html')).href);
await page.waitForFunction(() => window.__snap && window.__snap().fish >= 10, null, { timeout: 30000 });
await page.waitForTimeout(600);
await page.evaluate(() => window.__api.setZoom(2.2));
await page.waitForTimeout(500);
const snap = await page.evaluate(() => {
  const s = window.__snap();
  const goby = s.fishState.filter(f => f.species === 'fish.crawler-goby');
  return {
    fish: s.fish,
    custom: s.custom,
    errors: window.__errors,
    species: [...new Set(s.fishState.map(f => f.species))],
    goby,
    gobyScreen: goby.map(f => window.__api.project({ x: f.x, y: f.y, z: f.z })),
    memory: s.memory,
    calls: s.calls,
  };
});
console.log(JSON.stringify(snap, null, 1));
const screenshot = process.env.GOBY_TANK_SCREENSHOT || path.join(HERE, 'tank-probe.png');
await page.screenshot({ path: screenshot });
console.log(`wrote ${screenshot}`);
assert.equal(snap.fish, 10);
assert.equal(snap.goby.length, 3);
assert.deepEqual(snap.errors, []);
const gobies = async () => (await page.evaluate(() => window.__snap())).fishState.filter(f => f.species === 'fish.crawler-goby');
const states = new Set(snap.goby.map(f => f.behavior));
const initialY = snap.goby[0].y;
const startTime = await page.evaluate(() => window.__snap().time);
let previous = snap.goby;
while ((await page.evaluate(() => window.__snap().time)) - startTime < 10) {
  await page.waitForTimeout(150);
  const current = await gobies();
  for (const [i, fish] of current.entries()) {
    states.add(fish.behavior);
    assert.ok(Math.abs(fish.y - initialY) < 1e-5, 'idle gobies stay on the substrate');
    assert.ok(Math.hypot(fish.x - previous[i].x, fish.z - previous[i].z) < 0.05, 'idle movement is continuous');
  }
  previous = current;
}
assert.ok(states.has('rest') && states.has('dart'), `expected resting and darting, got ${[...states]}`);

const tapPoint = await page.evaluate(() => window.__api.project({ x: -0.09, y: 0.15, z: 0.119 }));
assert.equal((await page.evaluate(p => window.__api.pick(p.x, p.y), tapPoint)).kind, 'glass');
await page.mouse.click(tapPoint.x, tapPoint.y);
await page.waitForFunction(() => window.__snap().fishState.filter(f => f.species === 'fish.crawler-goby').every(f => f.startles > 0), null, { timeout: 10000 });
await page.waitForFunction(() => window.__snap().fishState.filter(f => f.species === 'fish.crawler-goby').every(f => f.reaction === 'calm' && f.behavior === 'rest'), null, { timeout: 30000 });
assert.equal(await page.evaluate(() => window.__api.feedAuto(2)), 'added');
await page.waitForFunction(() => window.__snap().fishState.filter(f => f.species === 'fish.crawler-goby').some(f => f.feeding !== 'cruise'), null, { timeout: 15000 });
await page.evaluate(() => window.__api.getFood().forEach(food => window.__api.consumeFood(food.id)));
await page.waitForFunction(() => window.__snap().fishState.filter(f => f.species === 'fish.crawler-goby').every(f => f.feeding === 'cruise' && f.behavior === 'rest'), null, { timeout: 40000 });
assert.deepEqual(await page.evaluate(() => window.__errors), []);
assert.ok(!messages.some(message => message.startsWith('[pageerror]') || message.startsWith('[error]')), messages.join('\n'));
console.log(JSON.stringify({ states: [...states], startleRecovered: true, feedingRecovered: true }));
await browser.close();
