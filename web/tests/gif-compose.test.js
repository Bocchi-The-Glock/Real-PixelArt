import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { composeGif, prepareGifComposition } from '../core/gif-compose.js';
import { encodePng, decodePng } from '../core/tools.js';
import { readGifMetadata } from '../core/gif-metadata.js';

const red = [240, 30, 50, 255], blue = [20, 70, 230, 255], clear = [0, 0, 0, 0];
function solid(width, height, color) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(color, i);
  return { width, height, data, has_alpha: true };
}
function pixel(composition, frame, x, y) {
  const index = composition.frames[frame].data[y * composition.width + x];
  return index ? [...composition.palette[index - 1], 255] : clear;
}
function headerOnly(width, height) {
  const bytes = new Uint8Array(33), view = new DataView(bytes.buffer);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  view.setUint32(8, 13); view.setUint32(12, 0x49484452);
  view.setUint32(16, width); view.setUint32(20, height);
  return bytes;
}

test('different frame sizes are centered without resampling and keep selection order', () => {
  const output = prepareGifComposition([solid(3, 1, red), solid(1, 3, blue)]);
  assert.deepEqual([output.width, output.height], [3, 3]);
  assert.deepEqual(output.durations, [100, 100]);
  assert.equal(output.loop, 0);
  for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) {
    assert.deepEqual(pixel(output, 0, x, y), y === 1 ? red : clear);
    assert.deepEqual(pixel(output, 1, x, y), x === 1 ? blue : clear);
  }
});

test('integer scale enlarges both pixels and padding with nearest-neighbor replication', () => {
  const output = prepareGifComposition([solid(3, 1, red), solid(1, 3, blue)], { scale: 3, duration: 240 });
  assert.deepEqual([output.width, output.height], [9, 9]);
  assert.deepEqual(output.durations, [240, 240]);
  for (let y = 0; y < 9; y++) for (let x = 0; x < 9; x++) {
    assert.deepEqual(pixel(output, 0, x, y), y >= 3 && y < 6 ? red : clear);
    assert.deepEqual(pixel(output, 1, x, y), x >= 3 && x < 6 ? blue : clear);
  }
  assert.equal(prepareGifComposition([solid(1, 1, red)], { scale: 16 }).width, 16);
});

test('GIF transparency clears invisible RGB and preserves the 128 alpha boundary', () => {
  const source = solid(3, 1, red);
  source.data.set([255, 255, 0, 127], 0);
  source.data.set([20, 70, 230, 128], 4);
  source.data.set([255, 0, 255, 0], 8);
  const output = prepareGifComposition([source]);
  assert.deepEqual(output.palette, [blue.slice(0, 3)]);
  assert.deepEqual(pixel(output, 0, 0, 0), clear);
  assert.deepEqual(pixel(output, 0, 1, 0), blue);
  assert.deepEqual(pixel(output, 0, 2, 0), clear);
  const transparent = prepareGifComposition([solid(2, 2, [13, 25, 36, 0])]);
  assert.deepEqual(transparent.palette, []);
  assert.ok(transparent.frames[0].data.every(value => value === 0));
});

test('composition has a deterministic shared palette of at most 255 visible colours', () => {
  const make = () => Array.from({ length: 2 }, (_, frame) => {
    const image = solid(256, 1, red);
    for (let x = 0; x < 256; x++) image.data.set([x, frame * 130, (x * 7) % 256, 255], x * 4);
    return image;
  });
  const first = prepareGifComposition(make()), second = prepareGifComposition(make());
  assert.ok(first.palette.length > 1 && first.palette.length <= 255);
  assert.deepEqual(first, second);
  for (const frame of first.frames) assert.ok(frame.data.every(index => index > 0 && index <= first.palette.length));
});

test('PNG composition preserves input bytes and produces GIF timing, loop and frame count', async () => {
  const inputs = await Promise.all([encodePng(solid(3, 1, red)), encodePng(solid(1, 3, blue))]);
  const saved = inputs.map(bytes => bytes.slice()), progress = [];
  const { gif, meta } = await composeGif(inputs, { duration: 120, scale: 2 }, (...values) => progress.push(values));
  assert.deepEqual(inputs, saved);
  assert.deepEqual(progress, [[1, 2], [2, 2]]);
  const container = readGifMetadata(gif);
  assert.deepEqual([container.width, container.height, container.frameCount], [6, 6, 2]);
  assert.deepEqual(container.durations, [120, 120]);
  assert.equal(container.loop, 0);
  assert.deepEqual([meta.width, meta.height, meta.frames, meta.duration_ms, meta.scale], [6, 6, 2, 240, 2]);
});

test('one restored PNG exports as one GIF frame without changing native dimensions', async () => {
  const input = await encodePng(solid(7, 5, blue));
  const { gif } = await composeGif([input]);
  const metadata = readGifMetadata(gif);
  assert.deepEqual([metadata.width, metadata.height, metadata.frameCount], [7, 5, 1]);
});

test('invalid selection, timing and scale fail explicitly', async () => {
  for (const inputs of [[], Array(51).fill(headerOnly(1, 1)), null]) {
    await assert.rejects(composeGif(inputs), /between 1 and 50/);
  }
  const input = await encodePng(solid(1, 1, red));
  for (const duration of [0, 5, 15, 60010, NaN]) await assert.rejects(composeGif([input], { duration }), /duration/);
  for (const scale of [0, 1.5, 17, NaN]) await assert.rejects(composeGif([input], { scale }), /scale/);
  await assert.rejects(composeGif([new Uint8Array(2)]), /restored PNG/);
});

test('pixel budgets are checked from PNG headers before decoding or allocating frame arrays', async () => {
  // These deliberately have no compressed pixel data; a decoder must not get
  // as far as reporting the missing IDAT/CRC when a size limit already fails.
  await assert.rejects(composeGif([headerOnly(2001, 2000)]), /pixels per frame/);
  await assert.rejects(composeGif(Array(50).fill(headerOnly(600, 600))), /total pixel limit/);
  await assert.rejects(composeGif([headerOnly(300, 300)], { scale: 16 }), /pixels per frame/);
  // Individual strips are tiny, but their common padded canvas is not.
  await assert.rejects(composeGif([headerOnly(3000, 1), headerOnly(1, 3000)]), /pixels per frame/);
  await assert.rejects(composeGif([headerOnly(0, 10)]), /dimensions/);
});

test('worker composition transfers one encoded GIF and reports errors without hanging', async () => {
  const previousSelf = globalThis.self, previousFetch = globalThis.fetch;
  const posted = [];
  try {
    globalThis.self = { postMessage(message, transfers = []) { posted.push({ message, transfers }); } };
    globalThis.fetch = async url => ({ ok: true, json: async () => JSON.parse(await readFile(new URL(`../${url}`, import.meta.url), 'utf8')) });
    await import('../worker.js');
    const png = await encodePng(solid(3, 2, red));
    await self.onmessage({ data: { type: 'compose-gif', id: 1, images: [png.buffer], duration: 200, scale: 4 } });
    const reply = posted.at(-1);
    assert.equal(reply.message.type, 'composed-gif');
    assert.deepEqual(reply.transfers, [reply.message.gif]);
    assert.deepEqual([reply.message.meta.width, reply.message.meta.height], [12, 8]);
    await self.onmessage({ data: { type: 'compose-gif', id: 2, images: [] } });
    assert.equal(posted.at(-1).message.type, 'error');
    assert.match(posted.at(-1).message.message, /between 1 and 50/);
    // Static PNG also follows the frame-export path without an ImageDecoder.
    await self.onmessage({ data: { type: 'export-frame', id: 3, bytes: png.buffer, frame: 0, scale: 3 } });
    const exported = posted.at(-1);
    assert.equal(exported.message.type, 'export');
    const decoded = await decodePng(exported.message.output);
    assert.deepEqual([decoded.width, decoded.height], [9, 6]);
  } finally { globalThis.self = previousSelf; globalThis.fetch = previousFetch; }
});
