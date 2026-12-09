# Measures the Time Tracker agent's CPU and RAM while the PC is left alone.
# Usage:  powershell -ExecutionPolicy Bypass -File scripts\measure-idle.ps1 [-Minutes 5]
# Counts "Time Tracker" processes plus their helper children (ttwatch / powershell).
param([int]$Minutes = 5)
function Get-Agent {
  $all = Get-CimInstance Win32_Process
  $roots = $all | Where-Object { $_.Name -eq 'Time Tracker.exe' }
  $ids = @($roots.ProcessId)
  $kids = $all | Where-Object { $ids -contains $_.ParentProcessId -and $_.Name -ne 'Time Tracker.exe' }
  @($roots) + @($kids) | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue }
}
$cores = [Environment]::ProcessorCount
$start = Get-Agent
if (-not $start) { Write-Host 'Time Tracker is not running.'; exit 1 }
$cpu0 = ($start | Measure-Object CPU -Sum).Sum
Write-Host "Measuring $($start.Count) processes for $Minutes min - don't touch the PC..."
$peak = 0; $t0 = Get-Date
for ($i = 0; $i -lt $Minutes * 6; $i++) {
  Start-Sleep -Seconds 10
  $mb = ((Get-Agent | Measure-Object WorkingSet64 -Sum).Sum) / 1MB
  if ($mb -gt $peak) { $peak = $mb }
}
$end = Get-Agent
$secs = ((Get-Date) - $t0).TotalSeconds
$cpu = ((($end | Measure-Object CPU -Sum).Sum) - $cpu0) / $secs / $cores * 100
Write-Host ''
$end | Sort-Object WorkingSet64 -Descending | Format-Table @{n='Process';e={$_.ProcessName}}, Id, @{n='RAM MB';e={[math]::Round($_.WorkingSet64/1MB,1)}} -AutoSize
Write-Host ('Processes : {0}' -f $end.Count)
Write-Host ('Avg CPU   : {0:N2} %  (target < 1 %)' -f $cpu)
Write-Host ('Peak RAM  : {0:N0} MB (target < 100 MB; Task Manager shows less - it counts private memory)' -f $peak)
