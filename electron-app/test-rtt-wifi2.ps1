# WiFi ADB RTT Test - SM-S916U (mDNS) - v2 fixed
$serial = 'adb-R3CWA03Q6FK-wYRZG2._adb-tls-connect._tcp.'
$n = 100
$timeoutMs = 5000

Write-Output "=== WiFi RTT Test (SM-S916U mDNS) ==="
Write-Output "Serial: $serial"
Write-Output "N=$n, timeout=${timeoutMs}ms"
Write-Output "Start: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
Write-Output ""

$results = @()
$failures = 0

for ($i = 1; $i -le $n; $i++) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $out = $null
    $err = $null
    $proc = $null
    try {
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo.FileName = 'adb'
        $proc.StartInfo.Arguments = "-s `"$serial`" shell echo ping"
        $proc.StartInfo.UseShellExecute = $false
        $proc.StartInfo.RedirectStandardOutput = $true
        $proc.StartInfo.RedirectStandardError = $true
        $proc.StartInfo.CreateNoWindow = $true
        $proc.Start() | Out-Null
        $exited = $proc.WaitForExit($timeoutMs)
        $sw.Stop()
        if ($exited -and $proc.ExitCode -eq 0) {
            $results += $sw.ElapsedMilliseconds
            Write-Output ("{0,3}: {1,5}ms" -f $i, $sw.ElapsedMilliseconds)
        } else {
            $failures++
            Write-Output ("{0,3}: FAIL ({1}ms, exit={2})" -f $i, $sw.ElapsedMilliseconds, $(if ($exited) { $proc.ExitCode } else { 'timeout' }))
            if (-not $exited) { try { $proc.Kill() } catch {} }
        }
    } catch {
        $sw.Stop()
        $failures++
        Write-Output ("{0,3}: ERROR ({1}ms): {2}" -f $i, $sw.ElapsedMilliseconds, $_.Exception.Message)
    } finally {
        if ($proc) { try { $proc.Dispose() } catch {} }
    }
    Start-Sleep -Milliseconds 100
}

Write-Output ""
Write-Output "=== WiFi Summary ==="
Write-Output "Total: $n, Success: $($results.Count), Failures: $failures"
if ($results.Count -gt 0) {
    $sorted = $results | Sort-Object
    $p50 = $sorted[[math]::Floor($sorted.Count * 0.50)]
    $p95 = $sorted[[math]::Floor($sorted.Count * 0.95)]
    $p99 = $sorted[[math]::Floor($sorted.Count * 0.99)]
    $avg = ($results | Measure-Object -Average).Average
    $stddev = [math]::Sqrt(($results | ForEach-Object { [math]::Pow($_ - $avg, 2) } | Measure-Object -Average).Average)
    Write-Output ("Min: {0}ms" -f $sorted[0])
    Write-Output ("P50: {0}ms" -f $p50)
    Write-Output ("P95: {0}ms" -f $p95)
    Write-Output ("P99: {0}ms" -f $p99)
    Write-Output ("Max: {0}ms" -f $sorted[-1])
    Write-Output ("Avg: {0:N1}ms" -f $avg)
    Write-Output ("StdDev: {0:N1}ms" -f $stddev)
}
Write-Output "End: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')"
