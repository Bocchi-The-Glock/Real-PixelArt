/** Real-browser batch acceptance checks. Playwright is a development-only tool.
 * Run: node scripts/check_batch_ui.mjs
 * Optional: PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs, BROWSER_CHANNEL=chrome.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodePng, decodePng, unzipStored } from '../web/core/tools.js';
import { readGifMetadata } from '../web/core/gif-metadata.js';
import { animatedGifBase64 } from '../web/tests/gif-fixture.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = resolve(root, 'web'), output = resolve(root, 'build/batch-ui');
const require = createRequire(import.meta.url);
let playwright;
if (process.env.PLAYWRIGHT_MODULE) playwright = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href);
else {
  try { playwright = require('playwright'); }
  catch { playwright = require(resolve(root, '../.web-test-tools/node_modules/playwright')); }
}
const { chromium } = playwright.default || playwright;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
  '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, 'http://localhost').pathname);
    const path = resolve(web, '.' + (pathname === '/' ? '/index.html' : pathname));
    const rel = relative(web, path);
    if (rel.startsWith('..') || isAbsolute(rel) || !(await stat(path)).isFile()) throw new Error('Not found');
    response.writeHead(200, { 'Content-Type': mime[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(await readFile(path));
  } catch { response.writeHead(404); response.end('Not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
await mkdir(output, { recursive: true });
let browser;
const checks = [];
try {
  browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || 'chrome', headless: true });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1440, height: 1100 } });
  page.setDefaultTimeout(15000);
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    window.batchRecords = []; window.batchSent = []; window.batchActiveJobs = 0; window.batchMaxJobs = 0;
    const BaseWorker = Worker;
    window.Worker = class extends BaseWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          window.batchRecords.push({ type: data.type, meta: data.meta, code: data.code, message: data.message, id: data.id });
          if (['result', 'animation', 'error', 'export', 'recolor'].includes(data.type) && data.id !== 'engine-init') window.batchActiveJobs--;
          if (window.cancelAfterResult && ['result', 'animation'].includes(data.type)) {
            window.cancelAfterResult = false;
            setTimeout(() => document.getElementById('cancel').click(), 0);
          }
        });
      }
      postMessage(data, ...args) {
        if (['process', 'animation', 'export', 'recolor'].includes(data.type)) {
          window.batchSent.push({ type: data.type, name: data.request?.name, config: data.request?.config, id: data.id });
          window.batchMaxJobs = Math.max(window.batchMaxJobs, ++window.batchActiveJobs);
        }
        return super.postMessage(data, ...args);
      }
      terminate() { window.batchActiveJobs = 0; super.terminate(); }
    };
    const make = URL.createObjectURL, revoke = URL.revokeObjectURL;
    window.liveURLs = new Set();
    URL.createObjectURL = function (...args) { const url = make.apply(this, args); window.liveURLs.add(url); return url; };
    URL.revokeObjectURL = function (url) { window.liveURLs.delete(url); return revoke.call(this, url); };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.getElementById('status').dataset.engineState === 'ready');
  assert.equal(await page.locator('#file-input').getAttribute('multiple'), '');
  assert.match(await page.locator('.upload-hint').innerText(), /GIFs.*multiple/);
  const pixels = new Uint8Array(12 * 8 * 4);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 12; x++) {
    const at = (y * 12 + x) * 4;
    pixels.set([x < 6 ? 230 : 40, y < 4 ? 60 : 190, 90, x === 0 ? 0 : 255], at);
  }
  const png = Buffer.from(await encodePng({ width: 12, height: 8, data: pixels, has_alpha: true }));
  const gif = Buffer.from(animatedGifBase64, 'base64');
  const image = name => ({ name, mimeType: 'image/png', buffer: png });
  await page.setInputFiles('#file-input', [image('same.png'), image('same.png'),
    { name: 'animation.gif', mimeType: 'image/gif', buffer: gif },
    { name: 'disguised.png', mimeType: 'image/png', buffer: gif },
    { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('not a PNG') }, image('last.png')]);
  assert.equal(await page.locator('.batch-item').count(), 6);
  await page.click('.advanced > summary'); await page.uncheck('#debug');
  await page.check('#target-size-enabled'); await page.fill('#target-width', '3'); await page.fill('#target-height', '2');
  await page.locator('#colors').fill('1000');
  assert.equal(await page.locator('#colors-max').innerText(), '512');
  await page.click('#run');
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelectorAll('.batch-item[data-state="done"]').length === 5);
  assert.equal(await page.locator('.batch-item[data-state="failed"]').count(), 1);
  assert.match(await page.locator('.batch-item').last().innerText(), /last.png.*Done/s);
  const initial = await page.evaluate(() => ({ sent: batchSent, records: batchRecords, max: batchMaxJobs }));
  assert.equal(initial.max, 1, 'The batch must use only one worker job at a time');
  assert.deepEqual(initial.sent.map(item => item.type), ['process', 'process', 'animation', 'animation', 'process', 'process']);
  assert.ok(initial.sent.every(item => item.config.colors === 512), 'GIF settings must not mutate the settings for still images');
  assert.equal(initial.records.filter(item => item.type === 'animation').length, 2);
  for (const record of initial.records.filter(item => item.type === 'animation')) {
    assert.equal(record.meta.frames, 3); assert.equal(record.meta.width, 3); assert.equal(record.meta.height, 2);
    assert.ok(record.meta.colors <= 255);
  }
  for (const record of initial.records.filter(item => item.type === 'result')) assert.deepEqual(record.meta.grid.output_size, [3, 2]);
  checks.push('mixed uploads, GIF header detection, corrupt input isolation, sequential jobs, shared settings and fixed dimensions');

  await page.locator('.batch-select').first().click();
  assert.equal(await page.locator('#original-label').innerText(), 'same.png');
  assert.equal(await page.locator('#result-size').innerText(), '3 × 2');
  await page.locator('#scale').fill('2');
  assert.equal(await page.locator('#result-size').innerText(), '3 × 2 (6 × 4)');
  async function downloadFrom(selector, destination) {
    const waiting = page.waitForEvent('download'); await page.click(selector);
    const download = await waiting; await download.saveAs(resolve(output, destination));
    return { name: download.suggestedFilename(), bytes: new Uint8Array(await readFile(resolve(output, destination))) };
  }
  const individual = await downloadFrom('.batch-item:nth-child(2) .batch-item-download', 'individual.png');
  assert.equal(individual.name, 'same (2).png');
  const one = await decodePng(individual.bytes); assert.deepEqual([one.width, one.height], [6, 4]);
  const archive = await downloadFrom('#batch-download', 'batch.zip');
  assert.equal(archive.name, 'RealPixelArt.zip');
  const unpacked = unzipStored(archive.bytes);
  assert.deepEqual(Object.keys(unpacked), ['same.png', 'same (2).png', 'animation.gif', 'disguised.gif', 'last.png']);
  for (const [name, bytes] of Object.entries(unpacked)) {
    if (name.endsWith('.png')) {
      const decoded = await decodePng(bytes); assert.deepEqual([decoded.width, decoded.height], [6, 4]);
    } else {
      const metadata = readGifMetadata(bytes); assert.equal(metadata.frameCount, 3);
      assert.deepEqual([metadata.width, metadata.height], [3, 2]);
    }
  }
  checks.push('item preview, duplicate filenames, individual download, scale-only PNG export and complete mixed ZIP');
  await page.screenshot({ path: resolve(output, 'desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Mobile layout must not overflow horizontally');
  assert.ok(await page.evaluate(() => ['run', 'upload'].every(id => {
    const button = document.getElementById(id);
    return button.scrollWidth <= button.clientWidth + 1;
  })), 'Upload and Generate labels must fit their mobile buttons');
  await page.screenshot({ path: resolve(output, 'mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1100 });

  await page.setInputFiles('#file-input', image('added.png'));
  assert.equal(await page.locator('.batch-item').count(), 7);
  await page.locator('.batch-item').last().locator('.batch-item-remove').click();
  assert.equal(await page.locator('.batch-item').count(), 6);
  assert.equal(await page.locator('.batch-item[data-state="done"]').count(), 5);
  await page.evaluate(base64 => {
    const files = new DataTransfer(), bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0));
    files.items.add(new File([bytes], 'dropped-1.png', { type: 'image/png' }));
    files.items.add(new File([bytes], 'dropped-2.png', { type: 'image/png' }));
    files.items.add(new File(['text'], 'invalid.txt', { type: 'text/plain' }));
    document.getElementById('original-stage').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: files }));
  }, png.toString('base64'));
  assert.equal(await page.locator('.batch-item').count(), 8, 'Drop accepts two images and ignores the non-image');
  assert.match(await page.locator('#status').innerText(), /not supported images/);
  await page.locator('.batch-item').last().locator('.batch-item-remove').click();
  await page.locator('.batch-item').last().locator('.batch-item-remove').click();
  const beforeRecolor = await page.evaluate(() => batchSent.length);
  await page.locator('#colors').fill('700');
  assert.equal(await page.locator('.batch-item[data-state="pending"]').count(), 6);
  assert.equal(await page.locator('#batch-download').isDisabled(), true);
  await page.click('#run');
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelectorAll('.batch-item[data-state="done"]').length === 5);
  const recolorJobs = await page.evaluate(start => batchSent.slice(start), beforeRecolor);
  assert.deepEqual(recolorJobs.map(job => job.type), ['recolor', 'recolor', 'animation', 'animation', 'process', 'recolor']);
  await page.locator('.batch-select').first().click();
  assert.equal(await page.locator('#result-size').innerText(), '3 × 2 (6 × 4)');
  assert.equal(await page.locator('#metric-spacing').innerText(), '4.00 × 4.00');
  checks.push('append/remove, multi-file drop, reject non-images; color changes reuse PNG grids and regenerate GIFs');
  await page.click('#batch-clear');
  assert.equal(await page.locator('#batch-panel').isVisible(), false);
  assert.equal(await page.evaluate(() => liveURLs.size), 0);

  // Cancel immediately after the first real result: the next worker job is
  // allowed to start, but completed outputs must survive and the queue unlock.
  await page.setInputFiles('#file-input', Array.from({ length: 12 }, (_, index) => image(`cancel-${index}.png`)));
  await page.evaluate(() => { window.cancelAfterResult = true; });
  await page.click('#run');
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelector('.batch-item[data-state="cancelled"]'));
  const done = await page.locator('.batch-item[data-state="done"]').count();
  assert.ok(done >= 1 && done < 12);
  assert.equal(await page.locator('#batch-download').isDisabled(), false);
  await page.locator('.batch-item[data-state="done"] .batch-select').first().click();
  assert.equal(await page.locator('#download').isDisabled(), false);
  const beforeResume = await page.evaluate(() => batchSent.length);
  const completedNames = await page.locator('.batch-item[data-state="done"] .batch-name').allTextContents();
  await page.click('#run');
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelectorAll('.batch-item[data-state="done"]').length === 12);
  const resumed = await page.evaluate(start => batchSent.slice(start), beforeResume);
  assert.equal(resumed.length, 12 - done);
  assert.ok(resumed.every(job => !completedNames.includes(job.name)), 'Resuming must keep completed work');
  await page.click('#batch-clear');
  assert.equal(await page.evaluate(() => liveURLs.size), 0);
  assert.deepEqual(pageErrors, []);
  checks.push('cancellation retains completed results; resume processes only remaining files; all object URLs released on clear');

  // Process details are enabled by default. A batch archive must retain each
  // PNG's own diagnostics, not just the currently previewed item's ZIP.
  await page.check('#debug');
  await page.setInputFiles('#file-input', [image('debug-a.png'), image('debug-b.png')]);
  await page.click('#run');
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelectorAll('.batch-item[data-state="done"]').length === 2);
  const diagnosticArchive = await downloadFrom('#batch-download', 'batch-with-process.zip');
  const diagnosticEntries = unzipStored(diagnosticArchive.bytes);
  assert.deepEqual(Object.keys(diagnosticEntries).sort(), ['debug-a.png', 'debug-b.png', 'debug/debug-a.zip', 'debug/debug-b.zip']);
  for (const stem of ['debug-a', 'debug-b']) {
    const nested = unzipStored(diagnosticEntries[`debug/${stem}.zip`]);
    const prefix = `output/debug/${stem}/`;
    const info = JSON.parse(new TextDecoder().decode(nested[prefix + 'info.json']));
    assert.deepEqual(info.grid.output_size, [3, 2]);
    assert.equal(typeof info.heuristic_confidence, 'number');
    assert.ok(Number.isFinite(info.timings_seconds.total));
    assert.equal(typeof info.diagnostics, 'object');
    for (const name of ['grid.png', 'fft.png', 'edges.png']) {
      assert.ok(nested[prefix + name]?.byteLength > 8, `${stem} should include ${name}`);
      const decoded = await decodePng(nested[prefix + name]);
      assert.ok(decoded.width > 0 && decoded.height > 0);
    }
  }
  await page.click('#batch-clear');
  assert.equal(await page.evaluate(() => liveURLs.size), 0);
  assert.deepEqual(pageErrors, []);
  checks.push('default process details: two per-image diagnostic ZIPs include valid grid/FFT/edges PNGs and score metadata');
  console.log(JSON.stringify({ pass: true, checks, screenshots: output }, null, 2));
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
