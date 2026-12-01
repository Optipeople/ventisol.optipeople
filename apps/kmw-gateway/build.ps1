# Builds the KMW gateway with the csc.exe that ships with .NET Framework 4.8 (nothing to install).
#
#   powershell -ExecutionPolicy Bypass -File build.ps1            collector + sender (if sender\src exists) + tests
#   powershell -ExecutionPolicy Bypass -File build.ps1 -Test      ... and run the self-tests
#   powershell -ExecutionPolicy Bypass -File build.ps1 -NoUa      collector tests only (when src\Ua does not compile yet)
#
# Outputs (bin\ folders are not committed):
#   bin\OptipeopleKmwCollector.exe                    src\Common + src\Ua + src\Collector
#   sender\bin\OptipeopleKmwSender.exe                src\Common + sender\src
#   tests\Collector\bin\OptipeopleKmwCollectorTests.exe   src\Common + src\Collector (no Program.cs) + tests\Collector
# A config\<name>.exe.config is copied next to its exe only when none is there yet (the one on the PC holds the
# real settings and secrets and is never overwritten).
param([switch]$Test, [switch]$NoUa)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) { throw "csc.exe not found at $csc" }
$refs = @('/r:System.dll', '/r:System.Core.dll', '/r:System.Configuration.dll', '/r:System.ServiceProcess.dll',
          '/r:System.Web.Extensions.dll')
$failed = $false

function Files([string[]]$patterns, [string[]]$exclude = @()) {
    $list = @()
    foreach ($p in $patterns) {
        $dir = Join-Path $root (Split-Path -Parent $p)
        if (Test-Path $dir) { $list += Get-ChildItem -Path $dir -Filter (Split-Path -Leaf $p) -File | Where-Object { $exclude -notcontains $_.Name } | ForEach-Object { $_.FullName } }
    }
    return $list
}

function Build([string]$out, [string[]]$sources, [string]$target = 'exe', [string]$main = '') {
    $outPath = Join-Path $root $out
    New-Item -ItemType Directory -Force (Split-Path -Parent $outPath) | Out-Null
    Write-Host "Building $out ($($sources.Count) files)"
    $mainArg = @(); if ($main) { $mainArg = @("/main:$main") }
    & $csc /nologo "/target:$target" /optimize+ /codepage:65001 /langversion:5 /warn:4 "/out:$outPath" $mainArg $refs $sources
    if ($LASTEXITCODE -ne 0) { Write-Host "  FAILED: $out" -ForegroundColor Red; $script:failed = $true; return $false }
    return $true
}

function CopyConfig([string]$name, [string]$binDir) {
    $src = Join-Path $root "config\$name.exe.config"
    $dst = Join-Path $root "$binDir\$name.exe.config"
    if ((Test-Path $src) -and -not (Test-Path $dst)) { Copy-Item $src $dst; Write-Host "  copied config\$name.exe.config" }
}

# ---- collector ---------------------------------------------------------------------------------------------
$common = Files @('src\Common\*.cs')
$collector = Files @('src\Collector\*.cs')
if (-not $NoUa) {
    if (Build 'bin\OptipeopleKmwCollector.exe' ($common + (Files @('src\Ua\*.cs')) + $collector)) {
        CopyConfig 'OptipeopleKmwCollector' 'bin'
    }
    # read-only OPC UA probe (tools\UaProbe\bin\UaProbe.exe)
    Build 'tools\UaProbe\bin\UaProbe.exe' (@(Files @('tools\UaProbe\*.cs')) + @(Files @('src\Ua\*.cs')) + @(Files @('src\Common\INodeReader.cs'))) | Out-Null
}

# ---- collector self-test (fake reader; no PLC, no src\Ua) ---------------------------------------------------
$testSources = $common + (Files @('src\Collector\*.cs') @('Program.cs')) + (Files @('tests\Collector\*.cs'))
$testsBuilt = Build 'tests\Collector\bin\OptipeopleKmwCollectorTests.exe' $testSources

# ---- sender (owned by the sender work; built only when sender\src exists) -----------------------------------
if (Test-Path (Join-Path $root 'sender\src')) {
    if (Build 'sender\bin\OptipeopleKmwSender.exe' ($common + (Files @('sender\src\*.cs')))) {
        CopyConfig 'OptipeopleKmwSender' 'sender\bin'
    }
    $senderTests = Files @('tests\Sender\*.cs')
    $senderTestsBuilt = $false
    if ($senderTests.Count -gt 0) {
        $senderTestsBuilt = Build 'tests\Sender\bin\KmwSenderTests.exe' ($common + (Files @('sender\src\*.cs')) + $senderTests) 'exe' 'OptipeopleKmw.Sender.Tests.TestProgram'
    }
}
# ---- end sender ---------------------------------------------------------------------------------------------

if ($Test -and $testsBuilt) {
    & (Join-Path $root 'tests\Collector\bin\OptipeopleKmwCollectorTests.exe')
    if ($LASTEXITCODE -ne 0) { $failed = $true }
}
if ($Test -and $senderTestsBuilt) {
    & (Join-Path $root 'tests\Sender\bin\KmwSenderTests.exe')
    if ($LASTEXITCODE -ne 0) { $failed = $true }
}
if ($failed) { exit 1 }
