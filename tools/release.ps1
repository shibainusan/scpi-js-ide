# Builds a self-contained win-x64 release zip, runs the smoke tests against it,
# and (with -Publish) tags the current commit and creates the GitHub release.
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Version 0.2.0            # build + test only
#   powershell -ExecutionPolicy Bypass -File tools\release.ps1 -Version 0.2.0 -Publish   # ... and release
#
# Output: artifacts\release\ScpiIde-v<Version>-win-x64.zip (+ notes.md)
# Release notes come from tools\release-notes.md ({{VERSION}}, {{ZIP}}, {{SHA256}} are replaced).
param(
    [Parameter(Mandatory = $true)][ValidatePattern('^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$')][string]$Version,
    [switch]$Publish,
    [switch]$SkipTests,
    [string]$Repo = 'shibainusan/scpi-js-ide'
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$tag = "v$Version"
$name = "ScpiIde-$tag-win-x64"
$outRoot = Join-Path $root 'artifacts\release'
$pkg = Join-Path $outRoot $name
$zip = Join-Path $outRoot "$name.zip"
$notes = Join-Path $outRoot 'notes.md'

function Invoke-Native([string]$what, [scriptblock]$cmd) {
    & $cmd
    if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" }
}

# --- Pre-flight checks (only matter when publishing) ---
if ($Publish) {
    if (git status --porcelain) { throw 'Working tree has uncommitted changes. Commit them first.' }
    git fetch --tags -q origin
    if (git tag -l $tag) { throw "Tag $tag already exists." }
    $head = (git rev-parse HEAD).Trim()
    if (-not (git branch -r --contains $head)) { throw 'HEAD is not pushed to origin. Push it first.' }
}

# --- Third-party libs (gitignored) ---
if (-not (Test-Path 'src\ScpiIde.Host\wwwroot\lib\monaco')) {
    Write-Host '==> Fetching libraries'
    & "$root\tools\fetch-libs.ps1"
}

# --- Publish ---
Write-Host "==> Publishing $name"
if (Test-Path $pkg) { Remove-Item -Recurse -Force $pkg }
if (Test-Path $zip) { Remove-Item -Force $zip }
Invoke-Native 'publish ScpiIde' {
    # Single file: the .NET runtime, all assemblies and the page (embedded wwwroot.zip) go into ScpiIde.exe.
    # Native DLLs (WebView2Loader etc.) are extracted to %TEMP%\.net on first start.
    dotnet publish src\ScpiIde.Host\ScpiIde.Host.csproj -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true -p:EnableCompressionInSingleFile=true `
        -p:Version=$Version -p:DebugType=none -o $pkg -nologo -v q
}
Invoke-Native 'publish FakeInstrument' {
    dotnet publish tools\FakeInstrument\FakeInstrument.csproj -c Release -r win-x64 --self-contained true `
        -p:PublishSingleFile=true -p:PublishTrimmed=true -p:DebugType=none -p:Version=$Version `
        -o (Join-Path $pkg 'FakeInstrument') -nologo -v q
}
# The page must come from the embedded zip (a loose wwwroot folder would take precedence over it).
if (Test-Path (Join-Path $pkg 'wwwroot')) { throw 'Unexpected wwwroot folder in the package.' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
$embedded = [IO.Compression.ZipFile]::OpenRead((Join-Path $root 'src\ScpiIde.Host\obj\Release\net10.0-windows\win-x64\wwwroot.zip'))
try { if (-not ($embedded.Entries | Where-Object { $_.FullName -match '^lib[\\/]monaco[\\/]' })) { throw 'Monaco is missing from the embedded wwwroot.zip.' } }
finally { $embedded.Dispose() }
Copy-Item README.md (Join-Path $pkg 'README.md')

# --- Smoke tests against the packaged binaries ---
if (-not $SkipTests) {
    Write-Host '==> Running smoke tests on the package'
    & "$root\tests\run-smoke.ps1" -IdeExe (Join-Path $pkg 'ScpiIde.exe') `
        -FakeExe (Join-Path $pkg 'FakeInstrument\FakeInstrument.exe') -Port 9224
}

# --- Zip + notes ---
Write-Host '==> Creating zip'
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($pkg, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)
$sha = (Get-FileHash $zip -Algorithm SHA256).Hash
$text = [IO.File]::ReadAllText((Join-Path $root 'tools\release-notes.md'), [Text.Encoding]::UTF8)
$text = $text.Replace('{{VERSION}}', $Version).Replace('{{ZIP}}', "$name.zip").Replace('{{SHA256}}', $sha)
[IO.File]::WriteAllText($notes, $text, (New-Object Text.UTF8Encoding($false)))
Write-Host ("    {0} ({1:N1} MB)" -f $zip, ((Get-Item $zip).Length / 1MB))
Write-Host "    SHA-256 $sha"

# --- GitHub release ---
if ($Publish) {
    Write-Host "==> Creating GitHub release $tag"
    Invoke-Native 'gh release create' {
        gh release create $tag $zip --repo $Repo --target $head --title $tag --notes-file $notes
    }
    git fetch --tags -q origin
} else {
    Write-Host "Not published. Re-run with -Publish to tag $tag and create the GitHub release."
}
