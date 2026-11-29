# Downloads front-end libraries (Monaco, acorn, astring) from the npm registry
# without Node.js: plain HTTPS download of the package tarball + tar extraction.
# Usage:  powershell -ExecutionPolicy Bypass -File tools\fetch-libs.ps1
$ErrorActionPreference = 'Stop'

$root   = Split-Path -Parent $PSScriptRoot
$libDir = Join-Path $root 'src\ScpiIde.Host\wwwroot\lib'
$tmp    = Join-Path ([IO.Path]::GetTempPath()) ('scpiide-libs-' + [Guid]::NewGuid())
New-Item -ItemType Directory -Force $libDir, $tmp | Out-Null

$packages = @(
    @{ Name = 'monaco-editor'; Version = '0.52.2'; Copy = @{ 'package/min/vs' = 'monaco/vs' } },
    @{ Name = 'acorn';         Version = '8.14.0'; Copy = @{ 'package/dist/acorn.js' = 'acorn.js' } },
    @{ Name = 'astring';       Version = '1.9.0';  Copy = @{ 'package/dist/astring.min.js' = 'astring.js' } }
)

try {
    foreach ($p in $packages) {
        $url = "https://registry.npmjs.org/$($p.Name)/-/$($p.Name)-$($p.Version).tgz"
        $tgz = Join-Path $tmp "$($p.Name).tgz"
        $dir = Join-Path $tmp $p.Name
        Write-Host "Downloading $url"
        Invoke-WebRequest -Uri $url -OutFile $tgz -UseBasicParsing
        New-Item -ItemType Directory -Force $dir | Out-Null
        tar -xzf $tgz -C $dir
        if ($LASTEXITCODE -ne 0) { throw "tar failed for $($p.Name)" }
        foreach ($src in $p.Copy.Keys) {
            $from = Join-Path $dir $src
            $to   = Join-Path $libDir $p.Copy[$src]
            if (Test-Path $to) { Remove-Item -Recurse -Force $to }
            New-Item -ItemType Directory -Force (Split-Path -Parent $to) | Out-Null
            Copy-Item -Recurse -Force $from $to
            Write-Host "  -> $to"
        }
    }
    Write-Host 'Done.'
}
finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
