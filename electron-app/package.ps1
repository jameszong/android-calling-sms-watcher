# Windows packaging script for Android Phone Monitor
# Usage: .\package.ps1

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "=== Android Phone Monitor - Package Script ===" -ForegroundColor Cyan

# Step 1: Kill any running instances to avoid EBUSY
Write-Host "[1/5] Killing running instances..." -ForegroundColor Yellow
Get-Process | Where-Object { $_.ProcessName -like "*Android*" } | ForEach-Object {
    Write-Host "  Stopping $($_.ProcessName) (PID: $($_.Id))"
    Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
}
Start-Sleep -Seconds 3

# Step 2: Clean output directory
Write-Host "[2/5] Cleaning output directory..." -ForegroundColor Yellow
Remove-Item -Recurse -Force "$ScriptDir\out\Android Phone Monitor-win32-x64" -ErrorAction SilentlyContinue
Write-Host "  Done"

# Step 3: Run electron-forge package (builds app skeleton + renderer)
Write-Host "[3/5] Running electron-forge package..." -ForegroundColor Yellow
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

# Step 4: Install deps + fix better-sqlite3 binary in the packaged app
$AppDir = "$ScriptDir\out\Android Phone Monitor-win32-x64\resources\app"
$SourceBin = "$ScriptDir\node_modules\better-sqlite3\build\Release\better_sqlite3.node"
$DestBin = "$AppDir\node_modules\better-sqlite3\build\Release\better_sqlite3.node"

Write-Host "[4/5] Installing npm deps and fixing better-sqlite3..." -ForegroundColor Yellow

# Install production dependencies (ignore deprecation warnings)
Push-Location $AppDir
try {
    cmd /c "npm install --omit=dev 2>&1"
    Write-Host "  npm install done"
}
finally {
    Pop-Location
}

# Force-overwrite better-sqlite3 with the Electron-compiled version
if (Test-Path $SourceBin) {
    $destDir = Split-Path $DestBin -Parent
    if (-not (Test-Path $destDir)) {
        New-Item -ItemType Directory -Force -Path $destDir | Out-Null
    }
    # Remove old file + copy (avoid locked file issues)
    Remove-Item -Force $DestBin -ErrorAction SilentlyContinue
    Copy-Item -Force $SourceBin $DestBin

    $srcSize = (Get-Item $SourceBin).Length
    $dstSize = (Get-Item $DestBin).Length
    if ($srcSize -eq $dstSize) {
        Write-Host "  better-sqlite3 OK ($dstSize bytes)" -ForegroundColor Green
    } else {
        Write-Host "  better-sqlite3 MISMATCH! src=$srcSize dst=$dstSize" -ForegroundColor Red
        exit 1
    }
} else {
    Write-Host "  ERROR: Source binary not found: $SourceBin" -ForegroundColor Red
    exit 1
}

# Step 5: Final verification
Write-Host "[5/5] Final verification..." -ForegroundColor Yellow
$ExePath = "$ScriptDir\out\Android Phone Monitor-win32-x64\Android Phone Monitor.exe"
if (Test-Path $ExePath) {
    $exeSize = (Get-Item $ExePath).Length
    Write-Host "  EXE: $exeSize bytes"
} else {
    Write-Host "  WARNING: EXE not found at $ExePath" -ForegroundColor Red
}

Write-Host "`n=== Package SUCCESS ===" -ForegroundColor Green
Write-Host "Output: out\Android Phone Monitor-win32-x64\"
