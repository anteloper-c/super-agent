# Prepare the same executable and argv as the desktop dsh.cmd without an
# intermediate cmd.exe PID. Never start the process or read the account store.
function Set-SuperAgentDesktopCli {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][System.Diagnostics.ProcessStartInfo]$Info,
        [Parameter(Mandatory)][string]$DesktopRoot,
        [Parameter(Mandatory)][string]$Profile,
        [Parameter(Mandatory)][hashtable]$Pins
    )
    if ($Info.UseShellExecute -or $Info.Arguments -or $Info.ArgumentList.Count -or $Info.FileName) {
        throw 'Expected a fresh direct process descriptor.'
    }
    if ($DesktopRoot -notmatch '^[a-zA-Z]:\\' -or $Profile -cnotmatch '^[a-z0-9][-a-z0-9]{0,62}$') {
        throw 'Invalid desktop installation path or profile.'
    }
    $files = @{
        Exe = Join-Path $DesktopRoot 'DeepSeek Harness.exe'
        Asar = Join-Path $DesktopRoot 'resources\app.asar'
        Cmd = Join-Path $DesktopRoot 'resources\runtime\cli\bin\dsh.cmd'
    }
    foreach ($name in $files.Keys) {
        if ($Pins[$name] -notmatch '^[a-fA-F0-9]{64}$' -or
            (Get-FileHash -LiteralPath $files[$name] -Algorithm SHA256 -ErrorAction Stop).Hash -ne $Pins[$name]) {
            throw "Desktop CLI component changed ($name). Review the installed version before switching."
        }
    }
    $entry = $files.Asar + '\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js'
    $Info.FileName = $files.Exe
    foreach ($arg in @('--expose-internals', $entry, '--profile', $Profile)) {
        $Info.ArgumentList.Add($arg)
    }
    $Info.EnvironmentVariables['ELECTRON_RUN_AS_NODE'] = '1'
}
