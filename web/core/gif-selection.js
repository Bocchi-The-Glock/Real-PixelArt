/** Choose frames from a restored GIF without detecting or sampling its grid. */
import { readGifMetadata } from './gif-metadata.js';
import { openFrames, encodePng } from './tools.js';
import { checkSequenceLimits, PALETTE_LIMIT, validateTiming } from './gif-limits.js';
import { quantizeFrames, indexFrames } from './sequence.js';
import { encodeGif } from './gif-encode.js';

const THUMBNAIL_SIZE = 128;

function inspect(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const metadata = readGifMetadata(bytes);
  // This path edits an already-restored result, so the stricter output budget
  // applies before constructing a decoder or allocating thumbnail/frame arrays.
  checkSequenceLimits(metadata.frameCount, metadata.width, metadata.height, true);
  return { bytes, metadata };
}

function exportMetadata(source, durations, byteLength) {
  return { frames: durations.length, width: source.width, height: source.height,
    durations, loop: source.loop, duration_ms: durations.reduce((sum, duration) => sum + duration, 0),
    ...(byteLength === undefined ? {} : { bytes: byteLength }) };
}

function thumbnail(image) {
  const factor = Math.min(1, THUMBNAIL_SIZE / image.width, THUMBNAIL_SIZE / image.height);
  const width = Math.max(1, Math.floor(image.width * factor));
  const height = Math.max(1, Math.floor(image.height * factor));
  if (width === image.width && height === image.height) return image;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const sourceY = Math.min(image.height - 1, Math.floor((y + 0.5) * image.height / height));
    for (let x = 0; x < width; x++) {
      const sourceX = Math.min(image.width - 1, Math.floor((x + 0.5) * image.width / width));
      const source = (sourceY * image.width + sourceX) * 4;
      data.set(image.data.subarray(source, source + 4), (y * width + x) * 4);
    }
  }
  return { width, height, data, has_alpha: image.has_alpha };
}

/** Retain encoded, bounded thumbnails only; each decoded frame is released. */
export async function previewGifFrames(input, onProgress = () => {}) {
  const { bytes, metadata } = inspect(input);
  const source = await openFrames(bytes);
  try {
    const items = [];
    for (let index = 0; index < metadata.frameCount; index++) {
      const image = thumbnail(await source.getFrame(index));
      items.push({ index, width: metadata.width, height: metadata.height,
        duration: metadata.durations[index], bytes: await encodePng(image),
        preview_width: image.width, preview_height: image.height });
      onProgress(index + 1, metadata.frameCount);
    }
    return { items, meta: exportMetadata(metadata, metadata.durations) };
  } finally { source.close(); }
}

function validateSelection(indices, duration, metadata) {
  if (!Array.isArray(indices) || !indices.length || indices.length > metadata.frameCount
    || indices.some(index => !Number.isInteger(index) || index < 0 || index >= metadata.frameCount)
    || new Set(indices).size !== indices.length) {
    throw new Error('Select at least one distinct GIF frame within the available range');
  }
  if (duration !== null && (!Number.isInteger(duration) || duration < 10 || duration > 60000 || duration % 10)) {
    throw new Error('Frame duration must be 10–60000 ms, in multiples of 10 ms');
  }
  const durations = indices.map(index => duration === null ? metadata.durations[index] : duration);
  validateTiming(durations, indices.length, metadata.loop);
  return durations;
}

/** The caller selects indices from one result, never from the other queue files.
 * Keep original delays/loop unless a uniform delay is explicitly supplied. */
export async function selectGifFrames(input, { indices, duration = null } = {}, onProgress = () => {}) {
  const { bytes, metadata } = inspect(input);
  const durations = validateSelection(indices, duration, metadata);
  if (duration === null && indices.length === metadata.frameCount && indices.every((index, at) => index === at)) {
    const gif = bytes.slice();
    return { gif, meta: exportMetadata(metadata, durations, gif.byteLength) };
  }
  const source = await openFrames(bytes);
  try {
    const images = [], colours = new Set();
    for (const index of indices) {
      const image = await source.getFrame(index);
      for (let p = 0; p < image.data.length; p += 4) {
        if (image.data[p + 3] < 128) continue;
        colours.add((image.data[p] << 16) | (image.data[p + 1] << 8) | image.data[p + 2]);
        if (colours.size > PALETTE_LIMIT) {
          throw new Error('Frame selection expects a restored GIF with at most 255 visible colours');
        }
      }
      images.push(image); onProgress(images.length, indices.length);
    }
    // A restored GIF already fits this palette. Rebuilding its palette only
    // changes colour indices; the visible RGB values remain exactly the same.
    const { palette } = quantizeFrames(images.map(image => image.data));
    const gif = encodeGif({ width: metadata.width, height: metadata.height,
      frames: indexFrames(images, palette), palette, durations, loop: metadata.loop });
    return { gif, meta: exportMetadata(metadata, durations, gif.byteLength) };
  } finally { source.close(); }
}
