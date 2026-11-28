import { DENSE_PIXEL_LIMIT } from './config.js';

export const FRAME_LIMIT = 240;
export const TOTAL_PIXEL_LIMIT = 64_000_000;
export const OUTPUT_PIXEL_LIMIT = 16_000_000;
export const UNIQUE_COLOR_LIMIT = 65_536;
export const GIF_BYTE_LIMIT = 128 * 1024 * 1024;
export const PALETTE_LIMIT = 255;

export function checkSequenceLimits(count, width, height, output = false) {
  if (!Number.isSafeInteger(count) || count < 1) throw new Error('an animation needs at least one frame');
  if (count > FRAME_LIMIT) throw new Error(`this animation has ${count} frames; the limit is ${FRAME_LIMIT}`);
  if (![width, height].every(value => Number.isInteger(value) && value >= 1 && value <= 65535)) {
    throw new Error('GIF dimensions must be integers from 1 to 65535');
  }
  const pixels = width * height;
  if (pixels > DENSE_PIXEL_LIMIT) throw new Error(`each frame is ${width}x${height}; the limit is ${DENSE_PIXEL_LIMIT} pixels per frame`);
  const limit = output ? OUTPUT_PIXEL_LIMIT : TOTAL_PIXEL_LIMIT;
  const total = pixels * count;
  if (total > limit) throw new Error(`${output ? 'output' : 'source'} animation exceeds the ${limit} total pixel limit; use a smaller fixed output size or scale`);
  return total;
}

export function validatePalette(palette) {
  if (!Array.isArray(palette) || palette.length > PALETTE_LIMIT) throw new Error('a GIF palette holds at most 255 colours');
  for (const color of palette) {
    if (!Array.isArray(color) || color.length !== 3 || color.some(value => !Number.isInteger(value) || value < 0 || value > 255)) {
      throw new Error('GIF palette entries must contain three integer bytes');
    }
  }
}

export function validateTiming(durations, count, loop) {
  if (!Array.isArray(durations) || (durations.length !== 0 && durations.length !== count)
      || durations.some(value => !Number.isFinite(value) || value < 0 || value > 655350 || value % 10 !== 0)) {
    throw new Error('GIF durations must contain one delay from 0 to 655350 ms per frame, in multiples of 10 ms');
  }
  if (loop != null && (!Number.isInteger(loop) || loop < 0 || loop > 65535)) {
    throw new Error('GIF loop must be null or an integer from 0 to 65535');
  }
}
