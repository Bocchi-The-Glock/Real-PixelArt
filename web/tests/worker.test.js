/**
 * Worker protocol regression tests.
 *
 * The worker is the only place where the browser and the desktop shells meet
 * the engine, so its message contract (which buffers are sent, which are shared
 * and which are transferred exactly once) is worth pinning down. The worker
 * script has no exports, so it is driven the way a Worker would drive it:
 * a `self` shim plus a `fetch` shim that serves the real local resources.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from '../core/tools.js';
import { animatedGifBase64 } from './gif-fixture.js';

const web = join(dirname(fileURLToPath(import.meta.url)), '..');
const posted = [];

globalThis.self = {
  postMessage(message, transfers = []) { posted.push({ message, transfers }); },
  onmessage: null,
};
globalThis.fetch = async url => {
  const contents = await readFile(join(web, String(url)), 'utf8');
  return { ok: true, status: 200, json: async () => JSON.parse(contents) };
};
await import('../worker.js');

function buffer(bytes) { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); }

/** 16x16 source with 2x2 cells: exact grid evidence, eight distinct colours. */
function gridPng() {
  const width = 16, height = 16, data = new Uint8Array(width * height * 4);
  const palette = [[240, 60, 60], [60, 200, 120], [70, 110, 240], [250, 210, 70],
    [180, 80, 220], [40, 40, 40], [235, 235, 235], [120, 220, 220]];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const colour = palette[(Math.floor(y / 2) * 4 + Math.floor(x / 2) * 3) % palette.length];
    const at = (y * width + x) * 4;
    data[at] = colour[0]; data[at + 1] = colour[1]; data[at + 2] = colour[2]; data[at + 3] = 255;
  }
  return encodePng({ width, height, data, has_alpha: true });
}

let nextId = 0;
async function call(payload) {
  const id = ++nextId, before = posted.length;
  await globalThis.self.onmessage({ data: { ...payload, id } });
  // A request may stream `progress` messages; the terminal reply is the last one.
  const replies = posted.slice(before).filter(entry => entry.message.id === id);
  assert.ok(replies.length >= 1, 'at least one reply per request');
  const reply = replies.at(-1);
  assert.notEqual(reply.message.type, 'progress', 'the terminal reply is not progress');
  return reply;
}

const source = buffer(await gridPng());

test('init reports the resource manifest and palette catalogue', async () => {
  const { message } = await call({ type: 'init' });
  assert.equal(message.type, 'ready');
  assert.ok(message.manifest.palettes.length >= 9);
  assert.equal(message.manifest.engine, 'javascript');
});

test('one process request preserves static buffers and transfers each buffer once', async () => {
  const { message, transfers } = await call({
    type: 'process', bytes: source, request: { name: 'grid.png', config: {} },
  });
  assert.equal(message.type, 'result');
  // No colour limit requested: native, base and output are the same bytes.
  assert.deepEqual(message.base, message.native);
  assert.deepEqual(message.output, message.native);
  assert.equal(new Set(transfers).size, transfers.length, 'no duplicate transferables');
  const decoded = await decodePng(message.native);
  assert.deepEqual([decoded.width, decoded.height], [8, 8]);
  assert.deepEqual(message.meta.grid.output_size, [8, 8]);
  assert.equal(message.meta.name, 'grid.png');
});

test('colour limits keep a separate recolour source', async () => {
  const { message } = await call({
    type: 'process', bytes: source, request: { name: 'grid.png', config: { colors: 4 } },
  });
  assert.equal(message.meta.color_processing.applied, true);
  assert.notEqual(message.base, message.native, 'recolouring starts from the uncoloured image');
  assert.ok(message.meta.color_processing.output_colors <= 4);
});

test('export scales the native image without rerunning the grid search', async () => {
  const initial = await call({ type: 'process', bytes: source, request: { name: 'grid.png', config: {} } });
  const { message } = await call({ type: 'export', bytes: new Uint8Array(initial.message.native), scale: 3 });
  const decoded = await decodePng(message.output);
  assert.deepEqual([decoded.width, decoded.height], [24, 24]);
});

test('recolor answers with a recoloured native image', async () => {
  const processed = await call({ type: 'process', bytes: source, request: { name: 'grid.png', config: {} } });
  const { message } = await call({
    type: 'recolor', bytes: new Uint8Array(processed.message.base), settings: { colors: 3, color_mode: 'natural' },
  });
  assert.equal(message.type, 'recolor');
  const decoded = await decodePng(message.native);
  assert.deepEqual([decoded.width, decoded.height], [8, 8]);
  assert.ok(message.meta.color_processing.output_colors <= 3);
});

test('a second request while busy is rejected instead of interleaving', async () => {
  const first = globalThis.self.onmessage({ data: { type: 'process', id: 'busy-a', bytes: source, request: { config: {} } } });
  const started = posted.length;
  await globalThis.self.onmessage({ data: { type: 'process', id: 'busy-b', bytes: source, request: { config: {} } } });
  const rejected = posted.slice(started).filter(entry => entry.message.id === 'busy-b');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].message.type, 'error');
  assert.match(rejected[0].message.message, /already running/i);
  await first;
});

test('unknown operations fail with a message instead of hanging', async () => {
  const { message } = await call({ type: 'nonsense' });
  assert.equal(message.type, 'error');
  assert.match(message.message, /unknown operation/i);
});

test('a multi-frame GIF reaches the UI as a structured frame request', async () => {
  const gif = buffer(Buffer.from(animatedGifBase64, 'base64'));
  const { message } = await call({ type: 'process', bytes: gif, request: { name: 'anim.gif', config: {} } });
  assert.equal(message.type, 'error');
  assert.equal(message.code, 'multi_frame');
  assert.equal(message.frames, 3);
});

test('a still image sent as an animation yields a one-frame GIF', async () => {
  // No browser decoder is needed: a still frame goes through the existing path,
  // and the animation branch still has to produce a valid GIF.
  const { message } = await call({ type: 'animation', bytes: source,
    request: { name: 'grid.png', config: {}, scale: 1 } });
  assert.equal(message.type, 'animation', message.message);
  assert.equal(message.meta.frames, 1);
  assert.equal(message.meta.name, 'grid.gif');
  assert.equal(message.meta.scale, 1);
  const bytes = new Uint8Array(message.gif);
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a');
  assert.equal(bytes[bytes.length - 1], 0x3b, 'trailer');
});

test('an animation scale outside 1x and 2x is rejected', async () => {
  const { message } = await call({ type: 'animation', bytes: source,
    request: { name: 'grid.png', config: {}, scale: 4 } });
  assert.equal(message.type, 'error');
  assert.match(message.message, /scale must be 1 or 2/);
});

test('a fixed output size reaches the animation export', async () => {
  // The escape hatch for material where detection abstains: the configured cell
  // count must survive the animation branch and land in the GIF header.
  const { message } = await call({ type: 'animation', bytes: source,
    request: { name: 'grid.png', config: { target_size: [8, 8] }, scale: 2 } });
  assert.equal(message.type, 'animation', message.message);
  assert.deepEqual([message.meta.width, message.meta.height], [16, 16]);
  const view = new DataView(message.gif);
  assert.equal(view.getUint16(6, true), 16, 'GIF logical width');
  assert.equal(view.getUint16(8, true), 16, 'GIF logical height');
});
