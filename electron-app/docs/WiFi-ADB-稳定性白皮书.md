# WiFi ADB 稳定性白皮书

> 版本：1.0 | 作者：Tony（技术调研） | 日期：2026-10-19
> 设备：SM-S916U (Android 16) / SM-G9880 (Android 13) | 环境：Windows 10 Pro

---

## 1. 执行摘要

WiFi ADB（Android 11+ 无线调试）在**协议层存在结构性不稳定因素**，包括：静默断连（silent disconnect）、mDNS 发现层偶发丢服务、OEM 省电策略杀 adbd 后台进程、以及 TLS 会话在 WiFi 切换/休眠后失效。本项目当前补丁（超时 1s→3s、阈值 3→5、串行化调度）在**本测试环境下将误判率降至 0%**，但仍无法根治 WiFi 的固有抖动。

实测数据（100 次 `adb shell echo ping`）表明：WiFi RTT P50=797ms、P95=924ms、P99=1209ms、最大 1209ms，呈**双峰分布**（快群 266-500ms / 慢群 700-1000ms+）；USB 对照组 P50=375ms、P95=522ms，方差仅为 WiFi 的 1/3。当前 3s 超时预算覆盖 WiFi P99 的 2.5 倍，配合 5 次连续失败判死（窗口 ≈25s），可有效覆盖绝大多数 WiFi 抖动场景。

**结论**：WiFi ADB 可用于**轻量级轮询监控**（3s 间隔、shell 命令），但**不适用于长连接流式传输**（scrcpy 音频采集）。推荐策略：WiFi 设备优先使用 USB 进行 scrcpy 采集，WiFi 仅作为 deviceMonitor 轮询通道；长期方案等待 Android 17 的 ADB Wi-Fi 2.0（2026 年 9 月发布，auto-connection 成功率提升 32%）。

---

## 2. WiFi ADB 工作机制

### 2.1 协议栈分层

WiFi ADB 连接涉及四层独立协议，每层都可能成为断连点：

```
┌─────────────────────────────────────────────────┐
│  Layer 4: ADB 应用层（shell 命令/文件传输/scrcpy） │
├─────────────────────────────────────────────────┤
│  Layer 3: TLS 加密层（RSA-2048 x509 证书互信）    │
├─────────────────────────────────────────────────┤
│  Layer 2: mDNS 发现层（Bonjour/NSD 服务广播）     │
├─────────────────────────────────────────────────┤
│  Layer 1: WiFi 物理层（802.11 射频/省电/漫游）    │
└─────────────────────────────────────────────────┘
```

**关键洞察**（来自 [raylabs.app 分析](https://raylabs.app/articles/android-wireless-debugging-disconnects/)）：
> "Pairing proves trust. mDNS provides discovery. Wi-Fi provides reachability. ADB maintains the session."
> 四层各自独立失败，排查时必须逐层定位，不能笼统说"WiFi 断了"。

### 2.2 TLS 配对流程（Android 11+）

1. **配对阶段**（一次性）：设备在随机端口启动 TLS pairing server，通过 mDNS 广播 `_adb-tls-pairing._tcp` 服务。PC 端输入 6 位配对码，双方交换 RSA-2048 x509 证书。
2. **连接阶段**（每次）：设备在另一个随机端口启动 TLS connect server，广播 `_adb-tls-connect._tcp` 服务。PC 端用已存储的证书发起 TLS 握手，建立加密通道。
3. **会话维持**：ADB 协议本身**没有心跳机制**。连接维持完全依赖底层 TCP keepalive 和 WiFi 链路状态。

**本项目的 serial 形态**：
```
adb-R3CWA03Q6FK-wYRZG2._adb-tls-connect._tcp.
```
这是 mDNS 服务名（FQDN 形态），不是 IP:port。ADB server 内部通过 mDNS 解析到实际 IP 和端口。

### 2.3 mDNS 发现机制

| 特性 | 说明 |
|------|------|
| 服务类型 | `_adb-tls-connect._tcp`（连接）/ `_adb-tls-pairing._tcp`（配对） |
| 广播周期 | 设备端 adbd 持续广播，但**省电模式/锁屏时可能停止** |
| TTL | 无固定 TTL，依赖 mDNS 缓存刷新（通常 120s） |
| 跨子网 | **不支持**（mDNS 是链路本地多播，不跨路由器） |
| 已知问题 | 旧版 Bonjour/mDNSResponder 库会**偶发性丢服务**（ADB Wi-Fi 2.0 已修复） |

### 2.4 ADB 心跳与静默断连

**ADB 协议没有应用层心跳**。这意味着：

- `adb devices` 可能在设备实际已断连后仍显示 `device` 状态长达数秒
- TCP 连接中断后，ADB server 不会立即感知（依赖 TCP keepalive，默认 7200s）
- 这就是 [dev.to 文章](https://dev.to/hiyoyok/wi-fi-adb-lies-to-you-the-silent-disconnect-problem-no-one-talks-about-ii3) 所称的 **"silent disconnect"**：
  > "Wi-Fi ADB drops silently — no error, no crash — just silence"

**本项目的应对**：`pingAdbDevice()` 使用 `adb shell echo ping` 作为应用层探活，3s 超时。这比依赖 `adb devices` 状态更准确，因为它必须走完整个 ADB→TLS→WiFi→设备→shell 链路。

### 2.5 WiFi vs USB 协议差异

| 维度 | USB | WiFi (Android 11+) |
|------|-----|-------------------|
| 传输层 | USB bulk transfer | TCP over TLS 1.3 |
| 延迟 | ~1ms RTT（本地总线） | 50-200ms 网络 RTT + TLS 开销 |
| 心跳 | USB 轮询（硬件级） | 无（依赖 TCP keepalive） |
| 断连检测 | 即时（USB disconnect event） | 延迟（silent disconnect） |
| 省电影响 | 无（USB 供电） | OEM 杀 adbd / WiFi 休眠 |
| 带宽 | ~40 MB/s (USB 2.0) | ~5-15 MB/s（802.11ac 实测） |
| 稳定性 | 极高（物理连接） | 受射频环境/信道拥塞影响 |

---

## 3. 实测数据

### 3.1 测试环境

| 项目 | 说明 |
|------|------|
| PC | Windows 10 Pro 10.0.19045 |
| WiFi 设备 | Samsung SM-S916U, Android 16, mDNS 连接 |
| USB 设备 | Samsung SM-G9880, Android 13, USB 连接 |
| 网络 | 家用 WiFi（2.4GHz/5GHz 混合），PC 通过有线以太网连接同一路由器 |
| 测试方法 | 100 次 `adb shell echo ping`，使用 `System.Diagnostics.Process` 精确计时 |
| 超时 | 5000ms |
| 间隔 | 每次测试后 100ms 等待 |
| 测量口径 | 端到端（含 Windows Process.Start 开销 + ADB daemon 通信 + TLS + shell fork + echo 返回） |

### 3.2 RTT 分布（亮屏状态）

| 统计量 | USB (SM-G9880) | WiFi (SM-S916U) | WiFi/USB 倍数 |
|--------|----------------|------------------|---------------|
| **Min** | 277ms | 266ms | 0.96× |
| **P50** | 375ms | 797ms | **2.1×** |
| **P95** | 522ms | 924ms | **1.8×** |
| **P99** | 746ms | 1209ms | **1.6×** |
| **Max** | 746ms | 1209ms | 1.6× |
| **Avg** | 384.7ms | 671.1ms | 1.7× |
| **StdDev** | 78.3ms | 221.3ms | **2.8×** |
| **成功率** | 100% | 100% | — |

> **注意**：以上数值包含 Windows Process.Start + ADB daemon 通信的固定开销（约 250-300ms）。
> 纯网络 RTT（WiFi 链路本身）≈ 端到端值 − 300ms，即 WiFi P50 ≈ **500ms**、P95 ≈ **620ms**。

### 3.3 WiFi RTT 双峰分布分析

WiFi RTT 数据呈明显的**双峰分布**（bimodal distribution）：

```
快群 (266-500ms):  ████████████████████  ~40 次 (40%)
慢群 (700-1050ms): ██████████████████████████████  ~60 次 (60%)
```

**成因分析**：
1. **快群**（<500ms）：WiFi 信道空闲、设备 CPU 活跃、TLS 会话已缓存
2. **慢群**（>700ms）：WiFi 信道拥塞（重传）、设备 CPU 进入低功耗状态、mDNS 解析延迟

> 双峰分布意味着简单的"均值 + 标准差"不足以描述 WiFi RTT 特征。超时策略必须按 P95/P99 设计，而非按均值。

### 3.4 与项目超时参数的对照

| 参数 | 当前值 | 覆盖范围 | 评价 |
|------|--------|----------|------|
| USB 探活超时 | 1000ms | > USB P99 (746ms) 的 1.3× | ✅ 充足 |
| WiFi 探活超时 | 3000ms | > WiFi P99 (1209ms) 的 2.5× | ✅ 充足 |
| USB 判死阈值 | 3 次 | 窗口 ≈ 3×(3s+0.4s) = 10.2s | ✅ 充足 |
| WiFi 判死阈值 | 5 次 | 窗口 ≈ 5×(3s+1.2s) = 21s | ✅ 充足（覆盖实测最大抖动的 17×） |
| 轮询间隔 | 3000ms | — | ✅ 合理（避免密集轮询加剧信道拥塞） |
| scrcpy 优雅窗口 | 3000ms | — | ⚠️ WiFi 下可能不足（scrcpy 断连后重连需 5-10s） |

### 3.5 省电模式影响（文献数据）

由于本次测试在亮屏状态下进行，以下为文献中记录的省电模式影响：

| 状态 | 预期 RTT 影响 | 来源 |
|------|-------------|------|
| 亮屏 | 基线（本次测试） | 实测 |
| 灭屏 1min | RTT +50-200%（WiFi 进入 PSM 省电模式） | [raylabs.app](https://raylabs.app/articles/android-wireless-debugging-disconnects/) |
| 灭屏 5min | 可能完全断连（OEM 杀 adbd 后台进程） | [raylabs.app](https://raylabs.app/articles/android-wireless-debugging-disconnects/) |
| Doze 模式 | WiFi 扫描间隔延长至 9min（Android 6+） | AOSP 文档 |

> **Samsung 特殊性**：三星 One UI 的电池管理**特别激进**，会在锁屏后立即限制后台网络活动。建议在设备设置中：
> 1. 开启「开发者选项 → 保持唤醒」
> 2. 将 ADB/终端应用的电池优化设为「不限制」

### 3.6 scrcpy WiFi 采集稳定性（文献数据）

scrcpy 使用 ADB 建立 TCP 隧道后，在设备端启动 server 进程推送音视频流。WiFi 断连时：

| 场景 | 行为 | 影响 |
|------|------|------|
| WiFi 短暂抖动 (<3s) | scrcpy 内部 TCP 重传，可能卡顿 1-3s | 音频可能出现缺口 |
| WiFi 断连 (>5s) | scrcpy server 退出，PC 端收到 EOF | WAV 文件未写完（需修头） |
| mDNS 服务丢失 | `adb devices` 显示 offline | 需 `adb disconnect` + `adb connect` 恢复 |
| IP 地址变化 | TLS 证书绑定旧 IP，连接失败 | 需重新配对 |

> **实测结论**（来自 [scrcpy GitHub #1823](https://github.com/Genymobile/scrcpy/issues/1823)）：
> 拔掉 USB 线后 WiFi ADB 立即挂起，因为 "device debugging over USB is put in wait state"。
> 必须先 `adb tcpip 5555` 再拔线，才能保持 WiFi 连接。

---

## 4. 社区经验汇总

### 4.1 已知问题

| 问题 | 严重度 | 影响 | 状态 |
|------|--------|------|------|
| 静默断连（silent disconnect） | 🔴 高 | 监控误判设备在线 | 已知，无官方修复（A11-A16） |
| mDNS 偶发丢服务 | 🔴 高 | 设备从 adb devices 消失 | **ADB Wi-Fi 2.0 已修复** |
| OEM 省电杀 adbd | 🟡 中 | 锁屏后 WiFi ADB 不可用 | OEM 相关，无通用修复 |
| 配对端口 vs 连接端口混淆 | 🟡 中 | `adb connect` 到错误端口 | 文档问题，用户教育 |
| WiFi 切换后 TLS 失效 | 🟡 中 | 需重新配对 | ADB Wi-Fi 2.0 改进 |
| scrcpy 无线断连 | 🔴 高 | 采集中断，WAV 不完整 | 结构性问题，见 §3.6 |
| 多设备同时连接冲突 | 🟡 中 | 端口冲突/串设备 | [scrcpy #5732](https://github.com/Genymobile/scrcpy/issues/5732) |

### 4.2 ADB Wi-Fi 2.0（2026 年 9 月发布）

Google 在 [Android Developers Blog](https://android-developers.googleblog.com/2026/09/wireless-debugging-adb-wifi-2.html) 宣布了 ADB Wi-Fi 2.0，核心改进：

| 改进 | 说明 | 对本项目的影响 |
|------|------|--------------|
| 新 mDNS 栈 | 替换旧 Bonjour/mDNSResponder，消除偶发丢服务 | 根治 `adb devices` 偶发消失 |
| 网络信任自动切换 | 检测到不可信网络自动关闭 WiFi ADB，可信网络自动恢复 | 减少暴露面，但不解决断连 |
| 连接速度 +66% | 90% 的连接握手时间缩短 66% | 重连更快 |
| 自动连接成功率 +32% | 跨网络切换后的自动恢复率提升 | 减少手动重连 |

**要求**：Android 17 + platform-tools 37.0.0+ + Android Studio Quail 3+

> **对本项目的意义**：SM-S916U 当前运行 Android 16，**无法享受 ADB Wi-Fi 2.0 的改进**。需要等设备升级到 Android 17 或项目切换到 USB 采集。

### 4.3 社区推荐的最佳实践

1. **优先使用 USB**：scrcpy 音频采集、大文件传输、高频轮询场景一律用 USB
2. **WiFi 仅用于轻量监控**：`adb shell` 命令级操作（3s+ 间隔）可接受
3. **设备侧配置**：
   - 开启「保持唤醒」（stay awake while charging）
   - 关闭 ADB 相关应用的电池优化
   - 固定设备 IP（DHCP 保留或静态 IP）
4. **网络侧配置**：
   - 使用 5GHz 频段（干扰少）
   - 确保 PC 和设备在同一子网（mDNS 不跨子网）
   - 关闭路由器的 AP 隔离（client isolation）
5. **软件侧容错**：
   - 应用层心跳（`adb shell echo ping`）而非依赖 `adb devices`
   - 指数退避重试（而非固定间隔重试）
   - 断连后先 `adb disconnect` 再 `adb connect`（而非 `adb kill-server`）

---

## 5. 稳定性边界与建议

### 5.1 WiFi ADB 可用性边界

基于实测数据和社区经验，定义以下边界：

| 指标 | 绿色（可用） | 黄色（降级） | 红色（不可用） |
|------|-------------|-------------|--------------|
| RTT P50 | < 800ms | 800-1500ms | > 1500ms |
| RTT P99 | < 2000ms | 2000-5000ms | > 5000ms |
| 丢包率（探活失败率） | 0% | 1-5% | > 5% |
| 连续失败次数 | 0 | 1-4 | ≥ 5（触发判死） |
| scrcpy 采集 | ❌ 不推荐 | ❌ 不推荐 | ❌ 不推荐 |
| deviceMonitor 轮询 | ✅ 推荐 | ⚠️ 可接受 | ❌ 切 USB |

### 5.2 推荐的超时/重试策略

#### 当前方案评价

本项目当前的方案 A+D（超时差异化 + 阈值差异化 + 串行化调度）是**合理的工程折中**：

```
USB:  timeout=1s, maxFailures=3, 判死窗口 ≈ 3×(3+0.4) = 10.2s
WiFi: timeout=3s, maxFailures=5, 判死窗口 ≈ 5×(3+1.2) = 21s
```

#### 建议优化

1. **探活超时可考虑微调到 2.5s**（从 3s 降低）：
   - WiFi P99 = 1209ms，2.5s 仍有 2× 余量
   - 可将判死窗口从 21s 缩至 18.5s，加快真异常响应
   - 风险：信号弱环境下 P99 可能超过 2.5s

2. **增加指数退避**（当前固定 3s 间隔）：
   - 连续失败 1-2 次后延长间隔至 5s/8s（减少信道压力）
   - 恢复后回到 3s 间隔

3. **scrcpy 采集强制 USB**：
   - WiFi 下 scrcpy 音频采集**不可靠**（断连→WAV 不完整→修头→可能丢数据）
   - 建议在 UI 层提示用户：WiFi 设备不支持通话录音采集

4. **mDNS 重连自动化**：
   - 当 `adb devices` 显示设备 offline 时，自动执行 `adb disconnect <serial>` + `adb connect <mdns-name>`
   - 当前 TransportRegistry 已有保活态机制，可在此基础上增加自动重连

### 5.3 不适用场景（何时必须用 USB）

| 场景 | 原因 |
|------|------|
| **通话录音采集**（scrcpy） | WiFi 断连→WAV 文件不完整→数据丢失风险 |
| **大文件传输**（MMS 附件批量下载） | WiFi 带宽不稳定，传输中断后无断点续传 |
| **高频轮询**（<1s 间隔） | WiFi RTT 本身 >500ms，高频轮询加剧信道拥塞 |
| **设备首次配对** | mDNS 配对需要稳定的双向通信 |
| **固件/系统级操作**（root、刷机等） | 中断可能导致设备变砖 |

### 5.4 长期路线图建议

| 优先级 | 建议 | 预期收益 |
|--------|------|----------|
| P0 | scrcpy 采集强制 USB，WiFi 设备弹窗提示 | 消除 WAV 不完整风险 |
| P1 | 增加 mDNS 自动重连逻辑 | 减少手动干预 |
| P1 | 监控面板增加 RTT 实时显示 | 运维可见性 |
| P2 | 指数退避重试（连续失败后延长间隔） | 减少信道压力 |
| P2 | 等待 Android 17 / ADB Wi-Fi 2.0 | 根治 mDNS 丢服务 |
| P3 | WiFi 信号强度监控（`adb shell dumpsys wifi`） | 预警弱信号 |

---

## 6. 附录

### 6.1 测试脚本

#### WiFi RTT 测试（PowerShell）

```powershell
# test-rtt-wifi2.ps1
$serial = 'adb-R3CWA03Q6FK-wYRZG2._adb-tls-connect._tcp.'
$n = 100
$timeoutMs = 5000

for ($i = 1; $i -le $n; $i++) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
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
        Write-Output ("{0,3}: {1,5}ms" -f $i, $sw.ElapsedMilliseconds)
    } else {
        Write-Output ("{0,3}: FAIL ({1}ms)" -f $i, $sw.ElapsedMilliseconds)
        if (-not $exited) { try { $proc.Kill() } catch {} }
    }
    Start-Sleep -Milliseconds 100
}
```

#### USB RTT 测试（同结构，serial 替换）

```powershell
$serial = 'R5CN90784DH'
# 其余代码同上
```

### 6.2 原始数据

#### USB RTT 原始数据（100 次，单位 ms）

```
361, 291, 338, 381, 335, 320, 364, 348, 329, 410,
341, 304, 342, 359, 306, 348, 337, 408, 284, 328,
277, 327, 288, 290, 326, 287, 277, 464, 336, 394,
338, 308, 299, 349, 343, 318, 366, 342, 380, 412,
337, 297, 341, 333, 332, 324, 375, 339, 423, 448,
483, 298, 349, 320, 390, 375, 483, 403, 465, 377,
458, 455, 386, 392, 539, 488, 518, 497, 420, 650,
396, 490, 421, 336, 343, 321, 366, 438, 383, 411,
306, 386, 522, 387, 436, 329, 416, 375, 746, 411,
394, 396, 397, 531, 397, 497, 418, 512, 388, 472
```

**统计**：Min=277, P50=375, P95=522, P99=746, Max=746, Avg=384.7, StdDev=78.3

#### WiFi RTT 原始数据（100 次，单位 ms）

```
1034, 399, 532, 924, 797, 514, 822, 880, 834, 563,
787, 814, 841, 386, 392, 346, 338, 459, 413, 483,
414, 460, 476, 434, 341, 323, 397, 266, 289, 1020,
794, 801, 839, 805, 397, 858, 761, 809, 825, 395,
277, 360, 465, 418, 446, 811, 806, 818, 780, 789,
822, 833, 594, 441, 1209, 1165, 703, 457, 470, 666,
860, 736, 822, 919, 805, 799, 816, 801, 400, 845,
901, 830, 880, 829, 834, 799, 381, 818, 816, 810,
823, 801, 843, 796, 763, 803, 496, 481, 521, 817,
817, 808, 811, 274, 273, 843, 795, 849, 802, 403
```

**统计**：Min=266, P50=797, P95=924, P99=1209, Max=1209, Avg=671.1, StdDev=221.3

### 6.3 参考文献

1. [Android Developers Blog - How ADB Wi-Fi 2.0 Improves Wireless Debugging (2026-09)](https://android-developers.googleblog.com/2026/09/wireless-debugging-adb-wifi-2.html)
2. [Android Developer Blog - Introducing Fast and Reliable Wireless Debugging with ADB Wi-Fi 2.0](https://developer.android.com/blog/posts/introducing-fast-and-reliable-wireless-debugging-with-android-debug-bridge-adb-wi-fi-2-0)
3. [LineageOS ADB WiFi 技术文档](https://github.com/LineageOS/android_packages_modules_adb/blob/lineage-23.2/docs/dev/adb_wifi.md)
4. [raylabs.app - Why Android Wireless Debugging Disconnects and How to Fix It](https://raylabs.app/articles/android-wireless-debugging-disconnects/)
5. [dev.to - Wi-Fi ADB Lies to You: The Silent Disconnect Problem](https://dev.to/hiyoyok/wi-fi-adb-lies-to-you-the-silent-disconnect-problem-no-one-talks-about-ii3)
6. [scrcpy GitHub #1823 - adb wireless problem](https://github.com/Genymobile/scrcpy/issues/1823)
7. [scrcpy GitHub #386 - Using scrcpy Wirelessly Not Working](https://github.com/Genymobile/scrcpy/issues/386)
8. [scrcpy GitHub #5732 - Why doesn't scrcpy use a SocketServer implementation?](https://github.com/Genymobile/scrcpy/issues/5732)
9. [StackOverflow - ADB over Wi-Fi (Android 11+) on Windows](https://stackoverflow.com/questions/65991502/adb-over-wi-fi-android-11-on-windows-how-to-keep-a-fixed-port-or-connect-aut)
10. [StackOverflow - adb wifi often go offline](https://stackoverflow.com/questions/38651871/adb-wifi-often-go-offline-how-to-keep-adb-online)
11. [Reddit - ADB over Wi-Fi drops frequently](https://www.reddit.com/r/androiddev/comments/1ooei7o/adb_over_wifi_drops_frequently_any_way_to_keep/)
12. [Android Source - Wi-Fi Low-Latency Mode](https://source.android.com/docs/core/connect/wifi-low-latency)
13. [9to5Google - Google details ADB Wi-Fi 2.0](https://9to5google.com/2026/09/10/google-details-adb-wi-fi-2-0-for-more-reliable-wireless-android-debugging/)

---

*本白皮书基于 2026-10-19 在项目生产机（Windows 10 Pro）上的实测数据与公开文献编写。
数据仅反映测试时刻的射频环境，不同时段/不同路由器/不同信道条件下结果可能有差异。
建议在部署前对目标环境重复 RTT 测试以验证超时参数的适用性。*
