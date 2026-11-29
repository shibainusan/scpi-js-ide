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

$fake = Start-Process -FilePath $FakeExe -WindowStyle Hidden -PassThru
$env:SCPIIDE_CDP_PORT = "$Port"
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
    Stop-Process -Id $ide.Id -ErrorAction SilentlyContinue
    Stop-Process -Id $fake.Id -ErrorAction SilentlyContinue
}
