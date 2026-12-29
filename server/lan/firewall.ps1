# Only this short-lived helper runs elevated. No browser, npm or project command runs here.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][int]$ServerId,
    [Parameter(Mandatory)][ValidatePattern('^\d{1,3}(\.\d{1,3}){3}$')][string]$Address,
    [ValidateRange(0,2147483647)][int]$RustId = 0,
    [switch]$InspectOnly,
    [Guid]$Signal = [Guid]::Empty
)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$ip = [ipaddress]::Parse($Address)
$nic = @(Get-NetIPAddress -AddressFamily IPv4 -IPAddress $Address -AddressState Preferred)
if ($nic.Count -ne 1) { exit 10 }
$nic = $nic[0]
$prefix = [int]$nic.PrefixLength
$minimum = switch -Regex ($Address) {
    '^10\.' { 8 }
    '^172\.(1[6-9]|2[0-9]|3[01])\.' { 12 }
    '^192\.168\.' { 16 }
    default { 33 }
}
$profile = @(Get-NetConnectionProfile -InterfaceIndex $nic.InterfaceIndex)
if ($Address -ne $ip.ToString() -or $prefix -lt $minimum -or $prefix -gt 31 -or
    $profile.Count -ne 1 -or $profile[0].NetworkCategory -ne 'Private' -or
    [Management.Automation.WildcardPattern]::ContainsWildcardCharacters($nic.InterfaceAlias)) { exit 10 }

if ($InspectOnly -and (!$RustId -or $Signal -ne [Guid]::Empty)) { exit 12 }
if (!$InspectOnly -and $Signal -eq [Guid]::Empty) {
    # Use an event to acknowledge the per-room rules without writing privileged files.
    $id = [Guid]::NewGuid()
    $event = [Threading.EventWaitHandle]::new($false, 'ManualReset', "Local\SGL-$id")
    try {
        $options = @('-NoProfile','-NonInteractive','-File', ('"' + $PSCommandPath + '"'),
            '-ServerId', $ServerId, '-Address', $Address, '-Signal', $id)
        if ($RustId) { $options += @('-RustId', $RustId) }
        try {
            $helper = Start-Process -FilePath "$PSHOME\powershell.exe" -ArgumentList $options -Verb RunAs -PassThru -WindowStyle Hidden -WorkingDirectory "$env:SystemRoot\System32"
        } catch { exit 11 }
        $wait = [Diagnostics.Stopwatch]::StartNew()
        while ($wait.Elapsed.TotalSeconds -lt 30 -and !$helper.HasExited) {
            if ($event.WaitOne(200)) {
                [Console]::WriteLine('READY')
                if ($RustId) {
                    # Keep the unprivileged supervisor alive to acknowledge cleanup.
                    $helper.WaitForExit()
                    if ($helper.ExitCode -ne 0) { exit 12 }
                    [Console]::WriteLine('CLEARED')
                }
                exit 0
            }
        }
        exit 12
    } finally { $event.Dispose() }
}

if (!$InspectOnly) { $event = [Threading.EventWaitHandle]::OpenExisting("Local\SGL-$Signal") }
$server = Get-Process -Id $ServerId
$program = $server.Path
if (!$program -or [IO.Path]::GetFileName($program) -ne 'node.exe' -or
    [Management.Automation.WildcardPattern]::ContainsWildcardCharacters($program)) { exit 12 }

if ($RustId) {
    $rust = Get-Process -Id $RustId
    $expected = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\target\debug\sgl-room.exe'))
    $owner = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $RustId"
    if ($rust.Path -ne $expected -or $owner.ParentProcessId -ne $ServerId -or
        [Management.Automation.WildcardPattern]::ContainsWildcardCharacters($expected)) { exit 12 }
}

function Test-RoomListener {
    if ($server.HasExited) { return $false }
    $tcp = Get-NetTCPConnection -LocalAddress $Address -LocalPort 3443 -State Listen -ErrorAction SilentlyContinue
    $udp = Get-NetUDPEndpoint -LocalAddress $Address -LocalPort 3443 -ErrorAction SilentlyContinue
    if (@($tcp).Count -ne 1 -or @($udp).Count -ne 1 -or
        $tcp.OwningProcess -ne $ServerId -or $udp.OwningProcess -ne $ServerId) { return $false }
    if ($RustId) {
        $quic = Get-NetUDPEndpoint -LocalAddress $Address -LocalPort 3444 -ErrorAction SilentlyContinue
        if ($rust.HasExited -or @($quic).Count -ne 1 -or $quic.OwningProcess -ne $RustId) { return $false }
    }
    return $true
}

if ($InspectOnly) {
    if (!(Test-RoomListener)) { exit 12 }
    [Console]::WriteLine('READY')
    exit 0
}

$bytes = $ip.GetAddressBytes()
for ($i=0; $i -lt 4; $i++) {
    $bits = [Math]::Max(0, [Math]::Min(8, ($prefix - 8*$i)))
    $bytes[$i] = $bytes[$i] -band (255 -shl (8-$bits))
}
$subnet = ($bytes -join '.') + '/' + $prefix
$scope = @{
    PolicyStore = 'ActiveStore'
    Enabled = 'True'
    Profile = 'Private'
    Direction = 'Inbound'
    Action = 'Allow'
    LocalAddress = $Address
    RemoteAddress = $subnet
    LocalPort = 3443
    InterfaceAlias = $nic.InterfaceAlias
    Program = $program
    EdgeTraversalPolicy = 'Block'
}
$created = @()
try {
    if (!(Test-RoomListener)) { exit 12 }
    foreach ($protocol in 'TCP','UDP') {
        $name = "SGL-Room-$Signal-$protocol"
        New-NetFirewallRule @scope -Name $name -DisplayName $name -Protocol $protocol | Out-Null
        $created += $name
        $active = Get-NetFirewallRule -PolicyStore ActiveStore -Name $name
        if ($active.EnforcementStatus -ne 'Enforced') { throw 'Rule inactive' }
    }
    if ($RustId) {
        $scope.Program = $expected
        $scope.LocalPort = 3444
        $name = "SGL-Room-$Signal-QUIC"
        New-NetFirewallRule @scope -Name $name -DisplayName $name -Protocol UDP | Out-Null
        $created += $name
        $active = Get-NetFirewallRule -PolicyStore ActiveStore -Name $name
        if ($active.EnforcementStatus -ne 'Enforced') { throw 'Rule inactive' }
    }
    if (!(Test-RoomListener)) { exit 12 }
    [void]$event.Set()
    while (!$server.WaitForExit(2000)) {
        if (!(Test-RoomListener)) { break }
        $current = Get-NetIPAddress -InterfaceIndex $nic.InterfaceIndex -IPAddress $Address -AddressState Preferred -ErrorAction SilentlyContinue
        if (!$current -or $current.PrefixLength -ne $prefix -or
            (Get-NetConnectionProfile -InterfaceIndex $nic.InterfaceIndex).NetworkCategory -ne 'Private') { break }
    }
} finally {
    $failed = $false
    foreach ($name in $created) {
        try { Remove-NetFirewallRule -PolicyStore ActiveStore -Name $name -ErrorAction Stop }
        catch { $failed = $true }
    }
    $event.Dispose()
    if ($failed) { throw 'Cleanup failed' }
}
