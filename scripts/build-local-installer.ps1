# Builds an unsigned Chill Code desktop installer on this machine and installs it.
#
#   .\scripts\build-local-installer.ps1                 # x64 nsis, then installs
#   .\scripts\build-local-installer.ps1 -Arch arm64     # ARM64 nsis
#   .\scripts\build-local-installer.ps1 -NoInstall      # build only
#
# Unsigned: SmartScreen will warn on first launch; choose "More info" -> "Run anyway".
# Nothing here needs signing secrets; -signed is deliberately not passed.
#
# Requirements (the build script's preflight checks these and names what is missing):
#   - Node 26.13.1 (package.json engines)
#   - Rust with the x86_64-pc-windows-msvc (or aarch64-pc-windows-msvc) target
#   - Visual Studio Build Tools with the Windows SDK, plus the MSVC Spectre libs.
#     The Spectre libs are NOT on a stock machine: preflight fails without them.
#   - Python 3 (node-gyp)
#
# Run from an elevated PowerShell if you want the installer to install for all users.

[CmdletBinding()]
param(
  [ValidateSet("x64", "arm64")]
  [string] $Arch = "x64",
  [switch] $NoInstall
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

Write-Host "==> Chill Code local Windows build ($Arch)" -ForegroundColor Cyan

# --- toolchain -------------------------------------------------------------
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  throw "node not found. Install Node 26.13.1 (see package.json engines)."
}

$nodeVersion = node -p 'process.versions.node'
$requiredNode = node -p 'require("./package.json").engines.node'
Write-Host "    node $nodeVersion (package.json requires $requiredNode)"
if ($nodeVersion -ne $requiredNode) {
  Write-Warning "node $nodeVersion differs from the pinned $requiredNode. The server bundle is compiled for a specific runtime; a mismatch can fail the packaged-payload checks."
}

if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
  throw "cargo not found. Install Rust from https://rustup.rs"
}

$rustTarget = if ($Arch -eq "arm64") { "aarch64-pc-windows-msvc" } else { "x86_64-pc-windows-msvc" }
$installed = rustup target list --installed
if ($installed -notcontains $rustTarget) {
  Write-Host "    adding Rust target $rustTarget"
  rustup target add $rustTarget
}

# preflightWindowsDesktopBuild looks for lib/spectre/x64, which a stock Visual
# Studio install does not ship. Add the component when it is missing.
$vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
if (-not (Test-Path $vswhere)) {
  throw "vswhere.exe not found; install Visual Studio Build Tools."
}
$vsInstall = & $vswhere -latest -products * -property installationPath
if (-not $vsInstall) {
  throw "vswhere found no Visual Studio installation."
}

$spectrePaths = @(
  (Join-Path $vsInstall "VC\Tools\MSVC\*\lib\spectre\$Arch"),
  (Join-Path $vsInstall "VC\Tools\MSVC\*\lib\spectre\x64")
)
$hasSpectre = $false
foreach ($pattern in $spectrePaths) {
  if (Get-ChildItem -Path $pattern -ErrorAction SilentlyContinue) { $hasSpectre = $true; break }
}
if (-not $hasSpectre) {
  Write-Host "    MSVC Spectre libraries missing; adding the component"
  $installer = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vs_installer.exe"
  if (-not (Test-Path $installer)) {
    throw "vs_installer.exe not found; add the 'Spectre-mitigated libs' component manually."
  }
  & $installer modify `
    --installPath "$vsInstall" `
    --add Microsoft.VisualStudio.Component.VC.14.42.17.5.Spectre.x86.x64 `
    --add Microsoft.VisualStudio.Component.VC.14.42.17.5.Spectre.ARM64 `
    --quiet --norestart --nocache
  $exit = $LASTEXITCODE
  # 3010 means "reboot required", which is fine here.
  if ($exit -ne 0 -and $exit -ne 3010) {
    throw "vs_installer modify failed with exit code $exit"
  }
}

# --- dependencies ----------------------------------------------------------
# vp is the workspace task runner; install it locally if the checkout has none.
if (-not (Test-Path "node_modules\.bin\vp.cmd")) {
  Write-Host "==> Installing dependencies"
  corepack enable 2>$null
  pnpm install --frozen-lockfile
  if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
}
$env:PATH = "$repoRoot\node_modules\.bin;$env:PATH"

Write-Host "==> Ensuring the Electron runtime"
vp run --filter "@t3tools/desktop" ensure:electron
if ($LASTEXITCODE -ne 0) { throw "ensure:electron failed with exit code $LASTEXITCODE" }

# --- build -----------------------------------------------------------------
$version = node -p 'require("./apps/desktop/package.json").version'
Write-Host "==> Building the installer (version $version)"

# Call the script directly: `vp run <task> -- <flags>` forwards the flags as
# positional arguments, which this CLI rejects.
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
# Skip the afterPack hook that runs the server bundle to generate a V8 bytecode
# cache. It adds ~38 loose files under resources\server-compile-cache, which
# trips validateWindowsPackagedPayload's 80-file limit. Cost: the packaged
# server compiles on first start.
$env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE = "true"

node scripts/build-desktop-artifact.ts --platform win --target nsis --arch $Arch --build-version $version --verbose
if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }

# --- install ---------------------------------------------------------------
if ($NoInstall) {
  Write-Host "==> Skipping install (-NoInstall)."
  exit 0
}

$exe = Get-ChildItem -Path release -Filter *.exe -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1
if (-not $exe) { throw "No installer .exe found under release\." }

Write-Host "==> Installing $($exe.FullName)"
Write-Host "    SmartScreen will warn: choose 'More info' -> 'Run anyway'."

# /S runs the NSIS installer silently; it still needs elevation to write Program Files.
$process = Start-Process -FilePath $exe.FullName -ArgumentList "/S" -Wait -PassThru
if ($process.ExitCode -ne 0) {
  throw "Installer exited with code $($process.ExitCode). Re-run this script from an elevated PowerShell if it failed on permissions."
}

Write-Host "==> Installed. Launch 'Chill Code' from the Start menu."
