// The stored preference is the shorter side of a reference resolution.
{
  const presets = Object.freeze([
    [854, 480], [1280, 720], [1920, 1080],
    [2560, 1440], [3840, 2160], [7680, 4320]
  ].map(([width, height]) => Object.freeze({width, height, pixels: width * height})));
  const presetFor = value => presets.find(preset => preset.height === value);
  // Above 3840 × 2160 the low-latency queue holds fewer frames than 60 FPS sources need,
  // and playback measured in Chromium fell back to the original. Without a saved choice,
  // interpolation stops there.
  const supported = presetFor(2160);
  globalThis.SmootherResolution = Object.freeze({
    presets,
    presetFor,
    defaultLimit: supported.height,
    // No limit counts as above 4K as well.
    allowsAbove4K(value) { return !(presetFor(value)?.pixels <= supported.pixels); }
  });
}
