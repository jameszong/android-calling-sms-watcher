# 技术方案预览 · R2「PC 作蓝牙耳机」实现蜂窝电话实时对话代理

> 性质：**细节化技术预览（设计稿）**，不含实现代码；下一步据此出《测试方案/任务书》。
> 范围硬约束：只蜂窝电话 · 只本机 SM-G9880 / Android 13 / One UI 5.1 / CHC · 不 Root · 不装 APK ·
> 不新增需要用户本机安装的运行时（宪法②）· 不新增第三方默认云（宪法①）。
> 上位文档：`docs/技术方案探索-蜂窝电话实时对话代理.md`（可行性判定与四条通路对比）。
> 本文档所有【实测】结论均为 2026-09-15 在本机现场取证（附录 C 可复现）；【需实测】＝尚未验证，进 §10 实验矩阵。
> 机型/序列号：SM-G9880 · `R5CN90784DH` · PC 蓝牙适配器 `Qualcomm Atheros QCA9377`，本地地址 `00:F4:8D:CD:09:34`。

---

## 1. 目标与非目标

**目标（本期）**

1. 蜂窝来电 **自动接听**，无需人在手机边。
2. 接听后由 **智能体与来电人实时对话**：听（下行→流式 ASR）、想（LLM + 本地案件上下文）、说（流式 TTS→上行）。
3. 支持 **打断（barge-in）** 与 **一键转人工**。
4. 全程 **留痕可举证**：对方听到的每一句、智能体的每一次决策，都要能事后复核。
5. 通路不可用时 **安全降级**（宁可退回现有"只录音"，也不要"接起来却哑巴"）。

**非目标（本期不做）**

- 微信/企微/钉钉等 VoIP 通话（与现有录音限制一致）。
- 多手机同时各自跑一路对话（现有录音支持多设备，对话本期钉死 **1 台手机 ↔ 1 台 PC**）。
- 离机运行（不连 PC/不连蓝牙时自主代接）。
- 主叫外呼（只处理被叫）。
- 换机型/换 One UI 版本的兼容性承诺。

---

## 2. 拓扑与数据面/控制面分离

```
                         ┌──────────────────────────────────────────┐
   控制面（USB · ADB）    │  PC / Electron                            │
   ┌────────────────────►│  · deviceMonitor 通话态轮询（已上线）      │
   │  RINGING/OFFHOOK/IDLE│  · 应答注入 · 路由守卫 · 会话状态机        │
   │  号码/话单/证据回填    │  · 云流（ASR/LLM/TTS · 用户自配 key）      │
   │                     │  · SQLite（案件/录音/对话留痕）            │
   │                     └───────┬──────────────────────▲───────────┘
   │                             │ IPC: PCM 帧           │
   │                     ┌───────▼──────────────────────┴───────────┐
   │                     │ 渲染层（Chromium WebAudio · 纯 JS）        │
   │                     │  下行（人类声音）← 从 capture 端点读        │  ← 下/上行各自落在哪个端点
   │                     │  上行（智能体声）→ 往 render 端点写         │  ← 由 E2-a 定论（§4.1 H1/H2）
   │                     └───────▲──────────────────────┬───────────┘
   ┌─────────────────────────────┴──────────┐  音频面    │
   ▼ 手机侧状态/日志（ADB）                    ══════════════════════
  SM-G9880 (One UI 5.1)  ◄──── eSCO / HFP ────►  QCA9377 (PC 作 HF 耳机)
   蜂窝通话（VoLTE/CS）
```

**关键设计选择：控制面走 ADB、音频面走蓝牙。** 首选情形下音频不再经过 ADB/scrcpy，因此现有录音链路
（"静音不出包"、3.4s 冷启动、WAV 修头）全部 **不再是本功能的约束**；
但若 E2-a 定为 **H2**，下行会退回用已验证的 ADB `voice-call-downlink`（上行走虚拟麦对，§4.1）。
同时 `call_recordings` 管线仍可作为"证据原件"并行跑（§8 双录）。

---

## 3. 本机角色证据链（为什么 PC 当耳机这条路在这台机器上是成立的）

| # | 证据（实测） | 结论 |
|---|---|---|
| 1 | 手机侧 `dumpsys bluetooth_manager` → 设备 `00:F4:8D:CD:09:34`（＝**PC 适配器地址**，由 Windows `Bluetooth Device (Personal Area Network)` 的 MAC 对齐）`profile connection policy(A2DP=100 \| HEADSET=100 \| HEADSET_CLIENT=-1 \| …)` | **手机已把这台 PC 当作"耳机（HF 设备）"配对，且 HFP(HEADSET) 连接策略＝允许(100)** |
| 2 | Windows 注册表 `BTHPORT\Parameters\Devices\8020fdd475e9\ServicesFor00f48dcd0934\{0000111F-…}` | 手机对 Windows 暴露 **Handsfree Audio Gateway（AG）** 服务 → 两端角色互补，Windows 端扮演 HF |
| 3 | Windows `Win32_PnPEntity`：`Galaxy S20 Ultra 5G Hands-Free HF` 与 `Galaxy S20 Ultra 5G Hands-Free HF Audio`，`Status=OK`（另有 S23+/P20 Pro 同款节点） | **HF 角色的驱动与音频端点在本机已装好且曾工作过** |
| 4 | 手机 `dumpsys telecom` → `CallAudioRouteStateMachine`，`BluetoothInCallService` 已注册；`mHasUserExplicitlyLeftBluetooth: false` | 有 SCO 连接时 Android 默认把新通话路由到耳机（用户没有"手动离开蓝牙"的历史） |
| 5 | 手机 `dumpsys media.audio_policy` → `Mix; Sink: "Telephony Tx"` 的合法来源含 **`BT SCO Headset Mic`** | 策略层明确允许"SCO 送来的声音 = 蜂窝上行"，即注入方向的**终点存在** |
| 6 | 手机 shell：`ANSWER_PHONE_CALLS / MODIFY_PHONE_STATE / INJECT_EVENTS: granted=true`；`cmd telecom`＝`No shell command implementation` | 应答只能走 keyevent 或 payload 反射（§5.2）；不能指望 `cmd telecom answer-call` |
| 7 | 手机 shell：`cmd bluetooth_policy`＝`No shell command implementation`；`cmd bluetooth_manager` 只有 `enable/disable` | **无法用 ADB 打开/设置耳机"通话"连接策略** → 一次性人工配置（§6），并把"链路不健康"当常态处理（§7 降级矩阵） |
| 8 | 无通话时 `mCurrentCallAudioState: [route: EARPIECE, supportedRouteMask: EARPIECE, SPEAKER, activeBluetoothDevice: [null], supportedBluetoothDevices: []]` | 未连耳机时 **`BLUETOOTH` 根本不在能力掩码里** → 路由守卫必须在应答**之前**判定，不能应答后再等（§7） |
| 9 | 手机策略里 PC 那一条 `optional codec(support=-1\|enabled=-1)`，而另一台真耳机 `14:A3:2F:9E:3E:9A` 是 `support=1\|enabled=1` | 与 Windows 之间 **mSBC(16k 宽带) 未必协商成功**，可能退到 CVSD(8k 窄带) → 影响 ASR 字错率，必须实测（E2-c） |

---

## 4. 音频面：端点方向语义（★测试时最容易搞反的一件事）

Windows 以 **HF（耳机）** 身份连上手机后，会出现一对名为
`Galaxy S20 Ultra 5G Hands-Free HF Audio` 的端点（一个渲染/播放、一个录音/采集）。

### 4.1 两种候选映射（**不靠推理定死，靠一次实验定死**）

| 假设 | render（播放）端点 | capture（录音）端点 |
|---|---|---|
| **H1「透传」**（探索文档里的写法） | PC → SCO → 手机 → **蜂窝上行** → 来电人耳朵 ⇒ render＝**注入上行** | 来电人 → 蜂窝下行 → 手机 → SCO → PC ⇒ capture＝**取下行** |
| **H2「耳机学」**（按 HF 角色的物理语义） | 手机发给耳机的声音（=来电人声）⇒ render＝**取下行** | 耳机麦克风送出去的声音（=上行）⇒ capture＝**注入上行** |

> **为什么不确定**：两种解释各自都能自圆其说，真实取决于 Windows 那套 HFP 驱动的端点定义，
> 而且不同厂商栈（MS 自带 / Qualcomm / Intel）行为可能不同。
> **【需实测 E2-a】——这是 R2 第一个必须做完的实验，比其它任何一条都优先。**
> 做法：render 端一路放 440Hz 扫频 + 一段语音；另一台手机主叫进来，旁观者听**对方耳朵里**是扫频还是静默；
> 同时 capture 端录 30s，用现有 `wavUtil` 的能量/频谱判有没有人声。**两个方向同时拿到预期信号＝全双工成立。**
> 建议再加一路保险：同一时刻用现有 ADB `voice-call-downlink` 旁录（已验证能力），
> 三路对账能一次看清"SCO 里到底有没有声、声在哪一侧"，并能当场交叉校时延（E4 的数据源）。

### 4.2 设计结论：把方向做成运行时探测结果，不写死在代码里

既然映射不确定，就**不要**在代码里假设"render 一定是注入"。定抽象角色：

```
BtVoiceLinkProfile {
  uplinkSinkId    // 数据往这里写，才会变成来电人听到的声音
  downlinkSrcId   // 从这里读，才是来电人的声音
  directionModel: 'H1' | 'H2'      // E2-a 的结论，探测得到
  uplinkRoute:   'bt-render' | 'virtual-mic-pair'   // H2 走后者（§4.1 表）
  downlinkRoute: 'bt-capture' | 'adb-voice-call'    // H2 下首选后者（现成能力）
  probedAt, mixFormat, negotiatedCodec  // 见 E2-b / E2-c
}
```

- 首次由"链路自检"探测得到（§6 向导里的一步），成功后持久化；端点重建时按指纹复用，
  **只有当端点集合变了才重新探测**。
- 好处：换 Windows 版本/换蓝牙栈时，功能自动适配或明确报"方向变了"，不会静默变哑。

**先记一条硬约束**：应用侧**只能从 capture（录音）端点读数据、只能往 render（播放）端点写数据**。
所以 E2-a 要回答的不是"能不能"，而是——**蜂窝的上行/下行各自落在哪个端点上**。

**两种映射都有可行接法（★结论：E2-a 改变的是接线方式，不是可行性）**

| 探测结论 | 注入上行（智能体说话） | 取下行（听来电人） |
|---|---|---|
| **H1 透传** | 直接写 BT HF 的 **render** 端点：`MediaStreamAudioDestinationNode(48k)` + `AudioWorklet` 填 PCM → `<audio srcObject>.setSinkId(BT render)` | 直接读 BT HF 的 **capture** 端点：`getUserMedia` → `AudioWorklet` → 16k PCM → IPC 上云 |
| **H2 耳机学** | SCO 上行取的是 **PC 默认通信录音设备** → 把 TTS 写进本机已有的 **`Steam Streaming Speakers`**（render），并把 **`Steam Streaming Microphone`** 设为默认通信录音设备 | **首选继续用已验证的 ADB `voice-call-downlink`**（与路由无关，现成能力）；次选：对该 render 端点做 loopback 采集（`chromeMediaSourceId` + `audioDeviceId`，需额外授权） |

> H2 分支的代价：依赖机器上现成的 Steam 虚拟音频对（用户卸了 Steam 就没了），或改装虚拟音频线驱动
> （与宪法②有张力）——已列入 §12 待决策第 7 项。

**API 细节（两个方向不对称，实现时别混）**

| 角色 | 写法 | 注意 |
|---|---|---|
| 写数据（render） | `<audio>` 元素 `srcObject = MediaStreamAudioDestinationNode.stream` + `setSinkId(deviceId)` | **不依赖 `AudioContext.setSinkId`（Chrome 110+ 才有）**；`setSinkId` 在 `HTMLMediaElement` 上 Chromium 长期支持，风险最小。`MediaStream` 不能直接喂进 `AudioContext`，所以必须绕一个 `<audio>` 元素 |
| 读数据（capture） | `getUserMedia` → `MediaStreamSource` → `AudioWorklet` 出 48k f32 → 自行降采样 16k | 用 **`AudioWorklet`，不用 `ScriptProcessorNode`**（已废弃且丢帧）；必须拉模型，否则缓冲堆积 |

采集侧必须显式关掉浏览器自带的音频处理，否则 Chromium 的 AEC/NS/AGC 会破坏我们自己的轮换判定：

```
getUserMedia({ audio: {
  deviceId: { exact: <downlink 的 capture 端点 guid（按 E2-a 结论确定）> },
  channelCount: 1,
  echoCancellation: false, noiseSuppression: false, autoGainControl: false
}})
```

格式与采样率：WebAudio 上下文默认 48kHz，云侧 ASR 一般要 16k/mono/16bit PCM。
**约定：音频一律在渲染层做 48k↔16k 重采样（`AudioWorklet` 整数比抽取 + 线性插值），主进程只搬运 16k PCM 帧。**
不要用 `AudioContext({sampleRate:16000})` 赌 BT 端点接受非标格式【需实测 E2-b 记录端点的共享模式 mix format】。

设备身份不稳定（**这是 R2 最大的工程陷阱**）：BT HF 端点在链路连接时才出现、断开时销毁，`deviceId` 会重建。
→ 设计要点：① 以 **`devicechange` 事件 + 名称/前缀匹配**（`Hands-Free HF` + 设备型号串）定位；
② 持久化的是"绑定指纹"（端点名 + 蓝牙地址 + 上次成功时间），不是裸 deviceId；
③ 会话期间端点消失＝`link-drop`（§7），不许静默继续。

---

## 5. 控制面

### 5.1 通话状态（已上线，直接复用）
`deviceMonitor` + `callAudioService` 的 250ms 轮询（`dumpsys telephony.registry`：`mCallState`/`mForegroundCallState`）。
对话功能**新增一次轮询字段**：`dumpsys telecom | grep mCurrentCallAudioState` → 解析
`route:` / `supportedRouteMask:` / `activeBluetoothDevice:`（守卫输入，§7）。

### 5.2 自动接听（三候选，实验 E1 选一条）

| 候选 | 命令/做法 | 备注 |
|---|---|---|
| A | `input keyevent 79`（`KEYCODE_HEADSETHOOK`） | 语义是"耳机键"，与 R2"PC 就是耳机"的世界模型一致；灭屏可用性最好【需实测 E1】 |
| B | `input keyevent 5`（`KEYCODE_CALL`）/ `6`（`KEYCODE_ENDCALL` 挂断） | 经典做法；注意网传 207/210 是**错的**（207＝CONTACTS、210＝CALCULATOR） |
| C | payload 反射 `TelecomManager.acceptRingingCall()/answerCall()` | 特权足够（shell `ANSWER_PHONE_CALLS: granted=true`），但要为"只为了接听"养一枚 `app_process`，性价比低；若 A/B 灭屏不可用再上 |

**时序（重要）**：先 **武装音频面 → 确认端点活跃 → 再应答**。不要"先接起来再找设备"——
前 1–2 秒的静默会被来电人判定为线路故障而挂断。手机多响 1–2 秒对人类完全无感。

### 5.3 挂断与超时
`keyevent 6`（或 A 的 hook 语义）+ 会话状态机 `draining`；
硬性兜底：单通最长 `agent.maxSeconds`（默认 300s）、静默 `agent.silenceHandoffSec`（默认 20s → 转人工或结束）、
LLM/TTS 连续失败 2 次 → 说固定收束语后转人工，绝不"突然消失"。

---

## 6. 一次性环境配置（人工，代理不可代劳——实测第 7 条决定它必须人工）

> 建议做成设置页的 **检查清单（自检 + 逐项指路 + 一键探测）**，而不是"用户手册"。每项都要有"绿/黄/红"判据。
> 表中"自检"列能自动的一律自动；自动不了的（第 1/2/3 项）要把当前实测值显示出来，否则用户无从对齐。

| # | 位置 | 动作 | 自检怎么判 |
|---|---|---|---|
| 1 | Windows 设置 → 蓝牙和设备 → Galaxy S20 Ultra 5G | 启用"通话/免提电话"服务并**保持连接**（PC 作耳机） | 枚举到 `Hands-Free HF Audio` 的 render+capture 端点 |
| 2 | 手机 设置 → 连接 → 蓝牙 → 该 PC 设备（齿轮） | "通话音频"允许（策略已 `HEADSET=100`，通常已 OK） | ADB：`BluetoothHeadset` 对 `00F48D_4` 的连接状态 |
| 3 | Windows 控制面板 → 声音 → **通信** 选项卡 → "**不做任何操作**" | 否则 SCO 活动时系统会把其它音量自动压低 80%，律师会以为电脑坏了 | 无法自动判 → 记录当前值即可（读注册表 `…\Communication\`） |
| 4 | Windows 设置 → 隐私 → 麦克风 → 允许桌面应用访问 | Chromium `getUserMedia` 前提 | `enumerateDevices()` 能否拿到 label |
| 5 | 应用内 `media` 权限 | Electron 主进程 `setPermissionRequestHandler` 白名单本窗口 | 启动自检 |
| 6 | 电源：蓝牙适配器属性 → 取消"允许计算机关闭此设备以节约电源"；PC 不睡眠 | 长稳前提 | 记录适配器电源管理状态 |
| 7 | 手机：确认是否开启"呼叫转移/运营商语音信箱"；One UI"自动接听"建议**关闭**（避免与我们的应答重复） | 否则会出现"电话被系统接走，我们晚了一步" | ADB 读 `telecom`/`telephony.registry` 判定首次应答者 |

> 说明：第 1/2 项不可用 ADB 完成（§3 第 7 条：`cmd bluetooth_policy` 无 shell 实现）。
> **这是 R2 的真实门槛**——一旦用户换 PC/重装系统/Windows 更新，配置会掉。因此 §7 降级矩阵必须做扎实。

---

## 7. 会话状态机、路由守卫与降级矩阵

### 7.1 状态机（主进程 `voiceAgent/agentSession.ts`，每通一个实例）

```
off
 └─(enabled && key 齐 && bt 端点在)→ armed
      ringing ──守卫判定 route 可用?──┬─ 否 → skip-only-record（退回现有录音链路，不代接）
                                      └─ 是 → answering（先武装→再 keyevent）
                                             → bridging（等 capture 首帧能量>阈值，≤1.5s）
                                             → in-conversation（听/想/说 循环，见 §7.3）
                                                  ├─ barge-in（人在说 → 停发 TTS）
                                                  ├─ handoff（转人工：桥到 PC 默认麦克风+扬声器）
                                                  └─ park（留言：只说收束语后挂断）
                                             → draining（收尾：停流、封存 PCM、落库）
 idle / failed(原因码)
```

### 7.2 路由守卫（★本功能的成败关键，别问"能不能行"，要问"现在行不行"）

每 250ms 产出一个 `routeState`：

| 输入（ADB 解析） | `routeState` | 动作 |
|---|---|---|
| `supportedBluetoothDevices` 为空 / 端点缺失 | `no-bt` | **不自动应答**；只按现有链路录音；UI 亮黄灯并指路 §6 第 1 项 |
| 有 BT 能力、`route` 是 `EARPIECE/SPEAKER` | `not-routed` | 应答后 1.5s 内重试判定；最多尝试 2 次"把通话切到蓝牙"（`keyevent 79` / scrcpy 点 InCallUI 的"蓝牙"按钮）；仍失败 → `park`（只播一句"请稍后再拨"）或**立即挂断**（可配置，默认挂断：绝不"接了却听不见"） |
| `route: BLUETOOTH` 且 `activeBluetoothDevice: <PC>` | `routed` | 允许说话/听；同时开始记 turn |

### 7.3 一轮对话（全双工，含打断）

```
持续：capture → 16k PCM 帧（20ms）→ ① 本地 VAD ② 推给云 ASR（partial 回流）
尾点（三层信号，见探索文档 §5）：声学静音时长 + ASR partial 是否成句 + 分级置信
  → 中置信：投机起 LLM（不出声）；高置信：提交
LLM 流式 token → 按标点/长度切句 → TTS 流式（PCM 16k）→ IPC → 渲染层小缓冲（120ms）→ render 端点
打断：我们在说时，若 capture 侧 VAD 连续 ≥`bargeInMs`（默认 250ms）有浊音
  → 立刻：停止后续 send + 丢弃云侧未发完的音频 + 把"已实际发出的秒数"记进 turn（不是"计划秒数"）
  → 注意：已进 SCO/modem 缓冲的 ~100–200ms **无法回收**，这是物理特性，文案与计时都要按它算
```

`turnTaking.ts` 必须是**零依赖纯函数**（帧 → 事件），仿 `wavUtil.ts` 的姿势，表驱动单测覆盖；
渲染层与主进程都不得各写一套静音阈值判定（宪法级"一件事只允许一个出处"）。

### 7.4 降级矩阵

| 触发 | 表现 | 恢复 |
|---|---|---|
| 应答前发现 `no-bt` | 完全不代接，退回现有自动录音（能力不倒退） | 用户按 §6 修 |
| 会话中 SCO 掉线 | 立即停发 TTS → 播不出就发一句可闻的收束（若还能发）→ 记 `link-drop` → 挂断或转人工（可配置） | 重连后新通话生效 |
| capture 连续 5s 无能量而话单显示通话中 | 判 `one-way-dead`（听不见）：停止应答，改为"留言模式"提示 | 同上 |
| 云 ASR/LLM/TTS 任一超时/报错 2 次 | 收束语 → 转人工/挂断；错误码入库 | 下一通重置 |
| 用户在 PC 上点了"转人工" | **同一对 BT 端点立刻变成"律师的耳机"**：uplink 停发 AI、改为送律师麦克风；downlink 从"送 ASR"改为"同时送律师的扬声器"（AI 静音但保留旁听与转写） | 一键回到人工，零额外硬件 ← R2 独有利好。注：律师听筒取哪个物理设备是 PC 默认输出，需单独"人工监听路由"设置项，**不可静默改用户系统默认设备** |
| 会话期间用户自己拿手机接听/免提 | 侦测 `route` 改变 → 立刻退出代接（绝不与真人抢麦） | 记 `user-took-over` |

---

## 8. 数据、取证链与"对方到底听到了什么"

### 8.1 新表（全部走 `initDb()` 幂等迁移；新列只准走 `*_ADD_COLUMNS` 模式）

```
call_agent_sessions
  id, call_id→calls, device_serial, session_start_ms, session_end_ms,
  answer_method(keyevent-hseo/keyevent-call/payload), route_state_at_answer,
  bt_adapter_addr, bt_sink_device_id, bt_source_device_id,
  asr_provider, llm_provider, tts_provider,          ← 只记 provider/model 名，不记 key
  turn_count, agent_speak_sec, human_speak_sec,
  outcome(handoff/park/normal/failed/user-took-over),
  error_code, integrity_json(打点账：见 8.2), keep_decision, case_id, created_at

call_agent_turns
  id, session_id, seq, speaker(human/agent),
  start_ms, end_ms,                                   ← 以"实际发出/实际收到"为准
  text, asr_partial_final, source(asr/e2e-realtime),
  agent_pcm_path, agent_pcm_sha256, agent_pcm_sec,    ← ★必填：见 8.3
  interrupted(bool), interrupted_at_ms, ttfb_ms, ttfa_ms
```

### 8.2 `integrity_json`（对话版的"三个时长各归各"，沿用现有记账哲学）

`armedMs / answerSentMs / firstCaptureByteMs / firstRoutedConfirmedMs / ringToSpeakMs /
ttfaP50 / ttfaP95 / dropouts[] / scoDroppedMidCall / uplinkActualSec(实测发声) /
plannedSpeakSec(计划) / linkLatencyEstMs` —— **计划秒数与实发秒数必须分开记**（对齐现有
`wallSec/packetSec/voicedSec` 三分账的教训）。

### 8.3 为什么必须单独存"智能体实际发出的 PCM"

律师场景里，"AI 说过什么"是未来可能被追问的事实。**手机侧的下行录音无法自证上行内容**
（下行证据里没有智能体的声音）。因此每一句 agent 发言落一份 16k PCM + SHA-256，
和文本、发出时刻、被打断时刻一起入库。体积可控（16k/mono/16bit = 32KB/s ≈ 115MB/h）。

### 8.4 与现有 `call_recordings` 的关系（双录，不改口径出口）

| 轨 | 来源 | 作用 |
|---|---|---|
| A 证据原件 | 现有 `voice-call-downlink`（scrcpy/app_process） | 人声侧的数字原件，口径/串音账本沿用 `describeCoverage()` |
| B 对话留痕 | R2 的 capture/render 两路（PC 侧） | 全双工对账：谁在什么时候说了什么、AI 实际播出了多久 |

`coverage` 需**新增值**（如 `bt-scope-duplex`），但**只能加在 `wavUtil.describeCoverage` /
`coverageDisplay` 这一处出口**（铁律 5）；组件/store 一律不自己写"录到了谁"的文案。
两路并存时 A 与 B 的时长差要作为异常提示（沿用"只有墙钟缺口才是真丢"的判据）。

---

## 9. 云侧契约（不指定厂商；三件套各自独立 key）

| 组件 | 最低要求（不满足即不能进本方案） |
|---|---|
| 流式 ASR | WebSocket 持续上行 16k/mono/16bit，帧 20–40ms；**下发 partial**；服务端或客户端 VAD 尾点事件；中文 + 电话窄带鲁棒 |
| LLM | 流式首 token ≤700ms(P95)；可中途 abort；工具调用（查案件/查开庭时间/记留言） |
| 流式 TTS | 首包 P50 ≤300ms；**输出可流式 PCM 16k/mono**；abort 后 ≤100ms 停止吐数据；中文自然度可接受 |
| （可选加速档）端到端实时语音模型 | 豆包"端到端实时语音大模型 Realtime API"这类 WS 全双工语音对话接口（中/英、边发边收），可把 ASR+LLM+TTS 折成一次往返，省掉串行预算。列为对照组，与级联方案在 E5 里同时长对比后择一 |

现状差距：`mimoAsr.ts` 是 `POST /chat/completions` + base64 WAV 的一次性批接口（≤180s、无时间戳）——
**结构上不满足流式**，只能保留为"挂断后的整通转写/复核"路径，对话另接流式通道。

合规门禁（照抄现有三重门，但**要更强**）：
- `agent.enabled` + `agent.consentAt`（独立的、比 `asrConsentAt` 更重的确认文案：实时把通话内容外发，且 AI 会代表你发言）
  + 三个 provider 各自的 key，缺任一即整功能不可开启、一次请求都不发。
- 日志/错误里不得出现 key 明文、音频内容、转写正文（铁律 7）。
- 开场是否必须声明"我是 AI 助理"：**建议默认强制、不可关**（非法律意见；产品决策项，见 §12）。

---

## 10. 测试方案骨架（下一步照此出任务书；每条=目的/步骤/判据/留档证据）

> 顺序即优先级：**E1 → E2-a 是门槛，不过就别往下投**。

| # | 目的 | 一句话步骤 | 通过判据 | 不过则 |
|---|---|---|---|---|
| **E1** | 应答方式选型 | 灭屏/锁屏/亮屏三态各试 `keyevent 79`、`keyevent 5`，各 ≥5 次 | ≥4/5 成功且 <1.5s | 上 payload 反射；或配 One UI 自动接听（但要防重复应答） |
| **E2-a** | ★方向与全双工（**决定接线方式，不是可行性**） | render 放 440Hz+语音，另一台手机主叫进来听对方耳朵里是什么；capture 录 30s 看能量 | 两个方向各自拿到预期信号＝全双工成立；并**定论 H1 还是 H2**（写入 §4.2 的 `directionModel`） | 上行完全不通 → 退 R3（虚拟麦注入）/ R1（声学耦合） |
| E2-b | 端点格式 | 读该端点共享模式 mix format（采样率/声道/位深）；记录 `AudioWorklet` 实际 48k→16k 路径 | 已知格式且重采样无倍频/漏样；16k 输出与 48k 输入时长一致 | 主进程原生音频 I/O 与宪法②冲突 → 只能转 R1/R3 或重新评审 |
| **E2-c** | 编解码带宽 | 通话中用 `wavUtil` 现成的频谱测量，看 3.4kHz 以上衰减 | 判定 CVSD(8k) 或 mSBC(16k)；并把结论钉进文档 | 若 8k 且字错率>15%，考虑协商 mSBC 或换 R3 |
| E3 | 路由成功率 | 20 通，逐通记 `routeState@answer` | `routed` ≥19/20，且 `not-routed` 都被守卫拦住 | 补"应答后再切蓝牙"的二次动作策略 |
| E4 | 时延打点 | 真人对话 ≥20 轮，记 `T1..T6` | TTFA P50 ≤1.2s / P95 ≤2.0s | 换 §9 端到端实时档；或缩短尾点窗口（代价：抢话） |
| E5 | 打断 | 智能体长句中人工插话 ×10 | 停发延迟 ≤300ms；`agent_pcm_sec` 与实发一致 | 调 `bargeInMs`；重审 VAD 口径唯一性 |
| E6 | 转人工 | 会话中点一次"转人工" | 律师立刻能听能讲，AI 静音 | 重设音频图（render/capture 复用策略） |
| E7 | 长稳/异常 | 30 通含 IVR、彩铃、呼叫等待、会话中拔蓝牙、PC 睡眠唤醒、二次来电 | 无残留进程、无半截行、异常都有明确 outcome | 逐条补状态机分支 |
| E8 | 并发与互斥 | 对话会话 + 现有自动录音 + 投影模式 同开 | 三者互不静音、`conflictSuspect` 不误报 | 明确"对话时暂停 scrcpy 音频"策略 |
| E9 | 门禁与合规 | 缺任一 key/未确认时逐项尝试 | 一次外发请求都没有 | 视为 P0 缺陷 |
| E10 | 取证自证 | 任取一通，重放 `call_agent_turns.agent_pcm_*` 并核对 SHA-256 | 文本↔音频↔时刻三者对齐 | 补落盘时机 |

**建议先做的"最小可看原型"**（只为拿直觉，不入库不封装）：
把 E1 与 E2-a 手动做完（ADB 敲命令 + 一个网页 `getUserMedia`/`setSinkId` 演示页），
亲耳听一遍"手机那端的人听到 PC 放的声音"。这一步 30 分钟内能得出结论，比任何推演都值。

---

## 11. 风险清单（R2 专属）

| 风险 | 等级 | 说明 / 缓解 |
|---|---|---|
| Windows HFP HF 角色被更新砍掉/行为变化 | **高** | 微软对经典 HFP 的支持面历来随版本摇摆。缓解：`agent.capabilities` 启动自检 + 文档写死"依赖 Windows 蓝牙免提角色"；失败即 §7 降级，**不宣称兼容承诺** |
| 一次性配置不可 ADB 化（§6 第 1/2 项） | **高** | 用户换机/重装即失效。缓解：设置页向导 + 红黄绿自检 + 一键指路 |
| SCO 协商成 8k 窄带 | 中 | 直接影响 ASR 字错率与听感（E2-c 定论）；必要时换 R3 |
| 端点 deviceId 每次重建 | 中 | §4 指纹化匹配；不要持久化裸 id |
| 通话被自动路由到手机听筒（用户在手机上碰过"蓝牙→听筒"） | 中 | `mHasUserExplicitlyLeftBluetooth` 为真时要显式提示"请先切回蓝牙"，别硬抢 |
| Windows "通信活动"自动压低其它音量 | 低但烦人 | §6 第 3 项；检测注册表当前值并提示 |
| 律师戴着别的蓝牙耳机出门 → PC 抢连/多设备打架 | 中 | `MaxConnectedAudioDevices: 2`，手机可同时连两个耳机；守卫要按 `activeBluetoothDevice==本机PC` 判定，不能只看"有 BT" |
| 音频面与证据面分家 → 时间轴对不齐 | 中 | 双录都记墙钟与单调时钟起点；对齐只允许用一个函数（放 `wavUtil`，别处不重写） |
| 实时外发通话内容（隐私/保密义务） | **高（非技术）** | §9 强确认 + 全程留痕 + 转人工出口 + 建议强制 AI 身份声明 |
| AI 代接并"代表律师陈述"造成职业风险 | **高（非技术）** | 产品能力上就限制：可答事实性/流程性问题（是否收到材料、开庭时间），涉实体承诺一律转人工——需要一份"可答/必转"话术表（独立任务） |
| 单机型标定（与全仓一致） | 中 | 全部结论只在 `SM-G9880/One UI 5.1/CHC` + 这台 PC 上成立 |

---

## 12. 待用户决策

1. **是否接受"PC 常年以耳机身份连着手机"**这个产品形态（会改变用户手机使用习惯：戴真耳机时可能抢路）。
2. 是否 **双录**（证据原件 + 对话留痕），体积与复杂度都要认。
3. 云侧三件套：级联（流式 ASR+LLM+流式 TTS）还是 **端到端实时语音模型**（或先 E5 实测再定）。
4. 自动应答是否 **按号码白名单**（只代接"已在案件里登记过的联系人"），还是全接。
5. AI 身份声明是否强制、话术谁写；"可答 / 必转人工"边界表由谁提供。
6. `not-routed`（接起来却不在 PC 上）默认 **立即挂断** 还是 **播一句"稍后再拨"**。
7. 若 E2-a 结论是 **H2**：是否接受依赖 **Steam 虚拟音频对**（本机现成、零安装，但属第三方组件），
   还是改装虚拟音频线驱动（与宪法②有张力），还是退回 R1/R3 做上行。

---

## 附录 A：与上位探索文档的差异（本文新增/纠正了什么）

- 新增 §3 第 1/2/3 条证据：**手机已把这台 PC 当耳机（`HEADSET=100`）**，R2 的角色关系在本机是"现成"的，不只是"可能有驱动"。
- 新增 §3 第 7/8 条：**`cmd bluetooth_policy` 无 shell 实现**、未连耳机时 `BLUETOOTH` 不在能力掩码里 → 推出 §6 人工配置清单与 §7 前置路由守卫。
- 新增 §3 第 9 条：与 PC 之间 `optional codec=-1` → 新列 E2-c 窄带/宽带实验。
- 纠正一处易错点：网传 `keyevent 207/210` 用于接听/挂断是**错的**（207＝CONTACTS、210＝CALCULATOR）；正确是 `5/6`，另有 `79` 耳机键。

## 附录 B：术语

| 术语 | 含义 |
|---|---|
| AG / HF | HFP 里的"音频网关（手机侧）"/"免提单元（耳机侧）"。本方案 手机=AG，PC=HF |
| SCO/eSCO | 蓝牙通话音频链路；eSCO 带重传，电话级（8k CVSD / 16k mSBC） |
| render / capture | Windows 端点的写/读方向。**注意它≠上行/下行**：哪个对应蜂窝上行、哪个对应下行，由 E2-a 定论（§4.1 的 H1/H2），不得先验假定 |
| H1 / H2 | E2-a 的两种候选端点语义：H1＝透传（render→上行）；H2＝耳机学（render←下行） |
| TTFA | Time To First Audio：对方说完 → 听到智能体第一个音节的间隔（§10 E4 的核心指标） |
| barge-in | 智能体说话时人类插话，智能体立即停发 |

## 附录 C：本文实测命令（只读）

```bash
D=R5CN90784DH
adb -s $D shell "dumpsys bluetooth_manager" | grep -iE "00:F4:8D:CD:09:34|connection policy|HEADSET|MaxConnectedAudioDevices|Bonded"
adb -s $D shell "dumpsys telecom"          | grep -iE "CallAudioRouteStateMachine|mCurrentCallAudioState|supportedBluetoothDevices|mHasUserExplicitlyLeftBluetooth|BluetoothInCallService"
adb -s $D shell "cmd -l"                   | grep -iE "bluetooth|telecom|audio|phone"
adb -s $D shell "cmd bluetooth_policy help"   # → No shell command implementation.
adb -s $D shell "cmd bluetooth_manager"       # → 只有 enable/disable
adb -s $D shell "dumpsys media.audio_policy"  | grep -iE 'Mix; Sink: "Telephony Tx"' -A2
adb -s $D shell "cmd telecom"                 # → No shell command implementation.
adb -s $D shell "settings get secure bluetooth_address"   # 80:20:FD:D4:75:E9（手机自己）

# PC 侧
powershell "Get-CimInstance Win32_NetworkAdapter | ? Name -match 'Bluetooth' | select Name,MACAddress"   # 00:F4:8D:CD:09:34
powershell "Get-CimInstance Win32_PnPEntity | ? Name -match 'Hands|HF Audio' | select Name,Status"
powershell "Get-ChildItem 'HKLM:\SYSTEM\CurrentControlSet\Services\BTHPORT\Parameters\Devices\8020fdd475e9\ServicesFor00f48dcd0934'"  # 含 {0000111F}
```

**外部依据**
- Chromium `AudioContext.setSinkId()`（选择输出设备；Chrome 110+）— https://developer.chrome.com/blog/audiocontext-setsinkid 、https://developer.mozilla.org/en-US/docs/Web/API/AudioContext/setSinkId
- `getUserMedia` 设备定向与采样率约束行为（`deviceId.exact`、采样率需自行重采样）— https://stackoverflow.com/questions/62392352/setsinkid-function-throws-error-in-electron-app
- Windows 蓝牙 HFP/A2DP 角色与端点说明 — https://learn.microsoft.com/en-us/windows-hardware/design/device-experiences/bluetooth-audio-support （E2 前请复核该页当前版）
- 本仓既有：`docs/技术方案探索-蜂窝电话实时对话代理.md`（通路对比）、`docs/通话录音方案调研.md`（排除清单与宪法约束）、`docs/交接文档-通话录音.md`（模块地图与铁律）
