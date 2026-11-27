#!/bin/sh
# Remove Garmin Stats.
#   ./uninstall.sh            remove the app and its login item
#   ./uninstall.sh --forget   also delete the saved key, preferences and cached history
set -eu
LABEL=org.garmin-tracker.menubar
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"

usage() { sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'; }
# Check arguments before changing anything.
FORGET=0
case "$#:${1:-}" in
  0:) ;;
  1:--forget) FORGET=1 ;;
  1:-h | 1:--help) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

# Only bundles that really are Garmin Stats (checked by bundle identifier) are removed.
is_ours() {
  [ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$1/Contents/Info.plist" 2>/dev/null)" = "$LABEL" ]
}

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
pkill -x GarminStats 2>/dev/null || true
rm -f "$AGENT"
for APP in "/Applications/Garmin Stats.app" "$HOME/Applications/Garmin Stats.app"; do
  [ -e "$APP" ] || continue
  if ! is_ours "$APP"; then
    echo "Left $APP alone: it is not Garmin Stats ($LABEL)." >&2
    continue
  fi
  rm -rf "$APP" 2>/dev/null || echo "Could not remove $APP (try deleting it in Finder)." >&2
done
echo "Removed the app and login item."

if [ "$FORGET" = 1 ]; then
  STATUS=0
  security delete-generic-password -s "$LABEL" -a garmin-personal-api-key >/dev/null 2>&1 || STATUS=$?
  defaults delete "$LABEL" >/dev/null 2>&1 || true
  rm -rf "$HOME/Library/Application Support/Garmin Stats"
  # 44 means there was no saved key.
  if [ "$STATUS" -ne 0 ] && [ "$STATUS" -ne 44 ]; then
    echo "Removed preferences and cached history, but the keychain refused to delete the key" >&2
    echo "(security exit $STATUS). Delete \"Garmin Stats menu bar\" in Keychain Access." >&2
    exit 1
  fi
  echo "Removed the saved key, preferences and cached history."
fi
