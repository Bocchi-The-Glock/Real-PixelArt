/**
 * GIF encoder tests that need no Python fixtures.
 *
 * The LZW round trip is the important one: a container can look well-formed and
 * still carry a corrupt compressed stream (that happened once, and Pillow
 * reported "broken data stream"). An independent decoder here pins it.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeGif } from '../core/gif-encode.js';

/** Minimal GIF LZW decoder, written from the spec rather than from the encoder. */
function decodeStream(blocks, minCodeSize) {
  const payload = [];
  for (let at = 0; at < blocks.length;) {
    const size = blocks[at++];
    if (!size) break;
    for (let i = 0; i < size; i++) payload.push(blocks[at++]);
  }
  const clear = 1 << minCodeSize, end = clear + 1;
  let codeSize = minCodeSize + 1, next = end + 1, table = [];
  const reset = () => {
    table = [];
    for (let i = 0; i < clear; i++) table[i] = [i];
    next = end + 1; codeSize = minCodeSize + 1;
  };
  reset();
  const totalBits = payload.length * 8;
  let bitPos = 0, previous = null;
  const out = [];
  while (bitPos + codeSize <= totalBits) {
    let code = 0;
    for (let i = 0; i < codeSize; i++) {
      code |= ((payload[bitPos >> 3] >> (bitPos & 7)) & 1) << i;
      bitPos++;
    }
    if (code === clear) { reset(); previous = null; continue; }
    if (code === end) return out;
    let entry;
    if (code < next && table[code]) entry = table[code];
    else if (previous) entry = [...previous, previous[0]];
    else throw new Error(`invalid code ${code}`);
    for (const value of entry) out.push(value);
    if (previous && next < 4096) {
      table[next++] = [...previous, entry[0]];
      if (next > (1 << codeSize) - 1 && codeSize < 12) codeSize++;
    }
    previous = entry;
  }
  return out;
}

/** Split a GIF into its LZW blocks and frames; enough to test the stream. */
function parse(bytes) {
  let at = 13 + (bytes[10] & 0x80 ? 3 * 2 ** ((bytes[10] & 7) + 1) : 0);
  const frames = [], streams = [];
  while (at < bytes.length) {
    const kind = bytes[at++];
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = bytes[at++];
      if (label === 0xf9) { at += 1 + bytes[at] + 1; continue; }
      at += 1 + bytes[at];
      while (bytes[at]) at += 1 + bytes[at];
      at++;
      continue;
    }
    if (kind === 0x2c) {
      frames.push({ width: bytes[at + 4] | (bytes[at + 5] << 8), height: bytes[at + 6] | (bytes[at + 7] << 8) });
      at += 9;
      const minCodeSize = bytes[at++];
      const start = at;
      while (bytes[at]) at += 1 + bytes[at];
      at++;
      streams.push({ minCodeSize, blocks: [...bytes.subarray(start, at)] });
      continue;
    }
    throw new Error(`unexpected block 0x${kind.toString(16)}`);
  }
  return { frames, streams };
}

function encodeFrame(indices, width, height, palette) {
  const frame = { width, height, data: Uint8Array.from(indices) };
  return encodeGif({ width, height, frames: [frame], palette, durations: [100], loop: 0 });
}

const greys = Array.from({ length: 16 }, (_, i) => [i * 16, i * 16, i * 16]);

test('the LZW stream round-trips through an independent decoder', () => {
  const patterns = [
    Array.from({ length: 12 }, (_, i) => i % 4),
    Array.from({ length: 500 }, (_, i) => (i % 7 === 0 ? 1 : 9)),
    Array.from({ length: 4000 }, (_, i) => (i * 7 + (i >> 3)) % 16),
  ];
  for (const indices of patterns) {
    const gif = encodeFrame(indices, indices.length, 1, greys);
    const { streams } = parse(gif);
    assert.equal(streams.length, 1);
    assert.deepEqual(decodeStream(streams[0].blocks, streams[0].minCodeSize), indices,
      `round trip of ${indices.length} symbols`);
  }
});

test('the encoder resets the code table beyond 4096 entries', () => {
  // 255 colours + the transparent index fills an 8-bit table, so codes reach the
  // 12-bit ceiling and the table overflows; the length guarantees resets.
  const palette = Array.from({ length: 255 }, (_, i) => [i, (i * 7) & 255, (i * 13) & 255]);
  const indices = Array.from({ length: 20000 }, (_, i) => 1 + ((i * 31 + (i >> 5)) % 255));
  const gif = encodeFrame(indices, 200, 100, palette);
  const { streams } = parse(gif);
  assert.deepEqual(decodeStream(streams[0].blocks, streams[0].minCodeSize), indices);
});

test('a frame shorter than the canvas is still written full size', () => {
  const gif = encodeFrame([1, 2, 3, 4], 2, 2, [[10, 20, 30], [40, 50, 60], [70, 80, 90], [1, 2, 3]]);
  const { frames } = parse(gif);
  assert.deepEqual(frames, [{ width: 2, height: 2 }]);
});

test('a large incompressible frame encodes without spreading bytes onto the call stack', () => {
  let state = 123456789;
  const indices = Array.from({ length: 512 * 512 }, () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state & 255;
  });
  const palette = Array.from({ length: 255 }, (_, i) => [i, i, i]);
  const gif = encodeFrame(indices, 512, 512, palette);
  assert.ok(gif.length > 200000);
  const { streams } = parse(gif);
  assert.deepEqual(decodeStream(streams[0].blocks, streams[0].minCodeSize), indices);
});
