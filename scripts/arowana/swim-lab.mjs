// 用 Playwright + 本机 Edge 打开银龙鱼泳姿对照台，截图到 scripts/arowana/swim-lab.png。
//   node scripts/arowana/swim-lab.mjs
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const out = path.join(ROOT, '.screenshots');
await mkdir(out, { recursive: true });

const result = await build({
  absWorkingDir: ROOT,
  entryPoints: ['scripts/arowana/swim-lab.js'],
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: 'chrome130',
  loader: { '.css': 'text', '.glb': 'binary' },
  define: { 'process.env.NODE_ENV': '"production"' },
});
await writeFile(path.join(out, 'arowana-lab.js'), result.outputFiles[0].text);
await writeFile(path.join(out, 'arowana-lab.html'), `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html,body{margin:0;background:#263033}
  canvas{display:block}
</style></head><body><script src="arowana-lab.js"></script></body></html>`);

const edge = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].find(c => existsSync(c));

const browser = await chromium.launch(edge ? { executablePath: edge, headless: true } : { channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1680, height: 840 }, deviceScaleFactor: 1 });
const messages = [];
page.on('console', m => messages.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', e => messages.push(`[pageerror] ${e}`));
await page.goto(pathToFileURL(path.join(out, 'arowana-lab.html')).href);
await page.waitForFunction(() => window.__ready || window.__error, null, { timeout: 30000 });
const error = await page.evaluate(() => window.__error || null);
if (error) {
  console.error(error);
  console.error(messages.join('\n'));
  process.exitCode = 1;
} else {
  console.log(JSON.stringify(await page.evaluate(() => window.__info)));
  const screenshot = process.env.AROWANA_SWIM_SCREENSHOT || path.join(HERE, 'swim-lab.png');
  await page.screenshot({ path: screenshot });
  console.log(`wrote ${screenshot}`);
}
await browser.close();
