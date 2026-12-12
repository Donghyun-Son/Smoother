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

The restart test, GPU model test and playback benchmark need `playwright-core` and Chrome for Testing. Set `RIFE_PLAYWRIGHT` to the path of `playwright-core`. The restart test registers the old script list in a temporary profile, updates the extension in place and checks that the restored tab responds. The back/forward cache test leaves a page and returns to it with the effect on and off, and checks that nothing logs an error meanwhile. The caption test shows a native caption track over the canvas output and compares the drawn cues with Chrome's own. The benchmark takes an MP4 file longer than 15 seconds.

```bash
node tests/restart.cjs <Chrome for Testing executable>
node tests/webgpu-models.cjs <Chrome for Testing executable>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/webgpu-vfg.cjs <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
node tests/toolbar.cjs <SDR MP4 below 60 fps> <Chrome for Testing executable>
node tests/bfcache.cjs <Chrome for Testing executable>
node tests/captions.cjs <Chrome for Testing executable>
```

```bash
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-small <bin file> <json file>
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable> --vfg-high <backbone file> <flow file>
```

VFG benchmarks import the supplied files into a temporary profile and fail if playback falls back to RIFE.

Set `SMOOTHER_BENCH_TARGET` to change the target FPS from 60, and `SMOOTHER_BENCH_MODES` to choose the output modes, for example `compatibility,lowLatency,canvas`. Each run also reports where an interpolated frame spends its time: CPU work before the GPU submit, the wait until the GPU finishes, the GPU time measured with timestamp queries, and the share of time the GPU spends on interpolation. For the canvas it reports the GPU time of each capture and render instead. `SMOOTHER_BENCH_HEADED=1` runs a visible full-screen window on the primary display instead of a headless one, and counts from a trace how often Chrome turns on NVIDIA super resolution and RTX HDR for the video on screen. Besides the lag behind the media clock, it measures how far the page's own video trails that clock, and reports the difference as the lag that the output adds. Only the benchmark's probe turns these measurements on.

The text of the interface is in `_locales`, in English and Korean. When you add or change a message, change it in both languages.

</details>

## Usage

- Interpolation starts off. Read the data notice in the popup, then press the power button. When Chrome asks, allow access to all sites so Smoother can find playing videos on pages and in embedded players. Press the button again to stop video detection and interpolation.
- The default target is twice the original FPS. Where the display's refresh rate is no higher than the original FPS, the display cannot show more frames, and the original plays. At a playback speed other than 1×, the original FPS multiplied by the speed is what counts. A value that you set under **Target FPS** in the popup is followed whatever the refresh rate.
- **Playback settings → Output method** is **Canvas** by default. Smoother draws each video frame once on the GPU and shows the originals and the in-between frames on a WebGPU canvas over the video, rendering each in-between frame at the size it is shown at, just before it is due. **Low latency** and **Compatibility** play the interpolated video in a second video element instead; Compatibility encodes it, which adds about 50 to 220 ms more. Where the canvas cannot be used, Compatibility plays it and the popup says why. Captions that the browser draws for the video appear over the canvas.
- The canvas is not video to the graphics driver, so NVIDIA RTX Video Super Resolution and RTX Video HDR do not apply to it. **Canvas as video (experimental)** renders the same frames at the source size and plays them in a video element through `captureStream()`, without encoding; Chrome then turns on both for it as it does for the page's own video. It adds 0 to 20 ms over the canvas in our tests.
- When frames miss the display, Smoother first estimates motion at a lower resolution if the GPU is busy, then makes fewer frames per original, and only then plays the original.
- Find the source resolution under **Playback details**. In **Playback settings → Maximum interpolation resolution**, 1080p allows up to 2,073,600 pixels per frame, including 1920×1080 and 1080×1920. A 2560×900 video exceeds that limit and plays as the original. The limit follows quality changes during playback and defaults to **2160p**. Above 4K, errors may occur, and the popup says so.
- When the current tab shows interpolated video, the toolbar icon displays the measured output FPS in green, rounded to the nearest whole number. It shows **…** until the first measurement. Hover over the icon to compare the source and output FPS or see why interpolation is inactive.
- Gray **OFF** means global power is off. Blue **ON** means Smoother is waiting for playback or preparing interpolation. **–** means the original video is showing or interpolation is off on this site. **!** indicates an error.
- The popup’s **Current tab** section also shows the playback status and frame rates. Turn off **Use on this site** to switch back to the original video and stop looking for videos on that site.
- Open **Manage sites** in the popup. Choose **Turn back on** beside a domain or **Turn all back on** above the list to allow interpolation on every excluded site.
- **Undo** restores the exclusions from your last **Turn all back on** action, even after you reopen **Manage sites**. Sites you set individually afterward keep their latest setting.

## Optional VFG models (experimental)

Smoother runs VFG Small and VFG High in the browser using WebGPU. Both require `shader-f16` and `Float16Array`. These are unofficial implementations. Their output may differ from the NVIDIA SDK.

1. In the popup, open **Playback settings → Manage VFG models**. Smoother includes only the RIFE weights. Import VFG files only if you have permission to use them.
2. Click **Import** beside the model and select both matching files at once.
   - **VFG Small** uses `vfg-small.bin` and `vfg-small.json`. Smoother checks both files against the exact SHA-256 hashes for the `FGX_Small` format used by [webgpu-vsr at revision 563dcb6](https://github.com/wyanzhao/webgpu-vsr/blob/563dcb6593d49c1f13968091d3d5e85baece30ec/extension/src/weights/vfg_loader.ts).
   - **VFG High** requires two self-contained EMA32 FP16 ONNX graphs with matching fixed dimensions. For 16:9 video, one example pair is `vfg_ema32_backbone_640x384_fp16.onnx` and `vfg_ema32_flow_640x384_fp16.onnx`. The dimensions in the names describe the padded motion estimation grid. Both dimensions must be multiples of 32.
3. In **Playback settings → Interpolation model**, choose **VFG Small** or **VFG High**. Check **Playback details → Model in use** while a video plays.

If a model is missing, incompatible, fails to run or falls behind, Smoother tries RIFE and shows the reason in the popup. Under **Manage VFG models**, **Replace** and **Remove** affect only the copy saved in this browser profile. Smoother never uploads your files.

In the [RTX 5090 playback test](benchmarks/rtx5090-vfg-playback.json) at 1080p, 29.97 to 59.94 fps, interpolation averaged 5.38 ms for Small, 6.74 ms for RIFE and 23.96 ms for High with a 640×384 graph. The 960×544 graph could not keep up on the same clip and playback switched to RIFE.

In the [canvas output test](benchmarks/rtx5090-gpu-pipeline.json) on the same GPU at 29.97 to 59.94 fps, the canvas showed the picture 50 to 51 ms behind the page's own video for RIFE at 1080p and 4K, 55 ms for Small and 65 ms for High. The previous default, Compatibility output, added 100 to 120 ms at 1080p and about 270 ms at 4K or with High.

## Supported hardware

- **macOS** — a Mac with Apple M1 or later
- **Windows** — a PC with a discrete GPU
- **Linux (experimental)** — a PC with a discrete GPU

Interpolation needs WebGPU hardware acceleration in the browser. The FPS that is actually shown depends on the GPU and on the video's resolution. Smoother interpolates SDR video on HTTPS pages. HDR video, DRM-protected video and live streams such as video calls play as the original.

[Privacy policy](store/privacy.html) · [MIT License](LICENSE) · [Sources and licenses of the RIFE model and the WebGPU implementation](engine/SOURCES.txt)
