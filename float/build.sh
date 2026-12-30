#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="$ROOT_DIR/dist"
APP_NAME="Bot指挥台小窗.app"
APP_DIR="$DIST_DIR/$APP_NAME"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
WEB_DEST="$RESOURCES_DIR/web"
BIN_PATH="$MACOS_DIR/BotCommandCenterFloat"

echo "==> Building $APP_NAME ..."
rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$WEB_DEST"

# 1. Compile native Swift AppKit + WKWebView host. Development and release checks
# set BCC_STRICT=1. On a user's Mac a newer SDK may deprecate something, and a
# mere warning must not stop the first launch.
swiftc \
  -O ${BCC_STRICT:+-warnings-as-errors} \
  -framework AppKit \
  -framework Carbon \
  -framework WebKit \
  -framework Foundation \
  "$ROOT_DIR/swift/main.swift" \
  "$ROOT_DIR/swift/WingBridge.swift" \
  "$ROOT_DIR/swift/DockPresentation.swift" \
  -o "$BIN_PATH"

# 2. Copy Info.plist and Web UI assets
cp "$ROOT_DIR/swift/Info.plist" "$CONTENTS_DIR/Info.plist"
cp "$ROOT_DIR/web/index.html" "$WEB_DEST/index.html"
cp "$ROOT_DIR/web/styles.css" "$WEB_DEST/styles.css"
cp "$ROOT_DIR/web/core.mjs" "$WEB_DEST/core.mjs"
cp "$ROOT_DIR/web/membership.mjs" "$WEB_DEST/membership.mjs"
cp "$ROOT_DIR/web/desk.mjs" "$WEB_DEST/desk.mjs"
cp "$ROOT_DIR/web/desk.css" "$WEB_DEST/desk.css"
cp "$ROOT_DIR/web/wall.mjs" "$WEB_DEST/wall.mjs"
cp "$ROOT_DIR/web/wall.css" "$WEB_DEST/wall.css"
cp "$ROOT_DIR/web/app.js" "$WEB_DEST/app.js"

# 3. Generate native macOS AppIcon.icns (Deep Sea Night badge) if iconutil is available
if command -v iconutil >/dev/null 2>&1; then
  TMP_ICON_DIR="$(mktemp -d)"
  ICONSET="$TMP_ICON_DIR/AppIcon.iconset"
  mkdir -p "$ICONSET"
  swift - "$ICONSET" <<'SWIFT'
import AppKit
import Foundation

let iconsetPath = CommandLine.arguments[1]
let sizes: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png")
]

func renderIcon(px: Int) -> Data {
    let s = CGFloat(px)
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let ctx = NSGraphicsContext.current!.cgContext

    let pad = s * 0.08
    let rect = CGRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
    let path = CGPath(roundedRect: rect, cornerWidth: s * 0.22, cornerHeight: s * 0.22, transform: nil)
    ctx.addPath(path)
    ctx.clip()

    let colors = [
        CGColor(red: 0.055, green: 0.145, blue: 0.22, alpha: 1),
        CGColor(red: 0.035, green: 0.095, blue: 0.165, alpha: 1)
    ] as CFArray
    let grad = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1])!
    ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: s), end: CGPoint(x: s, y: 0), options: [])

    // Subtle border
    ctx.resetClip()
    ctx.addPath(path)
    ctx.setStrokeColor(CGColor(red: 0.42, green: 0.87, blue: 0.97, alpha: 0.35))
    ctx.setLineWidth(max(1.0, s * 0.02))
    ctx.strokePath()

    // Bot head outline
    let bw = s * 0.46
    let bh = s * 0.36
    let bx = (s - bw) / 2
    let by = (s - bh) / 2 - s * 0.02
    let botRect = CGRect(x: bx, y: by, width: bw, height: bh)
    let botPath = CGPath(roundedRect: botRect, cornerWidth: s * 0.08, cornerHeight: s * 0.08, transform: nil)
    ctx.setStrokeColor(CGColor(red: 0.424, green: 0.871, blue: 0.969, alpha: 1))
    ctx.setLineWidth(max(1.5, s * 0.045))
    ctx.addPath(botPath)
    ctx.strokePath()

    // Antenna
    ctx.move(to: CGPoint(x: s / 2, y: by + bh))
    ctx.addLine(to: CGPoint(x: s / 2, y: by + bh + s * 0.10))
    ctx.strokePath()
    ctx.setFillColor(CGColor(red: 0.47, green: 0.875, blue: 0.725, alpha: 1))
    let dotR = s * 0.042
    ctx.fillEllipse(in: CGRect(x: s / 2 - dotR, y: by + bh + s * 0.085, width: dotR * 2, height: dotR * 2))

    // Eyes
    let eyeR = s * 0.048
    let eyeY = by + bh * 0.52 - eyeR
    ctx.setFillColor(CGColor(red: 0.424, green: 0.871, blue: 0.969, alpha: 1))
    ctx.fillEllipse(in: CGRect(x: s * 0.39 - eyeR, y: eyeY, width: eyeR * 2, height: eyeR * 2))
    ctx.fillEllipse(in: CGRect(x: s * 0.61 - eyeR, y: eyeY, width: eyeR * 2, height: eyeR * 2))

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for (px, name) in sizes {
    let data = renderIcon(px: px)
    try! data.write(to: URL(fileURLWithPath: iconsetPath).appendingPathComponent(name))
}
SWIFT
  iconutil -c icns "$ICONSET" -o "$RESOURCES_DIR/AppIcon.icns"
  rm -rf "$TMP_ICON_DIR"
fi

# 4. Sign the source fingerprint with the app. The worker must never start an
# older GUI-only executable as a helper. Keep this list in FLOAT_SOURCES order.
(
  cd "$ROOT_DIR"
  for source in build.sh swift/Info.plist swift/main.swift swift/WingBridge.swift \
      swift/DockPresentation.swift web/index.html web/styles.css web/core.mjs web/membership.mjs web/desk.mjs web/desk.css web/wall.mjs web/wall.css web/app.js; do
    printf '%s\0%s\0' "$source" "$(stat -f '%z' "$source")"
    cat "$source"
  done
) | /usr/bin/shasum -a 256 | awk '{print $1}' > "$RESOURCES_DIR/FloatSource.sha256"
/usr/bin/codesign --force --deep --sign - "$APP_DIR"
/usr/bin/codesign --verify --deep --strict "$APP_DIR"

echo "==> Built successfully: $APP_DIR"
ls -lh "$BIN_PATH"
