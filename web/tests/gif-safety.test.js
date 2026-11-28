import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { readGifMetadata } from '../core/gif-metadata.js';
import { checkSequenceLimits } from '../core/gif-limits.js';
import { encodeGif } from '../core/gif-encode.js';
import { openFrames, decodeImage } from '../core/tools.js';
import { indexFrames, pixelizeSequence } from '../core/sequence.js';
import { pixelize } from '../core/pipeline.js';

const frame = { width: 1, height: 1, data: new Uint8Array([1]) };
const palette = [[1, 2, 3]];
const encode = (extra = {}) => encodeGif({ width: 1, height: 1, frames: [frame], palette, ...extra });
const libraries = JSON.parse(fs.readFileSync(new URL('../core/palettes.json', import.meta.url), 'utf8'));

test('GIF encoder validates dimensions, data, palette indices and timing before writing', () => {
  for (const extra of [{ width: 0 }, { height: 65536 }, { width: NaN }, { width: 1.5 },
    { palette: [[-1, 2, 3]] }, { palette: [[1, 2, Infinity]] }, { palette: [[1, 2]] },
    { frames: [{ ...frame, data: new Uint8Array([2]) }] }, { frames: [{ ...frame, data: new Uint8Array() }] },
    { frames: [{ ...frame, width: 2 }] }, { durations: [NaN] }, { durations: [-1] },
    { durations: [655351] }, { durations: [15] }, { durations: [1, 2] }, { loop: -1 }, { loop: 65536 }, { loop: 0.5 }]) {
    assert.throws(() => encode(extra));
  }
  assert.equal(readGifMetadata(encode({ durations: [10], loop: 65535 })).loop, 65535);
});

test('GIF parser rejects every truncated prefix and illegal frame rectangles', () => {
  const gif = encode({ durations: [10], loop: 3 });
  for (let size = 0; size < gif.length; size++) assert.throws(() => readGifMetadata(gif.subarray(0, size)), /GIF|frame|dimension/i);
  const rectangle = encode();
  rectangle[28] = 1; // first image descriptor x = 1 on a 1-pixel logical screen
  assert.throws(() => readGifMetadata(rectangle), /rectangle/);
});

test('GIF loop parsing skips local palettes and multi-block application/comment extensions', () => {
  const gif = encode({ durations: [10] });
  gif[36] = 0x80; // image descriptor local palette flag
  const localTable = Uint8Array.from([0, 0, 0, 1, 2, 3]);
  const extension = [0x21, 0xff, 11, ...Buffer.from('NETSCAPE2.0'), 3, 1, 7, 0, 0];
  const comment = [0x21, 0xfe, 1, 65, 2, 66, 67, 0];
  const lateLoop = Uint8Array.from([...gif.subarray(0, 37), ...localTable, ...gif.subarray(37, -1), ...comment, ...extension, 0x3b]);
  assert.deepEqual(readGifMetadata(lateLoop), { width: 1, height: 1, frameCount: 1, durations: [10], loop: 7 });
});

test('GIF input budgets are enforced before constructing a browser decoder', async () => {
  const original = globalThis.ImageDecoder;
  let constructed = false;
  globalThis.ImageDecoder = class { constructor() { constructed = true; } };
  try {
    const large = encode(); large[6] = 255; large[7] = 255; large[8] = 255; large[9] = 255;
    await assert.rejects(openFrames(large), /limit/);
    await assert.rejects(decodeImage(large, 0), /limit/);
    assert.equal(constructed, false);
  } finally { if (original === undefined) delete globalThis.ImageDecoder; else globalThis.ImageDecoder = original; }
});

test('decoder initialization and frame-copy failures release resources and preserve container delays', async () => {
  const original = globalThis.ImageDecoder;
  let closed = 0, frameClosed = 0;
  const gif = encode({ frames: [frame, frame], durations: [0, 10] });
  try {
    globalThis.ImageDecoder = class {
      tracks = { ready: Promise.reject(new Error('track failure')) };
      close() { closed++; }
    };
    await assert.rejects(openFrames(gif), /track failure/);
    assert.equal(closed, 1);
    globalThis.ImageDecoder = class {
      tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 2 } };
      async decode() { return { image: { format: 'RGBA', visibleRect: { width: 1, height: 1 }, duration: 100000,
        async copyTo() { throw new Error('copy failure'); }, close() { frameClosed++; } } }; }
      close() { closed++; }
    };
    const provider = await openFrames(gif);
    try {
      assert.deepEqual(provider.durations, [0, 10]);
      await assert.rejects(provider.getFrame(0), /copy failure/);
      await assert.rejects(provider.getFrame(2), /outside/);
    } finally { provider.close(); provider.close(); }
    assert.equal(frameClosed, 1); assert.equal(closed, 2);
    await assert.rejects(provider.getFrame(0), /closed/);
  } finally { if (original === undefined) delete globalThis.ImageDecoder; else globalThis.ImageDecoder = original; }
});

test('sequence rejects invalid providers and output budgets without allocating output', async () => {
  let calls = 0;
  const source = { frameCount: 20, width: 1000, height: 1000, getFrame() { calls++; throw new Error('unexpected decode'); } };
  await assert.rejects(pixelizeSequence(source, { target_size: [1000, 1000] }), /16000000/);
  assert.equal(calls, 0);
  assert.throws(() => checkSequenceLimits(241, 1, 1), /240/);
  assert.throws(() => checkSequenceLimits(240, 1000, 1000), /64000000/);
  assert.throws(() => indexFrames([{ width: 2000, height: 2000 }], palette, 2), /limit/);
  const rgba = { width: 1, height: 1, data: new Uint8Array([1, 2, 3, 255]) };
  assert.throws(() => indexFrames([rgba], [], 1), /missing/);
  assert.throws(() => indexFrames([rgba], palette, 0), /scale/);
  await assert.rejects(pixelizeSequence({ frames: [rgba, { ...rgba, width: 2 }] }), /consistent/);
  await assert.rejects(pixelizeSequence({ frames: [rgba], durations: [NaN] }), /durations/);
  await assert.rejects(pixelizeSequence({ frames: [rgba], durations: '100' }), /durations/);
});

test('too many restored colours fail before fitting a large palette', async () => {
  const width = 257, height = 256, data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([i >>> 16, (i >>> 8) & 255, i & 255, 255], i * 4);
  await assert.rejects(pixelizeSequence({ frames: [{ width, height, data }] },
    { target_size: [width, height], colors: 16 }), /65536 unique colour limit/);
});

test('one-frame sequences preserve static pixels for fixed targets, library colour reduction and alpha', async () => {
  const data = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; i++) data.set([i, (i * 17) & 255, (i * 31) & 255, i % 3 ? 255 : 180], i * 4);
  const source = { width: 16, height: 16, data, has_alpha: true };
  for (const options of [{ target_size: [8, 8] }, { colors: 8, palette: 'DMC436' },
    { target_size: [8, 8], colors: 8, palette: 'MARD24', no_semitransparent: true }]) {
    const single = pixelize(source, options, libraries);
    const sequence = await pixelizeSequence({ frames: [source] }, options, libraries);
    assert.deepEqual(sequence.frames[0].data, single.image.data);
    assert.deepEqual(sequence.grid, single.grid);
  }
});

test('GIF palettes cap static colour settings explicitly and export transparent pixels as index zero', async () => {
  const rgba = { width: 2, height: 1, data: new Uint8Array([20, 30, 40, 255, 20, 30, 40, 127]) };
  const result = await pixelizeSequence({ frames: [rgba] }, { colors: 512, target_size: [2, 1] }, libraries);
  assert.ok(result.diagnostics.warnings.some(message => message.includes('255')));
  assert.deepEqual([...indexFrames([rgba], [[20, 30, 40]])[0].data], [1, 0]);
});
