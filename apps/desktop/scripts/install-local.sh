#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DESKTOP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_ROOT="$(cd "$DESKTOP_DIR/../.." && pwd)"

# Guard against stale Apple signing env vars triggering codesign/macOS Keychain access on local builds.
if [[ "${BUBAI_LOCAL_SIGN:-0}" != "1" ]]; then
  unset APPLE_SIGNING_IDENTITY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD
fi

echo "[install-local] Building BubAI Desktop (sidecar + web + Tauri bundle)..."
cd "$REPO_ROOT"
pnpm --filter @bubai/desktop build

APP_BUNDLE="$(find "$DESKTOP_DIR/src-tauri/target/release/bundle/macos" -maxdepth 1 -name '*.app' | head -n 1)"
if [[ -z "${APP_BUNDLE:-}" || ! -d "$APP_BUNDLE" ]]; then
  echo "[install-local] ERROR: Built .app bundle not found." >&2
  exit 1
fi

TARGET_APP="/Applications/BubAI.app"
echo "[install-local] Installing $APP_BUNDLE -> $TARGET_APP"
rm -rf "$TARGET_APP"
cp -R "$APP_BUNDLE" "$TARGET_APP"
echo "[install-local] Installed successfully. Launch with: open -a BubAI"
