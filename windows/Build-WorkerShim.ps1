# Run after the JS build, which may clean lib/.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $root 'src\infra\WorkerShim.cs'
$output = Join-Path $root 'lib\worker-shim.exe'
if (!(Test-Path -LiteralPath (Join-Path $root 'lib\index.js') -PathType Leaf)) {
    throw 'Build the plugin first.'
}
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The Windows .NET Framework x64 C# compiler is unavailable.'
}
& $compiler /nologo /target:exe /optimize+ "/out:$output" $source
if ($LASTEXITCODE -ne 0) { throw "Worker shim compilation failed ($LASTEXITCODE)." }
