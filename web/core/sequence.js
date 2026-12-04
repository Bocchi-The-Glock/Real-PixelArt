/**
 * Restore an animation through one lattice and one palette (mirrors sequence.py).
 *
 * A pixel-art animation shares its lattice and palette across frames; sampling
 * each frame on its own makes both drift, which the viewer sees as flicker. The
 * lattice is detected on a bounded sample of frames, then applied to all of
 * them, and the palette is fitted once on the union of every frame's colours.
 */
import { configuration } from './config.js';
import { checkSequenceLimits, PALETTE_LIMIT, UNIQUE_COLOR_LIMIT, validatePalette, validateTiming } from './gif-limits.js';
export { FRAME_LIMIT, TOTAL_PIXEL_LIMIT, PALETTE_LIMIT } from './gif-limits.js';
import { pixelize } from './pipeline.js';
import {
  colorSpace, nearest, paletteRgb, representatives, recoverCells, renderCells, selectPalette, processColors,
} from './sampling.js';
import { byteImage, floatImage } from './tools.js';
import { mean, roundEven } from './numeric.js';

// Larger inputs use fewer anchor detections; every frame is still restored.
export const LONG_ANIMATION_PIXELS = 30_000_000;
const ANCHOR_SAMPLES = 8;
// Large animations need fewer anchor samples: each costs a full detection pass.
const ANCHOR_SAMPLES_MEDIUM = 4;
const ANCHOR_SAMPLES_LARGE = 3;

function validateFrame(frame, width, height) {
  if (!frame || frame.width !== width || frame.height !== height
      || !(frame.data instanceof Uint8Array || frame.data instanceof Uint8ClampedArray)
      || frame.data.length !== width * height * 4) {
    throw new Error('animation frames must have consistent dimensions and complete RGBA byte data');
  }
  return frame;
}

/** Evenly spaced sample of at most eight frames; the first wins a confidence tie. */
export function anchorSampleIndices(count, totalPixels) {
  const limit = totalPixels > LONG_ANIMATION_PIXELS ? ANCHOR_SAMPLES_LARGE
    : totalPixels > 12_000_000 ? ANCHOR_SAMPLES_MEDIUM : ANCHOR_SAMPLES;
  const size = Math.min(count, limit);
  const picks = new Set();
  if (size === 1) picks.add(0);
  // NumPy's linspace plus Python's round() is nearest-even, so a .5 sample must
  // fall to the even frame; Math.round would round it up and anchor a different
  // frame than the Python reference (measured: 94x96 versus 55x55 on one GIF).
  else for (let i = 0; i < size; i++) picks.add(roundEven(i * (count - 1) / (size - 1)));
  return [...picks].sort((a, b) => a - b);
}

async function anchorFrame(frameCount, getFrame, config, libraries, totalPixels) {
  let best = null;
  for (const index of anchorSampleIndices(frameCount, totalPixels)) {
    const detected = pixelize(await getFrame(index), { ...config, colors: null, palette: null, no_semitransparent: false }, libraries);
    // Detection does not need colour fitting or retained spectra/source buffers.
    const result = { grid: detected.grid, confidence: detected.confidence };
    if (frameCount === 1) result.native_image = detected.native_image;
    if (best === null || result.confidence > best.result.confidence) best = { index, result };
  }
  return best;
}

async function restoreFrames(frameCount, getFrame, grid, config) {
  const stylized = !!grid.stylized;
  const arrays = [], confidence = [];
  for (let index = 0; index < frameCount; index++) {
    const frame = await getFrame(index);
    const image = floatImage(frame);
    const cells = stylized
      ? renderCells(image, grid, config)
      : recoverCells(image, grid.x_lines, grid.y_lines, config.sampling, config.alpha_mode);
    const bytes = byteImage(cells, frame.has_alpha !== false);
    if (config.no_semitransparent) {
      for (let p = 3; p < bytes.data.length; p += 4) bytes.data[p] = bytes.data[p] >= 192 ? 255 : 0;
    }
    arrays.push(bytes.data);
    confidence.push(cells.confidence.length ? mean(cells.confidence) : 0);
  }
  return { arrays, confidence };
}

/** Every visible colour of every frame, weighted by alpha coverage. */
function pooledColours(arrays) {
  const totals = new Map();
  let unique = 0;
  for (const data of arrays) {
    const counts = new Map();
    for (let p = 0; p < data.length; p += 4) {
      if (data[p + 3] === 0) continue;
      const key = (data[p] << 16) | (data[p + 1] << 8) | data[p + 2];
      if (!counts.has(key) && !totals.has(key) && ++unique > UNIQUE_COLOR_LIMIT) {
        throw new Error(`animation exceeds the ${UNIQUE_COLOR_LIMIT} unique colour limit; use a smaller fixed output size`);
      }
      counts.set(key, (counts.get(key) ?? 0) + data[p + 3] / 255);
    }
    // Accumulate in sorted order so the float totals match the Python reference.
    for (const key of [...counts.keys()].sort((a, b) => a - b)) {
      totals.set(key, (totals.get(key) ?? 0) + counts.get(key));
    }
  }
  const keys = [...totals.keys()].sort((a, b) => a - b);
  return {
    rgb: keys.map(key => [(key >> 16) & 255, (key >> 8) & 255, key & 255]),
    weights: Float64Array.from(keys, key => totals.get(key)),
  };
}

function fitPalette(rgb, weights, options, libraries) {
  if (!rgb.length) return [];
  const { colors = null, palette = null, color_mode: mode = 'natural' } = options;
  if (palette) {
    const available = paletteRgb(palette, libraries);
    const matched = nearest(colorSpace(rgb, mode), colorSpace(available, mode), mode);
    const used = [...new Set(matched)].sort((a, b) => a - b);
    const candidates = used.map(index => available[index]);
    if (colors !== null && candidates.length > colors) {
      const lookup = new Map(used.map((index, i) => [index, i]));
      const support = new Float64Array(used.length);
      for (let i = 0; i < matched.length; i++) support[lookup.get(matched[i])] += weights[i];
      return selectPalette(candidates, support, colors, mode);
    }
    return candidates;
  }
  if (colors !== null && rgb.length > colors) {
    const [candidates, support] = representatives(rgb, weights);
    return selectPalette(candidates, support, colors, mode);
  }
  return rgb;
}

function applyPalette(data, targets, mode) {
  const output = data;
  if (!targets.length) return output;
  const colours = new Map();
  for (let p = 0; p < output.length; p += 4) {
    if (!output[p + 3]) { output[p] = output[p + 1] = output[p + 2] = 0; continue; }
    const key = (output[p] << 16) | (output[p + 1] << 8) | output[p + 2];
    if (!colours.has(key)) colours.set(key, [(key >> 16) & 255, (key >> 8) & 255, key & 255]);
  }
  const keys = [...colours.keys()].sort((a, b) => a - b);
  if (!keys.length) return output;
  const mapped = nearest(colorSpace(keys.map(key => colours.get(key)), mode), colorSpace(targets, mode), mode);
  const table = new Map(keys.map((key, i) => [key, targets[mapped[i]]]));
  for (let p = 0; p < output.length; p += 4) {
    if (!output[p + 3]) continue;
    const colour = table.get((output[p] << 16) | (output[p + 1] << 8) | output[p + 2]);
    output[p] = colour[0]; output[p + 1] = colour[1]; output[p + 2] = colour[2];
  }
  return output;
}

/** Quantize already-restored, owned RGBA arrays without detecting a new grid.
 * Arrays are updated in place; callers must not pass cached source pixels. */
export function quantizeFrames(arrays, options = {}, libraries = {}) {
  const config = configuration({ ...options, colors: options.colors ?? PALETTE_LIMIT });
  const { rgb, weights } = pooledColours(arrays);
  const palette = fitPalette(rgb, weights, config, libraries);
  validatePalette(palette);
  return { palette, arrays: arrays.map(data => applyPalette(data, palette, config.color_mode)) };
}

/**
 * Map restored frames onto one palette, producing GIF indices.
 * Index 0 is transparency, so palette entry i lands in index i + 1.
 */
export function indexFrames(frames, targets, scale = 1) {
  if (!Array.isArray(frames) || !frames.length) throw new Error('an animation needs at least one frame');
  if (![1, 2].includes(scale)) throw new Error('animation scale must be 1 or 2');
  validatePalette(targets);
  const { width: sourceWidth, height: sourceHeight } = frames[0];
  checkSequenceLimits(frames.length, sourceWidth * scale, sourceHeight * scale, true);
  for (const frame of frames) validateFrame(frame, sourceWidth, sourceHeight);
  const codes = targets.map(colour => (colour[0] << 16) | (colour[1] << 8) | colour[2]);
  const order = codes.map((code, index) => index).sort((a, b) => codes[a] - codes[b]);
  const sorted = order.map(index => codes[index]);
  const lowerBound = target => {
    let low = 0, high = sorted.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (sorted[middle] < target) low = middle + 1; else high = middle;
    }
    return low;
  };
  return frames.map(frame => {
    const width = frame.width * scale, height = frame.height * scale;
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      const source = (Math.floor(y / scale) * frame.width) * 4;
      for (let x = 0; x < width; x++) {
        const p = source + Math.floor(x / scale) * 4;
        if (frame.data[p + 3] < 128) continue; // index 0 stays transparent
        const key = (frame.data[p] << 16) | (frame.data[p + 1] << 8) | frame.data[p + 2];
        const position = lowerBound(key);
        if (position === sorted.length || sorted[position] !== key) throw new Error('restored frame contains a colour missing from its GIF palette');
        data[y * width + x] = order[position] + 1;
      }
    }
    return { width, height, data };
  });
}

/**
 * One frame set in, one restored frame set out: shared lattice, shared palette.
 *
 * ``source`` is either ``{frames: [...]}`` (already decoded) or a frame provider
 * ``{getFrame(index), frameCount, width, height, durations, loop}`` as returned
 * by ``openFrames``. The provider form keeps only one decoded frame alive at a
 * time; source and restored output still have explicit resource budgets.
 * Single-frame sequences keep the static sampling and colour pipeline; GIF
 * export additionally limits the palette to 255 colours and uses binary alpha.
 */
export async function pixelizeSequence(source, options = {}, libraries = {}) {
  const config = configuration(options);
  const requestedColors = config.colors;
  if (config.colors !== null) config.colors = Math.min(config.colors, PALETTE_LIMIT);
  const frames = Array.isArray(source.frames) ? source.frames : null;
  const frameCount = frames ? frames.length : (source.frameCount ?? 0);
  const width = frames ? (frames[0]?.width ?? 0) : source.width;
  const height = frames ? (frames[0]?.height ?? 0) : source.height;
  const totalPixels = checkSequenceLimits(frameCount, width, height);
  if (frames) for (const frame of frames) validateFrame(frame, width, height);
  else if (typeof source.getFrame !== 'function') throw new Error('animation needs a frame provider');
  const getFrame = async index => validateFrame(frames ? frames[index] : await source.getFrame(index), width, height);
  // A provider fills durations as frames are decoded, so keep the shared array.
  if (source.durations != null && !Array.isArray(source.durations)) throw new Error('GIF durations must be an array');
  const durations = source.durations?.length ? source.durations : new Array(frameCount).fill(0);
  const loop = source.loop ?? null;
  validateTiming(durations, frameCount, loop);
  if (config.target_size) checkSequenceLimits(frameCount, ...config.target_size, true);
  const started = performance.now();
  let t = performance.now();
  const { index: anchor, result: anchorResult } = await anchorFrame(frameCount, getFrame, config, libraries, totalPixels);
  const anchorSeconds = (performance.now() - t) / 1000;
  t = performance.now();
  const grid = { ...anchorResult.grid };
  checkSequenceLimits(frameCount, ...grid.output_size, true);
  let arrays, confidence;
  if (frameCount === 1) {
    // Preserve the static path's library matching and alpha semantics exactly.
    if (config.no_semitransparent) {
      for (let p = 3; p < anchorResult.native_image.data.length; p += 4) {
        anchorResult.native_image.data[p] = anchorResult.native_image.data[p] >= 192 ? 255 : 0;
      }
    }
    pooledColours([anchorResult.native_image.data]); // enforce the colour budget before fitting
    const colored = processColors(anchorResult.native_image, config, libraries);
    arrays = [colored.image.data]; confidence = [anchorResult.confidence];
  } else ({ arrays, confidence } = await restoreFrames(frameCount, getFrame, grid, config));
  const samplingSeconds = (performance.now() - t) / 1000;
  t = performance.now();
  const { rgb, weights } = pooledColours(arrays);
  const limit = config.colors ?? PALETTE_LIMIT;
  const paletteOptions = config.colors !== null ? config : { ...config, colors: limit };
  const targets = fitPalette(rgb, weights, paletteOptions, libraries);
  if (targets.length > PALETTE_LIMIT) {
    throw new Error(`GIF output needs at most ${PALETTE_LIMIT} colors; got ${targets.length}`);
  }
  const coloured = arrays.map(data => applyPalette(data, targets, config.color_mode));
  const paletteSeconds = (performance.now() - t) / 1000;
  const [outWidth, outHeight] = grid.output_size;
  const totalDuration = durations.reduce((sum, delay) => sum + delay, 0);
  validateTiming(durations, frameCount, loop);
  const warnings = [];
  if (requestedColors > PALETTE_LIMIT) warnings.push(`GIF output caps the requested palette at ${PALETTE_LIMIT} colors.`);
  if (totalPixels > LONG_ANIMATION_PIXELS) {
    warnings.push(`${Math.round(totalPixels / 1e6)}M pixels of animation; restoring this animation may take longer.`);
  }
  if (totalDuration > 120_000) warnings.push('This animation is long; expect a slow restore and a large GIF.');
  if (config.colors === null && rgb.length > PALETTE_LIMIT) {
    warnings.push(`GIF output caps the palette at ${PALETTE_LIMIT} colors; ${rgb.length} were reduced.`);
  }
  if (grid.fallback) {
    warnings.push('No lattice was recovered on any sampled frame; frames were only re-quantized at their original size.');
  }
  if (grid.stylized) warnings.push('The lattice is a generated rendering grid, not a recovered one.');
  if (!grid.stylized && !grid.fallback && !grid.fixed_size && anchorResult.confidence < config.confidence_threshold) {
    warnings.push('Low heuristic grid confidence; set a fixed output size if the result loses detail.');
  }
  return {
    frames: coloured.map(data => ({ width: outWidth, height: outHeight, data, has_alpha: true })),
    palette: targets,
    durations, loop, grid, anchor,
    confidence: anchorResult.confidence,
    timings: { anchor: anchorSeconds, sampling: samplingSeconds, palette: paletteSeconds,
      total: (performance.now() - started) / 1000 },
    diagnostics: { warnings, anchor, frames: coloured.length,
      frame_confidence: confidence.map(value => Math.round(value * 1e4) / 1e4),
      colors: targets.length, confidence_kind: 'uncalibrated heuristic score' },
  };
}
