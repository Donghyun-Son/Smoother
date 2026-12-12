# /// script
# requires-python = ">=3.12"
# dependencies = ["nvidia-vfx==0.2.0.0", "cupy-cuda13x==14.2.0", "numpy==2.4.6"]
#
# [[tool.uv.index]]
# url = "https://pypi.nvidia.com"
# ///
"""Render reference frames with the official NVIDIA Video Frame Generation SDK.

Run `uv run tools/vfg_sdk_reference.py <empty work directory>` on an NVIDIA GPU
with ffmpeg on PATH, then `node tests/vfg-parity.cjs` on the same directory.
The nvidia-vfx package is NVIDIA's own Python binding and is covered by NVIDIA's
license, not by Smoother's. This script only calls its public API.

It writes three 960x540 RGB24 frame pairs under frames/, and the Low, Medium
and High results at t=0.25 and t=0.5 as out/sdk-<mode>_<pair>_t<t>.rgb.
Automatic shot-change detection is off, so every result comes from the model.
reference.json records the versions and the SHA-256 of each input frame.
"""

import hashlib
import json
import subprocess
import sys
from pathlib import Path

import cupy as cp
import numpy as np
import nvvfx
from nvvfx import VideoFrameGeneration as VFG

W, H = 960, 540
STEPS = [0.25, 0.5]


def ffmpeg_frames(source, select, count, width, height):
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "lavfi", "-i", source, "-vf", f"select='{select}'",
         "-fps_mode", "passthrough", "-frames:v", str(count), "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:"],
        check=True, capture_output=True).stdout
    frames = np.frombuffer(raw, np.uint8).reshape(count, height, width, 3)
    return [frame.copy() for frame in frames]


def make_frames():
    # A zooming fractal, moving test-pattern shapes, and a pan of 18x6 pixels across a fractal.
    big = ffmpeg_frames("mandelbrot=size=1200x700:rate=25", "eq(n,300)", 1, 1200, 700)[0]
    return {
        "mandel": ffmpeg_frames(f"mandelbrot=size={W}x{H}:rate=25", "eq(n,100)+eq(n,102)", 2, W, H),
        "testsrc": ffmpeg_frames(f"testsrc2=size={W}x{H}:rate=30", "eq(n,30)+eq(n,31)", 2, W, H),
        "pan": [big[30:30 + H, 40:40 + W].copy(), big[36:36 + H, 58:58 + W].copy()],
    }


def main():
    root = Path(sys.argv[1])
    (root / "frames").mkdir(parents=True, exist_ok=True)
    (root / "out").mkdir(exist_ok=True)
    pairs = make_frames()
    hashes = {}
    for pair, frames in pairs.items():
        for i, frame in enumerate(frames, 1):
            name = f"{pair}_{i}.rgb"
            frame.tofile(root / "frames" / name)
            hashes[name] = hashlib.sha256(frame.tobytes()).hexdigest()

    def gpu(frame):
        return cp.asarray(frame.transpose(2, 0, 1).astype(np.float32) / 255.0)

    for mode in (VFG.Mode.LOW, VFG.Mode.MEDIUM, VFG.Mode.HIGH):
        with VFG(mode=mode, automatic_shot_change_detection_enabled=False) as effect:
            effect.input_width, effect.input_height = W, H
            effect.load()
            for pair, (a, b) in pairs.items():
                a, b = gpu(a), gpu(b)
                for t in STEPS:
                    out = cp.from_dlpack(effect.run_at_timestep(a, b, t).image).copy()
                    cp.cuda.runtime.deviceSynchronize()
                    rgb = np.clip(np.rint(cp.asnumpy(out).transpose(1, 2, 0) * 255.0), 0, 255).astype(np.uint8)
                    rgb.tofile(root / "out" / f"sdk-{mode.name.lower()}_{pair}_t{t}.rgb")

    reference = {
        "nvidiaVfx": nvvfx.__version__,
        "sdk": nvvfx.get_sdk_version(),
        "gpu": cp.cuda.runtime.getDeviceProperties(0)["name"].decode(),
        "ffmpeg": subprocess.run(["ffmpeg", "-version"], check=True, capture_output=True, text=True).stdout.split("\n")[0],
        "size": [W, H],
        "steps": STEPS,
        "frames": hashes,
    }
    (root / "reference.json").write_text(json.dumps(reference, indent=2) + "\n")
    print(json.dumps(reference, indent=2))


if __name__ == "__main__":
    main()
