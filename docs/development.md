# Developing Smoother

[README](../README.md) · [한국어](development.ko.md)

Run commands from the repository root. Load that directory as an unpacked extension without a build step. After updating an unpacked install, click **Reload** on Smoother’s card in the browser’s extensions page, then refresh open video tabs. Restarting alone can leave a cached worker active when the version stays the same.

## Where to make changes

| Area | Files |
| --- | --- |
| Permissions, shortcuts, script registration and toolbar | [background/main.js](../background/main.js) and [background/toolbar.js](../background/toolbar.js) |
| Video discovery, playback and frame rate selection | [content/media-sites.js](../content/media-sites.js), [content/playback.js](../content/playback.js) and [content/cadence.js](../content/cadence.js) |
| Output paths, placement and stats | [content/output/](../content/output/), [content/presentation.js](../content/presentation.js) and [content/stats-overlay.js](../content/stats-overlay.js) |
| GPU engines, weights and model storage | [engine/](../engine/) and [source and license notes](../engine/SOURCES.txt) |
| Popup, site manager and model manager | [popup.html](../popup.html), [sites.html](../sites.html) and [models.html](../models.html) load scripts and styles from [ui/](../ui/) |
| Translation, resolution presets and saved sites | [shared/](../shared/) and [_locales/](../_locales/) |
| Tests and benchmark reports | [tests/](../tests/) and [benchmarks/](../benchmarks/) |

The service worker registers the scripts in the order listed in `background/main.js`. Put dependencies before the scripts that use them. When adding a runtime file, include it in the explicit ZIP file list in [tools/package.sh](../tools/package.sh).

The text of the interface is in `_locales`, in English and Korean. When you add or change a message, change it in both languages.

## Unit tests and packaging

The unit tests need only Node.js. GitHub Actions also runs them on every push to `main` and on every pull request.

```bash
node --test tests/*.test.cjs
```

When a push to `main` raises the version in `manifest.json`, GitHub Actions runs the tests, builds the ZIP for the Web Store and attaches it to the [release](https://github.com/Donghyun-Son/Smoother/releases) of that version. `tools/package.sh` builds the same ZIP locally.

## Browser tests

The restart test, GPU model test and playback benchmark need `playwright-core` and Chrome for Testing. Set `RIFE_PLAYWRIGHT` to the path of `playwright-core`. The restart test registers the old script list in a temporary profile, updates the extension in place and checks that the restored tab responds. The back/forward cache test leaves a page and returns to it with the effect on and off, and checks that nothing logs an error meanwhile. The benchmark takes an MP4 file longer than 15 seconds.

```bash
node tests/restart.cjs <Chrome for Testing executable>
node tests/webgpu-models.cjs <Chrome for Testing executable>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
node tests/toolbar.cjs <SDR MP4 below 60 fps> <Chrome for Testing executable>
node tests/bfcache.cjs <Chrome for Testing executable>
```

## Playback benchmark

```bash
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
```

VFG benchmarks import the supplied files into a temporary profile and fail if playback falls back to RIFE.

Set `SMOOTHER_BENCH_TARGET` to change the target FPS from 60, and `SMOOTHER_BENCH_MODES` to choose the output modes, for example `canvasVideo,lowLatency,compatibility`. Each run also reports where an interpolated frame spends its time: CPU work before the GPU submit, the wait until the GPU finishes, the GPU time measured with timestamp queries, and the share of time the GPU spends on interpolation. For the GPU stream the benchmark records capture and render times separately. On macOS, Metal can return zero for the timestamp queries used here or lose the device during profiling. Smoother uses queue completion times for the interpolation average and render p90 on Mac, excluding the wait behind the previous render. Hardware-only timings such as capture GPU time are unavailable there. `SMOOTHER_BENCH_HEADED=1` runs a visible full-screen window on the primary display instead of a headless one. Besides the lag behind the media clock, it measures how far the page's own video trails that clock, and reports the difference as the lag that the output adds. Only the benchmark's probe turns these measurements on.

## NVIDIA SDK comparison

The parity test runs VFG Small and High on the same frames as the official NVIDIA SDK in its Low, Medium and High modes and prints the PSNR between every pair of results. The first step needs an NVIDIA GPU, ffmpeg and NVIDIA's `nvidia-vfx` package, which is covered by NVIDIA's license. Use a 960×544 High graph pair. The test fails if High falls below 50 dB against the SDK's High mode, or if Small is no longer closest to the Low mode.

```bash
uv run tools/vfg_sdk_reference.py <empty work directory>
node tests/vfg-parity.cjs <Chrome for Testing executable> <work directory> --vfg-small <bin file> <json file> --vfg-high <backbone file> <flow file>
```

## Playback speed changes

```bash
node tests/ratechange.cjs <MP4 file with an audio track> <Chrome for Testing executable> [extension folder]
```

The rate-change test does what sites do for press-and-hold 2×: the page sets `playbackRate` from 1 to 2 and back, in holds and quick toggles. For each change it reports whether the session was rebuilt, how long the original video showed, the longest gap between picture updates and when interpolated frames came back. The clip has to be at least 63 seconds long, or 95 with `SMOOTHER_RATECHANGE_SCHEDULE=longhold`, which holds 2× for 36 seconds. Give another extension folder, such as a `git archive` of an earlier commit, to measure that version. `SMOOTHER_BENCH_HEADED` and `SMOOTHER_BENCH_MODES` work as in the benchmark, with the GPU stream as the default mode. `SMOOTHER_RATECHANGE_REPEAT` repeats the run, `SMOOTHER_RATECHANGE_OUT` writes the JSON to a file, `SMOOTHER_RATECHANGE_RAW=1` adds the frame logs, and `SMOOTHER_RATECHANGE_CONSOLE_CHECK=1` logs a deliberate error at the end to show that errors are caught.

In the rate-change results, `pictureFps` tracks the visible picture, including the page's own video. For the extension's output, `outputFps` uses the browser's composition counter and `outputCallbackFps` counts callbacks per second. For GPU streams, `generatedWrittenFps` counts interpolations accepted by the queue and `generatedDrawnFps` counts those drawn to the canvas. The legacy `generatedFps` counts callbacks estimated to be interpolated. It cannot establish the fraction of interpolations displayed.

## Static subtitles and logos

```bash
node tests/static-overlay.cjs <Chrome for Testing executable> [baseline git ref, default dev]
```

For changes to playback control or resource management, pass the previous commit and set `SMOOTHER_OVERLAY_EXPECT_IDENTICAL=1` to verify that every interpolated frame matches pixel for pixel.

The static-overlay test makes 1080p clips at 120 fps with ffmpeg: burned-in subtitles, a logo and a caption over a moving background, the same background without them, and objects crossing a still background. It interpolates every fourth frame as a 30 fps source would be, compares the frames between with the real ones, and reports PSNR by region for the baseline and the working tree. It also saves strips of both originals and the three frames between. It needs ffmpeg and a Korean font (Malgun Gothic on Windows, or `SMOOTHER_OVERLAY_FONT` and `SMOOTHER_OVERLAY_FONT_THIN`). `SMOOTHER_OVERLAY_DIR` keeps the clips and results, `SMOOTHER_OVERLAY_BACKGROUND` pans over an image of your own instead of the fractal, and `SMOOTHER_OVERLAY_CRF` sets the x264 quality, 20 by default.
