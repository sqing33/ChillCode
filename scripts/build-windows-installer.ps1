# Builds the unsigned Chill Code Windows x64 installer from the main branch, without installing it.
#
#   .\scripts\build-windows-installer.ps1            # build into release\
#   .\scripts\build-windows-installer.ps1 -DryRun    # print what it would build, then stop
#
# Unsigned: SmartScreen will warn on first launch; choose "More info" -> "Run anyway".

[CmdletBinding()]
param([switch] $DryRun)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne "main") {
  $mainCheckout = ((git worktree list | Select-Object -First 1) -split " ")[0]
  throw "This builds from main, but this checkout is on '$branch'. Run it from the main checkout: $mainCheckout"
}
$commit = (git rev-parse --short HEAD).Trim()
if (git status --porcelain) {
  Write-Warning "Uncommitted changes are in the working tree and will be built into the installer."
}

# A terminal opened before Rust or the pinned Node was installed still carries the old PATH.
$version = (Get-Content apps/desktop/package.json -Raw | ConvertFrom-Json).version
$pinnedNode = (Get-Content package.json -Raw | ConvertFrom-Json).engines.node
$vpNodeDir = Join-Path $env:LOCALAPPDATA "vite-plus\data\fallback-bin"
$vpNode = Join-Path $vpNodeDir "node.exe"
if ((Test-Path $vpNode) -and ((& $vpNode -p "process.versions.node").Trim() -eq $pinnedNode)) {
  $env:PATH = "$vpNodeDir;$env:PATH"
}
$cargoBin = Join-Path $env:USERPROFILE ".cargo\bin"
if (Test-Path $cargoBin) {
  $env:PATH = "$cargoBin;$env:PATH"
}

Write-Host "==> main @ $commit, version $version, node $(node -p 'process.versions.node')"
if ($DryRun) {
  Write-Host "==> Dry run: would build release\Chill-Code-$version-x64.exe"
  exit 0
}

# Unsigned build: keep empty signing variables from reading as enabled.
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
# Skips the afterPack hook that writes a V8 compile cache. Its ~38 loose files trip the
# packaged payload's 80-file limit; the packaged server compiles on first start instead.
$env:T3CODE_DESKTOP_UNTRUSTED_BUNDLE = "true"

Write-Host "==> Building the installer (version $version)"
node scripts/build-desktop-artifact.ts --platform win --target nsis --arch x64 --build-version $version --verbose
if ($LASTEXITCODE -ne 0) { throw "build failed with exit code $LASTEXITCODE" }

$exe = Get-ChildItem -Path (Join-Path $repoRoot "release") -Filter *.exe -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1
if (-not $exe) {
  throw "Build finished but no installer .exe was found under release\."
}
Write-Host "==> Installer: $($exe.FullName)"
