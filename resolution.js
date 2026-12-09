// The stored preference is the shorter side of a reference resolution.
{
  const presets = Object.freeze([
    [854, 480], [1280, 720], [1920, 1080],
    [2560, 1440], [3840, 2160], [7680, 4320]
  ].map(([width, height]) => Object.freeze({width, height, pixels: width * height})));
  globalThis.SmootherResolution = Object.freeze({
    presets,
    presetFor(value) { return presets.find(preset => preset.height === value); }
  });
}
