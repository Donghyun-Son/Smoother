# Smoother – Real-Time Video Frame Interpolation

[한국어](README.ko.md)

Smoother makes motion in web video smoother in Chrome and Edge by generating in-between frames on your device’s GPU. The default model, Practical-RIFE v4.25, comes with the extension.

**Coming to the Chrome Web Store**

<details>
<summary>Installing for development</summary>

1. Clone this repository, or download it as a ZIP and extract it.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**. In Edge, open `edge://extensions`.
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. After updating the files in place, click **Reload** on Smoother’s card on the extensions page, then refresh any open video tabs. Restarting the browser alone can leave the previous background worker in use.

When a push to `main` raises the version in `manifest.json`, GitHub Actions runs the tests, builds the ZIP for the Web Store and attaches it to the [release](https://github.com/Donghyun-Son/Smoother/releases) of that version. `tools/package.sh` builds the same ZIP locally.

The unit tests need only Node.js. GitHub Actions also runs them on every push to `main` and on every pull request.

```bash
node --test tests/*.test.cjs
```

The restart test, GPU model test and playback benchmark need `playwright-core` and Chrome for Testing. Set `RIFE_PLAYWRIGHT` to the path of `playwright-core`. The restart test registers the old script list in a temporary profile, updates the extension in place and checks that the restored tab responds. The back/forward cache test leaves a page and returns to it with the effect on and off, and checks that nothing logs an error meanwhile. The benchmark takes an MP4 file longer than 15 seconds.

```bash
node tests/restart.cjs <Chrome for Testing executable>
node tests/webgpu-models.cjs <Chrome for Testing executable>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
node tests/toolbar.cjs <SDR MP4 below 60 fps> <Chrome for Testing executable>
node tests/bfcache.cjs <Chrome for Testing executable>
```

```bash
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
```

VFG benchmarks import the supplied files into a temporary profile and fail if playback falls back to RIFE.

The parity test runs VFG Small and High on the same frames as the official NVIDIA SDK in its Low, Medium and High modes and prints the PSNR between every pair of results. The first step needs an NVIDIA GPU, ffmpeg and NVIDIA's `nvidia-vfx` package, which is covered by NVIDIA's license. Use a 960×544 High graph pair. The test fails if High falls below 50 dB against the SDK's High mode, or if Small is no longer closest to the Low mode.

```bash
uv run tools/vfg_sdk_reference.py <empty work directory>
node tests/vfg-parity.cjs <Chrome for Testing executable> <work directory> --vfg-small <bin file> <json file> --vfg-high <backbone file> <flow file>
```

Set `SMOOTHER_BENCH_TARGET` to change the target FPS from 60, and `SMOOTHER_BENCH_MODES` to choose the output modes, for example `canvasVideo,lowLatency,compatibility`. Each run also reports where an interpolated frame spends its time: CPU work before the GPU submit, the wait until the GPU finishes, the GPU time measured with timestamp queries, and the share of time the GPU spends on interpolation. For the GPU stream the benchmark records capture and render times separately. On macOS, Metal can return zero for the timestamp queries used here or lose the device during profiling. Smoother uses queue completion times for the interpolation average and render p90 on Mac, excluding the wait behind the previous render. Hardware-only timings such as capture GPU time are unavailable there. `SMOOTHER_BENCH_HEADED=1` runs a visible full-screen window on the primary display instead of a headless one. Besides the lag behind the media clock, it measures how far the page's own video trails that clock, and reports the difference as the lag that the output adds. Only the benchmark's probe turns these measurements on.

```bash
node tests/ratechange.cjs <MP4 file with an audio track> <Chrome for Testing executable> [extension folder]
```

The rate-change test does what sites do for press-and-hold 2×: the page sets `playbackRate` from 1 to 2 and back, in holds and quick toggles. For each change it reports whether the session was rebuilt, how long the original video showed, the longest gap between picture updates and when interpolated frames came back. The clip has to be at least 63 seconds long, or 95 with `SMOOTHER_RATECHANGE_SCHEDULE=longhold`, which holds 2× for 36 seconds. Give another extension folder, such as a `git archive` of an earlier commit, to measure that version. `SMOOTHER_BENCH_HEADED` and `SMOOTHER_BENCH_MODES` work as in the benchmark, with the GPU stream as the default mode. `SMOOTHER_RATECHANGE_REPEAT` repeats the run, `SMOOTHER_RATECHANGE_OUT` writes the JSON to a file, `SMOOTHER_RATECHANGE_RAW=1` adds the frame logs, and `SMOOTHER_RATECHANGE_CONSOLE_CHECK=1` logs a deliberate error at the end to show that errors are caught.

In the rate-change results, `pictureFps` tracks the visible picture, including the page's own video. For the extension's output, `outputFps` uses the browser's composition counter and `outputCallbackFps` counts callbacks per second. For GPU streams, `generatedWrittenFps` counts interpolations accepted by the queue and `generatedDrawnFps` counts those drawn to the canvas. The legacy `generatedFps` counts callbacks estimated to be interpolated. It cannot establish the fraction of interpolations displayed.

```bash
node tests/static-overlay.cjs <Chrome for Testing executable> [baseline git ref, default dev]
```

For changes to playback control or resource management, pass the previous commit and set `SMOOTHER_OVERLAY_EXPECT_IDENTICAL=1` to verify that every interpolated frame matches pixel for pixel.

The static-overlay test makes 1080p clips at 120 fps with ffmpeg: burned-in subtitles, a logo and a caption over a moving background, the same background without them, and objects crossing a still background. It interpolates every fourth frame as a 30 fps source would be, compares the frames between with the real ones, and reports PSNR by region for the baseline and the working tree. It also saves strips of both originals and the three frames between. It needs ffmpeg and a Korean font (Malgun Gothic on Windows, or `SMOOTHER_OVERLAY_FONT` and `SMOOTHER_OVERLAY_FONT_THIN`). `SMOOTHER_OVERLAY_DIR` keeps the clips and results, `SMOOTHER_OVERLAY_BACKGROUND` pans over an image of your own instead of the fractal, and `SMOOTHER_OVERLAY_CRF` sets the x264 quality, 20 by default.

The text of the interface is in `_locales`, in English and Korean. When you add or change a message, change it in both languages.

</details>

## Usage

- Interpolation starts off. Read the data notice in the popup, then press the power button. When Chrome asks, allow access to all sites so Smoother can find playing videos on pages and in embedded players. Press the button again to stop video detection and interpolation.
- Press **Alt+Shift+V** (**Option+Shift+V** on Mac) to toggle interpolation for all sites. Site exceptions and the stats setting stay the same. If Smoother needs site access, the shortcut opens the permission notice first.
- Choose a **Target FPS** preset to apply it immediately. Use **Custom** for any value from 1 to 240, including decimals. Choose **Auto (2×)** to restore the default.
- The default target is twice the original FPS. Where the display's refresh rate is no higher than the original FPS, the display cannot show more frames, and the original plays. At a playback speed other than 1×, the original FPS multiplied by the speed is what counts. If a temporary speed-up such as press-and-hold 2× leaves no room for extra frames, Smoother keeps the engine ready for up to 30 seconds. In GPU stream mode on Mac, the page shows the original video directly during the hold. Other modes pass the originals through the existing output. Interpolation resumes when the speed comes back down. A value that you set under **Target FPS** in the popup is followed whatever the refresh rate.
- In **Playback settings**, alignment adjusts a fixed target only when it is very close to a whole multiple of the source FPS. With a 60 fps target, 29.97 fps video plays at a target of 59.94 fps, placing one new frame between each pair of originals. For 24 fps video, both 48 fps (2×) and 72 fps (3×) are too far from 60, so the target stays at 60 fps. Alignment has no effect on **Auto (2×)**.
- Hover over the ⓘ beside **Target FPS**, alignment, **Interpolation model**, **Output method** or **Resolution limit** for help. Click the icon to keep the explanation open. Click it again or press **Esc** to dismiss it.
- Under **Playback settings → Output method**, **GPU stream** and **Direct frames** both skip encoding to keep delay low. The default, GPU stream, captures video from the GPU canvas to reduce frame copies. If that stutters, try Direct frames, which writes each frame individually to a video track. If the selected method cannot start, Smoother switches to **Compatibility** and explains why in the popup. Compatibility encodes the video, which can add delay.
- When frames miss the display, Smoother first estimates motion at a lower resolution if the GPU is busy, then makes fewer frames per original, and only then plays the original.
- Find the source resolution under **Playback details**. In **Playback settings → Resolution limit**, 1080p allows up to 2,073,600 pixels per frame, including 1920×1080 and 1080×1920. A 2560×900 video exceeds that limit and plays as the original. The limit follows quality changes during playback and defaults to **2160p**. Above 4K, errors may occur, and the popup says so.
- When the current tab shows interpolated video, the toolbar icon displays the measured output FPS in green, rounded to the nearest whole number. It shows **…** until the first measurement. Hover over the icon to compare the source and output FPS or see why interpolation is inactive.
- Gray **OFF** means global power is off. Blue **ON** means Smoother is waiting for playback or preparing interpolation. **–** means the original video is showing or interpolation is off on this site. **!** indicates an error.
- The popup’s **Current tab** section also shows the playback status and frame rates. Turn off **Use on this site** to switch back to the original video and stop looking for videos on that site.
- Turn on **Show stats on the video** in the popup or press **Ctrl+Shift+S** (**Command+Shift+S** on Mac) to see playback stats, even in fullscreen. Close the panel with the switch, the same shortcut or the close button when available.
- The popup shows both shortcuts as assigned by the browser. If another extension already uses a key combination, you may see **No shortcut set**. Select **Edit shortcuts** at the top of the popup to choose a different combination.
- Open **Manage sites** in the popup. Choose **Turn back on** beside a domain or **Turn all back on** above the list to allow interpolation on every excluded site.
- **Undo** restores the exclusions from your last **Turn all back on** action, even after you reopen **Manage sites**. Sites you set individually afterward keep their latest setting.

## RIFE settings

**RIFE settings → Auto optimization** is on by default. Once you enable interpolation, RIFE starts with all three features enabled and adjusts the workload as you watch. **Target FPS → Auto (2×)** controls the interpolation ratio separately.

If output falls below 98% of the display-adjusted target for two consecutive samples, RIFE reuses motion estimates. If needed it then disables subtitle protection. It skips motion sharing for a single intermediate. Scene detection stays on unless output falls below 92% of the target or the player falls behind the source. Quality returns one step at a time after about 12 seconds of stable playback. Ending a speed hold restores any extra reductions made during the hold. Press **Ctrl+Shift+S** to see active adjustments.

Turn off auto optimization to adjust the three features below. Your saved manual settings and any choice to turn off auto optimization persist across updates. The settings also apply when RIFE takes over from VFG.

- **Estimate motion for each frame** predicts motion at each requested time. Turn it off to estimate motion once at the midpoint of each pair and adjust displacement and blending for each intermediate frame. This saves GPU work but can distort fast motion or overlapping objects.
- **Protect subtitles and logos** keeps text and logos embedded in the video steady. Turning it off skips the detection passes and frees the GPU memory they need.
- **Detect scene changes** holds the preceding picture across a hard cut until the next original is due. Turning it off can blend unrelated scenes.

With GPU stream and per-frame estimation, RIFE can process multiple times in parallel at aligned 3× to 5× interpolation ratios when GPU memory permits. For example, a 120 fps target on a 24 fps clip groups four intermediate times together. At double playback speed the target is 48 originals and 192 interpolations per second. Actual output depends on the hardware and display refresh rate.

In the [RTX 5090 test with 4K 24 fps video at double speed](benchmarks/rtx5090-4k24-2x.json), browser composition averaged 157.1 fps with the previous implementation, 237.1–237.4 fps with parallel inference and 238.2 fps with shared motion. Each measurement covered a 36-second hold in headless Chromium with a synthetic clip. Set `SMOOTHER_RIFE_AUTO_OPTIMIZE=0` for manual comparisons in the rate-change test. Setting any of `SMOOTHER_RIFE_PER_FRAME_MOTION`, `SMOOTHER_RIFE_OVERLAY_PROTECTION` and `SMOOTHER_RIFE_SCENE_DETECTION` to `0` also selects manual mode and disables that feature.

In the [live YouTube 4K 24 fps tests](benchmarks/rtx5090-youtube-4k24-2x.json), two videos averaged 221.2–223.2 fps with all three features enabled manually and 231.3–232.6 fps with auto optimization during 14 seconds at twice normal speed and a 120 fps target. Neither held 240 fps throughout. Separate 36-second trials ended when the player began waiting near 60 seconds of media time.

Run `node tests/youtube-ratechange.cjs <Chrome for Testing executable> Ar62gUwmjz4 auto 14` to repeat a trial. Use `manual` for all three features on or `shared` for shared motion with both protections on. The other video ID is `3xEed2FQxO4`. The test stops on a quality change or playback interruption. Set `SMOOTHER_YOUTUBE_OUT` to a JSON path to save the samples and segment summaries.

## Optional VFG models (experimental)

Smoother runs VFG Small and VFG High in the browser using WebGPU. Both require `shader-f16` and `Float16Array`. These are unofficial implementations. Their output may differ from the NVIDIA SDK.

1. In the popup, open **Playback settings → Manage VFG models**. Smoother includes only the RIFE weights. Import VFG files only if you have permission to use them.
2. Expand the file requirements under the model name to check the filenames. Click **Import** and select both files at once.
   - **VFG Small** uses `vfg-small.bin` and `vfg-small.json`. Smoother checks both files against the exact SHA-256 hashes for the `FGX_Small` format used by [webgpu-vsr at revision 563dcb6](https://github.com/wyanzhao/webgpu-vsr/blob/563dcb6593d49c1f13968091d3d5e85baece30ec/extension/src/weights/vfg_loader.ts).
   - **VFG High** requires two self-contained EMA32 FP16 ONNX graphs with matching fixed dimensions. For 16:9 video, one example pair is `vfg_ema32_backbone_640x384_fp16.onnx` and `vfg_ema32_flow_640x384_fp16.onnx`. The dimensions in the names describe the padded motion estimation grid. Both dimensions must be multiples of 32.
3. In **Playback settings → Interpolation model**, choose **VFG Small** or **VFG High**. Check **Playback details → Model in use** while a video plays.

An unpacked install can also pick up VFG files from a `local-models` folder beside `manifest.json`. Git ignores the folder and `tools/package.sh` leaves it out, so the files stay on that computer. Put the files there with a `models.json` that names them, then reload the extension. Smoother imports each listed model that is not installed yet, with the same checks as **Import**. A model removed on the model page comes back at the next reload. To switch to another High graph, change `models.json`, remove the installed High model, then reload.

```json
{
  "vfg-small": ["vfg-small.bin", "vfg-small.json"],
  "vfg-high": ["vfg_ema32_backbone_640x384_fp16.onnx", "vfg_ema32_flow_640x384_fp16.onnx"]
}
```

If a model is missing, incompatible, fails to run or falls behind, Smoother tries RIFE and shows the reason in the popup. Under **Manage VFG models**, **Replace** and **Remove** affect only the copy saved in this browser profile. Smoother never uploads your files.

In the [RTX 5090 playback test](benchmarks/rtx5090-vfg-playback.json) at 1080p, 29.97 to 59.94 fps, interpolation averaged 5.38 ms for Small, 6.74 ms for RIFE and 23.96 ms for High with a 640×384 graph. The 960×544 graph could not keep up on the same clip and playback switched to RIFE.

In the [SDK comparison](benchmarks/rtx5090-vfg-sdk-parity.json), the same frames went through Smoother and the official NVIDIA SDK 1.3. VFG High matched the SDK's High mode at 57.6 dB on average. VFG Small came closest to the Low mode at 39.8 dB, but differed from it about as much as the SDK's Medium and High modes differ from each other (39.7 dB), so it is not shown to be the same model. Smoother has no counterpart to the Medium mode.

In the [GPU stream test](benchmarks/rtx5090-canvas-video.json) on the same GPU with RIFE at 29.97 to 59.94 fps, the GPU stream showed the picture 37 ms behind the page's own video at 1080p and 42 ms at 4K; Compatibility output added 97 and 270 ms.

## Supported hardware

- **macOS** — a Mac with Apple M1 or later
- **Windows** — a PC with a discrete GPU
- **Linux (experimental)** — a PC with a discrete GPU

Interpolation needs WebGPU hardware acceleration in the browser. The FPS that is actually shown depends on the GPU and on the video's resolution. Smoother interpolates SDR video on HTTPS pages. HDR video, DRM-protected video and live streams such as video calls play as the original.

[Privacy policy](store/privacy.html) · [MIT License](LICENSE) · [Sources and licenses of the RIFE model and the WebGPU implementation](engine/SOURCES.txt)
