# Smoother – Real-Time Video Frame Interpolation

[한국어](README.ko.md)

Smoother makes motion in web video smoother in Chrome and Edge by generating in-between frames while the video plays. The Practical-RIFE v4.25 model processes the video on your device's GPU.

**Coming to the Chrome Web Store**

<details>
<summary>Installing for development</summary>

1. Clone this repository, or download it as a ZIP and extract it.
2. Open `chrome://extensions` in Chrome and turn on **Developer mode**. In Edge, open `edge://extensions`.
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. After you reload the extension, reload the video tabs that were open.

When a push to `main` raises the version in `manifest.json`, GitHub Actions runs the tests, builds the ZIP for the Web Store and attaches it to the [release](https://github.com/Donghyun-Son/Smoother/releases) of that version. `tools/package.sh` builds the same ZIP locally.

The unit tests need only Node.js. GitHub Actions also runs them on every push to `main` and on every pull request.

```bash
node --test tests/*.test.cjs
```

The tests that run the model on a GPU and the playback benchmark need `playwright-core` and Chrome for Testing. Set `RIFE_PLAYWRIGHT` to the path of `playwright-core`. The benchmark takes an MP4 file longer than 15 seconds.

```bash
node tests/webgpu-models.cjs <Chrome for Testing executable>
```

```bash
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable>
```

The text of the interface is in `_locales`, in English and Korean. When you add or change a message, change it in both languages.

</details>

## Usage

- Interpolation is off at first. Read the note on data handling in the popup and turn on **Auto-apply**. Chrome then asks for access to all sites, which Smoother needs to find videos. While Auto-apply is off, Smoother runs nothing in web pages. From then on, playing a video on a web page or in an embedded player starts interpolation automatically. Turning the same setting off stops both the search for videos and interpolation.
- The default target is twice the original FPS. Where the display's refresh rate is no higher than the original FPS, the display cannot show more frames, and the original plays. At a playback speed other than 1×, the original FPS multiplied by the speed is what counts. A value that you set under **Target FPS** in the popup is followed whatever the refresh rate.
- When **Current tab** shows **Interpolation active**, compare the source and actual output FPS. Turn off **Use on this site** to switch back to the original video and stop looking for videos on that site. Use the same switch to turn interpolation back on.

## Supported hardware

- **macOS** — a Mac with Apple M1 or later
- **Windows** — a PC with a discrete GPU
- **Linux (experimental)** — a PC with a discrete GPU

Interpolation needs WebGPU hardware acceleration in the browser. The FPS that is actually shown depends on the GPU and on the video's resolution. Smoother interpolates SDR video on HTTPS pages. HDR video, DRM-protected video and live streams such as video calls play as the original.

[Privacy policy](store/privacy.html) · [MIT License](LICENSE) · [Sources and licenses of the RIFE model and the WebGPU implementation](engine/SOURCES.txt)
