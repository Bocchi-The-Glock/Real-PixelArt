"""Restore a whole animation: one lattice, one palette, one GIF.

A pixel-art animation shares a single lattice and a single palette across its
frames; only the content changes. Detecting and quantizing each frame on its own
would make the grid and the colours drift from frame to frame, which is exactly
the flicker this module exists to prevent.

Design decisions live in ``docs/GIF_ANIMATION.md``: frames are never sampled
silently, the lattice comes from one anchor frame, the palette is fitted on the
union of all frames, and the GIF container keeps the source frame count, the
per-frame delay and the loop count.
"""
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field, replace
from numbers import Integral
from pathlib import Path
import os
import tempfile
import warnings as python_warnings
from time import perf_counter

import numpy as np
from PIL import Image, GifImagePlugin

from .config import Config, DENSE_PIXEL_LIMIT, validate_scale
from .grid import GridCandidate
from .pipeline import pixelize
from .sampling import (
    _representatives, _select_palette, _space, nearest, palette_rgb,
    process_colors, recover_cells, render_cells,
)
from .tools import load_image, to_pil

# Explicit budgets cover decoded source, restored output, palette work and export.
FRAME_LIMIT = 240
TOTAL_PIXEL_LIMIT = 64_000_000
LONG_ANIMATION_PIXELS = 30_000_000
DURATION_WARN_MS = 120_000
OUTPUT_BYTE_LIMIT = 128 * 1024 * 1024
OUTPUT_PIXEL_LIMIT = 16_000_000
POOLED_COLOR_LIMIT = 65_536
PALETTE_LIMIT = 255  # GIF reserves one index for transparency
ANCHOR_SAMPLES = 8
# Large animations need fewer anchor samples: each one costs a full detection
# pass, and the lattice rarely changes between frames of the same animation.
ANCHOR_SAMPLES_LARGE = 3
ANCHOR_SAMPLES_MEDIUM = 4


@dataclass
class FrameSource:
    """Frames plus the container timing the export must preserve.

    ``frames`` holds decoded arrays when the caller supplied them (a list of
    images, or a source that cannot be re-opened). A file-backed source instead
    keeps a path and decodes one frame at a time, so peak memory follows the
    restored output rather than the input: a 54-frame 960x960 animation no longer
    pins ~200 MB of RGBA.
    """

    frames: list | None
    durations: list
    loop: int | None
    metadata: dict = field(default_factory=dict)
    path: Path | None = None
    size: tuple | None = None
    count: int | None = None

    @property
    def lazy(self) -> bool:
        return self.frames is None

    @property
    def frame_count(self) -> int:
        return len(self.frames) if self.frames is not None else self.count or 0

    @property
    def total_pixels(self) -> int:
        if self.frames is not None:
            return sum(int(frame.shape[0]) * int(frame.shape[1]) for frame in self.frames)
        width, height = self.size or (0, 0)
        return self.frame_count * int(width) * int(height)

    @property
    def duration_ms(self) -> int:
        return int(sum(self.durations))

    @contextmanager
    def open_frames(self):
        """Yield ``iterate(indices)`` producing ``(index, rgba)`` pairs.

        Both passes (anchor selection and the restore) must run inside the
        context; a lazy source decodes a frame only while it is yielding it.
        """
        if self.frames is not None:
            arrays = self.frames

            def iterate(indices):
                for index in indices:
                    # FrameSource also accepts the same float/RGB arrays as pixelize.
                    yield index, np.asarray(to_pil(load_image(arrays[index]).rgba))
            yield iterate
            return
        with Image.open(self.path) as opened:

            def iterate(indices):
                for index in indices:
                    opened.seek(index)
                    if tuple(opened.size) != self.size:
                        raise ValueError("animation frame dimensions changed after loading")
                    yield index, np.asarray(opened.convert('RGBA')).copy()
            yield iterate


@dataclass
class SequenceResult:
    """Restored frames sharing one lattice and one palette."""

    frames: list
    durations: list
    loop: int | None
    grid: dict
    palette: np.ndarray
    anchor: int
    confidence: float
    timings: dict
    diagnostics: dict


def load_frames(source) -> FrameSource:
    """Collect frame timing and a way to reach each frame, without keeping pixels.

    ``source`` may be a path, an opened multi-frame PIL image, or a sequence of
    images/arrays. A path is kept as a lazy source; everything else is decoded
    eagerly because it cannot be re-opened. Durations are in milliseconds,
    exactly as stored.
    """
    started = perf_counter()
    if isinstance(source, (list, tuple)):
        _validate_dimensions(len(source), (1, 1))
        arrays, size = [], None
        for index, item in enumerate(source):
            # Check headers before allocating normalized pixels.
            manager = (nullcontext(item) if isinstance(item, (Image.Image, np.ndarray))
                       else Image.open(item))
            with manager as opened:
                current = (tuple(reversed(opened.shape[:2])) if isinstance(opened, np.ndarray)
                           else tuple(opened.size))
                if size is not None and current != size:
                    raise ValueError("all animation frames must have identical dimensions")
                size = current
                _validate_dimensions(len(source), size)
                arrays.append(np.asarray(to_pil(load_image(opened).rgba)).copy())
        result = FrameSource(arrays, [0] * len(arrays), None,
                             dict(format='frames', frames=len(arrays), selection='caller frames',
                                  seconds=perf_counter() - started))
        _check_limits(result)
        return result
    path = Path(source).resolve() if isinstance(source, (str, Path)) else None
    caller_image = isinstance(source, Image.Image)
    try:
        with python_warnings.catch_warnings():
            python_warnings.simplefilter('error', Image.DecompressionBombWarning)
            with (nullcontext(source) if caller_image else Image.open(source)) as opened:
                previous = opened.tell()
                try:
                    opened.seek(0)
                    size, loop = tuple(opened.size), opened.info.get('loop')
                    _validate_dimensions(1, size)
                    durations, arrays = [], []
                    # n_frames may scan an unbounded file. Stop seeking once the
                    # advertised budget is exceeded, before decoding that frame.
                    for index in range(FRAME_LIMIT + 1):
                        try:
                            opened.seek(index)
                        except EOFError:
                            break
                        _validate_dimensions(index + 1, size)
                        if tuple(opened.size) != size:
                            raise ValueError("all animation frames must have identical dimensions")
                        durations.append(opened.info.get('duration', 0) or 0)
                        if path is None:
                            arrays.append(np.asarray(opened.convert('RGBA')).copy())
                    metadata = dict(format=opened.format or 'PIL', frames=len(durations),
                                    selection='all frames', loop=loop, seconds=perf_counter() - started)
                    if len(durations) == 1 and opened.getexif().get(274, 1) in range(2, 9):
                        # A still image exported as GIF must use the static I/O
                        # orientation policy. Keep its normalized pixels eagerly;
                        # animated GIF paths remain lazy and stream each canvas.
                        opened.seek(0)
                        arrays = [np.asarray(to_pil(load_image(opened).rgba)).copy()]
                        size = tuple(reversed(arrays[0].shape[:2]))
                        path = None
                finally:
                    if caller_image:
                        opened.seek(previous)
    except (OSError, Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise ValueError(f"cannot read valid animation: {exc}") from exc
    result = FrameSource(None if path else arrays, durations, loop, metadata,
                         path=path, size=size, count=len(durations))
    _check_limits(result)
    return result


def _validate_dimensions(count, size, *, output=False):
    if isinstance(count, bool) or not isinstance(count, Integral) or not 1 <= count <= FRAME_LIMIT:
        raise ValueError(f"an animation needs 1 to {FRAME_LIMIT} frames; the limit is {FRAME_LIMIT}")
    if (len(size) != 2 or any(isinstance(v, bool) or not isinstance(v, Integral) or v < 1 for v in size)):
        raise ValueError("animation dimensions must be positive integers")
    width, height = size
    if output and max(size) > 65535:
        raise ValueError("GIF dimensions cannot exceed 65535 pixels on either axis")
    if width * height > DENSE_PIXEL_LIMIT:
        raise ValueError(f"each frame is {width}x{height}; the limit is {DENSE_PIXEL_LIMIT} pixels per frame")
    limit = OUTPUT_PIXEL_LIMIT if output else TOTAL_PIXEL_LIMIT
    if count * width * height > limit:
        raise ValueError(f"this animation is {count * width * height} pixels in total; the limit is {limit}")


def _validate_timing(durations, loop, count):
    if len(durations) != count or any(isinstance(delay, bool) or not isinstance(delay, Integral)
            or not 0 <= delay <= 655350 for delay in durations):
        raise ValueError("durations must contain one integer from 0 to 655350 ms per frame")
    if loop is not None and (isinstance(loop, bool) or not isinstance(loop, Integral) or not 0 <= loop <= 65535):
        raise ValueError("loop must be None or an integer from 0 to 65535")


def _check_limits(source: FrameSource) -> list:
    count = source.frame_count
    _validate_timing(source.durations, source.loop, count)
    if source.lazy:
        _validate_dimensions(count, source.size or (0, 0))
        if source.path is None:
            raise ValueError("a lazy animation needs a source path")
    else:
        _validate_dimensions(count, (1, 1))
        size = None
        for frame in source.frames:
            if not isinstance(frame, np.ndarray) or frame.ndim != 3 or frame.shape[2] not in (3, 4):
                raise ValueError("animation frames must be HxWx3/4 image arrays")
            current = tuple(reversed(frame.shape[:2]))
            if size is not None and current != size:
                raise ValueError("all animation frames must have identical dimensions")
            size = current
            _validate_dimensions(count, size)
    warnings = []
    if source.total_pixels > LONG_ANIMATION_PIXELS:
        warnings.append(f"{source.total_pixels / 1e6:.0f}M pixels of animation; "
                        "restoring every frame may take a while.")
    if source.duration_ms > DURATION_WARN_MS:
        warnings.append(f"{source.duration_ms / 1000:.1f}s of animation is long; "
                        "expect a slow restore and a large GIF.")
    if any(delay and delay < 20 for delay in source.durations):
        warnings.append("Some frames use a delay below 20 ms; many players clamp that to 100 ms.")
    return warnings


def _anchor_samples(total_pixels):
    """Detection passes to spend on anchor selection, scaled to the work ahead."""
    if total_pixels > LONG_ANIMATION_PIXELS:
        return ANCHOR_SAMPLES_LARGE
    if total_pixels > 12_000_000:
        return ANCHOR_SAMPLES_MEDIUM
    return ANCHOR_SAMPLES


def _sample_indices(count, total_pixels):
    limit = _anchor_samples(total_pixels)
    return sorted({int(round(value)) for value in np.linspace(0, count - 1, min(count, limit))})


def _anchor(iterate, indices, config):
    """Detect the lattice on a bounded sample and keep the most confident frame."""
    best = None
    for index, frame in iterate(indices):
        result = pixelize(frame, config)
        if best is None or result.confidence > best[1].confidence:
            best = (index, result)
    return best


def _candidate(grid):
    """Rebuild the anchor's lattice as a candidate so the samplers can be reused."""
    lines_x = np.asarray(grid['x_lines'], dtype=float)
    lines_y = np.asarray(grid['y_lines'], dtype=float)
    return GridCandidate(grid['sx'], grid['sy'], grid['phase_x'], grid['phase_y'],
                         lines_x, lines_y, float(grid.get('confidence', 0.)), bool(grid.get('warped', False)),
                         {'source': grid['source'], 'stylized': bool(grid.get('stylized')),
                          'native_preserved': bool(grid.get('native_preserved'))})


def _restore_frames(iterate, count, candidate, config, stylized):
    """Sample every frame through the anchor lattice; no detection runs here."""
    restored, confidence = [], []
    for _, frame in iterate(range(count)):
        data = load_image(frame)
        cells = (render_cells(data.rgba, candidate, config) if stylized
                 else recover_cells(data.rgba, candidate.x_lines, candidate.y_lines,
                                    config.sampling, alpha_mode=config.alpha_mode))
        array = np.array(to_pil(cells.rgba))
        if config.no_semitransparent:
            array[..., 3] = np.where(array[..., 3] >= 192, 255, 0)
        restored.append(array)
        confidence.append(float(np.mean(cells.confidence)) if cells.confidence.size else 0.)
    return restored, confidence


def _pooled_colours(arrays):
    """Every visible colour of every frame, with alpha-covered frequency weights."""
    seen = {}
    for array in arrays:
        # Bound the temporary unique array as well as the accumulated dictionary.
        for pixels in np.array_split(array.reshape(-1, 4), max(1, (array.size // 4 + 65535) // 65536)):
            visible = pixels[:, 3] > 0
            if not visible.any():
                continue
            colours, inverse = np.unique(pixels[visible, :3], axis=0, return_inverse=True)
            weights = np.bincount(inverse, weights=pixels[visible, 3].astype(np.float64) / 255.,
                                  minlength=len(colours))
            for colour, weight in zip(colours, weights):
                key = (int(colour[0]), int(colour[1]), int(colour[2]))
                if key not in seen and len(seen) >= POOLED_COLOR_LIMIT:
                    raise ValueError(f"animation exceeds {POOLED_COLOR_LIMIT} pooled colours; use a smaller fixed output size")
                seen[key] = seen.get(key, 0.) + float(weight)
    if not seen:
        return np.zeros((0, 3), np.uint8), np.zeros(0, np.float64)
    rgb = np.array(sorted(seen), np.uint8)
    weights = np.array([seen[tuple(int(channel) for channel in colour)] for colour in rgb], np.float64)
    return rgb, weights


def _fit_palette(rgb, weights, config):
    """Choose one target palette from the pooled colours of every frame."""
    if not len(rgb):
        return np.zeros((0, 3), np.uint8)
    limit = config.colors
    if config.palette:
        available = palette_rgb(config.palette)
        matched = nearest(_space(rgb, config.color_mode), _space(available, config.color_mode), config.color_mode)
        used, inverse = np.unique(matched, return_inverse=True)
        candidates = available[used]
        if limit is not None and len(candidates) > limit:
            support = np.bincount(inverse, weights=weights, minlength=len(used))
            return _select_palette(candidates, support, limit, config.color_mode)
        return candidates
    if limit is not None and len(rgb) > limit:
        candidates, support = _representatives(rgb, weights)
        return _select_palette(candidates, support, limit, config.color_mode)
    return rgb


def _apply_palette(array, targets, mode):
    """Map one frame onto the shared palette; transparency keeps its alpha."""
    visible = array[..., 3] > 0
    result = array
    if not len(targets) or not visible.any():
        result[~visible, :3] = 0
        return result
    rgb, inverse = np.unique(array[visible, :3], axis=0, return_inverse=True)
    matched = nearest(_space(rgb, mode), _space(targets, mode), mode)
    result[visible, :3] = targets[matched][inverse]
    result[~visible, :3] = 0
    return result


def pixelize_sequence(source, config=None) -> SequenceResult:
    """Restore every frame through one lattice and one palette.

    A single frame uses the static pipeline. GIF's 255-colour limit may still
    require reduction; export also thresholds partial alpha at 128/255.
    """
    config = Config() if config is None else config
    if not isinstance(config, Config):
        raise TypeError("config must be a Config instance")
    if config.frame is not None:
        raise ValueError("frame selects a single image; use pixelize for an explicit frame")
    started = perf_counter()
    frames = source if isinstance(source, FrameSource) else load_frames(source)
    warnings = _check_limits(frames)
    t = perf_counter()
    count = frames.frame_count
    palette_limit = min(config.colors or PALETTE_LIMIT, PALETTE_LIMIT)
    if config.colors is not None and config.colors > PALETTE_LIMIT:
        warnings.append(f"GIF output caps the palette at {PALETTE_LIMIT} colours; requested {config.colors}.")
    with frames.open_frames() as iterate:
        # Two passes over the same source: a bounded sample for the lattice, then
        # every frame for sampling. A lazy source decodes one frame at a time.
        anchor_config = replace(config, colors=None, palette=None, no_semitransparent=False)
        anchor_index, anchor_result = _anchor(iterate, _sample_indices(count, frames.total_pixels), anchor_config)
        timings = {'load': frames.metadata.get('seconds', 0.), 'anchor': perf_counter() - t}
        t = perf_counter()
        grid = dict(anchor_result.grid)
        _validate_dimensions(count, tuple(grid['output_size']), output=True)
        stylized = bool(grid.get('stylized'))
        candidate = _candidate(grid)
        anchor_confidence = float(anchor_result.confidence)
        if count == 1:
            restored = [np.array(anchor_result.image.convert('RGBA'))]
            if config.no_semitransparent:
                restored[0][..., 3] = np.where(restored[0][..., 3] >= 192, 255, 0)
            frame_confidence = [float(np.mean(anchor_result.cell_confidence))]
        # Release debug/source images before retaining every restored frame.
        del anchor_result
        if count != 1:
            restored, frame_confidence = _restore_frames(iterate, count, candidate, config, stylized)
    timings['sampling'] = perf_counter() - t
    t = perf_counter()
    pooled_rgb, pooled_weights = _pooled_colours(restored)
    palette_config = replace(config, colors=palette_limit)
    if config.colors is None and len(pooled_rgb) > PALETTE_LIMIT:
        warnings.append(f"GIF output caps the palette at {PALETTE_LIMIT} colours; "
                        f"{len(pooled_rgb)} were reduced.")
    if count == 1:
        # The static colour stage uses two-stage library matching; reusing it
        # preserves that contract after the pooled-colour memory check.
        restored = [np.array(process_colors(Image.fromarray(restored[0]), colors=palette_limit,
                                           palette=config.palette, color_mode=config.color_mode,
                                           no_semitransparent=config.no_semitransparent).image)]
        targets, _ = _pooled_colours(restored)
    else:
        targets = _fit_palette(pooled_rgb, pooled_weights, palette_config)
    if len(targets) > PALETTE_LIMIT:
        raise ValueError(f"GIF output needs at most {PALETTE_LIMIT} colours; got {len(targets)}")
    coloured = [_apply_palette(array, targets, config.color_mode) for array in restored]
    timings['palette'] = perf_counter() - t
    if grid.get('fallback'):
        warnings.append("No lattice was recovered on any sampled frame; "
                        "frames were only re-quantized at their original size.")
    if stylized:
        warnings.append("The lattice is a generated rendering grid, not a recovered one.")
    if (anchor_confidence < config.confidence_threshold and not stylized
            and not grid.get('fallback') and not grid.get('fixed_size')):
        warnings.append("Low heuristic grid confidence; set a fixed output size if the result loses detail.")
    timings['total'] = perf_counter() - started
    diagnostics = dict(
        warnings=warnings, anchor=anchor_index, frames=len(coloured),
        frame_confidence=[round(float(value), 4) for value in frame_confidence],
        colors=len(targets), source=frames.metadata, stylized=stylized,
        confidence_kind="uncalibrated heuristic score",
    )
    return SequenceResult([Image.fromarray(array) for array in coloured], list(frames.durations),
                          frames.loop, grid, targets, anchor_index,
                          anchor_confidence, timings, diagnostics)


def _indexed_frames(arrays, targets, scale):
    """Pillow 'P' frames that share one palette; index 0 is transparency."""
    codes = (targets[:, 0].astype(np.uint32) << 16) | (targets[:, 1].astype(np.uint32) << 8) | targets[:, 2]
    order = np.argsort(codes)
    sorted_codes = codes[order]
    palette = bytes([0, 0, 0]) + b''.join(bytes(int(value) for value in colour) for colour in targets)
    palette += bytes(768 - len(palette))
    frames = []
    for array in arrays:
        if scale != 1:
            array = np.asarray(Image.fromarray(array).resize(
                (array.shape[1] * scale, array.shape[0] * scale), Image.Resampling.NEAREST))
        flat = array[..., :3].reshape(-1, 3)
        pixel_codes = ((flat[:, 0].astype(np.uint32) << 16) | (flat[:, 1].astype(np.uint32) << 8) | flat[:, 2])
        visible = array[..., 3].reshape(-1) >= 128
        index = np.zeros(len(flat), np.uint8)
        if visible.any():
            if not len(sorted_codes):
                raise ValueError("visible GIF pixels need a nonempty palette")
            codes_visible = pixel_codes[visible]
            position = np.searchsorted(sorted_codes, codes_visible)
            if np.any(position == len(sorted_codes)) or np.any(sorted_codes[position] != codes_visible):
                raise ValueError("GIF frame contains colours missing from its shared palette")
            index[visible] = order[position] + 1
        index = index.reshape(array.shape[:2])
        frame = Image.fromarray(index, 'P')
        frame.putpalette(palette)
        frames.append(frame)
    return frames


def export_gif(result, path, scale: int = 1) -> dict:
    """Write the restored sequence as a GIF that keeps timing, loop and transparency."""
    validate_scale(scale)
    path = Path(path)
    if path.suffix.lower() != ".gif":
        raise ValueError("output must have a .gif extension")
    count = len(result.frames)
    _validate_dimensions(count, (1, 1), output=True)
    _validate_timing(result.durations, result.loop, count)
    if any(delay % 10 for delay in result.durations):
        raise ValueError("GIF frame durations must be multiples of 10 ms; refusing to round timing")
    size = result.frames[0].size
    for frame in result.frames:
        if frame.size != size:
            raise ValueError("all animation frames must have identical dimensions")
    scaled = (size[0] * scale, size[1] * scale)
    _validate_dimensions(count, scaled, output=True)
    palette = np.asarray(result.palette)
    if (palette.ndim != 2 or palette.shape[1] != 3 or len(palette) > PALETTE_LIMIT
            or palette.dtype != np.uint8 or len(np.unique(palette, axis=0)) != len(palette)):
        raise ValueError("GIF palette must contain at most 255 unique uint8 RGB colours")
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='wb', dir=path.parent, prefix='.realpixelart-',
                                         suffix='.gif', delete=False) as output:
            temporary = Path(output.name)

            def write_blocks(blocks):
                for block in blocks:
                    if output.tell() + len(block) > OUTPUT_BYTE_LIMIT:
                        raise ValueError(f"exported GIF exceeds {OUTPUT_BYTE_LIMIT // 1048576} MB; use a smaller scale")
                    output.write(block)

            for index, frame in enumerate(result.frames):
                indexed = _indexed_frames([np.asarray(frame.convert('RGBA'))], palette, scale)[0]
                if index == 0:
                    info = dict(transparency=0, background=0, optimize=False)
                    if result.loop is not None:
                        info['loop'] = int(result.loop)
                    header, _ = GifImagePlugin.getheader(indexed, info=info)
                    write_blocks(header)
                # Pillow save_all merges repeated frames and delays. Write each
                # full canvas explicitly, retaining even blank/duplicate frames.
                write_blocks(GifImagePlugin.getdata(indexed, duration=int(result.durations[index]),
                                                    disposal=2, transparency=0, optimize=False))
            write_blocks([b';'])
            byte_count = output.tell()
        os.replace(temporary, path)
        temporary = None
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return dict(path=str(path), bytes=byte_count, frames=count, scale=scale,
                size=list(scaled), colors=len(result.palette))
