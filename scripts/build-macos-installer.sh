#!/usr/bin/env bash
# Builds the unsigned Chill Code macOS dmg from the main branch, without installing it.
#
#   ./scripts/build-macos-installer.sh               # arm64 dmg into release/
#   ./scripts/build-macos-installer.sh x64           # Intel dmg
#   ./scripts/build-macos-installer.sh universal     # fat dmg (needs both Rust targets)
#   ./scripts/build-macos-installer.sh --dry-run     # print what it would build, then stop
#
# Unsigned: Gatekeeper refuses the app until you clear the quarantine attribute, for example
#   xattr -cr "/Applications/Chill Code (Beta).app"
# Signing and notarization need Apple credentials (see docs/operations/03_release.md), so
# this script never passes --signed and never reads CSC_* or APPLE_* variables.

set -euo pipefail

ARCH="arm64"
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    arm64 | x64 | universal) ARCH="$arg" ;;
    *)
      echo "usage: $0 [arm64|x64|universal] [--dry-run]" >&2
      exit 2
      ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$BRANCH" != "main" ]]; then
  MAIN_CHECKOUT="$(git worktree list | head -n 1 | awk '{print $1}')"
  echo "This builds from main, but this checkout is on '$BRANCH'. Run it from the main checkout: $MAIN_CHECKOUT" >&2
  exit 1
fi
COMMIT="$(git rev-parse --short HEAD)"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "WARNING: uncommitted changes are in the working tree and will be built into the installer." >&2
fi

# A terminal opened before the pinned Node was installed still carries the old PATH, and
# the packaged server bundle is compiled for that exact runtime.
VERSION="$(node -p 'require("./apps/desktop/package.json").version')"
PINNED_NODE="$(node -p 'require("./package.json").engines.node')"
NVM_NODE_BIN="${NVM_DIR:-$HOME/.nvm}/versions/node/v$PINNED_NODE/bin"
if [[ -x "$NVM_NODE_BIN/node" && "$("$NVM_NODE_BIN/node" -p 'process.versions.node')" == "$PINNED_NODE" ]]; then
  export PATH="$NVM_NODE_BIN:$PATH"
fi
if [[ -d "$HOME/.cargo/bin" ]]; then
  export PATH="$HOME/.cargo/bin:$PATH"
fi
# vp is the workspace task runner the build script spawns for build:desktop.
export PATH="$REPO_ROOT/node_modules/.bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo "node not found. Install Node $PINNED_NODE (see package.json engines)." >&2
  exit 1
fi
if ! command -v vp >/dev/null 2>&1 || [[ ! -x "$REPO_ROOT/node_modules/.bin/vp" ]]; then
  echo "vp not found. Run 'pnpm install' first (pnpm@12.14.0, see packageManager)." >&2
  exit 1
fi
if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found. Install Rust from https://rustup.rs" >&2
  exit 1
fi

echo "==> main @ $COMMIT, version $VERSION, node $(node -p 'process.versions.node'), arch $ARCH"
if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "==> Dry run: would build release/Chill-Code-$VERSION-$ARCH.dmg"
  exit 0
fi

# Unsigned build: keep empty signing variables from reading as enabled.
export CSC_IDENTITY_AUTO_DISCOVERY="false"
unset CSC_LINK CSC_KEY_PASSWORD APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER

echo "==> Building the dmg (version $VERSION)"
# Call the script directly: `vp run <task> -- <flags>` forwards the flags as positional
# arguments, which this CLI rejects.
node scripts/build-desktop-artifact.ts \
  --platform mac \
  --target dmg \
  --arch "$ARCH" \
  --build-version "$VERSION" \
  --verbose

DMG="$(ls -t release/*.dmg 2>/dev/null | head -n 1 || true)"
if [[ -z "$DMG" ]]; then
  echo "Build finished but no .dmg was found under release/." >&2
  exit 1
fi
echo "==> Installer: $REPO_ROOT/$DMG ($(du -h "$DMG" | awk '{print $1}'))"
ZIP="$(ls -t release/*.zip 2>/dev/null | head -n 1 || true)"
if [[ -n "$ZIP" ]]; then
  echo "==> Auto-update archive: $REPO_ROOT/$ZIP ($(du -h "$ZIP" | awk '{print $1}'))"
fi
