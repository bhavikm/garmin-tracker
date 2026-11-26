#!/bin/sh
# Remove Garmin Stats. Pass --forget to also delete the saved key and preferences.
set -eu
LABEL=org.garmin-tracker.menubar
AGENT="$HOME/Library/LaunchAgents/$LABEL.plist"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
pkill -x GarminStats 2>/dev/null || true
rm -f "$AGENT"
for APP in "/Applications/Garmin Stats.app" "$HOME/Applications/Garmin Stats.app"; do
  [ -e "$APP" ] || continue
  rm -rf "$APP" 2>/dev/null || echo "Could not remove $APP (try deleting it in Finder)." >&2
done
echo "Removed the app and login item."

if [ "${1:-}" = "--forget" ]; then
  security delete-generic-password -s "$LABEL" -a garmin-personal-api-key >/dev/null 2>&1 || true
  defaults delete "$LABEL" >/dev/null 2>&1 || true
  rm -rf "$HOME/Library/Application Support/Garmin Stats"
  echo "Removed the saved key, preferences and cached history."
fi
