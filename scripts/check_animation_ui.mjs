/** Browser acceptance checks for animated imports, frame export and GIF assembly.
 * Run: node scripts/check_animation_ui.mjs (development-only Playwright + Chrome).
 * PLAYWRIGHT_MODULE and BROWSER_CHANNEL override local browser tooling.
 */
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodePng, decodePng } from '../web/core/tools.js';
import { readGifMetadata } from '../web/core/gif-metadata.js';
import { animatedGifBase64 } from '../web/tests/gif-fixture.js';
import { animatedWebpBase64 } from '../web/tests/webp-fixture.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const web = resolve(root, 'web'), output = resolve(root, 'build/animation-ui');
const require = createRequire(import.meta.url);
let playwright;
if (process.env.PLAYWRIGHT_MODULE) playwright = await import(pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href);
else {
  try { playwright = require('playwright'); }
  catch { playwright = require(resolve(root, '../.web-test-tools/node_modules/playwright')); }
}
const { chromium } = playwright.default || playwright;
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml' };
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
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.animationSent = []; window.animationReplies = [];
    const BaseWorker = Worker;
    window.Worker = class extends BaseWorker {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (data.type !== 'progress') animationReplies.push({ type: data.type, meta: data.meta, code: data.code, message: data.message,
            gif: data.type === 'animation' ? Array.from(new Uint8Array(data.gif)) : undefined });
        });
      }
      postMessage(data, ...args) {
        animationSent.push({ type: data.type, name: data.request?.name, frame: data.frame,
          indices: data.indices, duration: data.duration });
        return super.postMessage(data, ...args);
      }
    };
    window.liveURLs = new Set();
    const make = URL.createObjectURL, revoke = URL.revokeObjectURL;
    URL.createObjectURL = (...args) => { const url = make(...args); liveURLs.add(url); return url; };
    URL.revokeObjectURL = url => { liveURLs.delete(url); revoke(url); };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.getElementById('status').dataset.engineState === 'ready');
  assert.equal(await page.locator('#debug').isChecked(), false);
  await page.click('.advanced > summary'); await page.check('#debug'); await page.click('#reset');
  assert.equal(await page.locator('#debug').isChecked(), false, 'Reset keeps process details off');
  async function fixedSize() {
    await page.check('#target-size-enabled'); await page.fill('#target-width', '4'); await page.fill('#target-height', '3');
  }
  async function generate() {
    const before = await page.evaluate(() => animationReplies.length);
    await page.click('#run');
    await page.waitForFunction(start => !document.getElementById('run').disabled
      && animationReplies.slice(start).some(reply => ['result', 'animation', 'error'].includes(reply.type)), before);
  }
  async function downloadFrom(selector, destination) {
    let download;
    try { [download] = await Promise.all([page.waitForEvent('download'), page.click(selector)]); }
    catch (error) {
      throw new Error(`${selector}: ${await page.locator('#status').innerText()}\n${JSON.stringify(await page.evaluate(() => animationReplies.slice(-3)))}`, { cause: error });
    }
    await download.saveAs(resolve(output, destination));
    return { name: download.suggestedFilename(), bytes: new Uint8Array(await readFile(resolve(output, destination))) };
  }
  async function gifFrames(bytes) {
    return page.evaluate(async bytes => {
      const { openFrames } = await import('./core/tools.js');
      const opened = await openFrames(Uint8Array.from(bytes)), frames = [];
      try { for (let i = 0; i < opened.frameCount; i++) frames.push(Array.from((await opened.getFrame(i)).data)); }
      finally { opened.close(); }
      return frames;
    }, Array.from(bytes));
  }
  async function openAnimationPicker(selector = '#download-gif') {
    await page.click(selector);
    await page.locator('#gif-dialog').waitFor({ state: 'visible' });
    await page.waitForFunction(() => [...document.querySelectorAll('.gif-frame-thumbnail')]
      .every(image => image.complete && image.naturalWidth > 0));
    assert.equal(await page.locator('.gif-frame-card').count(), 3);
    assert.equal(await page.locator('#gif-keep-timing-row').isVisible(), true);
    assert.equal(await page.locator('#gif-keep-timing').isChecked(), true);
    assert.equal(await page.locator('#gif-duration').isDisabled(), true);
    assert.deepEqual(await page.locator('.gif-frame-name').allTextContents(), ['Frame 1', 'Frame 2', 'Frame 3']);
    assert.ok(await page.locator('.gif-frame-thumbnail').evaluateAll(images => images.every(image =>
      image.naturalWidth <= 128 && image.naturalHeight <= 128)));
  }
  const webp = Buffer.from(animatedWebpBase64, 'base64'), gif = Buffer.from(animatedGifBase64, 'base64');
  await page.setInputFiles('#file-input', { name: 'bocchi.gif', mimeType: 'image/gif', buffer: webp });
  await page.waitForFunction(() => document.getElementById('frame-total').textContent === '3 frames');
  assert.equal(await page.locator('#frame-row').isVisible(), true);
  assert.equal(await page.locator('#animation').isChecked(), true);
  await fixedSize(); await generate();
  assert.equal(await page.locator('#download').innerText(), 'Download PNG');
  const originalGif = new Uint8Array(await page.evaluate(() => animationReplies.findLast(reply => reply.type === 'animation').gif));
  await openAnimationPicker();
  assert.match(await page.locator('.gif-frame-size').first().innerText(), /4 × 3.*0 ms/);
  await page.click('#gif-select-none');
  assert.equal(await page.locator('#gif-dialog-confirm').isDisabled(), true);
  await page.click('#gif-select-all');
  await page.screenshot({ path: resolve(output, 'desktop-gif-frames.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('#gif-dialog').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1));
  await page.screenshot({ path: resolve(output, 'mobile-gif-frames.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1100 });
  const restored = await downloadFrom('#gif-dialog-confirm', 'webp-restored.gif');
  assert.equal(await page.locator('#gif-dialog').isVisible(), false);
  assert.equal(restored.name, 'bocchi.gif');
  assert.deepEqual(restored.bytes, originalGif, 'All frames with original timing reuse the original GIF byte for byte');
  const metadata = readGifMetadata(restored.bytes);
  assert.deepEqual([metadata.width, metadata.height, metadata.frameCount], [4, 3, 3]);
  assert.deepEqual(metadata.durations, [0, 20, 80]); assert.equal(metadata.loop, 1);
  const beforeFrame = await page.evaluate(() => animationSent.length);
  await page.fill('#frame', '2');
  assert.equal(await page.locator('#download').isDisabled(), false, 'Choosing a PNG export frame does not invalidate the GIF');
  const selected = await downloadFrom('#download', 'selected-frame.png');
  assert.match(selected.name, /\.png$/i);
  const framePng = await decodePng(selected.bytes), decodedAnimation = await gifFrames(restored.bytes);
  assert.deepEqual(Array.from(framePng.data), decodedAnimation[1]);
  assert.deepEqual(await page.evaluate(start => animationSent.slice(start).map(item => item.type), beforeFrame), ['export-frame']);
  checks.push('WebP named bocchi.gif: upload-time frame controls, animated restore, preserved timing/loop and PNG frame export without regeneration');

  const beforeSelection = await page.evaluate(() => animationSent.length);
  await openAnimationPicker();
  await page.locator('.gif-frame-choice input').nth(1).uncheck();
  await page.locator('.gif-frame-card').nth(2).locator('[data-move="earlier"]').click();
  const subset = await downloadFrom('#gif-dialog-confirm', 'selected-reordered.gif');
  const subsetMeta = readGifMetadata(subset.bytes);
  assert.deepEqual(subsetMeta.durations, [80, 0]); assert.equal(subsetMeta.loop, 1);
  assert.deepEqual(await gifFrames(subset.bytes), [decodedAnimation[2], decodedAnimation[0]]);
  assert.deepEqual(await page.evaluate(start => animationSent.slice(start).map(item => item.type), beforeSelection), ['gif-previews', 'select-gif']);
  assert.deepEqual(await page.evaluate(() => animationSent.findLast(item => item.type === 'select-gif').indices), [2, 0]);
  await openAnimationPicker();
  await page.uncheck('#gif-keep-timing');
  assert.equal(await page.locator('#gif-duration').isDisabled(), false);
  await page.fill('#gif-duration', '150');
  const uniform = await downloadFrom('#gif-dialog-confirm', 'uniform-timing.gif');
  assert.deepEqual(readGifMetadata(uniform.bytes).durations, [150, 150, 150]);
  assert.equal(readGifMetadata(uniform.bytes).loop, 1);
  assert.deepEqual(await gifFrames(uniform.bytes), decodedAnimation);
  const urlsBeforeCancel = await page.evaluate(() => liveURLs.size);
  let cancelledDownloads = 0;
  const countCancelled = () => cancelledDownloads++;
  page.on('download', countCancelled);
  const beforeCancel = await page.evaluate(() => animationSent.length);
  await openAnimationPicker(); await page.click('#gif-select-none');
  await page.keyboard.press('Escape');
  await page.waitForFunction(expected => liveURLs.size === expected, urlsBeforeCancel);
  assert.equal(await page.locator('#status').innerText(), 'Animation ready');
  assert.equal(await page.locator('#download-gif').isEnabled(), true);
  assert.equal(cancelledDownloads, 0); page.off('download', countCancelled);
  assert.deepEqual(await page.evaluate(start => animationSent.slice(start).map(item => item.type), beforeCancel), ['gif-previews']);
  await openAnimationPicker();
  assert.deepEqual((await downloadFrom('#gif-dialog-confirm', 'source-unchanged.gif')).bytes, originalGif);
  checks.push('GIF frame picker: original bytes preserved, selected/reordered frame pixels and durations match, uniform timing, cancellation and URL cleanup');

  await page.setInputFiles('#file-input', { name: 'actual.gif', mimeType: 'image/gif', buffer: gif });
  await page.waitForFunction(() => document.getElementById('frame-total').textContent === '3 frames');
  await page.uncheck('#animation'); await page.fill('#frame', '3'); await generate();
  const oneFrame = await downloadFrom('#download', 'source-frame3.png');
  const oneDecoded = await decodePng(oneFrame.bytes);
  assert.deepEqual([oneDecoded.width, oneDecoded.height], [4, 3]);
  assert.ok(Array.from(oneDecoded.data).every((value, index) => value === (index % 4 === 3 ? 255 : 240)));
  const singleGif = await downloadFrom('#download-gif', 'source-frame3.gif');
  assert.equal(readGifMetadata(singleGif.bytes).frameCount, 1);
  assert.equal(await page.locator('#gif-dialog').isVisible(), false);
  checks.push('A selected source GIF frame produces a PNG and can be downloaded directly as a one-frame GIF');

  async function solid(name, rgb, width = 12, height = 8) {
    const data = new Uint8Array(width * height * 4);
    for (let p = 0; p < data.length; p += 4) data.set([...rgb, 255], p);
    return { name, mimeType: 'image/png', buffer: Buffer.from(await encodePng({ width, height, data, has_alpha: false })) };
  }
  const red = await solid('red.png', [230, 30, 50]), blue = await solid('blue.png', [30, 60, 230], 8, 6);
  await page.setInputFiles('#file-input', red); await generate();
  const staticGif = await downloadFrom('#download-gif', 'single-static.gif');
  assert.deepEqual([readGifMetadata(staticGif.bytes).frameCount, await page.locator('#gif-dialog').isVisible()], [1, false]);
  await page.setInputFiles('#file-input', [red, blue, { name: 'walk.gif', mimeType: 'image/gif', buffer: gif },
    { name: 'walk.webp', mimeType: 'image/webp', buffer: webp }]);
  await generate();
  await page.waitForFunction(() => !document.getElementById('run').disabled && document.querySelectorAll('.batch-item[data-state="done"]').length === 4);
  await page.locator('.batch-select').nth(2).click();
  await page.waitForFunction(() => document.getElementById('frame-total').textContent === '3 frames');
  await openAnimationPicker();
  const batchGif = await downloadFrom('#gif-dialog-confirm', 'batch-gif.gif');
  assert.equal(readGifMetadata(batchGif.bytes).frameCount, 3);
  assert.equal(await page.locator('#gif-dialog').isVisible(), false);
  await page.locator('.batch-select').first().click();
  await openAnimationPicker('.batch-item:nth-child(4) .batch-item-download');
  assert.equal(await page.locator('#original-label').innerText(), 'walk.webp');
  const cardGif = await downloadFrom('#gif-dialog-confirm', 'batch-card-webp.gif');
  assert.deepEqual(readGifMetadata(cardGif.bytes).durations, [0, 20, 80]);
  assert.equal(readGifMetadata(cardGif.bytes).loop, 1);
  assert.equal(cardGif.name, 'walk (2).gif');
  await page.locator('.batch-select').first().click();
  const nativeBefore = await downloadFrom('#download', 'red-before.png');
  const beforeModalUrls = await page.evaluate(() => liveURLs.size);
  await page.click('#download-gif');
  await page.locator('#gif-dialog').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.gif-frame-card').count(), 2, 'Only completed static results belong in the assembly picker');
  assert.equal(await page.locator('#gif-keep-timing-row').isVisible(), false);
  await page.waitForFunction(() => [...document.querySelectorAll('.gif-frame-thumbnail')].every(image => image.complete && image.naturalWidth > 0));
  assert.equal(await page.locator('.gif-frame-thumbnail').evaluateAll(images => images.every(image => image.naturalWidth === 4)), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => liveURLs.size), beforeModalUrls);
  const beforeComposition = await page.evaluate(() => animationSent.length);
  await page.click('#download-gif');
  await page.click('#gif-select-none'); assert.equal(await page.locator('#gif-dialog-confirm').isDisabled(), true);
  await page.click('#gif-select-all');
  await page.locator('.gif-frame-card').nth(1).locator('[data-move="earlier"]').click();
  assert.equal(await page.locator('.gif-frame-name').first().innerText(), 'blue.png');
  await page.fill('#gif-duration', '200');
  await page.screenshot({ path: resolve(output, 'desktop-modal.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.locator('#gif-dialog').evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1));
  await page.screenshot({ path: resolve(output, 'mobile-modal.png'), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1100 });
  const composed = await downloadFrom('#gif-dialog-confirm', 'combined.gif');
  const compositeMetadata = readGifMetadata(composed.bytes);
  assert.deepEqual(compositeMetadata.durations, [200, 200]); assert.equal(compositeMetadata.loop, 0);
  const compositeFrames = await gifFrames(composed.bytes);
  assert.deepEqual(compositeFrames.map(frame => frame.slice(0, 4)), [[30, 60, 230, 255], [230, 30, 50, 255]]);
  assert.deepEqual(await page.evaluate(start => animationSent.slice(start).map(item => item.type), beforeComposition), ['compose-gif']);
  const nativeAfter = await downloadFrom('#download', 'red-after.png');
  assert.deepEqual((await decodePng(nativeBefore.bytes)).data, (await decodePng(nativeAfter.bytes)).data);
  await page.click('#batch-clear');
  await page.waitForFunction(() => liveURLs.size === 0);
  assert.deepEqual(errors, []);
  checks.push('Mixed static/GIF/WebP batch, thumbnail selection and order, exact composed frame colors/timing, unchanged PNG cache, modal cancellation and URL cleanup');
  console.log(JSON.stringify({ pass: true, checks, screenshots: output }, null, 2));
} finally {
  if (browser) await browser.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
