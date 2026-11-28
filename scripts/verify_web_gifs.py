"""Decode the JavaScript-encoded GIFs with Pillow and compare to the fixtures.

This is the cross-language check for the GIF path: the encoders legitimately
differ in their byte stream (docs/GIF_ANIMATION.md sec. 9), so what must match is
the decoded result - per-frame pixels, delays and loop count.

    python scripts/export_web_reference.py
    node scripts/emit_web_gifs.mjs
    python scripts/verify_web_gifs.py
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference-dir", type=Path, default=ROOT / "build/web-reference")
    parser.add_argument("--gif-dir", type=Path, default=ROOT / "build/web-gifs")
    args = parser.parse_args()
    sequences = args.reference_dir / "sequences"
    manifest = sequences / "manifest.json"
    if not manifest.is_file():
        print(f"verify_web_gifs: no fixtures at {manifest}", file=sys.stderr)
        return 1
    failures = 0
    for filename in json.loads(manifest.read_text(encoding="utf-8")):
        record = json.loads((sequences / filename).read_text(encoding="utf-8"))
        path = args.gif_dir / (record["name"] + ".gif")
        expected = record["expected"]
        if not path.is_file():
            print(f"MISSING {record['name']}: {path}", file=sys.stderr)
            failures += 1
            continue
        with Image.open(path) as opened:
            frames, delays = [], []
            for index in range(opened.n_frames):
                opened.seek(index)
                frames.append(np.asarray(opened.convert("RGBA")).copy())
                delays.append(opened.info.get("duration"))
            loop = opened.info.get("loop")
        wanted = [np.frombuffer((sequences / entry["source"]).read_bytes(), np.uint8)
                  .reshape(entry["height"], entry["width"], 4) for entry in expected["frames"]]
        problems = []
        if len(frames) != len(wanted):
            problems.append(f"frames {len(frames)} != {len(wanted)}")
        elif not all(np.array_equal(actual, want) for actual, want in zip(frames, wanted)):
            differing = [index for index, (actual, want) in enumerate(zip(frames, wanted))
                         if not np.array_equal(actual, want)]
            problems.append(f"frame pixels differ in {differing}")
        if delays != expected["duration"]:
            problems.append(f"delays {delays} != {expected['duration']}")
        if loop != expected["loop"]:
            problems.append(f"loop {loop} != {expected['loop']}")
        if problems:
            failures += 1
            print(f"FAIL {record['name']}: " + "; ".join(problems), file=sys.stderr)
        else:
            print(f"PASS {record['name']}: {len(frames)} frames, delays {delays}, loop {loop}")
    stress = args.gif_dir / 'encoder-stress.gif'
    with Image.open(stress) as opened:
        wanted = np.frombuffer((args.gif_dir / 'encoder-stress.rgba').read_bytes(), np.uint8).reshape(256, 512, 4)
        assert opened.n_frames == 2, 'duplicate stress frames must be retained'
        assert opened.info.get('loop') is None, 'play-once GIF must not gain a loop extension'
        for index, duration in enumerate((0, 90)):
            opened.seek(index)
            actual = np.asarray(opened.convert('RGBA')).copy()
            actual[actual[..., 3] == 0, :3] = 0
            assert np.array_equal(actual, wanted), 'large LZW/reset frame differs'
            assert opened.info.get('duration') == duration, 'GIF timing changed'
    print('PASS encoder-stress: large LZW/reset payload, duplicate frames, transparency, zero delay')
    if failures:
        print(f"verify_web_gifs: {failures} animation(s) failed", file=sys.stderr)
        return 1
    print("verify_web_gifs: every JavaScript-encoded GIF decodes to the Python frames")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
