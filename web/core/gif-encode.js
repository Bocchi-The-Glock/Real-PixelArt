/**
 * Minimal GIF89a encoder: one global palette, full frames, disposal 2.
 *
 * The restored animation is already an indexed image (one flat colour per cell,
 * a bounded palette, binary alpha), so encoding is a lossless index mapping:
 * nothing is quantized or dithered here.
 */
import { checkSequenceLimits, GIF_BYTE_LIMIT, validatePalette, validateTiming } from './gif-limits.js';

// Typed chunks avoid both argument-stack overflow and large arrays of JS numbers.
class ByteWriter {
  constructor() { this.parts = []; this.chunk = new Uint8Array(65536); this.used = 0; this.size = 0; }
  push(...values) {
    for (const value of values) {
      if (this.size >= GIF_BYTE_LIMIT) throw new Error('GIF output exceeds the 128 MiB file limit');
      if (this.used === this.chunk.length) { this.parts.push(this.chunk); this.chunk = new Uint8Array(65536); this.used = 0; }
      this.chunk[this.used++] = value; this.size++;
    }
  }
  append(values) { for (const value of values) this.push(value); }
  finish() {
    const result = new Uint8Array(this.size);
    let at = 0;
    for (const part of this.parts) { result.set(part, at); at += part.length; }
    result.set(this.chunk.subarray(0, this.used), at);
    return result;
  }
}

/** GIF sub-blocks: 255-byte payload chunks, terminated by a zero length. */
function subBlocks(bytes) {
  const out = new ByteWriter();
  for (let start = 0; start < bytes.length; start += 255) {
    const chunk = bytes.slice(start, start + 255);
    out.push(chunk.length); out.append(chunk);
  }
  out.push(0);
  return out.finish();
}

/**
 * Variable-width LZW as GIF specifies: clear code first, codes packed LSB-first,
 * table reset before it overflows 4096 entries.
 */
function lzwData(minCodeSize, indices) {
  const clearCode = 1 << minCodeSize, endCode = clearCode + 1;
  const bytes = new ByteWriter();
  let codeSize = minCodeSize + 1;
  let next = endCode + 1, dictionary = new Map();
  let accumulator = 0, bits = 0, prefix = -1;

  const emit = code => {
    accumulator |= code << bits;
    bits += codeSize;
    while (bits >= 8) {
      bytes.push(accumulator & 255);
      accumulator >>= 8;
      bits -= 8;
    }
  };

  emit(clearCode);
  for (const value of indices) {
    if (prefix < 0) { prefix = value; continue; }
    const key = (prefix << 8) | value;
    const found = dictionary.get(key);
    if (found !== undefined) { prefix = found; continue; }
    emit(prefix);
    if (next < 4096) {
      dictionary.set(key, next++);
      // The decoder adds its table entry one code later than the encoder, so the
      // width grows only once the encoder's next free code passes 2**codeSize.
      if (next > (1 << codeSize) && codeSize < 12) codeSize++;
    } else {
      emit(clearCode);
      dictionary = new Map();
      codeSize = minCodeSize + 1;
      next = endCode + 1;
    }
    prefix = value;
  }
  if (prefix >= 0) emit(prefix);
  emit(endCode);
  if (bits > 0) bytes.push(accumulator & 255);
  return subBlocks(bytes.finish());
}

/**
 * Encode indexed frames.
 * ``frames`` are ``{width, height, data}`` where ``data`` holds palette indices
 * (0 = transparent). ``durations`` are milliseconds, ``loop`` follows the GIF
 * convention (0 = forever, null/undefined = play once).
 */
export function encodeGif({ width, height, frames, palette, durations = [], loop = null }) {
  if (!Array.isArray(frames)) throw new Error('GIF frames must be an array');
  checkSequenceLimits(frames.length, width, height, true);
  validatePalette(palette);
  validateTiming(durations, frames.length, loop);
  for (const frame of frames) {
    if (frame.width !== width || frame.height !== height || !(frame.data instanceof Uint8Array)
        || frame.data.length !== width * height) throw new Error('GIF indexed frames must match the canvas dimensions and byte length');
    if (frame.data.some(value => value > palette.length)) throw new Error('GIF frame references an index outside the palette');
  }
  let tableSize = 2;
  while (tableSize < palette.length + 1) tableSize <<= 1;
  const sizeBits = Math.log2(tableSize) - 1;
  const minCodeSize = Math.max(2, Math.log2(tableSize));
  const out = new ByteWriter();
  const word = value => out.push(value & 255, (value >> 8) & 255);

  for (const character of 'GIF89a') out.push(character.charCodeAt(0));
  word(width); word(height);
  // Global colour table, 8-bit colour resolution, table size 2^(n+1).
  out.push(0x80 | 0x70 | sizeBits, 0, 0);
  for (let index = 0; index < tableSize; index++) {
    const colour = index === 0 ? null : palette[index - 1];
    out.push(colour ? colour[0] : 0, colour ? colour[1] : 0, colour ? colour[2] : 0);
  }
  if (loop !== null && loop !== undefined) {
    out.push(0x21, 0xff, 0x0b);
    for (const character of 'NETSCAPE2.0') out.push(character.charCodeAt(0));
    out.push(0x03, 0x01); word(loop); out.push(0);
  }
  frames.forEach((frame, index) => {
    const delay = Math.max(0, Math.min(65535, Math.round((durations[index] ?? 0) / 10)));
    // Graphic control: disposal 2 (restore to background), transparency on.
    // Data is four bytes (flags, delay, transparent index) plus the terminator.
    out.push(0x21, 0xf9, 0x04, (2 << 2) | 1);
    word(delay); out.push(0, 0);
    // Image descriptor: full canvas, no local table, not interlaced.
    out.push(0x2c); word(0); word(0); word(frame.width); word(frame.height); out.push(0);
    out.push(minCodeSize); out.append(lzwData(minCodeSize, frame.data));
  });
  out.push(0x3b);
  return out.finish();
}
