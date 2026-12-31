# Exercise the production classifier using synthetic heartbeats only.
# Never executes the supervisor, starts a host, or touches an instance.
#requires -Version 7.2
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$path = Join-Path $PSScriptRoot '..\windows\SuperAgent-Host.ps1'
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($path, [ref]$null, [ref]$errors)
if ($errors.Count) { throw 'Invalid supervisor' }
$fn = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Test-SuperAgentDrainedExit' }, $true)
$classify = $fn.Body.GetScriptBlock()
$file = [IO.Path]::GetTempFileName()
try {
    $id = [Guid]::NewGuid().ToString('N')
    $clean = @{ instance='lab'; pid=42; port=13081; phase='draining'; stopGeneration=$id
        running=0; open=0; busy=0; threads=0; waiting=0; effects=$false; agentBusy=$false; review=$false }
    [IO.File]::WriteAllText($file, ($clean | ConvertTo-Json))
    if (!(& $classify 130 $id lab 13081 42 $file)) { throw 'Expected controller SIGINT' }
    foreach ($code in 1, 2, 137) {
        if (& $classify $code $id lab 13081 42 $file) { throw "Accepted exit $code" }
    }
    foreach ($field in $clean.Keys) {
        $bad = $clean.Clone()
        $bad.Remove($field)
        [IO.File]::WriteAllText($file, ($bad | ConvertTo-Json))
        if (& $classify 130 $id lab 13081 42 $file) { throw "Missing $field" }
        $bad[$field] = if ($clean[$field] -is [bool]) { $true } elseif ($clean[$field] -is [int]) { 1 } else { 'different' }
        [IO.File]::WriteAllText($file, ($bad | ConvertTo-Json))
        if (& $classify 130 $id lab 13081 42 $file) { throw "Wrong $field" }
    }
    [IO.File]::WriteAllText($file, '{')
    if (& $classify 130 $id lab 13081 42 $file) { throw 'Malformed heartbeat' }
    'Drained exit classifier passed'
} finally {
    [IO.File]::Delete($file)
}
