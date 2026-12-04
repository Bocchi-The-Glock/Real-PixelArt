import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { previewGifFrames, selectGifFrames } from '../core/gif-selection.js';
import { encodeGif } from '../core/gif-encode.js';
import { readGifMetadata } from '../core/gif-metadata.js';
import { decodePng } from '../core/tools.js';

const palette = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
function fixture(width = 6, height = 4, count = 3, loop = 2) {
  const frames = Array.from({ length: count }, (_, index) => ({ width, height,
    data: Uint8Array.from({ length: width * height }, (_, p) => p === 0 ? 0 : index % 3 + 1) }));
  const rgba = [];
  for (let frame = 0; frame < count; frame++) {
    rgba[frame] = new Uint8Array(width * height * 4);
    for (let p = 1; p < width * height; p++) rgba[frame].set([...palette[frame % 3], 255], p * 4);
  }
  const durations = Array.from({ length: count }, (_, i) => [0, 30, 90][i % 3]);
  return { width, height, frames, rgba, durations,
    bytes: encodeGif({ width, height, frames, palette, durations, loop }) };
}

async function decoded(source, run, failure = null) {
  const original = globalThis.ImageDecoder;
  const events = { indices: [], codecClosed: 0, framesClosed: 0, constructed: 0 };
  globalThis.ImageDecoder = class {
    tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: source.frames.length } };
    constructor(options) { events.constructed++; assert.equal(options.type, 'image/gif'); }
    async decode({ frameIndex }) {
      events.indices.push(frameIndex);
      return { image: { format: 'RGBA', visibleRect: { width: source.width, height: source.height },
        async copyTo(output) {
          if (failure?.index === frameIndex) throw new Error(failure.message);
          output.set(source.rgba[frameIndex]);
        }, close() { events.framesClosed++; } } };
    }
    close() { events.codecClosed++; }
  };
  try { await run(events); }
  finally { if (original === undefined) delete globalThis.ImageDecoder; else globalThis.ImageDecoder = original; }
}

test('GIF thumbnails retain original indices and timing while bounding decoded preview dimensions', async () => {
  const source = fixture(300, 150), progress = [];
  await decoded(source, async events => {
    const { items, meta } = await previewGifFrames(source.bytes, (...values) => progress.push(values));
    assert.deepEqual(items.map(item => item.index), [0, 1, 2]);
    assert.deepEqual(items.map(item => item.duration), [0, 30, 90]);
    assert.deepEqual(meta, { frames: 3, width: 300, height: 150, durations: [0, 30, 90], loop: 2, duration_ms: 120 });
    for (const [index, item] of items.entries()) {
      assert.deepEqual([item.width, item.height], [300, 150]);
      const image = await decodePng(item.bytes);
      assert.deepEqual([image.width, image.height], [128, 64]);
      assert.deepEqual([...image.data.slice(4, 8)], [...palette[index], 255]);
    }
    assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
    assert.deepEqual(events.indices, [0, 1, 2]);
    assert.equal(events.codecClosed, 1); assert.equal(events.framesClosed, 3);
  });
});

test('small previews preserve every original pixel, including transparent holes', async () => {
  const source = fixture();
  await decoded(source, async () => {
    const { items } = await previewGifFrames(source.bytes);
    for (let index = 0; index < 3; index++) {
      const image = await decodePng(items[index].bytes);
      assert.deepEqual(image.data, source.rgba[index]);
      assert.deepEqual([image.width, image.height], [source.width, source.height]);
    }
  });
});

test('selecting every frame unchanged returns identical independent GIF bytes without decoding', async () => {
  const source = fixture(), original = source.bytes.slice();
  await decoded(source, async events => {
    const selected = await selectGifFrames(source.bytes, { indices: [0, 1, 2] });
    assert.deepEqual(selected.gif, original);
    assert.notEqual(selected.gif.buffer, source.bytes.buffer);
    assert.equal(events.constructed, 0);
    assert.deepEqual(selected.meta.durations, [0, 30, 90]);
    assert.equal(selected.meta.loop, 2);
  });
});

test('selected frames keep order, visible pixels, individual delays and original loop count', async () => {
  const source = fixture(), original = source.bytes.slice();
  await decoded(source, async events => {
    const selected = await selectGifFrames(source.bytes, { indices: [2, 0] });
    const expected = encodeGif({ width: 6, height: 4, palette: [[0, 0, 255], [255, 0, 0]],
      frames: [1, 2].map(code => ({ width: 6, height: 4,
        data: Uint8Array.from({ length: 24 }, (_, p) => p === 0 ? 0 : code) })),
      durations: [90, 0], loop: 2 });
    assert.deepEqual(selected.gif, expected);
    assert.deepEqual(readGifMetadata(selected.gif).durations, [90, 0]);
    assert.deepEqual(events.indices, [2, 0]);
    assert.equal(events.codecClosed, 1); assert.equal(events.framesClosed, 2);
    assert.deepEqual(source.bytes, original);
  });
});

test('an explicit delay overrides only timing and one selected frame remains a valid GIF', async () => {
  const source = fixture();
  await decoded(source, async () => {
    const { gif, meta } = await selectGifFrames(source.bytes, { indices: [1], duration: 240 });
    assert.deepEqual(readGifMetadata(gif), { width: 6, height: 4, frameCount: 1, durations: [240], loop: 2 });
    assert.equal(meta.frames, 1); assert.equal(meta.duration_ms, 240);
  });
});

test('frame selection supports more than the static-image composition limit', async () => {
  const source = fixture(1, 1, 60);
  await decoded(source, async events => {
    const indices = Array.from({ length: 51 }, (_, index) => 59 - index);
    const { gif } = await selectGifFrames(source.bytes, { indices });
    assert.equal(readGifMetadata(gif).frameCount, 51);
    assert.deepEqual(events.indices, indices);
  });
});

test('invalid indices, delays and output pixel budgets fail before constructing a decoder', async () => {
  const source = fixture();
  await decoded(source, async events => {
    for (const indices of [[], [0, 0], [-1], [3], [0.5], null, [0, 1, 2, 3]]) {
      await assert.rejects(selectGifFrames(source.bytes, { indices }), /distinct GIF frame/);
    }
    for (const duration of [0, 5, 15, 60001, NaN]) {
      await assert.rejects(selectGifFrames(source.bytes, { indices: [0], duration }), /Frame duration/);
    }
    const large = fixture(1, 1, 5).bytes;
    new DataView(large.buffer).setUint16(6, 2000, true);
    new DataView(large.buffer).setUint16(8, 2000, true);
    await assert.rejects(previewGifFrames(large), /output animation/);
    await assert.rejects(selectGifFrames(large, { indices: [0] }), /output animation/);
    assert.equal(events.constructed, 0);
  });
});

test('copy failures release both the frame and the decoder in preview and selection paths', async () => {
  const source = fixture();
  for (const run of [() => previewGifFrames(source.bytes), () => selectGifFrames(source.bytes, { indices: [1] })]) {
    await decoded(source, async events => {
      await assert.rejects(run(), /copy failed/);
      assert.equal(events.codecClosed, 1);
      assert.equal(events.framesClosed, events.indices.length);
    }, { index: 1, message: 'copy failed' });
  }
});

test('worker returns transferable preview PNGs and a selected GIF without changing the input cache', async () => {
  const originalSelf = globalThis.self, originalFetch = globalThis.fetch;
  const posted = [], source = fixture(), saved = source.bytes.slice();
  try {
    globalThis.self = { postMessage(message, transfers = []) { posted.push({ message, transfers }); } };
    globalThis.fetch = async url => ({ ok: true, json: async () => JSON.parse(await readFile(new URL(`../${url}`, import.meta.url), 'utf8')) });
    await import('../worker.js');
    await decoded(source, async () => {
      await self.onmessage({ data: { type: 'gif-previews', id: 1, bytes: source.bytes.buffer } });
      const preview = posted.at(-1);
      assert.equal(preview.message.type, 'gif-previews'); assert.equal(preview.message.items.length, 3);
      assert.equal(new Set(preview.transfers).size, 3);
      assert.ok(preview.message.items.every((item, index) => item.bytes === preview.transfers[index]));
      await self.onmessage({ data: { type: 'select-gif', id: 2, bytes: source.bytes.buffer, indices: [2, 0] } });
      const selected = posted.at(-1);
      assert.equal(selected.message.type, 'selected-gif');
      assert.equal(selected.transfers[0], selected.message.gif);
      assert.deepEqual(readGifMetadata(new Uint8Array(selected.message.gif)).durations, [90, 0]);
      await self.onmessage({ data: { type: 'select-gif', id: 3, bytes: source.bytes.buffer, indices: [] } });
      assert.equal(posted.at(-1).message.type, 'error');
      assert.deepEqual(source.bytes, saved);
    });
  } finally {
    if (originalSelf === undefined) delete globalThis.self; else globalThis.self = originalSelf;
    globalThis.fetch = originalFetch;
  }
});
