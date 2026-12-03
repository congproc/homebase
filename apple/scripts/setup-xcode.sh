#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "==> 1/3 Running Swift unit tests (HomebaseCoreTests)..."
swift test

echo "==> 2/3 Building Swift targets (HomebaseCore + HomebaseApp)..."
swift build

echo "==> 3/3 Generating multiplatform Xcode project..."
if command -v xcodegen >/dev/null 2>&1; then
  xcodegen generate
  echo ""
  echo "Done! Next steps on your Mac:"
  echo "  1. open apple/Homebase.xcodeproj"
  echo "  2. In Signing & Capabilities, select your personal Team and set a unique Bundle Identifier."
  echo "  3. Build & run on macOS, iPadOS Simulator, or your iPhone over Tailscale."
else
  echo "xcodegen not found. Install it with: brew install xcodegen"
  echo "Then re-run: ./apple/scripts/setup-xcode.sh"
fi
