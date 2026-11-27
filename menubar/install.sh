#!/bin/sh
# Build Garmin Stats and install it for the current user.
#   ./install.sh               install to /Applications (or ~/Applications), open at login, launch
#   ./install.sh --no-login    skip the login item
# Runs on macOS 13+. Building needs Swift 5.10+ (Xcode 15.3+ or its Command Line Tools,
# `xcode-select --install`). No admin rights needed.
set -eu
cd "$(dirname "$0")"

LABEL=org.garmin-tracker.menubar
# /Applications when this user can write there, otherwise ~/Applications. No sudo.
if [ -w /Applications ]; then DEST=/Applications; else DEST="$HOME/Applications"; fi
APP="$DEST/Garmin Stats.app"
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"
LOGIN=1
for arg in "$@"; do
  case "$arg" in
    --no-login) LOGIN=0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

command -v swift >/dev/null 2>&1 || { echo "Swift not found. Run: xcode-select --install" >&2; exit 1; }
# Swift 5.10 or later (the package manifest also enforces this).
SWIFT_VERSION="$(swift --version 2>/dev/null | sed -n 's/.*Swift version \([0-9][0-9]*\)\.\([0-9][0-9]*\).*/\1 \2/p' | head -1)"
if [ -n "$SWIFT_VERSION" ]; then
  set -- $SWIFT_VERSION
  if [ "$1" -lt 5 ] || { [ "$1" -eq 5 ] && [ "$2" -lt 10 ]; }; then
    echo "Swift $1.$2 is too old; Garmin Stats needs Swift 5.10+ (Xcode 15.3 or later)." >&2
    exit 1
  fi
fi

echo "Building…"
swift build -c release --product GarminStats
BIN="$(swift build -c release --show-bin-path)/GarminStats"

# Stop a running copy before replacing it.
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
pkill -x GarminStats 2>/dev/null || true

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
CONTENTS="$STAGE/Garmin Stats.app/Contents"
mkdir -p "$CONTENTS/MacOS"
cp "$BIN" "$CONTENTS/MacOS/GarminStats"
VERSION="$(git -C .. rev-parse --short HEAD 2>/dev/null || echo dev)"
cat > "$CONTENTS/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key><string>$LABEL</string>
  <key>CFBundleName</key><string>Garmin Stats</string>
  <key>CFBundleDisplayName</key><string>Garmin Stats</string>
  <key>CFBundleExecutable</key><string>GarminStats</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSBluetoothAlwaysUsageDescription</key><string>Garmin Stats connects to your watch's heart-rate broadcast to show live heart rate during a session you start.</string>
</dict>
</plist>
PLIST
# Ad-hoc signature for this Mac only; the app is built locally and never distributed.
codesign --force --sign - "$STAGE/Garmin Stats.app"

# Only bundles that really are Garmin Stats (checked by bundle identifier) are replaced.
is_ours() {
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null)" = "$LABEL" ]
}
mkdir -p "$DEST"
if [ -e "$APP" ] && ! is_ours "$APP"; then
  echo "$APP exists but is not Garmin Stats ($LABEL). Move it away and run this again." >&2
  exit 1
fi
rm -rf "$APP"
# Remove a copy left in the other location by an earlier install, when this user can.
for OLD in "/Applications/Garmin Stats.app" "$HOME/Applications/Garmin Stats.app"; do
  [ "$OLD" != "$APP" ] && [ -e "$OLD" ] && is_ours "$OLD" || continue
  rm -rf "$OLD" 2>/dev/null || echo "Note: could not remove $OLD" >&2
done
mv "$STAGE/Garmin Stats.app" "$APP"
echo "Installed $APP"

if [ "$LOGIN" = 1 ]; then
  mkdir -p "$(dirname "$AGENT")"
  cat > "$AGENT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/GarminStats</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
PLIST
  launchctl bootstrap "gui/$(id -u)" "$AGENT"
  echo "Opens at login ($AGENT)."
else
  rm -f "$AGENT"
  open "$APP"
fi

echo "Garmin Stats is in the menu bar. If no key is saved it will ask for one."
echo "Check from Terminal with: \"$APP/Contents/MacOS/GarminStats\" --print"
