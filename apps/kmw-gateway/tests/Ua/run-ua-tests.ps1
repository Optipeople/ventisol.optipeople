# Builds the OPC UA client tests + UaProbe, starts the fake PLC on localhost, runs all tests, stops the fake PLC.
# Dev machine only. Never point this at a real PLC.
#   powershell -ExecutionPolicy Bypass -File tests\Ua\run-ua-tests.ps1 [-Port 48401] [-SoakSeconds 150] [-Quick]
param(
    [int]$Port = 48401,
    [int]$SoakSeconds = 150,
    [switch]$Quick
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$bin = Join-Path $PSScriptRoot 'bin'
$csv = Resolve-Path (Join-Path $root '..\..\context\KMW\Ventisol_OPC-UA_alle_data_2026-11-25.csv')
$plcDir = Join-Path $root 'tools\fake-plc'
$endpoint = "opc.tcp://localhost:$Port"
New-Item -ItemType Directory -Force $bin | Out-Null

$ua = @('src\Ua\UaBinary.cs', 'src\Ua\UaChannel.cs', 'src\Ua\UaClient.cs', 'src\Common\INodeReader.cs') | ForEach-Object { Join-Path $root $_ }
& $csc -nologo -langversion:5 -warn:4 -target:exe "-out:$bin\UaClientTest.exe" (Join-Path $PSScriptRoot 'UaClientTest.cs') $ua
if ($LASTEXITCODE -ne 0) { throw 'build of UaClientTest failed' }
& $csc -nologo -langversion:5 -warn:4 -target:exe "-out:$bin\UaProbe.exe" (Join-Path $root 'tools\UaProbe\UaProbe.cs') $ua
if ($LASTEXITCODE -ne 0) { throw 'build of UaProbe failed' }
if (-not (Test-Path (Join-Path $plcDir 'node_modules'))) { Push-Location $plcDir; npm ci; Pop-Location }

$script:plc = $null
function Start-Plc {
    $log = Join-Path $bin 'fake-plc.log'
    $script:plc = Start-Process node -ArgumentList @('fake-plc.js', '--port', $Port) -WorkingDirectory $plcDir -PassThru -WindowStyle Hidden -RedirectStandardOutput $log -RedirectStandardError (Join-Path $bin 'fake-plc.err.log')
    for ($i = 0; $i -lt 60; $i++) {
        Start-Sleep -Milliseconds 500
        if (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) { return }
    }
    throw 'fake PLC did not start'
}
function Stop-Plc {
    if ($script:plc -and -not $script:plc.HasExited) { Stop-Process -Id $script:plc.Id -Force -Confirm:$false }
    $script:plc = $null
}

$results = @()
function Run($name, [scriptblock]$block) {
    Write-Host "=== $name"
    & $block
    $script:results += "$name : $(if ($LASTEXITCODE -eq 0) { 'PASS' } else { 'FAIL' })"
}

try {
    Run 'selftest' { & "$bin\UaClientTest.exe" selftest }
    Start-Plc
    # Windows PowerShell 5.1 drops unescaped " in native arguments, hence \" below
    Run 'probe' { & "$bin\UaProbe.exe" $endpoint 'i=2258' 'ns=3;s=\"DB_HMI\".\"Produktionsdaten\".\"Stueckzahl_Einzelelement_Gesamt\"' 'ns=3;s=\"DB_Ausgabe_Anzeige_Monitor\"' }
    Run 'full (all CSV nodes)' { & "$bin\UaClientTest.exe" full $endpoint $csv }
    Run 'timeout (polite close)' { & "$bin\UaClientTest.exe" timeout $endpoint $csv }
    if (-not $Quick) {
        Run "soak $SoakSeconds s, channel lifetime 60 s" { & "$bin\UaClientTest.exe" soak $endpoint $csv $SoakSeconds 60000 }
    }
    # drop: the server is killed while the client reads, then started again
    Write-Host '=== drop + reconnect'
    $drop = Start-Process "$bin\UaClientTest.exe" -ArgumentList @('drop', $endpoint, "`"$csv`"", '20') -NoNewWindow -PassThru
    $null = $drop.Handle  # without this, ExitCode stays empty
    Start-Sleep -Seconds 5
    Stop-Plc
    Start-Sleep -Seconds 6
    Start-Plc
    $drop.WaitForExit()
    $results += "drop + reconnect : $(if ($drop.ExitCode -eq 0) { 'PASS' } else { 'FAIL' })"
}
finally {
    Stop-Plc
}
Write-Host ''
$results | ForEach-Object { Write-Host $_ }
if ($results -match 'FAIL') { exit 1 }
