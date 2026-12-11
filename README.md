# Smoother – Real-Time Video Frame Interpolation

[한국어](README.ko.md)

Smoother makes motion in web video smoother in Chrome and Edge by generating in-between frames while the video plays. The Practical-RIFE v4.25 model processes the video on your device's GPU.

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
node tests/toolbar.cjs <SDR MP4 below 60 fps> <Chrome for Testing executable>
node tests/bfcache.cjs <Chrome for Testing executable>
```

```bash
node tests/benchmark.cjs <MP4 file> <Chrome for Testing executable>
```

The text of the interface is in `_locales`, in English and Korean. When you add or change a message, change it in both languages.

</details>

## Usage

- Interpolation starts off. Read the data notice in the popup, then press the power button. When Chrome asks, allow access to all sites so Smoother can find playing videos on pages and in embedded players. Press the button again to stop video detection and interpolation.
- The default target is twice the original FPS. Where the display's refresh rate is no higher than the original FPS, the display cannot show more frames, and the original plays. At a playback speed other than 1×, the original FPS multiplied by the speed is what counts. A value that you set under **Target FPS** in the popup is followed whatever the refresh rate.
- Find the source resolution under **Playback details**. In **Playback settings → Maximum interpolation resolution**, 1080p allows up to 2,073,600 pixels per frame, including 1920×1080 and 1080×1920. A 2560×900 video exceeds that limit and plays as the original. The limit follows quality changes during playback and defaults to **2160p**. Above 4K, errors may occur, and the popup says so.
- When the current tab shows interpolated video, the toolbar icon displays the measured output FPS in green, rounded to the nearest whole number. It shows **…** until the first measurement. Hover over the icon to compare the source and output FPS or see why interpolation is inactive.
- Gray **OFF** means global power is off. Blue **ON** means Smoother is waiting for playback or preparing interpolation. **–** means the original video is showing or interpolation is off on this site. **!** indicates an error.
- The popup’s **Current tab** section also shows the playback status and frame rates. Turn off **Use on this site** to switch back to the original video and stop looking for videos on that site.
- Open **Manage sites** in the popup. Choose **Turn back on** beside a domain or **Turn all back on** above the list to allow interpolation on every excluded site.
- **Undo** restores the exclusions from your last **Turn all back on** action, even after you reopen **Manage sites**. Sites you set individually afterward keep their latest setting.

## Supported hardware

- **macOS** — a Mac with Apple M1 or later
- **Windows** — a PC with a discrete GPU
- **Linux (experimental)** — a PC with a discrete GPU

Interpolation needs WebGPU hardware acceleration in the browser. The FPS that is actually shown depends on the GPU and on the video's resolution. Smoother interpolates SDR video on HTTPS pages. HDR video, DRM-protected video and live streams such as video calls play as the original.

[Privacy policy](store/privacy.html) · [MIT License](LICENSE) · [Sources and licenses of the RIFE model and the WebGPU implementation](engine/SOURCES.txt)
