"""CLI summary on stdout; warnings and detailed timings on stderr."""
import argparse
from pathlib import Path
import sys
from .config import Config, PALETTE_IDS
from .pipeline import pixelize
from .sequence import export_gif, pixelize_sequence
from .tools import save_result


def target_size(value):
    """Parse native output dimensions; Config validates the common size limits."""
    parts = value.lower().split("x")
    if len(parts) != 2 or any(not part.isascii() or not part.isdecimal() for part in parts):
        raise argparse.ArgumentTypeError("target size must use WIDTHxHEIGHT, for example 128x96")
    return tuple(int(part) for part in parts)


def parser():
    p = argparse.ArgumentParser(description="Restore pseudo pixel art to native low-resolution PNG or animated GIF.")
    p.add_argument("-i", "--input", required=True, type=Path)
    p.add_argument("-o", "--output", type=Path, help="default: project output/<input-stem>.png")
    p.add_argument("--colors", type=int,
                   help="maximum visible RGB colors (1-512); PNG defaults to unlimited, GIF caps at 255")
    p.add_argument("--no-semitransparent", action="store_true",
                   help="postprocess alpha: below 75% (192/255) becomes transparent, otherwise opaque")
    p.add_argument("--palette", nargs="?", const="DMC436", choices=PALETTE_IDS,
                   help="optional bead library; flag without a name selects DMC436")
    p.add_argument("--color-mode", choices=("natural", "rgb"), default="natural",
                   help="postprocessing distance: natural (Lab/CIEDE2000) or RGB")
    p.add_argument("--scale", type=int, default=1, help="integer nearest-neighbor export multiplier (1-16)")
    p.add_argument("--sampling", choices=("robust", "center", "median"), default="robust")
    p.add_argument("--alpha-mode", choices=("auto", "binary", "coverage"), default="auto",
                   help="auto: sampled alpha; binary: explicit threshold; coverage: averaged alpha")
    p.add_argument("--local-warp", choices=("auto", "off"), default="auto")
    p.add_argument("--target-size", type=target_size, metavar="WIDTHxHEIGHT",
                   help="fit an adaptive grid with exactly this many output pixels; full source coverage")
    p.add_argument("--frame", type=int, metavar="INDEX",
                   help="zero-based frame index for a multi-frame image (GIF, APNG, TIFF, MPO); "
                        "without it a multi-frame image is rejected")
    p.add_argument("--photo-mode", choices=("auto", "off"), default="auto",
                   help="pixelize ordinary images and unreliable-grid inputs; off disables rendering fallback")
    p.add_argument("--min-pixel-size", type=float, default=2)
    p.add_argument("--max-pixel-size", type=float, default=64)
    p.add_argument("--square", action="store_true", help="require equal nominal x/y spacing")
    p.add_argument("--debug", action="store_true", help="write diagnostic files to output/debug/<output-stem>/")
    p.add_argument("--debug-dir", type=Path, help="override diagnostic directory; requires --debug")
    p.add_argument("--verbose", action="store_true")
    return p


def main(argv=None):
    p = parser()
    args = p.parse_args(argv)
    if args.debug_dir is not None and not args.debug:
        p.error("--debug-dir requires --debug")
    try:
        config = Config(colors=args.colors, palette=args.palette, color_mode=args.color_mode,
                        no_semitransparent=args.no_semitransparent,
                        scale=args.scale, sampling=args.sampling, local_warp=args.local_warp,
                        alpha_mode=args.alpha_mode, photo_mode=args.photo_mode,
                        min_pixel_size=args.min_pixel_size, max_pixel_size=args.max_pixel_size,
                        square=args.square, target_size=args.target_size, frame=args.frame)
        checkout = Path(__file__).resolve().parents[2]
        root = checkout if (checkout / "realpixelart.py").is_file() else Path.cwd()
        if args.output is None:
            args.output = root / "output" / (args.input.stem + ".png")
        suffix = args.output.suffix.lower()
        if suffix not in (".png", ".gif"):
            raise ValueError("output must have a .png or .gif extension")
        if args.input.resolve() == args.output.resolve():
            raise ValueError("input and output paths must differ")
        if suffix == ".gif":
            if args.frame is not None:
                raise ValueError("--frame exports a single frame; use a .png output for that")
            if args.debug:
                raise ValueError("--debug is not implemented for animated GIF output yet")
            sequence = pixelize_sequence(args.input, config)
            info = export_gif(sequence, args.output, args.scale)
            grid = sequence.grid
            print(f"frames={info['frames']}; grid={grid['output_size'][0]}x{grid['output_size'][1]}; "
                  f"spacing={grid['sx']:.3f}x{grid['sy']:.3f}; confidence={sequence.confidence:.3f}; "
                  f"colors={info['colors']}; bytes={info['bytes']}; "
                  f"time={sequence.timings['total']:.3f}s; output={args.output}")
            for message in sequence.diagnostics["warnings"]:
                print(f"realpixelart: {message}", file=sys.stderr)
            if args.verbose:
                for index, confidence in enumerate(sequence.diagnostics['frame_confidence']):
                    print(f"  frame {index}: confidence {confidence:.3f}; anchor={sequence.anchor}", file=sys.stderr)
                for name, seconds in sequence.timings.items():
                    print(f"  {name}: {seconds:.4f} s", file=sys.stderr)
            return 0
        result = pixelize(args.input, config)
        debug_dir = (args.debug_dir or root / "output" / "debug" / args.output.stem) if args.debug else None
        save_result(result, args.output, args.scale, debug_dir=debug_dir, debug=args.debug)
        print(f"grid={result.image.width}x{result.image.height}; "
              f"pixel spacing={result.grid['sx']:.3f}x{result.grid['sy']:.3f}; "
              f"confidence={result.confidence:.3f}; "
              f"alpha={result.diagnostics['structure']['alpha_mode']}; "
              f"time={result.timings['total_with_export']:.3f}s; output={args.output}")
        for message in result.diagnostics["warnings"]:
            print(f"realpixelart: {message}", file=sys.stderr)
        color_info = result.diagnostics["color_processing"]
        if color_info["applied"]:
            print(f"colors={color_info['output_colors']}; palette={args.palette or 'adaptive'}; "
                  f"limit={args.colors or 'unlimited'}; color mode={args.color_mode}")
        if args.verbose:
            print(f"native={result.image.width}x{result.image.height}; heuristic confidence={result.confidence:.3f}; "
                  f"export scale={args.scale}", file=sys.stderr)
            for name, seconds in result.timings.items():
                print(f"  {name}: {seconds:.4f} s", file=sys.stderr)
        return 0
    except MemoryError:
        print("realpixelart: error: insufficient memory for this image; use a machine with more available memory.", file=sys.stderr)
        return 2
    except (ValueError, TypeError, OSError) as exc:
        print(f"realpixelart: error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
