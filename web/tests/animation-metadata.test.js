import assert from 'node:assert/strict';
import test from 'node:test';
import { readAnimationMetadata } from '../core/animation-metadata.js';
import { decodeImage, openFrames } from '../core/tools.js';
import { animatedWebpBase64, lossyWebpBase64, animatedWebpExpected } from './webp-fixture.js';
import { animatedGifBase64 } from './gif-fixture.js';

const fixture = () => new Uint8Array(Buffer.from(animatedWebpBase64, 'base64'));
function chunks(bytes) {
  const result = [];
  for (let at = 12; at < bytes.length;) {
    const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(at + 4, true);
    result.push({ at, kind: Buffer.from(bytes.subarray(at, at + 4)).toString(), size });
    at += 8 + size + (size & 1);
  }
  return result;
}
const u24 = (bytes, at, value) => { bytes[at] = value & 255; bytes[at + 1] = (value >> 8) & 255; bytes[at + 2] = (value >> 16) & 255; };
function withDecoder(codec, run) {
  const original = globalThis.ImageDecoder;
  globalThis.ImageDecoder = codec;
  return Promise.resolve().then(run).finally(() => {
    if (original === undefined) delete globalThis.ImageDecoder;
    else globalThis.ImageDecoder = original;
  });
}

test('animation metadata follows file signatures and preserves WebP source timing and repeat meaning', () => {
  const metadata = readAnimationMetadata(fixture());
  assert.deepEqual(metadata, { format: 'WEBP', mime: 'image/webp', width: 8, height: 6,
    frameCount: 3, durations: [0, 15, 80], loop: 1, sourceLoop: 2 });
  assert.equal(readAnimationMetadata(Buffer.from(animatedGifBase64, 'base64')).format, 'GIF');
  assert.deepEqual(readAnimationMetadata(Buffer.from(lossyWebpBase64, 'base64')).durations, [80, 120, 160]);
  const anim = chunks(fixture()).find(chunk => chunk.kind === 'ANIM');
  for (const [sourceLoop, loop] of [[0, 0], [1, null], [2, 1], [65535, 65534]]) {
    const bytes = fixture(); new DataView(bytes.buffer).setUint16(anim.at + 12, sourceLoop, true);
    assert.equal(readAnimationMetadata(bytes).loop, loop);
  }
});

test('static WebP and ordinary static signatures do not enter the animation path', () => {
  const staticWebp = fixture(); staticWebp[20] &= ~2;
  assert.equal(readAnimationMetadata(staticWebp), null);
  for (const bytes of [new Uint8Array(), new Uint8Array([255, 216]), new Uint8Array([137, 80, 78, 71]),
    Buffer.from('RIFF\0\0\0\0WEBPVP8 ')]) assert.equal(readAnimationMetadata(bytes), null);
});

test('animated WebP rejects truncated chunks, invalid rectangles and inconsistent compressed dimensions', () => {
  const original = fixture(), frame = chunks(original).find(chunk => chunk.kind === 'ANMF');
  for (let length = 21; length < original.length; length++) {
    assert.throws(() => readAnimationMetadata(original.subarray(0, length)), /Damaged animated WebP/);
  }
  let bytes = fixture(); new DataView(bytes.buffer).setUint32(frame.at + 4, 0xffffffff, true);
  assert.throws(() => readAnimationMetadata(bytes), /chunk/);
  bytes = fixture(); u24(bytes, frame.at + 8, 100);
  assert.throws(() => readAnimationMetadata(bytes), /rectangle/);
  bytes = fixture(); u24(bytes, frame.at + 8 + 6, 0);
  assert.throws(() => readAnimationMetadata(bytes), /bitstream dimensions/);
  bytes = fixture(); bytes[12] = 88; // invalid VP8X is not claimed as a supported animation
  assert.equal(readAnimationMetadata(bytes), null);
});

test('WebP source limits are enforced before creating a browser decoder', async () => {
  let constructed = false;
  await withDecoder(class { constructor() { constructed = true; } }, async () => {
    const oversized = fixture(); u24(oversized, 24, 4095); u24(oversized, 27, 4095);
    assert.throws(() => readAnimationMetadata(oversized), /limit/);
    await assert.rejects(openFrames(oversized), /limit/);
    await assert.rejects(decodeImage(oversized, 0), /limit/);
    const bytes = fixture(), frame = chunks(bytes).find(chunk => chunk.kind === 'ANMF');
    const one = bytes.subarray(frame.at, frame.at + 8 + frame.size + (frame.size & 1));
    const repeated = new Uint8Array(frame.at + one.length * 241);
    repeated.set(bytes.subarray(0, frame.at));
    for (let i = 0; i < 241; i++) repeated.set(one, frame.at + one.length * i);
    new DataView(repeated.buffer).setUint32(4, repeated.length - 8, true);
    await assert.rejects(openFrames(repeated), /240/);
    assert.equal(constructed, false);
  });
});

test('animated WebP asks for a frame and decodes explicit frames with the real MIME type', async () => {
  let framesClosed = 0, codecsClosed = 0;
  const requests = [];
  await withDecoder(class {
    constructor(options) { assert.equal(options.type, 'image/webp'); }
    async decode(options) {
      requests.push(options.frameIndex);
      return { image: { format: 'RGBA', visibleRect: { width: 8, height: 6 },
        async copyTo(destination) { destination.set(animatedWebpExpected[options.frameIndex]); },
        close() { framesClosed++; } } };
    }
    close() { codecsClosed++; }
  }, async () => {
    await assert.rejects(decodeImage(fixture()), error => error.code === 'multi_frame' && error.frames === 3 && error.format === 'WEBP');
    const image = await decodeImage(fixture(), 2);
    assert.deepEqual([...image.data], animatedWebpExpected[2]);
    assert.deepEqual(image.metadata, { format: 'WEBP', frames: 3, selected_frame: 2, selection: 'explicit frame' });
    assert.deepEqual(requests, [2]);
    assert.equal(framesClosed, 1); assert.equal(codecsClosed, 1);
    for (const frame of [-1, 3, 1.5, Infinity]) await assert.rejects(decodeImage(fixture(), frame), /outside/);
  });
});

test('WebP providers normalize only GIF timing precision and release every decoded frame', async () => {
  let closed = 0, framesClosed = 0;
  const progress = [];
  await withDecoder(class {
    tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 3 } };
    constructor(options) { assert.equal(options.type, 'image/webp'); }
    async decode({ frameIndex }) {
      return { image: { format: 'RGBA', visibleRect: { width: 8, height: 6 },
        async copyTo(destination) { destination.set(animatedWebpExpected[frameIndex]); }, close() { framesClosed++; } } };
    }
    close() { closed++; }
  }, async () => {
    const source = await openFrames(fixture(), (done, total) => progress.push([done, total]));
    assert.deepEqual(source.durations, [0, 20, 80]);
    assert.deepEqual(source.sourceDurations, [0, 15, 80]);
    assert.equal(source.loop, 1); assert.equal(source.sourceLoop, 2);
    for (let i = 0; i < 3; i++) assert.deepEqual([...(await source.getFrame(i)).data], animatedWebpExpected[i]);
    await assert.rejects(source.getFrame(3), /outside/);
    source.close(); source.close();
    assert.equal(closed, 1); assert.equal(framesClosed, 3);
    assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
    await assert.rejects(source.getFrame(0), /closed/);
  });
});

test('WebP decoder failures, missing support and delays too long for GIF fail explicitly', async () => {
  await withDecoder(undefined, async () => {
    await assert.rejects(openFrames(fixture()), /ImageDecoder/);
    await assert.rejects(decodeImage(fixture(), 0), /ImageDecoder/);
  });
  let closed = 0;
  await withDecoder(class {
    tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 1 } };
    close() { closed++; }
  }, async () => {
    await assert.rejects(openFrames(fixture()), /frame count/);
    assert.equal(closed, 1);
    const bytes = fixture(), frame = chunks(bytes).find(chunk => chunk.kind === 'ANMF');
    u24(bytes, frame.at + 8 + 12, 655351);
    await assert.rejects(openFrames(bytes), /GIF limit/);
    assert.equal(closed, 1);
  });
});
