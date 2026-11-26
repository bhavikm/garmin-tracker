#!/bin/sh
# Run the menu bar unit tests. With only the Command Line Tools installed (no Xcode),
# swift-testing needs its framework path added explicitly.
set -eu
cd "$(dirname "$0")"
CLT=/Library/Developer/CommandLineTools/Library/Developer/Frameworks
if [ "$(xcode-select -p 2>/dev/null)" = /Library/Developer/CommandLineTools ] && [ -d "$CLT/Testing.framework" ]; then
  exec swift test --disable-xctest --enable-swift-testing \
    -Xswiftc -F"$CLT" -Xlinker -F"$CLT" -Xlinker -rpath -Xlinker "$CLT" "$@"
fi
exec swift test "$@"
