# Smoother Chrome Web Store submission

[한국어](submission.ko.md)

## Files to upload

| Dashboard item | File |
| --- | --- |
| Package | `smoother-<version>.zip` from the [GitHub release](https://github.com/Donghyun-Son/Smoother/releases) of the version being submitted |
| Store icon | [128×128 PNG](../icons/icon-128.png) |
| Screenshots (1280×800) | Korean interface: [compatibility output](screenshots/web-interpolation-ko.png) · [low-latency output](screenshots/low-latency-ko.png). Screenshots of the English interface have not been made yet. |

## Store listing

| Item | Value |
| --- | --- |
| Name | Smoother – Real-Time Video Frame Interpolation |
| Summary | Generates in-between frames for web video on your device's GPU for smoother motion. Choose a target FPS and an output method. |
| Languages | English (default), Korean |
| Suggested category | Entertainment |
| Support page | [Smoother issue tracker](https://github.com/Donghyun-Son/Smoother/issues) |

The name and the summary come from `_locales` in the package, for each language. The detailed description is entered in the dashboard for each language. The Korean text is in [submission.ko.md](submission.ko.md).

### Detailed description

Smoother estimates the motion between two consecutive frames of a web video and shows frames in between. Press the power button in the popup and play a video. The default target is twice the original FPS. You can set an FPS of your own, choose between compatibility output and low-latency output, and turn Smoother off for a single site.

The popup shows the source resolution, the original FPS, the target FPS, the FPS actually shown and the number of generated frames. A stats panel over the video, which you turn on in the popup or with a keyboard shortcut, shows playback stats and stays visible in fullscreen. The FPS actually shown depends on the GPU and on the video's resolution. Where the display's refresh rate is no higher than the original FPS, or where the interpolated video shows fewer frames than the original, the original plays.

On macOS, Smoother supports a Mac with Apple M1 or later. On Windows, it supports a PC with a discrete GPU. On Linux, support for a PC with a discrete GPU is experimental. It needs Chrome 125 or later with graphics acceleration turned on and WebGPU available. Play SDR video on an HTTPS page. HDR video, DRM-protected video, video whose frames the site does not let extensions read, and live streams such as video calls play as the original.

Interpolation is off when Smoother is first installed, and Smoother then runs nothing in web pages. When you turn it on, Chrome asks for access to sites, and Smoother processes on your device the frames and captions of the current video and the input needed to choose and operate the player. The addresses of the page and the video are used to tell a change of video from an advertisement and to recognize the sites you turned off. The browser stores your playback settings (including the maximum interpolation resolution you choose), the domains you turned off, and the domains and action ID needed to undo the latest bulk change. No video or viewing history is sent to the developer or to third parties.

## Privacy practices tab

**Single purpose** — Generates in-between frames for video playing on the web, so that motion looks smoother.

**Storage permission (`storage`)** — Stores, in the Chrome profile on this device, whether interpolation is on, the target FPS, whether to snap the target to a multiple of the original FPS, the output method, the selected maximum interpolation resolution, whether to show the stats panel over the video and the list of domains of the sites for which the user turned interpolation off. The same settings apply the next time a video plays. This storage also keeps the affected domains and an action ID so the user can undo the last bulk change after reopening the site manager.

**Site access (optional host permissions)** — Not requested at installation. When the user turns on interpolation, the popup asks for access to all HTTP and HTTPS sites. With it, Smoother finds and interpolates the playing video on web pages and in embedded players without a click on each site. A site and its player can be on different domains, so the page scripts also run in subframes. Interpolation needs a secure context in which WebGPU is available. On plain HTTP, Smoother tells the user to use the HTTPS page.

**Scripting permission (`scripting`)** — Registers the page scripts when the user turns on interpolation, and adds them to the tabs that are already open, so that a video that is playing is interpolated without a reload. Turning interpolation off removes the registration.

**Remote code** — “No.” The JavaScript, the GPU shaders and the weights and index of the Practical-RIFE v4.25 model are all in the submitted ZIP. The model that is read at run time is a resource of the installed extension.

**Data use** — Frames, active captions and the playback state, the addresses of the current page and video, the pointer and key events used to choose the player and to show its controls, and the display's refresh rate are processed on the device and not kept. The device stores the excluded domains and the domains and action ID needed for one bulk undo. It keeps no browsing history or player-input log. No data is collected on the developer's servers or sent to third parties.

When you declare the types of data used in the dashboard, compare each with the descriptions of “Website content”, “Web history” and “User activity”. For the Limited Use certification, confirm that the data is not sold or transferred to third parties, is used only for frame interpolation and the features around it, and is not used for creditworthiness or lending. [Disclosure requirements for on-device processing](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) · [Guide to the Privacy practices tab](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

**Privacy policy URL** — English [https://donghyun-son.github.io/Smoother/privacy.html](https://donghyun-son.github.io/Smoother/privacy.html) · Korean [https://donghyun-son.github.io/Smoother/privacy.ko.html](https://donghyun-son.github.io/Smoother/privacy.ko.html)

## Test instructions for reviewers

1. Install the extension in Chrome 125 or later with WebGPU and graphics acceleration turned on. No sign-in or test account is needed.
2. Read the note on data handling in the popup, press the power button and allow access to all sites when Chrome asks. Use the defaults in “Playback settings” (compatibility output and an automatic 2× target), then open this video in a new tab and play it. [25 fps SDR test video provided by the W3C](https://media.w3.org/2010/05/bunny/trailer.mp4)
3. Open the popup while the video is playing. Once “Interpolation active” appears, compare the 25 fps source with “Actual output”. Under “Playback details”, check that “Input → target” shows a target of about 50 fps and that the interpolated frame count increases.
4. Turning interpolation off returns to the original playback. Close and reopen the popup to see that the setting stays off.

<details>
<summary>How the icon was made</summary>

The original was generated with the built-in ImageGen and exported as 16, 32, 48 and 128 px PNG files. This prompt was used.

> Create a single original app icon for Smoother, a video frame interpolation extension. A single flowing ivory S ribbon, its lower bend revealing a mint-green intermediate frame, on a deep petrol-blue rounded square. Bold flat silhouette, generous clear space, crisp at 16 px. Straight-on square composition, true transparent background outside the tile, no lettering or shadows.

</details>
