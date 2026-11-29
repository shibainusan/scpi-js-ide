# Builds the solution, starts FakeInstrument + the IDE (with CDP enabled),
# runs tests\smoke.js inside the IDE page, then shuts both down.
# Usage: powershell -ExecutionPolicy Bypass -File tests\run-smoke.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

dotnet build ScpiIde.sln -v q -nologo | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'build failed' }

$fake = Start-Process -FilePath 'tools\FakeInstrument\bin\Debug\net10.0\FakeInstrument.exe' -WindowStyle Hidden -PassThru
$env:SCPIIDE_CDP_PORT = '9223'
$ide = Start-Process -FilePath 'src\ScpiIde.Host\bin\Debug\net10.0-windows\ScpiIde.exe' -PassThru
try {
    $ready = $false
    for ($i = 0; $i -lt 60 -and -not $ready; $i++) {
        Start-Sleep -Milliseconds 500
        try {
            $r = & "$root\tools\dev\cdp-eval.ps1" -Port 9223 -Expression '!!(window.ScpiIde && ScpiIde.app && ScpiIde.app.editor)'
            $ready = $r -eq 'true'
        } catch { }
    }
    if (-not $ready) { throw 'IDE did not start' }
    & "$root\tools\dev\cdp-eval.ps1" -Port 9223 -ScriptFile "$root\tests\smoke.js" -TimeoutSec 180
}
finally {
    Stop-Process -Id $ide.Id -ErrorAction SilentlyContinue
    Stop-Process -Id $fake.Id -ErrorAction SilentlyContinue
}
