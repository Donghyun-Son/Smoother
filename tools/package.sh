#!/usr/bin/env bash
# Package the extension for the Chrome Web Store.
# tools/package.sh [output.zip]   (default: release/smoother-<manifest version>.zip)
set -euo pipefail
cd "$(dirname "$0")/.."

files=(
  manifest.json LICENSE background.js messages.js _locales/en/messages.json _locales/ko/messages.json
  engine/rife.js engine/adapter.js engine/SOURCES.txt engine/LICENSE-FrameBoost.txt
  engine/models/rife425.bin engine/models/rife425.json engine/models/LICENSE
  direct-output.js native-output.js media-sites.js presentation.js playback.js
  popup.html popup.css popup.js preview.css preview.js settings-ui.js
  icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png
  store/privacy.html store/privacy.ko.html
)

# Every file the manifest refers to has to be in the package.
node -e '
  const manifest = require("./manifest.json"), packaged = new Set(process.argv.slice(1));
  const referenced = [
    manifest.background?.service_worker,
    // The scripts that the background script adds to pages.
    ...[...require("fs").readFileSync("background.js", "utf8").matchAll(/\x27([\w\/.-]+\.js)\x27/g)].map(match => match[1]),
    ...Object.values(manifest.icons || {}),
    manifest.action?.default_popup,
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
zip -q -X -D -9 "$output" "${files[@]}"
echo "$output"
