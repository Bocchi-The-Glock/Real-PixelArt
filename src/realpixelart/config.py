"""Validated, immutable configuration shared by the CLI and Python API."""
from dataclasses import dataclass
import math
from numbers import Integral


# Shared limits live with their validation, keeping this module dependency-free
# within the package. The image algorithms use the same dense/sparse boundary.
DENSE_PIXEL_LIMIT = 4_000_000
PALETTE_IDS = ("DMC436", "MARD24", "MARD48", "MARD72", "MARD96", "MARD120",
               "MARD144", "MARD221", "MARD280")
MAX_COLORS = 512


def validate_color_options(colors, palette, color_mode, no_semitransparent=False):
    if not isinstance(no_semitransparent, bool):
        raise ValueError("no_semitransparent must be a boolean")
    if colors is not None and (isinstance(colors, bool) or not isinstance(colors, Integral)
                               or not 1 <= colors <= MAX_COLORS):
        raise ValueError(f"colors must be an integer from 1 to {MAX_COLORS}")
    if palette is not None and palette not in PALETTE_IDS:
        raise ValueError("unknown palette; choose " + ", ".join(PALETTE_IDS))
    if color_mode not in ("natural", "rgb"):
        raise ValueError("color_mode must be natural or rgb")


def validate_scale(scale):
    if isinstance(scale, bool) or not isinstance(scale, int) or not 1 <= scale <= 16:
        raise ValueError("scale must be an integer from 1 to 16")


@dataclass(frozen=True)
class Config:
    colors: int | None = None
    palette: str | None = None
    color_mode: str = "natural"
    scale: int = 1
    sampling: str = "robust"
    alpha_mode: str = "auto"
    local_warp: str = "auto"
    photo_mode: str = "auto"
    min_pixel_size: float = 2.0
    max_pixel_size: float = 64.0
    square: bool = False
    confidence_threshold: float = 0.45
    no_semitransparent: bool = False
    target_size: tuple[int, int] | None = None
    # Zero-based index into a multi-frame container. ``None`` keeps the historic
    # behaviour: animations are rejected, while MPO selects its primary photo.
    frame: int | None = None

    def __post_init__(self):
        validate_color_options(self.colors, self.palette, self.color_mode, self.no_semitransparent)
        validate_scale(self.scale)
        if self.target_size is not None:
            size = self.target_size
            if (not isinstance(size, (tuple, list)) or len(size) != 2
                    or any(isinstance(value, bool) or not isinstance(value, Integral)
                           or not 1 <= value <= 4096 for value in size)
                    or size[0] * size[1] > 1_000_000):
                raise ValueError("target_size must contain two integers from 1 to 4096, "
                                 "with at most 1000000 pixels")
            object.__setattr__(self, "target_size", tuple(int(value) for value in size))
        if self.sampling not in ("robust", "center", "median"):
            raise ValueError("sampling must be robust, center, or median")
        if self.frame is not None and (isinstance(self.frame, bool) or not isinstance(self.frame, Integral)
                                       or self.frame < 0):
            raise ValueError("frame must be a non-negative integer")
        if self.alpha_mode not in ("auto", "binary", "coverage"):
            raise ValueError("alpha_mode must be auto, binary, or coverage")
        if self.local_warp not in ("auto", "off"):
            raise ValueError("local_warp must be auto or off")
        if self.photo_mode not in ("auto", "off"):
            raise ValueError("photo_mode must be auto or off")
        if not (math.isfinite(self.min_pixel_size) and math.isfinite(self.max_pixel_size)
                and 1 <= self.min_pixel_size <= self.max_pixel_size):
            raise ValueError("scale range must satisfy 1 <= min_pixel_size <= max_pixel_size")
        if not 0 <= self.confidence_threshold <= 1:
            raise ValueError("confidence_threshold must lie in [0,1]")
