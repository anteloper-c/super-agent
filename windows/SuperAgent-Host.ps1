#requires -Version 7.2
# Installed beside Manager.exe. Only the local operator provisions instances and pins.
[CmdletBinding()]
param([Parameter(Mandatory)][ValidatePattern('^[a-z0-9][a-z0-9-]{0,39}$')][string]$InstanceId,
      [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$RegistryHash)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$registry = Join-Path $PSScriptRoot 'instances.json'
$raw = [IO.File]::ReadAllBytes($registry)
if ([Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($raw)) -ne $RegistryHash) {
    throw 'Instance registration changed. Reopen the manager.'
}
$items = @([Text.Encoding]::UTF8.GetString($raw).TrimStart([char]0xfeff) | ConvertFrom-Json -AsHashtable)
$matchesById = @($items | Where-Object { $_.id -ceq $InstanceId })
if ($matchesById.Count -ne 1) { throw 'Unknown or duplicate instance' }
$item = $matchesById[0]
if ($item['legacy'] -or $item.profile -cnotmatch '^[a-z0-9][-a-z0-9]{0,62}$' -or
    [int]$item.port -lt 1024 -or [int]$item.port -gt 65535) { throw 'Invalid instance settings' }

function Assert-LocalPath([string]$Path) {
    if ($Path -notmatch '^[A-Z]:\\[^\\]' -or $Path.Substring(2) -match '[:/]|[. ]\\' -or
        [IO.Path]::GetFullPath($Path) -ne $Path -or $Path.EndsWith('\')) { throw 'Expected a canonical local path' }
}
function Assert-Pin([string]$File, [string]$Expected) {
    if ($Expected -notmatch '^[a-f0-9]{64}$' -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash -ne $Expected) {
        throw 'Unreviewed component. Check the instance manifest.'
    }
}

$root = [string]$item.root
Assert-LocalPath $root
Assert-LocalPath $item.desktopRoot
$port = [int]$item.port
if (@($items | Where-Object { $_.root -eq $root -or [int]$_.port -eq $port }).Count -ne 1) {
    throw 'Shared root or port'
}
$control = Join-Path $root 'control'
$homeDir = Join-Path $root 'dsh-home'
$working = Join-Path $root 'home'
$review = Join-Path $root 'review'
$profileDir = Join-Path $homeDir "profiles\$($item.profile)"
foreach ($dir in @($root, $control, $homeDir, $working, $review, $profileDir)) {
    $entry = Get-Item -LiteralPath $dir -Force
    if (!$entry.PSIsContainer -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Missing or redirected instance directory'
    }
}

$guard = [IO.File]::Open((Join-Path $control 'host.guard'), 'OpenOrCreate', 'ReadWrite', 'None')
$child = $null
$report = Join-Path $review 'host-status.json'
$startedUtc = [DateTime]::UtcNow.ToString('o')
# Code 130 can also mean an unexpected interruption. Accept it only when this
# exact child committed its final, drained stop heartbeat before emitting SIGINT.
function Test-SuperAgentDrainedExit {
    param([int]$Code, [string]$Generation, [string]$Id, [int]$WebPort, [int]$ChildId, [string]$Heartbeat)
    if ($Code -ne 130 -or $Generation -cnotmatch '^[0-9a-f]{32}$') { return $false }
    try {
        $s = Get-Content -LiteralPath $Heartbeat -Raw -ErrorAction Stop | ConvertFrom-Json -AsHashtable -ErrorAction Stop
        if ($s -isnot [System.Collections.IDictionary] -or $s.stopGeneration -isnot [string] -or
            $s.stopGeneration -cne $Generation -or $s.instance -isnot [string] -or $s.instance -cne $Id -or
            $s.port -isnot [long] -or $s.port -ne $WebPort -or $s.pid -isnot [long] -or $s.phase -isnot [string] -or
            $s.pid -ne $ChildId -or $s.phase -cne 'draining') { return $false }
        foreach ($field in 'running','open','busy','threads','waiting') {
            if ($s[$field] -isnot [long] -or $s[$field] -ne 0) { return $false }
        }
        foreach ($field in 'effects','agentBusy','review') {
            if ($s[$field] -isnot [bool] -or $s[$field]) { return $false }
        }
        return $true
    } catch { return $false }
}

$generation = [Guid]::NewGuid().ToString('N')
function Save-HostState([string]$Phase, [int]$HostPid) {
    $state = @{ instance=$InstanceId; port=$port; phase=$Phase; hostPid=$HostPid; startedUtc=$startedUtc }
    if ($Phase -in @('exited','failed-exit')) {
        $state.exitCode = $child.ExitCode
        $state.drainedStop = $drained
    }
    $temp = "$report.$PID.tmp"
    [IO.File]::WriteAllText($temp, ($state | ConvertTo-Json -Compress))
    [IO.File]::Move($temp, $report, $true)
}
try {
    # Do not overwrite a live or unresolved generation, even when the supervisor died.
    if (Test-Path -LiteralPath $report) {
        $prior = Get-Content -LiteralPath $report -Raw | ConvertFrom-Json
        if ($prior.phase -notin @('exited','failed-preflight') -or $prior.instance -cne $InstanceId) {
            throw 'The previous generation needs reconciliation'
        }
    } elseif (Test-Path -LiteralPath (Join-Path $control 'status.json')) {
        throw 'Unresolved heartbeat without supervisor state'
    }
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    if ($listeners.Where({ $_.Port -eq $port }).Count -gt 0) {
        throw 'Web port already occupied'
    }
    $hold = Join-Path $control 'hold'
    if (!(Test-Path -LiteralPath $hold -PathType Leaf)) {
        [IO.File]::Open($hold, 'CreateNew', 'Write', 'None').Dispose()
    }
    Save-HostState 'preflight' 0
    try {
        $manifest = Join-Path $root 'host-pins.json'
        Assert-Pin $manifest $item.pinsSha256
        $pins = Get-Content -LiteralPath $manifest -Raw | ConvertFrom-Json -AsHashtable
        if ($pins.id -cne $InstanceId -or $pins.profile -cne $item.profile -or
            $pins.root -ne $root -or $pins.port -ne $port) { throw 'Manifest mismatch' }
        $cli = Join-Path $PSScriptRoot 'DesktopCli.ps1'
        Assert-Pin $cli $pins.cli
        foreach ($relative in @('package.json','cordis.yml','cordis.patch.yml',
                'node_modules\dsh-superagent\package.json','node_modules\dsh-superagent\lib\index.js',
                'node_modules\dsh-superagent\lib\worker-shim.exe')) {
            Assert-Pin (Join-Path $profileDir $relative) $pins.files[$relative]
        }
        . $cli
        $info = [Diagnostics.ProcessStartInfo]::new()
        $info.UseShellExecute = $false
        $info.CreateNoWindow = $true
        $info.WorkingDirectory = $working
        $info.Environment.Clear()
        foreach ($name in @('SystemRoot','WINDIR','SystemDrive','TEMP','TMP','PATH','PATHEXT','COMSPEC',
                            'ProgramFiles','ProgramFiles(x86)','ProgramData','USERPROFILE','USERNAME',
                            'USERDOMAIN','APPDATA','LOCALAPPDATA')) {
            $value = [Environment]::GetEnvironmentVariable($name)
            if ($value) { $info.Environment[$name] = $value }
        }
        $info.Environment['DSH_HOME'] = $homeDir
        # Never inherit clients from another instance. The registry pins this instance's
        # host manifest. Only the digest-based v1 client list can be opted in here.
        if ($pins.ContainsKey('taskClients')) {
            $clients = $pins['taskClients']
            if ($clients -isnot [array] -or $clients.Count -gt 64) {
                throw 'Invalid task client list in instance manifest.'
            }
            foreach ($client in $clients) {
                if ($client -isnot [System.Collections.IDictionary] -or
                    $client['sha256'] -cnotmatch '^[a-fA-F0-9]{64}$' -or
                    @($client.Keys | Where-Object { $_ -cnotin @('id','sha256','permissions','models') }).Count) {
                    throw 'Expected digest-only task client settings.'
                }
            }
            # -InputObject preserves a single-client array. The plugin validates all grants.
            $info.Environment['DSH_SUPERAGENT_TASK_CLIENTS'] = ConvertTo-Json -InputObject $clients -Depth 10 -Compress
        }
        $info.Environment['SUPERAGENT_INSTANCE_ID'] = $InstanceId
        $info.Environment['SUPERAGENT_GENERATION'] = $generation
        $info.Environment['SUPERAGENT_CONTROL'] = $control
        $info.Environment['SUPERAGENT_WEB_PORT'] = [string]$port
        Set-SuperAgentDesktopCli -Info $info -DesktopRoot $item.desktopRoot -Profile $item.profile -Pins $pins.desktop
    } catch {
        Save-HostState 'failed-preflight' 0
        throw
    }
    Save-HostState 'opening' 0
    $child = [Diagnostics.Process]::Start($info)
    Save-HostState 'running' $child.Id
    $child.WaitForExit()
    $drained = Test-SuperAgentDrainedExit $child.ExitCode $generation $InstanceId $port $child.Id (Join-Path $control 'status.json')
    $phase = if ($child.ExitCode -eq 0 -or $drained) { 'exited' } else { 'failed-exit' }
    Save-HostState $phase $child.Id
} finally {
    if ($child) { $child.Dispose() }
    $guard.Dispose()
}
