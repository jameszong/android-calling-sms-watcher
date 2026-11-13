# helper-apk — APM 辅助读取器（B1）

极小辅助 APK：只有一个 exported 只读 ContentProvider，让 PC 端能在「adb shell 未声明
READ_SMS/READ_CALL_LOG」的老机型（Mi Note 3 / Android 9 / MIUI 12 起）上用
`adb shell content query` 读取短信（含已发送）与通话记录。B 线（辅助 APK）用户已裁决接受；
L 线实时兜底仍是其被停用/被杀时的后备。

## 红线（不得扩大）

- 不申请 INTERNET；不写任何文件；provider 只读（insert/update/delete 抛
  UnsupportedOperationException）。
- query 首行校验 `Binder.getCallingUid()` ∈ {2000(shell), 0(root)}，其余 UID 抛
  SecurityException（代码审查项，无法从 shell 侧反证）。
- 无 Activity、无常驻服务；进程仅在被 content query 访问时按需启动（用户拍板的
  「按需唤醒非常驻」）。
- 不改动设备上的任何数据；对系统 provider 的访问全部只读透传。

## 契约（B2 对接面）

authority：`com.zongxin.androidphonemonitor.helper.exports`

| URI | 返回列（固定投影，调用方 projection 参数被忽略） | 说明 |
|---|---|---|
| `.../sms` | `_id,date,type,address,body` | selection/sortOrder 透传 content://sms；默认排序 `_id ASC`；**代码内硬上限 200 行** |
| `.../calllog` | `_id,date,type,number,duration,name` | 同上，透传 content://call_log/calls |
| `.../status` | `sms_max_id,sms_count,call_max_id,call_count` | 聚合失败/不可读的项记 **-1**（区分「空表 0」与「读不到 -1」） |

分页：Android 9 的 `content` 命令**没有** `--args`/`--limit` 选项，只有
`--uri --user --projection --where --sort`。增量拉取必须把游标值内联进 selection
（如 `--where "_id > 12345"`）+ `--sort "_id ASC"`，每页取满 200 行后以本页最大
`_id` 作下一页游标；不足 200 行即到尾。selectionArgs 通道在 provider 代码里保留
（透传），只是 adb 侧用不到。

## 构建

依赖（都在本机，不复制进仓库；可用环境变量覆盖）：

- JDK 11：`D:\tmp\jdk11-dl\jdk-11.0.33+10`（覆盖变量 `APM_JDK_HOME`）
- Android SDK：`%LOCALAPPDATA%\Android\Sdk`（覆盖变量 `ANDROID_SDK_ROOT`），
  platform `android-28` + build-tools `29.0.3`

```powershell
# 在仓库 electron-app 目录下：
& .\helper-apk\build.ps1
# 产物：resources\helper\android-phone-monitor-helper.apk（脚本末尾打印 SHA-256）
```

流水线：`aapt2 compile/link`（Manifest+res，min/target SDK 28 由命令行注入）→
`javac -source 8 -target 8 -bootclasspath android.jar` → JDK `jar` → `d8` 出
`classes.dex` → **JDK `jar --update` 塞回 APK**（⚠ 勿改回 .NET ZipFile Update 模式
重写：其产物会被本 build-tools 的 zipalign 拒绝打开，2026-11-13 真机实证）→ `zipalign`
→ `apksigner`（`helper-apk/debug.keystore`，口令 android/android，alias androiddebugkey，
keytool 首跑自动生成；仅本地调试签名，可入库）。中间产物在 `helper-apk/build/`（不入库，
建议 James 把它加进 .gitignore）。

## 安装与授权

```powershell
$adb = "$env:LOCALAPPDATA\Android\Sdk\platform-tools\adb.exe"
& $adb -s <serial> install -r resources\helper\android-phone-monitor-helper.apk
& $adb -s <serial> shell pm grant com.zongxin.androidphonemonitor.helper android.permission.READ_SMS
& $adb -s <serial> shell pm grant com.zongxin.androidphonemonitor.helper android.permission.READ_CALL_LOG
& $adb -s <serial> shell pm grant com.zongxin.androidphonemonitor.helper android.permission.READ_PHONE_STATE
```

### MIUI 机型（Mi Note 3 实证，2026-11-13）

上述 adb 授权在 MIUI 12 上**不足以放行读取**：`pm grant`/`appops set` 全部生效
（granted=true、op=allow），但每次 provider 读取都被 MIUI 权限中心重新判
`rejectTime`（op 级拒绝），两个 provider 一律静默返回 0 行（不抛 SecurityException）。
**需要用户在手机上一次性手动授权**，二选一：

- 手机「设置 → 应用设置 → 授权管理 → 应用权限管理 → APM 辅助读取器 →
  读取短信信息 / 读取通话记录 → 允许」；
- 或「安全中心 app → 应用管理 → 权限管理 → APM 辅助读取器」同上两项。

授权后无需重装/重启应用，B1 验证四条 content query 即可复跑。非 MIUI 机型按
adb 授权即可（B2 里按 capabilities 探测区分）。

## 验证样例（只读）

```bash
adb -s <serial> shell "content query --uri content://com.zongxin.androidphonemonitor.helper.exports/status"
adb -s <serial> shell "content query --uri content://com.zongxin.androidphonemonitor.helper.exports/sms --projection _id --where '_id > 0' --sort '_id ASC'"
adb -s <serial> shell "content query --uri content://com.zongxin.androidphonemonitor.helper.exports/sms --projection _id:address:type --where 'type=2'"
adb -s <serial> shell "content query --uri content://com.zongxin.androidphonemonitor.helper.exports/calllog --projection _id:duration:type --where 'type=2'"
```

provider 内部有 `APMHelper` tag 的 logcat 诊断行（queryPaged 的 target/selection/raw 行数、
aggregate 失败原因），`adb logcat -s APMHelper` 可看；保留用于 B2 排障（日志只有列名与
行数，不落短信正文）。
