#!/usr/bin/env bash
# Package the extension for the Chrome Web Store.
# tools/package.sh [output.zip]   (default: release/smoother-<manifest version>.zip)
set -euo pipefail
cd "$(dirname "$0")/.."

files=(
  manifest.json LICENSE
  _locales/en/messages.json _locales/ko/messages.json
  icons/smoother.svg icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png
  store/privacy.html store/privacy.ko.html

  background/main.js background/toolbar.js
  shared/messages.js shared/resolution.js shared/saved-sites.js

  popup.html sites.html models.html
  ui/theme.css ui/popup.css ui/popup.js ui/settings.js
  ui/sites.css ui/sites.js ui/models.css ui/models.js

  content/media-sites.js content/cadence.js content/presentation.js content/stats-overlay.js content/playback.js
  content/output/direct-output.js content/output/gpu-frames.js
  content/output/canvas-output.js content/output/native-output.js

  engine/rife.js engine/adapter.js engine/gpu-timer.js
  engine/model-store.js engine/model-client.js engine/vfg.js engine/vfg-small.js engine/vfg-high.js
  engine/SOURCES.txt engine/LICENSE-FrameBoost.txt engine/LICENSE-WebGPU-VSR.txt
  engine/ort/LICENSE engine/ort/ThirdPartyNotices.txt
  engine/ort/ort.webgpu.bundle.min.mjs engine/ort/ort-wasm-simd-threaded.asyncify.wasm
  engine/models/rife425.bin engine/models/rife425.json engine/models/LICENSE
)

node tools/extension-files.cjs "${files[@]}"
for file in "${files[@]}"; do
  [[ -f $file ]] || { echo "Missing file: $file" >&2; exit 1; }
done

version=$(node -p 'require("./manifest.json").version')
output=${1:-release/smoother-$version.zip}
mkdir -p "$(dirname "$output")"
rm -f "$output"
if command -v zip >/dev/null; then
  zip -q -X -D -9 "$output" "${files[@]}"
else
  bsdtar --format zip -cf "$output" "${files[@]}"
fi
echo "$output"
