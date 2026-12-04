/** Assemble restored PNGs as GIF frames; no detection or sampling is repeated. */
import { validateScale } from './config.js';
import { decodePng } from './tools.js';
import { checkSequenceLimits, GIF_BYTE_LIMIT, validateTiming } from './gif-limits.js';
import { indexFrames, quantizeFrames } from './sequence.js';
import { encodeGif } from './gif-encode.js';

export const COMPOSITION_FRAME_LIMIT = 50;
const signature = [137, 80, 78, 71, 13, 10, 26, 10];

function optionsFor(frames, { duration = 100, scale = 1 } = {}) {
  if (!Array.isArray(frames) || !frames.length || frames.length > COMPOSITION_FRAME_LIMIT) {
    throw new Error(`Select between 1 and ${COMPOSITION_FRAME_LIMIT} restored images for a GIF`);
  }
  validateScale(scale);
  if (!Number.isInteger(duration) || duration < 10 || duration > 60000 || duration % 10 !== 0) {
    throw new Error('Frame duration must be 10–60000 ms, in multiples of 10 ms');
  }
  let width = 0, height = 0;
  for (const frame of frames) {
    checkSequenceLimits(1, frame.width, frame.height, true);
    width = Math.max(width, frame.width); height = Math.max(height, frame.height);
  }
  // Check the padded and enlarged result, not just the sum of input areas.
  checkSequenceLimits(frames.length, width * scale, height * scale, true);
  const durations = frames.map(() => duration);
  validateTiming(durations, frames.length, 0);
  return { width, height, scale, durations, loop: 0 };
}

function pngHeader(input) {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input)
    : ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : null;
  if (!bytes || bytes.length < 33 || !signature.every((value, i) => bytes[i] === value)) {
    throw new Error('GIF composition needs restored PNG images');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) throw new Error('Invalid PNG header');
  return { bytes, width: view.getUint32(16), height: view.getUint32(20) };
}

/** Produce indexed frames from owned decoded images. Pixels are not resized:
 * smaller images are centered on a transparent canvas, then integer-scaled.
 * GIF cannot store partial alpha; alpha < 128 is transparent. */
export function prepareGifComposition(images, options = {}) {
  const { width, height, scale, durations, loop } = optionsFor(images, options);
  for (const image of images) {
    if (!(image.data instanceof Uint8Array || image.data instanceof Uint8ClampedArray)
      || image.data.length !== image.width * image.height * 4) throw new Error('Incomplete RGBA frame data');
    // These are fresh PNG decodes, not the UI cache. Hidden colours must not
    // consume the animation's shared palette budget.
    for (let p = 0; p < image.data.length; p += 4) {
      if (image.data[p + 3] < 128) image.data.fill(0, p, p + 4);
      else image.data[p + 3] = 255;
    }
  }
  const { palette } = quantizeFrames(images.map(image => image.data));
  const outputWidth = width * scale, outputHeight = height * scale;
  const frames = images.map(image => {
    const indexed = indexFrames([image], palette)[0];
    const data = new Uint8Array(outputWidth * outputHeight);
    const left = Math.floor((width - image.width) / 2) * scale;
    const top = Math.floor((height - image.height) / 2) * scale;
    for (let y = 0; y < image.height * scale; y++) {
      const source = Math.floor(y / scale) * image.width, target = (top + y) * outputWidth + left;
      for (let x = 0; x < image.width * scale; x++) data[target + x] = indexed.data[source + Math.floor(x / scale)];
    }
    return { width: outputWidth, height: outputHeight, data };
  });
  return { width: outputWidth, height: outputHeight, frames, palette, durations, loop };
}

/** Preflight all encoded inputs before allocating decoded image arrays. */
export async function composeGif(inputs, options = {}, onProgress = () => {}) {
  if (!Array.isArray(inputs) || !inputs.length || inputs.length > COMPOSITION_FRAME_LIMIT) {
    throw new Error(`Select between 1 and ${COMPOSITION_FRAME_LIMIT} restored images for a GIF`);
  }
  const headers = inputs.map(pngHeader);
  if (headers.reduce((sum, image) => sum + image.bytes.byteLength, 0) > GIF_BYTE_LIMIT) {
    throw new Error('Selected PNGs exceed the 128 MiB input limit');
  }
  optionsFor(headers, options);
  const images = [];
  for (const header of headers) {
    const image = await decodePng(header.bytes);
    if (image.width !== header.width || image.height !== header.height) throw new Error('PNG dimensions changed during decoding');
    images.push(image); onProgress(images.length, headers.length);
  }
  const composition = prepareGifComposition(images, options);
  const gif = encodeGif(composition);
  return { gif, meta: { name: 'RealPixelArt.gif', width: composition.width, height: composition.height,
    frames: images.length, duration_ms: composition.durations.reduce((sum, duration) => sum + duration, 0),
    durations: composition.durations, loop: 0, colors: composition.palette.length, bytes: gif.byteLength,
    scale: options.scale ?? 1 } };
}
