# Windows packaging script for Android Phone Monitor
# Usage: .\package.ps1
#
# 2026-09-16 (T3) 修正：
# - 杀进程不再用 `*Android*` 通配（会误杀 Android Studio 等无关进程），
#   改为按 ExecutablePath 前缀精确匹配 out\ 下的映像进程——与 npm run package:clean 同口径。
# - 删除失效的 better-sqlite3 复制分支：依赖早已换成 better-sqlite3-multiple-ciphers
#   （NAPI prebuild 随包分发），其存在性由 forge.config.js 的 prePackage hook 校验，
#   旧脚本引用的 node_modules\better-sqlite3 根本不存在。

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "=== Android Phone Monitor - Package Script ===" -ForegroundColor Cyan

# Step 1: Kill running packaged instances to avoid EBUSY.
# 精确口径：只结束映像文件位于 <项目>\out\ 下的进程（打包版 app / 其内跑的 scrcpy.exe）。
# 严禁按进程名通配——EBUSY 真锁源是"从 out/ 运行的映像"，不是名字里带 Android 的一切。
Write-Host "[1/4] Killing processes whose image lives under out\ ..." -ForegroundColor Yellow
$outPrefix = (Join-Path $ScriptDir 'out') + '\'
$targets = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object {
        $_.ExecutablePath -and
        $_.ExecutablePath.StartsWith($outPrefix, [StringComparison]::OrdinalIgnoreCase)
    })
foreach ($p in $targets) {
    Write-Host "  Stopping PID $($p.ProcessId): $($p.ExecutablePath)"
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Write-Host "  Killed $($targets.Count) process(es)"
if ($targets.Count -gt 0) { Start-Sleep -Seconds 2 }

# Step 2: Clean output directory
Write-Host "[2/4] Cleaning output directory..." -ForegroundColor Yellow
Remove-Item -Recurse -Force "$ScriptDir\out\Android Phone Monitor-win32-x64" -ErrorAction SilentlyContinue
Write-Host "  Done"

# Step 3: Run electron-forge package
#         (prePackage hook 会校验 sqlite NAPI prebuild、resources/scrcpy 禁含 adb、
#          以及 out\/resources\scrcpy\ 占用守卫；postPackage 复制 renderer/原生模块/许可证)
Write-Host "[3/4] Running electron-forge package..." -ForegroundColor Yellow
Push-Location $ScriptDir
try {
    npm run package 2>&1 | Write-Host
    if ($LASTEXITCODE -ne 0) {
        throw "electron-forge package failed with exit code $LASTEXITCODE"
    }
}
finally {
    Pop-Location
}

# Step 4: Final verification
Write-Host "[4/4] Final verification..." -ForegroundColor Yellow
$ExePath = "$ScriptDir\out\Android Phone Monitor-win32-x64\Android Phone Monitor.exe"
if (Test-Path $ExePath) {
    $exeSize = (Get-Item $ExePath).Length
    Write-Host "  EXE: $exeSize bytes"
} else {
    Write-Host "  WARNING: EXE not found at $ExePath" -ForegroundColor Red
}

Write-Host "`n=== Package SUCCESS ===" -ForegroundColor Green
Write-Host "Output: out\Android Phone Monitor-win32-x64\"
