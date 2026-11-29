# Evaluates a JavaScript expression in the running IDE page through the Chrome DevTools Protocol.
# Start the IDE with  $env:SCPIIDE_CDP_PORT = 9222  first.
# Usage: tools\dev\cdp-eval.ps1 "document.title"      (promises are awaited; result printed as JSON)
#        tools\dev\cdp-eval.ps1 -Screenshot out.png     (captures the page as PNG)
param(
    [string]$Expression,
    [string]$Screenshot,
    [string]$ScriptFile,
    [int]$Port = 9222,
    [int]$TimeoutSec = 60
)
$ErrorActionPreference = 'Stop'
if ($ScriptFile) { $Expression = [IO.File]::ReadAllText([IO.Path]::GetFullPath($ScriptFile)) }

$targets = Invoke-RestMethod "http://127.0.0.1:$Port/json"
$page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like 'https://app.local/*' } | Select-Object -First 1
if (-not $page) { throw "IDE page not found on port $Port" }

$ws = [System.Net.WebSockets.ClientWebSocket]::new()
$cts = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($TimeoutSec))
$ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, $cts.Token).Wait()

if ($Screenshot) {
    $msg = @{ id = 1; method = 'Page.captureScreenshot'; params = @{ format = 'png' } } | ConvertTo-Json -Compress
} else {
    $msg = @{
        id = 1
        method = 'Runtime.evaluate'
        params = @{ expression = $Expression; awaitPromise = $true; returnByValue = $true }
    } | ConvertTo-Json -Depth 5 -Compress
}
$bytes = [Text.Encoding]::UTF8.GetBytes($msg)
$ws.SendAsync([ArraySegment[byte]]::new($bytes), 'Text', $true, $cts.Token).Wait()

$buffer = New-Object byte[] (1MB)
$sb = [Text.StringBuilder]::new()
while ($true) {
    $res = $ws.ReceiveAsync([ArraySegment[byte]]::new($buffer), $cts.Token).Result
    [void]$sb.Append([Text.Encoding]::UTF8.GetString($buffer, 0, $res.Count))
    if ($res.EndOfMessage) {
        $reply = $sb.ToString() | ConvertFrom-Json
        if ($reply.id -eq 1) { break }
        [void]$sb.Clear()
    }
}
$ws.Dispose()

if ($Screenshot) {
    [IO.File]::WriteAllBytes([IO.Path]::GetFullPath($Screenshot), [Convert]::FromBase64String($reply.result.data))
    Write-Output "saved $Screenshot"
    exit 0
}

if ($reply.result.exceptionDetails) {
    Write-Output ("EXCEPTION: " + ($reply.result.exceptionDetails | ConvertTo-Json -Depth 6 -Compress))
    exit 1
}
$value = $reply.result.result.value
if ($value -is [string]) { Write-Output $value } else { Write-Output ($value | ConvertTo-Json -Depth 8 -Compress) }
