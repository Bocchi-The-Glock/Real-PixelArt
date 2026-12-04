import { readGifMetadata } from './gif-metadata.js';
import { checkSequenceLimits, GIF_BYTE_LIMIT } from './gif-limits.js';

const text = new TextDecoder();
const fourcc = (bytes, offset) => text.decode(bytes.subarray(offset, offset + 4));
const u24 = (bytes, offset) => bytes[offset] | bytes[offset + 1] << 8 | bytes[offset + 2] << 16;

/** Inspect bytes, never the extension or browser-provided MIME type.
 * Static images return null; a single-frame GIF still has timing metadata.
 * WebP loops are translated to GIF repeat-count semantics: null = play once,
 * 0 = forever, n = n additional plays. Durations here remain source milliseconds.
 * Container layout: https://developers.google.com/speed/webp/docs/riff_container
 */
export function readAnimationMetadata(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const header = text.decode(bytes.subarray(0, 12));
  if (header.startsWith('GIF8')) {
    return { format: 'GIF', mime: 'image/gif', ...readGifMetadata(bytes) };
  }
  if (!header.startsWith('RIFF') || !header.endsWith('WEBP')) return null;
  // Do not change the established static-WebP decoding/orientation path.
  if (fourcc(bytes, 12) !== 'VP8X' || !(bytes[20] & 2)) return null;
  if (bytes.length > GIF_BYTE_LIMIT) throw new Error('WebP animation exceeds the 128 MiB file limit');
  const damaged = detail => new Error(`Damaged animated WebP: ${detail}`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 30 || view.getUint32(4, true) + 8 !== bytes.length) throw damaged('invalid RIFF length');

  function chunk(at, limit) {
    if (at + 8 > limit) throw damaged('truncated chunk header');
    const size = view.getUint32(at + 4, true), start = at + 8, end = start + size;
    const next = end + (size & 1);
    if (next > limit) throw damaged('truncated chunk payload');
    return { kind: fourcc(bytes, at), size, start, end, next };
  }
  function frameData(start, end, width, height) {
    let image = false, alpha = false;
    for (let at = start; at < end;) {
      const entry = chunk(at, end); at = entry.next;
      if (entry.kind === 'ALPH') {
        if (image || alpha || !entry.size) throw damaged('invalid alpha chunk');
        alpha = true;
      }
      if (!['VP8 ', 'VP8L'].includes(entry.kind)) continue;
      if (image) throw damaged('duplicate frame image');
      image = true;
      let w, h;
      const offset = entry.start;
      if (entry.kind === 'VP8L') {
        if (alpha || entry.size < 5 || bytes[offset] !== 0x2f) throw damaged('invalid lossless frame');
        w = 1 + (bytes[offset + 1] | (bytes[offset + 2] & 63) << 8);
        h = 1 + ((bytes[offset + 2] >> 6) | bytes[offset + 3] << 2 | (bytes[offset + 4] & 15) << 10);
      } else {
        if (entry.size < 10 || bytes[offset + 3] !== 0x9d || bytes[offset + 4] !== 1 || bytes[offset + 5] !== 0x2a) {
          throw damaged('invalid lossy frame');
        }
        w = view.getUint16(offset + 6, true) & 0x3fff;
        h = view.getUint16(offset + 8, true) & 0x3fff;
      }
      if (w !== width || h !== height) throw damaged('frame bitstream dimensions differ from its rectangle');
    }
    if (!image) throw damaged('missing frame image');
  }

  let width = 0, height = 0, sourceLoop = null;
  const durations = [];
  for (let at = 12; at < bytes.length;) {
    const entry = chunk(at, bytes.length), first = at === 12;
    at = entry.next;
    if (entry.kind === 'VP8X') {
      if (!first || entry.size !== 10) throw damaged('invalid extended header');
      width = u24(bytes, entry.start + 4) + 1; height = u24(bytes, entry.start + 7) + 1;
      checkSequenceLimits(1, width, height);
    } else if (entry.kind === 'ANIM') {
      if (!width || sourceLoop !== null || durations.length || entry.size !== 6) throw damaged('invalid animation header');
      sourceLoop = view.getUint16(entry.start + 4, true);
    } else if (entry.kind === 'ANMF') {
      if (sourceLoop === null || entry.size < 16) throw damaged('missing animation header or truncated frame');
      const x = u24(bytes, entry.start) * 2, y = u24(bytes, entry.start + 3) * 2;
      const w = u24(bytes, entry.start + 6) + 1, h = u24(bytes, entry.start + 9) + 1;
      if (x + w > width || y + h > height) throw damaged('frame rectangle is outside the canvas');
      checkSequenceLimits(durations.length + 1, width, height);
      frameData(entry.start + 16, entry.end, w, h);
      durations.push(u24(bytes, entry.start + 12));
    }
  }
  if (sourceLoop === null || !durations.length) throw damaged('missing animation frames');
  return { format: 'WEBP', mime: 'image/webp', width, height, frameCount: durations.length, durations,
    loop: sourceLoop === 0 ? 0 : sourceLoop === 1 ? null : sourceLoop - 1, sourceLoop };
}
