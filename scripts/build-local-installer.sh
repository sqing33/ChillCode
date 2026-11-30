# Builds an unsigned Chill Code desktop installer on this machine and installs it.
#
#   macOS:   ./scripts/build-local-installer.sh            # arm64 dmg, then installs to /Applications
#            ./scripts/build-local-installer.sh x64        # Intel dmg
#            ./scripts/build-local-installer.sh universal  # fat dmg (needs both Rust targets)
#            ./scripts/build-local-installer.sh arm64 --no-install
#
# Unsigned: Gatekeeper will refuse to open it until you clear the quarantine
# attribute, which this script does after copying. Nothing here needs an Apple
# certificate; --signed is deliberately not passed.
#
# Requirements (the build script's preflight checks these and names what is missing):
#   - Node 26.13.1 (package.json engines; nvm users: `nvm use`)
#   - Rust with the aarch64-apple-darwin / x86_64-apple-darwin target
#   - Xcode command line tools (clang, make, sips, iconutil)

set -euo pipefail

ARCH="${1:-arm64}"
INSTALL=1
if [[ "${2:-}" == "--no-install" ]]; then INSTALL=0; fi

case "$ARCH" in
  arm64 | x64 | universal) ;;
  *)
    echo "usage: $0 [arm64|x64|universal] [--no-install]" >&2
    exit 2
    ;;
esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

echo "==> Chill Code local macOS build ($ARCH)"

# --- toolchain -------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "node not found. Install Node 26.13.1 (see package.json engines)." >&2
  exit 1
fi

NODE_VERSION="$(node -p 'process.versions.node')"
REQUIRED_NODE="$(node -p 'require("./package.json").engines.node')"
echo "    node $NODE_VERSION (package.json requires $REQUIRED_NODE)"
if [[ "$NODE_VERSION" != "$REQUIRED_NODE" ]]; then
  echo "    WARNING: node $NODE_VERSION differs from the pinned $REQUIRED_NODE." >&2
  echo "    The server bundle is compiled for a specific runtime; a mismatch can fail" >&2
  echo "    the packaged-payload checks. Run 'nvm use' first if you have it." >&2
fi

if ! command -v cargo >/dev/null 2>&1; then
  echo "cargo not found. Install Rust from https://rustup.rs" >&2
  exit 1
fi

if [[ "$ARCH" == "universal" ]]; then
  RUST_TARGETS=(aarch64-apple-darwin x86_64-apple-darwin)
else
  RUST_TARGETS=("$([[ "$ARCH" == "arm64" ]] && echo aarch64-apple-darwin || echo x86_64-apple-darwin)")
fi
for target in "${RUST_TARGETS[@]}"; do
  if ! rustup target list --installed 2>/dev/null | grep -qx "$target"; then
    echo "    adding Rust target $target"
    rustup target add "$target"
  fi
done

# --- dependencies ----------------------------------------------------------
# vp is the workspace task runner; install it locally if the checkout has none.
if [[ ! -x node_modules/.bin/vp ]]; then
  echo "==> Installing dependencies"
  corepack enable >/dev/null 2>&1 || true
  pnpm install --frozen-lockfile
fi
export PATH="$REPO_ROOT/node_modules/.bin:$PATH"

echo "==> Ensuring the Electron runtime"
vp run --filter "@t3tools/desktop" ensure:electron

# --- build -----------------------------------------------------------------
VERSION="$(node -p 'require("./apps/desktop/package.json").version')"
echo "==> Building the dmg (version $VERSION)"

# Call the script directly: `vp run <task> -- <flags>` forwards the flags as
# positional arguments, which this CLI rejects.
node scripts/build-desktop-artifact.ts \
  --platform mac \
  --target dmg \
  --arch "$ARCH" \
  --build-version "$VERSION" \
  --verbose

# --- install ---------------------------------------------------------------
if [[ "$INSTALL" -eq 0 ]]; then
  echo "==> Skipping install (--no-install)."
  exit 0
fi

DMG="$(ls -t release/*.dmg 2>/dev/null | head -n 1 || true)"
if [[ -z "$DMG" ]]; then
  echo "No .dmg found under release/." >&2
  exit 1
fi

echo "==> Installing from $DMG"
MOUNT_POINT="$(mktemp -d)"
hdiutil attach "$DMG" -mountpoint "$MOUNT_POINT" -nobrowse -quiet

APP_SRC="$(find "$MOUNT_POINT" -maxdepth 1 -name '*.app' | head -n 1 || true)"
if [[ -z "$APP_SRC" ]]; then
  hdiutil detach "$MOUNT_POINT" -quiet || true
  echo "No .app bundle inside the dmg." >&2
  exit 1
fi

APP_NAME="$(basename "$APP_SRC")"
DEST="/Applications/$APP_NAME"

# Replacing a running copy leaves a half-written bundle.
if pgrep -f "$DEST/Contents/MacOS" >/dev/null 2>&1; then
  echo "    $APP_NAME is running; quitting it first"
  osascript -e "tell application \"$APP_NAME\" to quit" >/dev/null 2>&1 || true
  sleep 2
fi

rm -rf "$DEST"
cp -R "$APP_SRC" "$DEST"
hdiutil detach "$MOUNT_POINT" -quiet || true
rmdir "$MOUNT_POINT" 2>/dev/null || true

# An unsigned bundle arrives quarantined, and Gatekeeper then refuses to open it.
xattr -cr "$DEST" || true

echo "==> Installed to $DEST"
echo "    Open it with: open \"$DEST\""
