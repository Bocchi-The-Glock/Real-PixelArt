/**
 * Sequence parity: the JavaScript animation path must match sequence.py exactly.
 *
 * Fixtures come from scripts/export_web_reference.py. Following
 * the animation export contract, GIF *bytes* are not compared across languages
 * (encoders legally differ); the comparison is on decoded frame pixels, the
 * shared palette, the lattice and the container timing.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { anchorSampleIndices, indexFrames, pixelizeSequence } from '../core/sequence.js';
import { encodeGif } from '../core/gif-encode.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const directory = process.env.REALPIXELART_REFERENCE_DIR || path.join(root, 'build/web-reference');
const sequenceDir = path.join(directory, 'sequences');
const manifestPath = path.join(sequenceDir, 'manifest.json');
const libraries = JSON.parse(fs.readFileSync(path.join(root, 'web/core/palettes.json'), 'utf8'));

function readFrame(entry) {
  return { width: entry.width, height: entry.height,
    data: new Uint8Array(fs.readFileSync(path.join(sequenceDir, entry.source))) };
}

function compareGrid(actual, expected) {
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort());
  for (const [key, value] of Object.entries(expected)) {
    if (typeof value === 'number') assert.ok(Math.abs(actual[key] - value) <= 1e-6,
      `grid.${key}: ${actual[key]} differs from ${value}`);
    else assert.deepEqual(actual[key], value, `grid.${key}`);
  }
}

/** Structural GIF reader: enough to prove what the container preserves. */
function parseGif(bytes) {
  assert.equal(String.fromCharCode(...bytes.subarray(0, 6)), 'GIF89a', 'header');
  const width = bytes[6] | (bytes[7] << 8), height = bytes[8] | (bytes[9] << 8);
  const packed = bytes[10];
  const tableSize = packed & 0x80 ? 3 * 2 ** ((packed & 7) + 1) : 0;
  let at = 13, table = [];
  if (tableSize) { table = [...bytes.subarray(at, at + tableSize)]; at += tableSize; }
  const delays = [];
  let loop = null, frames = 0, disposal = null, transparency = null;
  const skipSubBlocks = () => { while (at < bytes.length) { const size = bytes[at++]; if (!size) return; at += size; } };
  while (at < bytes.length) {
    const kind = bytes[at++];
    if (kind === 0x3b) break;
    if (kind === 0x21) {
      const label = bytes[at++];
      if (label === 0xf9) {
        const size = bytes[at++];
        const flags = bytes[at];
        disposal = (flags >> 2) & 7;
        transparency = (flags & 1) ? bytes[at + 3] : null;
        delays.push(bytes[at + 1] | (bytes[at + 2] << 8));
        at += size; at++;
      } else if (label === 0xff) {
        const size = bytes[at++];
        const name = String.fromCharCode(...bytes.subarray(at, at + size));
        at += size;
        const blockSize = bytes[at++];
        if (name === 'NETSCAPE2.0' && blockSize === 3 && bytes[at] === 1) {
          loop = bytes[at + 1] | (bytes[at + 2] << 8);
        }
        at += blockSize; at++;
      } else { at++; skipSubBlocks(); }
      continue;
    }
    if (kind === 0x2c) { frames++; at += 9; at++; skipSubBlocks(); continue; }
    throw new Error(`unexpected block 0x${kind.toString(16)}`);
  }
  return { width, height, table, frames, delays, loop, disposal, transparency };
}

if (!fs.existsSync(manifestPath)) {
  test('Python sequence fixtures', { skip: 'Run python scripts/export_web_reference.py, then rerun these tests.' }, () => {});
} else {
  for (const filename of JSON.parse(fs.readFileSync(manifestPath, 'utf8'))) {
    const fixture = JSON.parse(fs.readFileSync(path.join(sequenceDir, filename), 'utf8'));
    test(`Python sequence parity: ${fixture.name}`, async () => {
      const frames = fixture.frames.map(readFrame);
      const result = await pixelizeSequence(
        { frames, durations: fixture.expected.duration, loop: fixture.expected.loop },
        fixture.config, libraries);
      assert.deepEqual(result.durations, fixture.expected.duration, 'durations');
      assert.equal(result.loop, fixture.expected.loop, 'loop');
      compareGrid(result.grid, fixture.expected.grid);
      assert.deepEqual(result.palette, fixture.expected.palette, 'palette');
      for (const [index, entry] of fixture.expected.frames.entries()) {
        const expected = new Uint8Array(fs.readFileSync(path.join(sequenceDir, entry.source)));
        assert.deepEqual(result.frames[index].data, expected, `restored frame ${index}`);
      }
      const indices = indexFrames(result.frames, result.palette);
      for (const [index, entry] of fixture.expected.indexed.entries()) {
        const expected = new Uint8Array(fs.readFileSync(path.join(sequenceDir, entry.source)));
        assert.deepEqual(indices[index].data, expected, `palette indices ${index}`);
      }
      const gif = encodeGif({ width: result.frames[0].width, height: result.frames[0].height,
        frames: indices, palette: result.palette, durations: result.durations, loop: result.loop });
      const parsed = parseGif(gif);
      assert.equal(parsed.frames, fixture.expected.duration.length, 'frame count');
      assert.deepEqual(parsed.delays, fixture.expected.duration.map(ms => Math.round(ms / 10)), 'delays');
      assert.equal(parsed.loop, fixture.expected.loop, 'loop block');
      assert.equal(parsed.disposal, 2, 'disposal');
      assert.equal(parsed.transparency, 0, 'transparency index');
      assert.equal(parsed.width, result.frames[0].width);
      assert.equal(parsed.height, result.frames[0].height);
      const expectedTable = [0, 0, 0, ...result.palette.flat()];
      assert.deepEqual(parsed.table.slice(0, expectedTable.length), expectedTable, 'global palette');
      assert.ok(parsed.table.slice(expectedTable.length).every(value => value === 0), 'palette padding');
    });
  }
}

test('anchor sampling matches the Python nearest-even tie break', () => {
  // 54 frames at 49.8M pixels samples 0, 26.5 and 53. Python's round() makes
  // 26.5 -> 26; Math.round would pick 27 and anchor a different frame, which
  // measurably changed one real GIF from 94x96 to 55x55.
  assert.deepEqual(anchorSampleIndices(54, 49_800_000), [0, 26, 53]);
  assert.deepEqual(anchorSampleIndices(6, 1_400_000), [0, 1, 2, 3, 4, 5]);
});

function solidFrame(width, height, colour) {
  const data = new Uint8Array(width * height * 4);
  for (let p = 0; p < data.length; p += 4) {
    data[p] = colour[0]; data[p + 1] = colour[1]; data[p + 2] = colour[2]; data[p + 3] = 255;
  }
  return { width, height, data, has_alpha: true };
}

test('a frame provider matches the decoded-list result and decodes each frame once per pass', async () => {
  // This is the streaming contract: the provider is asked for the anchor sample,
  // then for every frame exactly once, and no frame list is ever built.
  const frames = [solidFrame(4, 4, [20, 40, 60]), solidFrame(4, 4, [200, 120, 40]),
    solidFrame(4, 4, [60, 160, 90])];
  const listed = await pixelizeSequence({ frames, durations: [50, 60, 70], loop: 0 }, {}, libraries);
  let calls = 0;
  const provider = {
    frameCount: frames.length, width: 4, height: 4, durations: [50, 60, 70], loop: 0,
    async getFrame(index) { calls++; return frames[index]; },
  };
  const streamed = await pixelizeSequence(provider, {}, libraries);
  assert.deepEqual(streamed.frames.map(frame => [...frame.data]),
    listed.frames.map(frame => [...frame.data]));
  assert.deepEqual(streamed.palette, listed.palette);
  assert.deepEqual(streamed.durations, listed.durations);
  assert.equal(calls, frames.length * 2, 'anchor sample plus one pass over every frame');
});

test('a provider fills durations while frames are decoded', async () => {
  // openFrames cannot read a GIF delay without decoding, so it fills the shared
  // array in place; the pipeline must report those values.
  const frames = [solidFrame(4, 4, [10, 10, 10]), solidFrame(4, 4, [20, 20, 20])];
  const durations = [0, 0];
  const provider = {
    frameCount: 2, width: 4, height: 4, durations, loop: 0,
    async getFrame(index) { durations[index] = 40 + index * 10; return frames[index]; },
  };
  const result = await pixelizeSequence(provider, {}, libraries);
  assert.deepEqual(result.durations, [40, 50]);
});

test('the encoder refuses an oversized palette and an empty animation', () => {
  const frame = { width: 1, height: 1, data: new Uint8Array([1]) };
  assert.throws(() => encodeGif({ width: 1, height: 1, frames: [frame],
    palette: Array.from({ length: 256 }, () => [0, 0, 0]) }), /at most 255/);
  assert.throws(() => encodeGif({ width: 1, height: 1, frames: [], palette: [[0, 0, 0]] }), /at least one frame/);
});
