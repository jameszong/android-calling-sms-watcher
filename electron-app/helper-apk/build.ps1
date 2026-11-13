# build.ps1 — APM 辅助读取器 APK 本地构建脚本（B1）
# 用法：  powershell -ExecutionPolicy Bypass -File .\helper-apk\build.ps1
# 依赖（不复制进仓库，路径可用环境变量覆盖）：
#   JDK 11      $env:APM_JDK_HOME   默认 D:\tmp\jdk11-dl\jdk-11.0.33+10
#   Android SDK $env:ANDROID_SDK_ROOT 默认 %LOCALAPPDATA%\Android\Sdk
#   build-tools 29.0.3（aapt2/jar 之外用 d8/zipalign/apksigner）、platform android-28
# 产物：helper-apk/build/helper/android-phone-monitor-helper.apk
#       复制到 ../resources/helper/android-phone-monitor-helper.apk（并打印 SHA-256）
# 签名：helper-apk/debug.keystore（本地调试专用，口令固定 android/android，可安全入库）

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
$root = $PSScriptRoot

$jdkHome = if ($env:APM_JDK_HOME) { $env:APM_JDK_HOME } else { 'D:\tmp\jdk11-dl\jdk-11.0.33+10' }
$sdkHome = if ($env:ANDROID_SDK_ROOT) { $env:ANDROID_SDK_ROOT } else { "$env:LOCALAPPDATA\Android\Sdk" }
$btVer   = if ($env:APM_BUILD_TOOLS)  { $env:APM_BUILD_TOOLS }  else { '29.0.3' }
$platform = if ($env:APM_PLATFORM) { $env:APM_PLATFORM } else { 'android-28' }

$bt         = Join-Path $sdkHome "build-tools\$btVer"
$androidJar = Join-Path $sdkHome "platforms\$platform\android.jar"
$javac      = Join-Path $jdkHome 'bin\javac.exe'
$java       = Join-Path $jdkHome 'bin\java.exe'
$jarExe     = Join-Path $jdkHome 'bin\jar.exe'
$keytool    = Join-Path $jdkHome 'bin\keytool.exe'
$aapt2      = Join-Path $bt 'aapt2.exe'
$d8Jar      = Join-Path $bt 'lib\d8.jar'
$signJar    = Join-Path $bt 'lib\apksigner.jar'
$zipalign   = Join-Path $bt 'zipalign.exe'

foreach ($p in @($androidJar, $javac, $java, $jarExe, $keytool, $aapt2, $d8Jar, $signJar, $zipalign)) {
    if (-not (Test-Path $p)) { throw "missing dependency: $p" }
}

$work      = Join-Path $root 'build'
$classes   = Join-Path $work 'classes'
$jarDir    = Join-Path $work 'jar'
$dexDir    = Join-Path $work 'dex'
$keystore  = Join-Path $root 'debug.keystore'
$apkName   = 'android-phone-monitor-helper.apk'
$unsigned  = Join-Path $work 'unsigned-aligned.apk'
$final     = Join-Path $work "helper\$apkName"

function Step($msg) { Write-Host "==> $msg" }
function AssertExit($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" } }

# 0. 清理重建工作区
Step 'clean build dir'
if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force -Path $classes, $jarDir, $dexDir, (Join-Path $work 'helper') | Out-Null

# 1. aapt2 compile 资源
Step 'aapt2 compile res'
& $aapt2 compile --dir (Join-Path $root 'res') -o (Join-Path $work 'res.zip')
AssertExit 'aapt2 compile'

# 2. aapt2 link 生成基础 APK（含 Manifest 二进制 + resources.arsc）
Step 'aapt2 link'
& $aapt2 link -o (Join-Path $work 'base.apk') `
    -I $androidJar `
    --manifest (Join-Path $root 'AndroidManifest.xml') `
    --min-sdk-version 28 --target-sdk-version 28 `
    --version-code 1 --version-name 1.0 `
    (Join-Path $work 'res.zip')
AssertExit 'aapt2 link'

# 3. javac 编译 Java 源码（source/target 8，bootclasspath=android.jar）
Step 'javac'
$sources = @(Get-ChildItem -Recurse -Path (Join-Path $root 'src') -Filter *.java | ForEach-Object { $_.FullName })
& $javac -encoding UTF-8 -source 8 -target 8 -bootclasspath $androidJar -d $classes @sources
AssertExit 'javac'

# 4. jar 打包 class -> d8 出 classes.dex
Step 'jar + d8'
& $jarExe --create --file (Join-Path $jarDir 'classes.jar') -C $classes .
AssertExit 'jar'
& $java -Xmx1024M -cp $d8Jar com.android.tools.r8.D8 --release --lib $androidJar --min-api 28 --output $dexDir (Join-Path $jarDir 'classes.jar')
AssertExit 'd8'
$dexFile = Join-Path $dexDir 'classes.dex'
if (-not (Test-Path $dexFile)) { throw 'd8 produced no classes.dex' }

# 5. 把 classes.dex 塞进 APK（用 JDK jar 追加；.NET ZipFile Update 模式重写的 zip
#    会被 zipalign 拒绝打开，实测 2026-11-13，勿改回）
Step 'add classes.dex into apk (jar --update)'
$baseApk = Join-Path $work 'base.apk'
Push-Location $dexDir
try {
    & $jarExe --update --file $baseApk classes.dex
    AssertExit 'jar --update'
} finally { Pop-Location }

# 6. zipalign
Step 'zipalign'
& $zipalign -f 4 $baseApk $unsigned
AssertExit 'zipalign'

# 7. debug keystore（不存在则生成；仅本地调试用途）
if (-not (Test-Path $keystore)) {
    Step 'keytool genkeypair (debug.keystore)'
    & $keytool -genkeypair -v -keystore $keystore `
        -storepass android -keypass android -alias androiddebugkey `
        -keyalg RSA -keysize 2048 -validity 10000 `
        -dname 'CN=APM Debug, OU=Local, O=Local, L=Local, S=Local, C=CN'
    AssertExit 'keytool'
}

# 8. apksigner 签名
Step 'apksigner sign'
& $java -Xmx1024M -jar $signJar sign --ks $keystore --ks-pass pass:android --key-pass pass:android `
    --out $final $unsigned
AssertExit 'apksigner'

# 9. 复制到 resources/helper 并打印 SHA-256
Step 'copy artifact + sha256'
$outDir = Join-Path (Split-Path $root -Parent) 'resources\helper'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
Copy-Item -Force $final (Join-Path $outDir $apkName)
$art = Join-Path $outDir $apkName
$sha = (Get-FileHash -Algorithm SHA256 $art).Hash.ToLower()
Write-Host ''
Write-Host "APK     : $art"
Write-Host "Size    : $((Get-Item $art).Length) bytes"
Write-Host "SHA-256 : $sha"
