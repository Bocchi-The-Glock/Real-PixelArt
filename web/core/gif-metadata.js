import { checkSequenceLimits, GIF_BYTE_LIMIT } from './gif-limits.js';

/** Validate GIF container structure before handing any bytes to a native decoder.
 * Compositing and LZW decoding remain the browser's responsibility. */
export function readGifMetadata(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (bytes.length > GIF_BYTE_LIMIT) throw new Error('GIF input exceeds the 128 MiB file limit');
  let at = 0;
  const need = count => {
    if (at + count > bytes.length) throw new Error('Damaged GIF: truncated block');
  };
  const byte = () => { need(1); return bytes[at++]; };
  const word = () => byte() | (byte() << 8);
  const skip = count => { need(count); at += count; };
  const blocks = visit => {
    for (;;) {
      const size = byte();
      if (!size) return;
      need(size);
      if (visit) visit(bytes.subarray(at, at + size));
      at += size;
    }
  };
  need(13);
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (!['GIF87a', 'GIF89a'].includes(signature)) throw new Error('Damaged GIF: invalid signature');
  at = 6;
  const width = word(), height = word(), flags = byte();
  // Keep the existing static-image budget; animated GIFs get stricter limits
  // once a second frame is encountered, and openFrames validates single frames.
  if (!width || !height || width * height > 89_478_485) throw new Error('Invalid GIF dimensions or image exceeds the supported pixel limit');
  skip(2);
  if (flags & 128) skip(3 * 2 ** ((flags & 7) + 1));
  let loop = null, delay = 0;
  const durations = [];
  for (;;) {
    const kind = byte();
    if (kind === 0x3b) {
      if (!durations.length) throw new Error('Damaged GIF: no image frames found');
      return { width, height, frameCount: durations.length, durations, loop };
    }
    if (kind === 0x21) {
      const label = byte();
      if (label === 0xf9) {
        if (byte() !== 4) throw new Error('Damaged GIF: invalid graphic control block');
        byte(); delay = word() * 10; byte();
        if (byte() !== 0) throw new Error('Damaged GIF: missing control terminator');
      } else if (label === 0xff) {
        const length = byte();
        if (length !== 11) throw new Error('Damaged GIF: invalid application extension');
        need(length);
        const name = String.fromCharCode(...bytes.subarray(at, at + length));
        at += length;
        blocks(block => {
          if (['NETSCAPE2.0', 'ANIMEXTS1.0'].includes(name) && block.length === 3 && block[0] === 1) {
            loop = block[1] | (block[2] << 8);
          }
        });
      } else {
        blocks();
        if (label === 0x01) delay = 0; // Plain text consumes its graphic control.
      }
      continue;
    }
    if (kind !== 0x2c) throw new Error('Damaged GIF: invalid block marker');
    const x = word(), y = word(), frameWidth = word(), frameHeight = word(), packed = byte();
    if (!frameWidth || !frameHeight || x + frameWidth > width || y + frameHeight > height) {
      throw new Error('Damaged GIF: frame rectangle exceeds the logical screen');
    }
    if (packed & 128) skip(3 * 2 ** ((packed & 7) + 1));
    else if (!(flags & 128)) throw new Error('Damaged GIF: frame has no colour table');
    const codeSize = byte();
    if (codeSize < 2 || codeSize > 8) throw new Error('Damaged GIF: invalid LZW code size');
    blocks();
    durations.push(delay); delay = 0;
    if (durations.length > 1) checkSequenceLimits(durations.length, width, height);
  }
}
