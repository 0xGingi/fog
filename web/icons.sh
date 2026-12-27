#!/bin/sh
# Regenerates every app icon from public/icon.svg (macOS; needs `bun install`). Run it from web/ after changing the logo.
# Not covered: the Android notification icon (ic_fog_notification.xml) holds its own copy of the paths.
set -eu
cd "$(dirname "$0")"
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
mark=$(grep '<g ' public/icon.svg)
black=$(echo "$mark" | sed 's/#fff/#000/')
tile=$(grep '<rect' public/icon.svg)
rect=$(echo "$tile" | sed 's/ rx="116"//')
svg() { echo "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"$2\">$3</svg>" > "$T/$1.svg"; }
scaled() { echo "<g transform=\"translate(256 256) scale($1) translate(-256 -256)\">$2</g>"; }
png() { bunx tauri icon "$T/$1.svg" -o "$T/$1" -p "$2" >/dev/null; cp "$T/$1/$2x$2.png" "$3"; }

cp public/icon.svg "$T/icon.svg"
svg square '0 0 512 512' "$rect$mark"                                    # iOS rounds the corners itself
svg maskable '0 0 512 512' "$rect$(scaled .88 "$mark")"                  # inside the 80% safe circle
svg mac '-62 -62 636 636' "$tile$mark"                               # Apple's margin around the tile
svg fg '0 0 512 512' "$(scaled .66 "$mark")"                             # Android shows the middle 2/3
svg mono '0 0 512 512' "$(scaled .66 "$black")"
svg tray '62 56 400 400' "$black"
echo '{"default":"icon.svg","bg_color":"#f4a727","android_fg":"fg.svg","android_fg_scale":100,"android_monochrome":"mono.svg"}' > "$T/icons.json"

bunx tauri icon "$T/icons.json" >/dev/null                               # desktop + Android
bunx tauri icon "$T/square.svg" -o "$T/ios" >/dev/null
for f in "$T"/ios/ios/*.png; do                                           # App Store uploads reject alpha; JPEG has none, and at 100 the loss is invisible
  sips -s format jpeg -s formatOptions 100 "$f" --out "$T/flat.jpg" >/dev/null
  sips -s format png "$T/flat.jpg" --out "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/$(basename "$f")" >/dev/null
done
bunx tauri icon "$T/mac.svg" -o "$T/mac" >/dev/null
cp "$T/mac/icon.icns" src-tauri/icons/icon.icns
png icon 192 public/icon-192.png
png icon 512 public/icon-512.png
png square 180 public/icon-180.png
png maskable 512 public/icon-maskable.png
png tray 22 src-tauri/icons/tray-template.png
png tray 44 src-tauri/icons/tray-template@2x.png
