# Handoff — Android Phone Monitor (Electron)

> **最后更新**: 2026-09-14
> **当前分支**: `main`
> **状态**: 打包验证通过；**通话录音/投影模式/对话式转写已实现并多轮真机联调**（见下方 §0 的文档地图）
>
> ⚠ 本文写于 2026-06-23，只覆盖监控/推送/文书/打包。**通话录音那一大块（含坑清单、
> 功能限制、评审遗留）已单独交接** → `docs/交接文档-通话录音.md`。本文里与它相关的
> 待办与“未实现”条目已在原地标完，不要再照着做一遍。

---

## 0. 文档地图（先读哪份）

| 文档 | 用途 | 什么时候读 |
|---|---|---|
| `README.md` | 面向使用者的功能与**已知限制** | 对外说明、写交付文字时 |
| `CLAUDE.md` | 架构宪法与强制规范（不可违反项） | 动手前必读 |
| `handoff.md`（本文） | 项目级交接：监控/推送/文书/打包/已知问题 | 接手全局时 |
| `docs/交接文档-通话录音.md` | **通话录音专项交接**：模块地图、坑清单、功能限制、评审遗留、复测清单 | 动 callAudio/* 前必读 |
| `docs/开发任务书-通话录音.md` | 原始契约（含 §7 Git 纪律与末尾的契约变更） | 查“当初为什么这样定” |
| `docs/通话录音方案调研.md` | 可行性判定与**已排除方案**清单 | 别重复论证已被排除的路 |
| `docs/通话录音实测记录-2026-09-11.md` | 真机原始证据与实现级坑 | 需要证据数字时 |
| `docs/通话录音真机缺陷诊断-2026-09-11.md` | 逐轮修复记录 + 决策 C/投影/对话式转写的实施记录 | 回溯改动原因时 |

---

## 1. 本次完成的功能

### 1.1 核心监控引擎

- **多设备并发监控** — `DeviceMonitorManager` 管理多台 Android 设备的独立监控实例，每设备 3s 轮询间隔
- **通话状态检测** — 通过 `dumpsys telephony.registry` 解析 mCallState，支持 0(空闲)~8(断开中) 全部状态
- **短信检测** — 通过 `content query --uri content://sms` 轮询最新 `_id`；Android 7 回退 `dumpsys notification` 检测
- **彩信检测** — 通过 `content query --uri content://mms` 检测，自动拉取 header/addr/parts，下载附件并入库
- **法院文书自动下载** — 检测短信中的 `zxfw.court.gov.cn` 链接，自动解析案号、下载 PDF、记录入库

> **🔍 当前局限**: 监控引擎只解析 `content query` 返回的 `Row: 0`，其余历史行被丢弃。这意味着用户只能看到**连接后新产生的**通话/短信记录，无法查看手机上已有的历史数据。详见下方"批量历史导入可行性分析"。

### 1.2 数据持久化

- **SQLite (better-sqlite3)** — 核心表：`calls`, `sms`, `mms`, `mms_attachments`, `sms_forward_rules`, `court_documents`，加辅助表 `settings`, `device_names`；后续新增 `ios_devices`、`cases`、`archive_rules`、`court_hearings`、`sms_pins`、`call_recordings`（均走 `initDb()` 幂等迁移）
- **去重机制** — `addSms()` 按 `time+number+content+device_id` 去重；`addCall()` 按 `time+number+device_id` 去重；`addMms()` 按 `time+number+subject+device_id` 去重。均返回 `{ id, isNew }` 控制推送

### 1.3 五种推送通道

| 通道 | 用途 | 触发条件 |
|------|------|---------|
| **WeCom Webhook** | 实时通知（通话/短信/彩信/法院文书） | 配置 webhook URL 后同时发送 |
| **Telegram Bot** | 实时通知 + PDF 文件转发 | 配置 botToken + chatId 后同时发送 |
| **WeCom API** (via lcm.npaicu.cn) | 短信/彩信按规则转发给特定用户 | 匹配转发规则时触发 |
| **Windows 本地通知** | 桌面 toast（通话/短信） | `local_notification_enabled` 为 true |
| **系统托盘通知** | 窗口最小化时提示仍在运行 | 关闭窗口时触发 |

### 1.4 转发规则系统

- **规则 CRUD** — 支持添加、编辑（弹窗修改）、删除，规则字段：`device_serial`, `sender_number`, `wecom_agentid/secret/name/corpid`, `wecom_users`
- **号码归一化匹配** — `normalizeNumber()` 去除 `+86`/`86`、空格、短横线，解决 ADB 返回号码与规则存储号码不一致的问题

### 1.5 打包与部署

- **Electron Forge + Squirrel** — 生成 Setup.exe (159MB) 和绿色版 zip
- **关键修复** — 生产环境 `loadFile` 路径从 `../renderer/` 修正为 `../../renderer/`（`__dirname` 在 build 后为 `.vite/build/`）
- **postPackage hook** — 三步骤流水线：npm install → electron-rebuild (重新编译 better-sqlite3) → 复制 Vue 渲染文件
- **安装验证** — 桌面快捷方式、开始菜单、安装后自启动均正常
- **asar 禁用** — 简化原生模块加载，避免 `OnlyLoadAppFromAsar` 限制

### 1.6 UI 界面

- **侧边栏导航** — 8 个页面：设备管理、通话记录、短信记录、彩信记录、法院文书、**法律文书（手动上传）**、转发规则、设置
- **实时事件日志** — 设备管理页展示最近的监控事件（通话状态变化、新短信/彩信/文书）
- **设置页** — 推送配置（WeCom、Telegram）、本地通知开关、法院文书下载目录、Scrcpy 路径

### 1.7 法律文书手动上传模块（新增）

- **独立模块** — 独立菜单项“📑 法律文书”，与 SMS 驱动的“⚖️ 法院文书”完全分离
- **数据隔离** — `court_documents.source_type='manual_upload'`，与 SMS / test / batch 来源区分
- **上传方式** — 多选文件选择器 + 拖拽上传（`dragover` / `drop` 事件）
- **待上传列表** — 文件在上传前在 staging 区展示，用户可手动调整案号 / 文件名
- **案号自动识别** — 复用 `courtPdfDownloader.extractCaseNumber` 从文件名/父文件夹中提取；未识别者可手动输入或从下拉中选已有案号
- **本地存储** — 与自动下载器一致：`<court_download_dir>/<caseNumber>/<filename>.pdf`（重名自动添加序号后缀）
- **传票提取** — 文件名含“传票”高亮显示，使用 `isSubpoenaFile` 函数识别
- **CRUD** — 编辑文件名/案号、删除（默认同时删除磁盘文件）、搜索、按案号分组、识别案号重新识别
- **桌面通知** — 上传成功后弹出 Toast，含传票数提示

---

## 2. 核心文件

```
electron-app/
├── src/
│   ├── main.js              # ⭐ Electron 主进程：窗口管理、系统托盘、IPC Handler、事件转发
│   ├── preload.js           # contextBridge：暴露 electronAPI 给渲染进程（40+ 方法）
│   ├── renderer.js          # Vue3 应用入口（createApp + Pinia + Element Plus）
│   ├── App.vue              # 完整 UI 组件：侧边栏 + 8 页面 + 所有对话框
│   ├── adb.js               # ADB 命令封装：spawn 常规命令，content query 通过 exec
│   ├── deviceMonitor.js     # ⭐ 核心监控引擎：轮询、状态解析、fetch&save、推送触发
│   ├── database.js          # better-sqlite3 数据层：10 表初始化、CRUD、去重
│   ├── pusher.js            # 推送模块：双通道同时发送 + 转发规则 + 本地通知
│   ├── courtPdfDownloader.js# 法院文书下载：court.gov.cn API 调用 + PDF 下载
│   ├── legalDocUpload.js    # ⭐ 法律文书手动上传：拖拽、案号识别、文件夹归类、传票高亮
│   ├── index.css            # 全局样式
│   └── types.d.ts           # TypeScript 类型定义（ElectronAPI 接口）
├── forge.config.js          # Electron Forge 构建配置：maker + postPackage hook
├── package.json             # Electron 42 + Vue 3.5 + Element Plus 2.14
├── vite.config.mjs          # 渲染进程 Vite 配置
├── vite.main.config.mjs     # 主进程 Vite（externalize better-sqlite3）
├── vite.preload.config.mjs  # 预加载脚本 Vite
└── CLAUDE.md                # 项目架构说明
```

### 数据流

```
Android Device (ADB)
  │
  ├─ dumpsys telephony.registry ──→ parseCallState() ──→ fetchAndSaveCallLog()
  │                                    │                    └─ addCall() → DB
  │                                    │                         └─ isNew → pushNotification()
  │                                    │                              └─ emit('callStateChanged')
  │                                    │
  ├─ content query sms           ──→ parseLatestSmsId() ──→ fetchAndSaveSmsLog()
  │  (Android 7 fallback:              │                       └─ addSms() → DB
  │   dumpsys notification)            │                            └─ isNew → pushNotification()
  │                                    │                                 ├─ forwardSmsViaRules()
  │                                    │                                 ├─ processCourtLinks()
  │                                    │                                 └─ emit('smsArrived')
  │                                    │
  └─ content query mms           ──→ fetchAndSaveMmsLog()
                                         ├─ queryMmsHeader() → parseMmsHeader()
                                         ├─ queryMmsAddr()   → parseMmsAddr()
                                         ├─ queryMmsParts()  → parseMmsParts()
                                         ├─ downloadMmsAttachment() × N
                                         └─ addMms() → DB
                                              └─ isNew → pushNotification()
                                                   ├─ forwardSmsViaRules()
                                                   └─ emit('mmsArrived')
```

---

## 3. 重要设计决策

### 3.1 ADB 命令执行策略
- **spawn 用于简单命令** — `['devices']`, `['shell', 'echo', ...]` 等参数数组形式
- **exec 用于 content query** — Windows 上 spawn 无法正确处理 `shell "content query --uri ..."` 中的引号和 shell 元字符，改用 `execAsync` 字符串模式。这是稳定运行的**关键差异点**
- **不使用 `--limit`** — 部分 Android 设备 content provider 不支持此参数

### 3.2 事件时序（DB-first）
```
检测变化 → fetch & save to DB → isNew 判定 → 推送/转发 → emit 事件 → 渲染进程刷新
```
所有操作在 DB 写入**之后**才通过事件通知 UI，确保渲染进程刷新时数据已持久化。推送仅当 `isNew: true` 时执行。

### 3.3 双通道推送（非二选一）
- WeCom webhook 和 Telegram Bot **同时发送**，各自独立配置和错误处理。任一失败不影响另一通道。

### 3.4 号码归一化
- `normalizeNumber()` 去除 `+86`/`86`、空格、短横线、括号后比较。解决 ADB 返回 `+8618516396523` 而规则存 `18516396523` 的场景。

### 3.5 better-sqlite3 集成
- **每次都开新连接** — `getDb()` 创建新 Database 实例 → 操作 → `close()`，避免 WAL 模式下的锁竞争
- **prePackage hook 预复制** — 把 `node_modules/better-sqlite3` 复制到 `.vite/build/node_modules/`，打包时才能找到
- **postPackage hook 重编译** — 针对目标 Electron 版本运行 `@electron/rebuild`

### 3.6 打包路径
- **__dirname 层级关系**：
  ```
  Dev:  __dirname = src/                        → renderer at ./
  Prod: __dirname = resources/app/.vite/build/  → renderer at ../../renderer/main_window/
  ```
- **禁用 asar** — 避免原生模块加载问题，代价是安装包较大（159MB）

---

## 4. 已知问题

### 高风险

| # | 问题 | 影响 |
|---|------|------|
| 1 | **安装包体积 159MB** — 因 `asar: false` 未压缩 | 分发缓慢，下载体验差 |
| 2 | **content query 设备兼容性** — 部分 Android 设备返回格式不标准或为空 | 通话/短信记录无法抓取 |

### 中风险

| # | 问题 | 影响 |
|---|------|------|
| 3 | **双数据库不互通** — Python 端 `logs.db` vs Electron 端 `android_monitor.db` | 切换应用历史不可见 |
| 4 | **ADB 断连无自动恢复** — healthCheck 连续 3 次失败后暂停但不重试 | 需手动重新监控 |
| 5 | **推送失败无重试** — 网络临时不可用时推送丢失 | 偶尔漏通知 |
| 6 | **exec 方式跨平台** — Linux/macOS 上未经充分测试 | 兼容性未知 |
| 7 | ~~**Scrcpy 未集成**~~ **已解决（2026-09-11→09-14）** | scrcpy 已随包并驱动录音与投影模式；详见 `docs/交接文档-通话录音.md` |

### 低风险

| # | 问题 | 影响 |
|---|------|------|
| 8 | **WeCom API 依赖第三方代理** `lcm.npaicu.cn` | 代理不可用时转发失效；❗更严重：它把企微凭证与**短信正文** POST 到硬编码第三方，违反架构宪法①，**待决策**（新功能一律不得再接） |
| 9 | **应用图标模糊** — 16x16 像素 | 视觉效果差 |
| 10 | **dumpsys 解析兼容性** — 不同 Android 版本格式差异 | 部分设备状态解析失败 |
| 11 | ~~**CLAUDE.md 过时**~~ **已解决** | — |
| 12 | **`package.ps1` 的杀进程通配符太宽** | `Get-Process \| Where ProcessName -like "*Android*"` 会连 Android Studio 等一起杀，且**正在录音时会把当场那通打断**。重打包前优先手工关闭应用窗口 |
| 13 | **`mupdf` 为 AGPL-3.0-or-later** | 与本项目 MIT 声明 + 分发 exe 冲突，**尚待决策**；替代方案（pdfjs-dist + @napi-rs/canvas）已实测可行。见 `docs/评审与修复记录-文书卷宗.md` §3 |
| 14 | **根目录 `PROJECT_STATUS.md` 已过期且未跟踪** | 6 月的文档，还在把 Python 后端当“当前重点”；**内容不可信**，建议由维护者确认后删除或归档 |

---

## 5. 下一阶段待办

### 高优先级

- [ ] **启用 asar + unpackDir** — 压缩主应用代码，只解包 better-sqlite3，目标体积 ~100MB
- [ ] **推送失败重试机制** — 指数退避重试（最多 3 次），失败后记录日志
- [ ] **ADB 断连自动恢复** — 检测到设备重连后自动恢复监控
- [x] ~~**更新 CLAUDE.md** — 反映当前纯 Electron 架构~~（已完成，含通话录音/投影/对话式转写的模块清单）
- [x] ~~**Scrcpy 集成** — 设备管理页一键启动投屏~~（已做，入口在首页与通话录音页，单实例）
- [x] ~~**通话录音文件管理 UI** — 浏览、播放、删除录音文件~~（已做：列表/筛选/批量/复核弹窗/存储占用）

### 中优先级

- [ ] **设备自动发现** — 启动时自动恢复监控已连设备；新设备接入自动提示
- [ ] **转发规则增强** — 正则匹配发件人、批量操作、启用/禁用开关
- [ ] **日志持久化** — 写入文件 + 日志轮转（通话录音模块的 `log()` 现在只进控制台，排完真机问题常靠上翻）
- [ ] **错误处理增强** — 统一错误收集和上报

### 低优先级

- [ ] **应用图标** — 多分辨率图标（.ico 256x256）
- [ ] **自动更新机制** — Squirrel 更新服务器 + 增量更新
- [ ] **数据导出** — CSV/Excel
- [ ] **国际化** — i18n 框架，中/英文切换
- [ ] **Python 数据迁移 CLI** — `logs.db` → `android_monitor.db`
- [ ] **暗色模式** — 明/暗主题切换

---

## 附录 A: 开发速查

```bash
# 开发模式（Vue HMR + Electron）
cd electron-app
npm run dev:all

# 仅构建
npm run build

# 打包（输出 out/ 目录）
npm run make

# 数据库位置（两套！打包态与开发态不同目录，排查前先确认在哪个）
# 打包态: %APPDATA%\Android Phone Monitor\android_monitor.db
# 开发态: %APPDATA%\android-phone-monitor\android_monitor.db
# 设置表 key: wecom_webhook, tg_bot_token, tg_chat_id, court_enabled, court_download_dir,
#             local_notification_enabled, callAudio.*（录音与转写全部前缀在这里）

# 通话录音产物（目录由 settings 的 callAudio.dir 决定，缺省 userData/通话录音/）
# <设备名>/<日期>/HHmmss_<号码>_<in|out>.wav  主档（长期保留）；同目录 .raw.wav 为原始件
#（原始件按 rawKeepDays 到期清理，SHA-256 永久留库）

# 只读查库（不写数据）
node -e "const D=require('better-sqlite3-multiple-ciphers');const db=new D(process.env.APPDATA+'/Android Phone Monitor/android_monitor.db',{readonly:true});console.table(db.prepare('SELECT id,call_start_ms,number,captured_sec,asr_status FROM call_recordings ORDER BY id DESC LIMIT 5').all())"
```

## 附录 B: 数据库表结构

```sql
-- 通话记录
calls(id, time, direction, number, duration, device_id, recording_file)

-- 短信记录
sms(id, time, direction, number, content, device_id)

-- 彩信记录
mms(id, time, direction, number, subject, content, attachment_count, device_id)
mms_attachments(id, mms_id, part_id, content_type, filename, filepath, file_size)

-- 转发规则
sms_forward_rules(id, device_serial, sender_number, wecom_agentid, wecom_secret, wecom_name, wecom_corpid, wecom_users)

-- 法院文书
court_documents(id, sms_id, original_url, document_name, file_path, file_size, download_time, status, case_number, source_type)
-- source_type: 'sms' (自动下载) | 'manual_upload' (手动上传) | 'test_download' (URL测试) | 'batch_download' (批量下载)

-- 辅助
settings(key, value)
device_names(serial, display_name)
```
