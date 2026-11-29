# Builds the solution, starts FakeInstrument + the IDE (with CDP enabled),
# runs tests\smoke.js inside the IDE page, then shuts both down.
# Usage: powershell -ExecutionPolicy Bypass -File tests\run-smoke.ps1
#        -IdeExe / -FakeExe : test prebuilt binaries instead of building (used by tools\release.ps1)
param(
    [string]$IdeExe,
    [string]$FakeExe,
    [int]$Port = 9223
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $IdeExe -or -not $FakeExe) {
    dotnet build ScpiIde.sln -v q -nologo | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'build failed' }
    if (-not $IdeExe) { $IdeExe = 'src\ScpiIde.Host\bin\Debug\net10.0-windows\ScpiIde.exe' }
    if (-not $FakeExe) { $FakeExe = 'tools\FakeInstrument\bin\Debug\net10.0\FakeInstrument.exe' }
}

# Test-only fake VISA library for the GPIB tests (NativeAOT: needs the VS C++ build tools).
# Rebuilt only when its source changed; if it cannot be built, smoke.js skips the GPIB tests.
$fakeVisa = Join-Path $root 'tools\FakeVisa\bin\native\FakeVisa.dll'
$fakeVisaSrc = Join-Path $root 'tools\FakeVisa\FakeVisa.cs'
if (-not (Test-Path $fakeVisa) -or (Get-Item $fakeVisaSrc).LastWriteTime -gt (Get-Item $fakeVisa).LastWriteTime) {
    $vsInstaller = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer"   # vswhere.exe, used by the AOT linker setup
    $savedPath = $env:PATH
    $env:PATH = "$vsInstaller;$env:PATH"
    dotnet publish tools\FakeVisa\FakeVisa.csproj -c Release -r win-x64 -o (Split-Path $fakeVisa) -nologo -v q | Out-Null
    $env:PATH = $savedPath
    if ($LASTEXITCODE -ne 0) { Write-Warning 'FakeVisa could not be built; GPIB tests will be skipped.' }
}

$fake = Start-Process -FilePath $FakeExe -WindowStyle Hidden -PassThru
$env:SCPIIDE_CDP_PORT = "$Port"
if (Test-Path $fakeVisa) { $env:SCPIIDE_VISA_DLL = $fakeVisa }
$ide = Start-Process -FilePath $IdeExe -PassThru
try {
    $ready = $false
    for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $r = & "$root\tools\dev\cdp-eval.ps1" -Port $Port -Expression '!!(window.ScpiIde && ScpiIde.app && ScpiIde.app.editor)'
            $ready = $r -eq 'true'
        } catch { }
    }
    if (-not $ready) { throw 'IDE did not start' }
    $report = & "$root\tools\dev\cdp-eval.ps1" -Port $Port -ScriptFile "$root\tests\smoke.js" -TimeoutSec 180
    $report
    if (($report -join "`n") -match '(?m)^FAIL') { throw 'smoke tests failed' }
}
finally {
    Remove-Item Env:SCPIIDE_CDP_PORT -ErrorAction SilentlyContinue
    Remove-Item Env:SCPIIDE_VISA_DLL -ErrorAction SilentlyContinue
    Stop-Process -Id $ide.Id -ErrorAction SilentlyContinue
    Stop-Process -Id $fake.Id -ErrorAction SilentlyContinue
}
