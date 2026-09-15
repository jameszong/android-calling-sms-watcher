# Android Phone Monitor

基于 **Electron + Vue3 + Vite** 的 Android 手机监控桌面应用。通过 ADB 连接 Android 设备，实时监听通话、短信和彩信状态，自动将记录保存到本地 SQLite 数据库，并支持企业微信和 Telegram 推送通知。同时支持从法院电子送达链接自动下载文书 PDF。

---

## 功能特性

### 设备管理
- 自动检测已连接的 ADB 设备（USB / WiFi）
- 无线配对与连接（`adb pair` / `adb connect`）
- 设备自定义显示名称
- 一键获取设备手机号（多种方式自动尝试）
- 多设备同时监控，独立开关控制

### 通话与短信监控
- **通话记录**：监听 `dumpsys telephony.registry` 状态变化，通话结束后自动拉取通话日志并保存
- **短信记录**：轮询 SMS Content Provider，检测新短信并保存内容
- **彩信记录**：检测 MMS 并保存主题、内容和附件信息
- **去重机制**：基于时间 + 号码 + 内容 自动去重，避免重复保存和推送
- **Android 7 兼容**：`content query` 权限受限时，自动回退到 `dumpsys notification` 提取短信

### 推送通知
- **本地桌面通知**：Windows Toast / macOS 通知中心，新通话/短信到达时即时弹出
- **企业微信 Webhook**：Markdown 格式推送，支持颜色高亮
- **企业微信 API**：通过代理服务器发送应用消息，支持指定接收人
- **Telegram Bot**：Markdown 格式消息推送，支持发送 PDF 文件

### 短信转发规则
- 按设备 + 发件人号码匹配规则
- 匹配成功后通过企业微信 API 自动转发短信内容
- 支持接收人列表（多个用户 ID 逗号分隔）

### 法院文书自动下载
- 从短信内容中识别 `zxfw.court.gov.cn` 电子送达链接
- 自动提取案号，调用法院 API 获取文书列表
- 下载 PDF 文件并保存到本地目录
- 支持短信关联查看、手动 URL 测试下载

### iPhone 备份导入
- 解析 iTunes/Finder（MobileSync）加密备份，导入 iPhone 的短信 / iMessage / 通话记录
- 三步向导：定位备份（自动扫描 + 手动选目录）→ 确认范围 → 进度与报告（可取消）
- 数据与 Android 统一存储、统一列表展示（设备列区分来源），法院文书下载 / 案号识别 / 开庭提取等后处理完全复用 Android 管线
- 按 GUID + 设备 UDID 去重，可重复导入同一备份实现增量补导
- 备份密码经系统 DPAPI 加密本地保存（可选“记住密码”）

### 通话录音与投影（需连接电脑）
- **自动录音**：每台受监控手机的每一通**蜂窝**通话自动录下音频，落到本地目录（`设备/日期/HHmmss_号码_方向.wav`）
- **不 Root、不装 APK**：以 `adb shell` 特权跑 `app_process`（bundled scrcpy）旁路采集，对方**听不到任何提示音**（告知义务与合规责任在使用者）
- **主档形态由实测决定**：本部分 HAL 会在同一条 `voice-call` 流里把双方分进左右声道；能分就留立体声（L=我方/R=对方），分不出就降单声道，**每通现场判定、不推定**
- **“录到了谁”双字段如实标注**：管线口径（`coverage`）+ 串音实测（`selfBleedSuspected`，三态）；列表徽标、tooltip、复核弹窗、自检共用一份文案
- **云端转写（可选）**：用户自配 MiMo API Key，未配置或未勾合规确认时**一次请求都不发**；≤180 秒分片、退避重试、串行队列
- **对话式转写**：对可分离双声道的行，**按声道、按发言片段逐句送转**，界面呈聊天气泡（左=我方、右=对方、带时间角标），**点气泡直接定位那句话**
- **人工复核与归案**：试听 → 校订转写 → 保存/丢弃（软删）→ 归入案件；原始件与主档的双份 SHA-256 作为证据固定
- **投影模式**：一键开单实例设备镜像窗口（`--no-audio`），**与录音并存不互扰**；入口在首页与通话录音页

### 系统托盘
- 关闭窗口时最小化到系统托盘，后台持续监控
- 双击托盘图标恢复主窗口
- 右键菜单：显示窗口 / 退出

---

## 技术栈

| 层级 | 技术 |
|------|------|
| 桌面框架 | Electron 42 + Electron Forge |
| 前端框架 | Vue 3 + Pinia |
| UI 组件库 | Element Plus |
| 构建工具 | Vite |
| 数据库 | better-sqlite3-multiple-ciphers (SQLite + SQLCipher) |
| ADB 通信 | `child_process.spawn` / `exec` |
| 通话录音 | bundled scrcpy 子进程（以 `adb shell` 特权采集）+ 纯 JS/WASM 音频处理（无 Python） |
| 测试 | Vitest |

---

## 环境要求

- **Node.js** >= 18
- **npm**
- **ADB (Android Debug Bridge)** — 需已安装并在系统 PATH 中可用
- 一台或多台开启 **USB 调试** 的 Android 设备

---

## 安装与运行

### 1. 克隆并安装依赖

```bash
cd electron-app
npm install
```

### 2. 开发模式运行

同时启动 Vite 开发服务器和 Electron：

```bash
npm run dev:all
```

或分别启动：

```bash
# 终端 1：Vite 开发服务器
npm run dev

# 终端 2：Electron 主进程
npm start
```

### 3. 构建与打包

```bash
# 构建生产版本
npm run build

# 打包为安装程序
npm run make
```

打包输出位于 `out/` 目录。

---

## 项目结构

```
electron-app/
├── src/
│   ├── main.js                 # Electron 主进程入口
│   ├── preload.js              # Context Bridge，暴露 API 给渲染进程
│   ├── renderer.js             # Vue3 渲染进程入口
│   ├── App.vue                 # 主界面（侧边栏 + 7 个页面）
│   ├── adb.js                  # ADB 命令封装（spawn/exec）
│   ├── deviceMonitor.js        # 设备监控轮询与事件引擎
│   ├── database.js             # SQLite 数据层（better-sqlite3）
│   ├── pusher.js               # 推送与通知（WeCom / Telegram / 本地通知）
│   ├── courtPdfDownloader.js   # 法院文书 PDF 下载器
│   ├── index.css               # 全局样式
│   └── types.d.ts              # TypeScript 类型声明
├── docs/                       # 技术文档（案号正则提取算法等）
├── test/                       # 测试文件与资源
├── index.html                  # 渲染进程 HTML 入口
├── package.json
├── forge.config.js             # Electron Forge 打包配置
├── vite.config.mjs             # 渲染进程 Vite 配置
├── vite.main.config.mjs        # 主进程 Vite 配置（externalize better-sqlite3）
└── vite.preload.config.mjs     # 预加载脚本 Vite 配置
```

---

## 核心模块说明

### `src/adb.js`

ADB 命令执行封装：
- `runAdbCommand(args, options)` — 通过 `spawn` 执行 ADB 命令，支持超时和设备序列号
- `getAdbDevices()` — 获取设备列表
- `pairDevice(ip, port, code)` — WiFi 配对
- `connectDevice(target)` / `disconnectDevice(target)` — WiFi 连接/断开
- `getDevicePhoneNumber(serial)` — 多策略获取手机号（telephony.registry / iphonesubinfo / settings）

### `src/deviceMonitor.js`

设备监控核心：
- `DeviceMonitor` — 单设备轮询器（3 秒间隔）
  - `checkCallState()` — `dumpsys telephony.registry` 解析通话状态
  - `checkSmsState()` — `content query --uri content://sms` 检测新短信
  - `checkMmsState()` — `content query --uri content://mms` 检测新彩信
  - `checkSmsViaNotification()` — Android 7 权限受限时的通知回退
- `DeviceMonitorManager` — 管理多设备监控实例，统一事件转发

**设计注意**：`content query` 命令在 Windows 下通过 `exec()` 字符串方式执行，避免 `spawn` 的引号传递问题；不使用 `--limit` 参数以兼容低版本 Android。

### `src/database.js`

SQLite 数据库操作（`better-sqlite3`）：
- 表结构：`calls`、`sms`、`mms`、`mms_attachments`、`settings`、`sms_forward_rules`、`device_names`、`court_documents`
- 每次操作独立打开/关闭数据库连接，配合 WAL 模式避免并发锁问题
- `addSms()` / `addCall()` / `addMms()` 返回 `{ id, isNew }`，供上层判断是否触发推送

### `src/pusher.js`

推送与通知：
- `sendWecomWebhook()` — 企业微信群机器人 Webhook
- `sendWecomApi()` — 企业微信应用消息 API（通过 `lcm.npaicu.cn` 代理）
- `sendTelegramMessage()` / `sendTelegramDocument()` — Telegram Bot 消息/文件推送
- `pushNotification()` — 根据设置自动选择推送渠道
- `forwardSmsViaRules()` — 按规则匹配并转发短信
- `showLocalNotification()` — Electron 本地桌面通知
- `markSmsAsRead()` / `markCallAsRead()` — 标记设备端短信/通话为已读

### `src/courtPdfDownloader.js`

法院文书下载器：
- 从短信中提取 `zxfw.court.gov.cn` 链接和案号
- 调用法院 API 获取文书列表
- 处理 SPA 路由的 hash 参数提取
- 自动下载 PDF 并保存到本地目录
- 案号正则提取算法见 [docs/案号正则提取算法.md](docs/案号正则提取算法.md)

### `src/main.js`

Electron 主进程：
- 初始化数据库、创建主窗口、系统托盘
- IPC 处理器：设备管理、监控控制、数据库查询、推送测试
- 事件监听：`callStateChanged`、`smsArrived`、`mmsArrived`、`courtDocsArrived`、`deviceError`
- 退出前自动停止所有设备监控

---

## 配置说明

应用启动后自动在以下路径创建 SQLite 数据库：

```
%APPDATA%\Android Phone Monitor\android_monitor.db
```

### 设置项

| 设置项 | 说明 |
|--------|------|
| `notification_type` | 推送方式：`WeCom` / `Telegram` |
| `wecom_webhook` | 企业微信 Webhook URL |
| `tg_bot_token` | Telegram Bot Token |
| `tg_chat_id` | Telegram Chat ID |
| `local_notification_enabled` | 是否启用本地桌面通知（`true`/`false`） |
| `court_enabled` | 是否启用法院文书自动下载 |
| `court_download_dir` | 法院文书下载目录 |

### 短信转发规则

每条规则包含：
- `device_serial` — 目标设备序列号
- `sender_number` — 匹配的发件人号码（留空匹配所有）
- `wecom_agentid` / `wecom_secret` / `wecom_name` / `wecom_corpid` — 企业微信 API 凭证
- `wecom_users` — 接收人用户 ID 列表（逗号分隔）

---

## 已知限制与注意事项

- **ADB 环境**：应用依赖系统 PATH 中的 `adb` 命令，请确保 Android SDK Platform Tools 已正确安装
- **只录蜂窝电话**：微信/企业微信/钉钉等 **VoIP 通话不在范围内**（`VOICE_CALL` 源不覆盖）；必须保持连接电脑，无手机侧常驻录音
- **静音期不产包**：通话源在无声音时根本不产出数据包，“音频比通话短”是结构性正常；界面把**墙钟 / 包时长 / 有声时长**分开记账，不拿包时长比话单
- **串音检测只算“疑似”**：只能分开基频差≥约 8 半音的两人（**同性别两人都分不出**）；样本不足时只说“未做判定”，不说“没串音”
- **对话式转写有成本**：ASR 接口不返时间戳，时序只能靠切片得到 ⇒ 开启后**云端请求次数从每通 1 次变成分句次数**；额度由本机滑窗限流控住（默认每分钟 80 次 / 9000 token，可在设置调），预算按通话内容长度给（≈有声秒数/2，保险闸 200 段），长通话会多等 1–2 分钟才出全文
- **未接通与全静音不自动送转写**：省额度也避免云端在静音上编出幻觉文本；需要文本时在列表点「转写」仍会照办
- **投影模式是全应用单实例**：最多一个镜像窗口；换设备会先收旧窗口再开新的；6 小时看门狗自动收尾（防孤儿进程）
- **通话录音机型的结论只在一台设备上标定过**（SM-G9880 / Android 13）：换机请先用设置页「立即自检」+ 一通真电话验证声道约定
- **设备权限**：部分 Android 7 及以下设备可能无法通过 `content query` 读取短信，应用会自动回退到 `dumpsys notification` 方案
- **Windows 专属**：`content query` 命令在 Windows 上使用 `exec()` 执行，其他平台使用 `spawn()`
- **打包**：`better-sqlite3` 是原生模块，打包时通过 `forge.config.js` 的 `prePackage` / `postPackage` hooks 自动复制并重建

---

## 开发者命令

```bash
npm run dev         # Vite 开发服务器
npm run dev:all     # 同时启动 Vite + Electron
npm run build       # 构建生产版本
npm start           # 启动 Electron（需先 build）
npm run package     # 打包应用（不解压原生模块）
npm run make        # 构建安装程序
npm test            # 运行 Vitest 测试
```

---

## License

MIT
