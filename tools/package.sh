#!/usr/bin/env bash
# Package the extension for the Chrome Web Store.
# tools/package.sh [output.zip]   (default: release/smoother-<manifest version>.zip)
set -euo pipefail
cd "$(dirname "$0")/.."

files=(
  manifest.json LICENSE service-worker.js background.js toolbar.js messages.js resolution.js saved-sites.js _locales/en/messages.json _locales/ko/messages.json
  engine/rife.js engine/adapter.js engine/SOURCES.txt engine/LICENSE-FrameBoost.txt
  engine/model-store.js engine/model-client.js engine/vfg.js engine/vfg-small.js engine/vfg-high.js engine/gpu-timer.js
  engine/LICENSE-WebGPU-VSR.txt engine/ort/LICENSE engine/ort/ThirdPartyNotices.txt
  engine/ort/ort.webgpu.bundle.min.mjs engine/ort/ort-wasm-simd-threaded.asyncify.wasm
  engine/models/rife425.bin engine/models/rife425.json engine/models/LICENSE
  direct-output.js gpu-frames.js canvas-output.js native-output.js media-sites.js presentation.js stats-overlay.js playback.js
  ui.css popup.html popup.css popup.js settings-ui.js
  sites.html sites.js sites.css
  models.html models.js models.css
  icons/smoother.svg icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png
  store/privacy.html store/privacy.ko.html
)

# Check manifest resources and the files loaded by the popup, options page and background worker.
node -e '
  const manifest = require("./manifest.json"), packaged = new Set(process.argv.slice(1));
  const read = file => require("fs").readFileSync(file, "utf8");
const uiPages = [manifest.action.default_popup, manifest.options_ui.page, "models.html"];
  const referenced = [
    manifest.background?.service_worker,
    // The worker imports and the scripts that the background script adds to pages.
    ...[manifest.background.service_worker, "background.js"].flatMap(file =>
      [...read(file).matchAll(/\x27([\w\/.-]+\.js)\x27/g)].map(match => match[1])),
    ...Object.values(manifest.icons || {}),
    ...uiPages,
    ...uiPages.flatMap(page => [...read(page).matchAll(/<(?:script|link|img)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map(match => match[1])),
    manifest.default_locale && `_locales/${manifest.default_locale}/messages.json`,
    ...(manifest.web_accessible_resources || []).flatMap(entry => entry.resources),
  ].filter(Boolean);
  const missing = referenced.filter(file => !packaged.has(file));
  if (missing.length) {
    console.error("Not in the package: " + missing.join(", "));
    process.exit(1);
  }
' "${files[@]}"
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
