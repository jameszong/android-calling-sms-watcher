# 项目架构（CLAUDE.md）

> 最近更新：2026-12-01（法院文书自动签收 v1+v2：实时接收与文书库批量重新下载成功后，经手机号≤2 → 原告证件号后 4 位核验，用户授权调用 updateSdxxBySdzt；dxqm 红线不变。本文件其余节仍滞后于 M4/⑩/D7-D10 各波次，接手前先读对应 docs/ 交接文档）。本文件是给 AI 编码助手的事实基线，描述代码**现状与强制规范**；与代码冲突时以代码为准并顺手更新本文件。

## 1. 产品定位与不可违反的架构宪法

**Android Phone Monitor 是一款彻底本地化的律师单机桌面工具**：通过 ADB 采集 Android 手机的通话/短信/彩信，导入 iPhone 本地备份，自动下载法院电子送达文书、AI 提取开庭信息、按案件管理文书与生成卷宗。

硬性约束（违反即返工）：

1. **彻底本地化 / 数据自持**：所有数据只存本机（SQLite + 用户指定的下载目录）。
   出站网络请求**只允许两类**：
   - 用户短信中**法院官方域名**的功能调用（如 `zxfw.court.gov.cn` 取文书列表/下载）；
   - **用户自行配置 API key 的 AI 服务**（未配置即不调用）。
   禁止：遥测、崩溃上报、统计、默认第三方云、把短信/文书/案件数据转发到任何外部后端（"HTTP 转发/采集网关"类功能已决策**永不做**）。
2. **禁止 Python 及任何需要用户本机额外安装的运行时**（无 Python、无 LibreOffice、无 node-gyp 编译依赖）。
   PDF 渲染/提取/合并只允许纯 JS + WASM 或带预编译 NAPI 二进制的包（随安装包分发）。
3. **技术栈 TypeScript**：**新增模块一律用 `.ts`/`.vue`（`<script setup lang="ts">`）**；历史 `.js` 文件保持可运行，新功能不要再扩大 `.js` 面积，修改旧文件时可就近收编为 TS。
4. 桌面框架 Electron 42 + Electron Forge（Vite 插件）；渲染层 Vue 3 Composition API + Element Plus + Pinia。
5. 代码规范：TypeScript 严格类型；ESLint 已启用（`npm run lint`，`npx eslint src/` 必须 0 error）；模块化——禁止再向 `App.vue`/`main.js` 堆大段逻辑，新 UI 必须是独立 SFC 组件。
6. **`src/*.js` 不在 `tsconfig.include` 里，`npx tsc --noEmit` 不覆盖它们**，这类文件的未定义引用只能靠 ESLint `no-undef` 拦。它已实际拦住两个静默失效缺陷：`archive:build` 误用 `_event`（进度事件恒不发出）、`deviceMonitor.js` 误用未 import 的 `setSetting`（首次历史同步抛 ReferenceError，导致“已同步”标记永不持久）。**改完 `.js` 必须跑 `npm run lint`**。

## 2. 技术栈

| 层级 | 技术 |
|---|---|
| 桌面 | Electron 42 + Electron Forge 7（`@electron-forge/plugin-vite`），asar 关闭 |
| 主进程 | Node ESM；入口 `src/main.js`（保持 .js，其 import 的新模块用 .ts，Vite/esbuild 直接编译） |
| 渲染层 | Vue 3 + Pinia + Element Plus（中文 locale）+ Vite 5；页面无 vue-router，菜单 v-show 切换 |
| 数据库 | better-sqlite3-multiple-ciphers（NAPI 预编译，随包复制，免 rebuild），WAL，每次操作开关连接 |
| PDF | `mupdf`（WASM，渲染/文本提取）+ `pdf-lib`（合并/页码）；**不允许 Python/PyMuPDF**。❗ `mupdf` 为 **AGPL-3.0-or-later**，与本项目 MIT 声明 + 分发 exe 存在冲突，**尚待决策**（替代方案 pdfjs-dist(Apache-2.0) + @napi-rs/canvas(MIT) 已实测可行），见 `docs/评审与修复记录-文书卷宗.md` 第三节 |
| 文档生成 | `docx`（生成封面/登记表/卷内目录 .docx）；不做 docx→PDF |
| 测试 | Vitest（node 环境，`test/**/*.test.{js,ts}`）；ESLint 扁平配置 `eslint.config.mjs`（对 `src/*.js` 开 `no-undef`） |
| 打包原生/WASM 资源 | `forge.config.js` 的 external + postPackage 复制模式 |

## 3. 目录与主要模块（src/）

### 采集与设备
- `main.js` — Electron 主进程入口、全部 `ipcMain.handle` 注册、事件转发、生命周期（约 90+ IPC，新 IPC 按 `领域:动作` 命名分组，如 `case:list`）
- `preload.js` — contextBridge 暴露 `electronAPI`（扁平方法；新 API 分组追加，同步更新 `types.d.ts`）
- `adb.js` — ADB 命令封装（spawn/exec，Windows 下 content query 用 exec 字符串）
- `deviceMonitor.js` — 多设备轮询引擎（3s）：通话状态 / SMS Content Provider（Android 7 回退通知栏）/ MMS 及附件
- `syncManager.js` — 首次连接的历史数据分批同步（按 android_id 去重，可取消）
- `iosImporter.js` + `ios/` — iTunes/Finder 加密备份解析（SQLCipher，密码经 safeStorage/DPAPI），复用 Android 的法院文书后处理管线
- `deviceIdentity/` — 设备身份/别名/本机号码：`devices.own_number` + `own_number2`（双卡两号）、`device:ownNumbersSet` / `device:autoPhoneNumbers`、DeviceListPanel SIM1/SIM2 编辑 + 自动读取；`resolveDeviceOwnNumbers`（EC20 → 配置两号 → `adb.getDevicePhoneNumbers` 自动读取 → display_name，去重 ≤2）；启动从手机号形态设备名回填主号。

### 数据层
- `database.js` — SQLite 建表与**幂等迁移**（`ALTER TABLE` + try/catch）、全部既有查询。表：
  `calls / sms / sms_pins / settings / sms_forward_rules / mms / mms_attachments / device_names / ios_devices / court_documents / court_hearings / cases / archive_rules`
  （`cases`、`archive_rules` 及 `court_documents` 的分类列见 `docs/文书卷宗能力优化计划.md`）
  ＋ T18/M1 领域 13 表（`party / party_alias / party_membership / agent_representation / contact / party_contacts / case_number / court / court_alias / case_court / link_suggestion / merge_log / related_case`，见 `docs/开发任务书-领域数据层-M1.md`）
- `db/caseService.ts` — 案件实体（2026-09 新增）：案件 CRUD、案号推断类型/阶段、短信/文书/开庭时间线聚合、存量数据迁移；`normalizeCaseNumber`/`inferCaseTypeAndStage` 已收编为 `db/caseNumber.ts` 的转发（行为不变，import 路径不动）；`upsertCaseFromCaseNumber` 薄转发 `caseDomain.ensureCaseFromCaseNumber`（唯一建档入口）
- `db/caseDomain.ts` — 案件域 M2 契约（切片①a，22 IPC 后端）：案件聚合读（listV2/workspace）、案号原子操作（add/setPrimary/reassign）、当事人/号码/法院写、timelineV2/comms/hearings 读投影；**双写缓存不变量**：cases.case_number=主案号串（无主=NULL）/court_name=当前法院，唯一同步口 `syncLegacyCaches`；无主案号 ⇒ current_stage='pre_litigation'（主案号**变更**才重派生，保 D5 人工覆盖）；merged_into 读面重定向单一出处 `resolvePartyTerminal`（链深≤1）；comms 窗=numberRawVariants 三形态 + sms/mms 绑号∪正文并集（通信表 number 列写路径零归一=裸串）
- `db/caseNumber.ts` — 案号纯函数单一出处（T18/M1）：归一/旧口径推断/四要素解析/代字字典+阶段枚举/程序链/代字三态/挂案判定 `matchCaseNumberToCase`（零 IO）
- `db/partyContact.ts` — 证件号/号码归一与公用号判定纯函数（T18/M1，PRD D1/§2.4）：`normalizeIdNumber`/`normalizePhoneNumber`/`isServiceNumber`/`numberRawVariants`（号码三形态变体，①a 起 comms 预筛窗与 contact 查询共用）
- `db/domainMigration.ts` — T18/M1：`applyDomainSchema`（initDb：13 表 DDL + 幂等 ALTER + **cases 一次性重建**，PRD D7 例外，检测幂等）+ `migrateCasesToDomain`（boot 存量迁移，幂等可重跑，单行脏数据只计数不抛）+ `insertMergeLog`
- `db/documentService.ts` — 文书分类/学习规则持久化、内容哈希去重。**列表投影**：`DOC_LIST_COLUMNS`（显式列名，**不含 `ocr_text`**）用于 `queryDocuments` / `getDocumentsGroupedByArchiveItem`；全文按需走 `documents:getOcrText`（`getDocumentOcrText`）。加列必须登记进常量（列表不会自动带新列），且**不得**登记只在生产库存在的 ALTER 列（fee_deadline/fee_amount/case_number_id，测试夹具不建）
- `db/callRecordingService.ts` — 通话录音持久化（读写/统计/ASR 列/清理）。**列表投影**：`CR_LIST_COLUMNS`（不含 `asr_text`/`asr_dialogue_json`/`summary_text`，改带 `substr(asr_text,1,120) AS asr_brief`）返回 `CallRecordingListRow`（= `CallRecordingRow` 去掉三列大文本 + `asr_brief`，形状单一出处 `db/types.ts`）；详情行仍走 `callAudio:get`（`SELECT *`），纯文本补读走 `callAudio:getAsrText`（`getCallRecordingAsrText`，连 `corrections_json` 一起给——有效转写必须经 `applyCorrections`）
- `db/types.ts` — 数据库行类型与共享接口（`CallRecordingRow` = 完整行；`CallRecordingListRow` = 列表投影行）

### 法院文书与 AI
- `courtPdfDownloader.js` — zxfw.court.gov.cn 直连 API 下载（无需鉴权）、案号正则、SPA hash 参数解析、传票文件名检测、`processSmsCourtLinks` 共享后处理（Android 实时/同步/iOS 导入共用）。**两类链接**：① 文书送达列表（`sdbh/qdbh/sdsin` → `getWsListBySdbhNew` POST，多文件）；② 签字确认 `#/pagesOther/pc/dxqm/index?id=`（2026-10-12 D11）→ 两步取件 `getDxqmData?dsrid=`（换 `createId`）→ `downloadDxqmPdf?id=createId`（整份 PDF）——**红线：只许这两个只读 GET，严禁 submitDxqm/signPdf* 等变更/签署端点**；PDF 仅 72h 签字窗口内可取（`sfyqm=true` 已签照取）；`extractDxqmParams` 纯函数，id 尾部标点剥离（中文短信「。」紧贴链接），不做 hex 白名单（服务端权威，剥空→null fail-loud）。**下载失败兜底（D11）**：链接未产出文件 → `court_documents` 占位行（`status='failed'`、`file_path=''`、`addFailedCourtDocument` 幂等 `sms_id IS ?`，占位行豁免到达窗与 `doc_unlinked` 互斥）→ 派生待办 `doc_download_failed`（`todoRules` 注册、文案单源；前端 `workbenchDisplay.todoNavTarget` → 文书库、`documentsDisplay.isFailedPlaceholder` 门控无文件操作）；占位行按短信时效门控 `shouldTrackDownloadFailure`（≤7 天与待办到达窗同参，缺失/不可解析 fail-open，四路统一；同步/iOS 路径 `notify:false` 仅实时弹本地通知＝syncManager:407「历史批量不刷屏」先例继承）；**建案不受时效门控**（案号+有链接即 `upsertCaseFromCaseNumber` 唯一建档入口，与下载成败解耦）；`%PDF` 魔数校验仅 dxqm 分支（肯定非 PDF 才删文件走占位）；`repairMissingCourtDocuments`/归档取料均排除 failed 行（占位＝从未下载到，非文件丢失）。**2026-12-01 起（用户授权）wssd 链路在全部文书下载成功后自动签收（v2）**：仅实时接收（`source==='live' && direction!=='发送'`）与**文书库批量下载工具重新下载**；设置 `court_receipt_enabled` 默认开 → `getSfhyKg`（需要核验时依次 `checkSdryxx` 手机号后 4 位，最多 2 个；全失败/无号再用原告证件号后 4 位 `jylx='zjhm'`，4 位字母数字允许）→ `updateSdxxBySdzt`，按 `sdbh` 幂等落 `court_receipts`（`verify_method`/`jyz_last4`；部分/在途/已签不重复写）；设置页独立补签收已移除（旧 `court:receiptSend` 删除）；**dxqm 红线不变（仍只许两 GET，禁 submitDxqm/signPdf* 等签署端点）**。
- `courtReceipt.ts` — 2026-12-01 签收回执内核（自动 + 批量共用）：候选核验（2xx+code=200 成功；业务失败换候选；429/5xx/网络 `check_error` 停止）、`sjhm`≤2 → `zjhm`、`no_credential`、`sendReceiptForSdbh`/`runAutoReceipts`；只发后 4 位、只存 `jyz_last4`/`verify_method`；失败不阻断下载/入库/事件。
- `batchCourtDownload.ts` — 文书库批量下载 + 批量补签服务（detailed links → 签收 `receipts`；开关关零回执；sent 幂等 / partial 零 HTTP / dxqm 跳过；文件存在性过滤；`lastError` 脱敏）；main.js 薄转发。
- `db/partyQuery.ts` — 原告证件号后 4 位查询（案号 `case_number`/`cases` 双路 + 活跃 plaintiff + 终态 party；断链时短信抬头与 `party.name` 唯一完全匹配；禁止全库唯一自动）；`idLast4` 在 `db/partyContact.ts`。
- `devicePhoneNumbers.ts` — `dumpsys isub` 订阅解析 + `iphonesubinfo 16` Parcel UTF-16 解码；`adb.getDevicePhoneNumbers` 逐 subId 取号（code16 → code1 → line1；失败 [] 不回退 serial）。
- `legalDocUpload.js` — 手动上传（拖拽/选择/批量）、按案号归档、未识别案号目录
- `pdfKit.ts` — 纯 JS/WASM PDF 能力：首页渲染 PNG（供视觉模型）、文本提取、页数、合并与页码、文件 SHA-256
- `aiPdf.ts` — 豆包/OpenAI 兼容视觉模型调用（开庭四要素、案号、文书标题）；配置全部来自 settings 中用户自填的 key（替代旧的 `aiPdfExtractor.js` Python 方案）
- `classifier/documentClassifier.ts` — 文书归类：内置关键词规则 + SQLite 学习规则；优先级 手动 > 学习 > 内置 > 未分类（AI 识别为手动触发）
- `classifier/rules.ts` — doc_type 标题最长匹配规则、跳过词黑名单、**关键词级** docType 映射（`DOC_TYPE_BY_KEYWORD`，修正同项内调解书被标成判决书的问题）
- `classifier/checklist.ts` — 归档清单**单一事实源**：当前仅实用版 10 项（p01..p10，本项目自研）。
  ❗ 评查版（诉讼20/刑事18/非诉12）曾从 Elastic License 2.0 仓库派生，已于 2026-09-10 评审后**全部删除**（`ArchiveTemplate` 已收窄为 `'practical'`）；恢复需按《律师业务档案管理办法》与律协公开细则独立取证并用自定编码与自然顺序（`test/classifier.test.ts` 有防复活守卫测试）。

### 卷宗
- `archive/archiveBuilder.ts` — 按归档项排序 → 哈希去重 → 合并 PDF（带页码）→ 生成封面/登记表/卷内目录 docx → 输出到 `案件文件夹/归档/YYYY-MM-DD/`
- `archive/pdfAssemble.ts` — pdf-lib 拼装细节

### 推送
- `pusher.js` — 企业微信群机器人 webhook / 企业微信应用消息（按设备+号码规则转发）/ Telegram（消息+PDF）/ 本地通知 / 企微智能表格（webhook URL 必须来自 settings，**禁止硬编码**）。
  ❗ **已知待决冲突**：`sendWecomApi()` 仍把企微凭证与**短信正文** POST 到硬编码第三方代理 `lcm.npaicu.cn`（存量代码，违反架构宪法第 1 条），已记入 `docs/评审与修复记录-文书卷宗.md` 第三节，**待用户决策**；新功能不得再接该代理。

### 本地媒体（appmedia 协议）
- `mediaProtocol.ts`（2026-09-22）— `appmedia://` 主进程媒体协议：音频/MMS 附件播放的**唯一出口**（dev http origin 下 `file://` 媒体被 Chromium 静默拦截，生产 file:// origin 无事——协议化后两态同路，支持 Range 拖动）。路由仅两条：`appmedia://recording/<id>`（call_recordings，可播门禁）/ `appmedia://attachment/<id>`（mms_attachments）。**URL 只收整数 id、任何路径串不接受**（防渲染层任意文件读；路径唯一来源=库登记行）。`parseByteRange`/`parseMediaUrl` 零依赖纯函数（表驱动测试）；206/416 + `Accept-Ranges` + CORS `*`。main.js 模块顶层 `registerAppMediaScheme()`（ready 前）+ whenReady 内 `setupAppMediaProtocol()`。
  渲染层形态单一出处 = `rendererUtil/mediaUrl.ts`（`recordingMediaUrl`/`attachmentMediaUrl`）；两处 `<audio>`（CallTranscriptTimeline/CaseWorkspace 通信 tab；D8-1 起列表与复核载体零 audio，属主唯一在时间轴）+ MmsPage `<img>` 全走协议，`@error` 行内显「播放失败（文件不可读或已移动）」（src 变化复位）。**禁止再手拼 `file://` 媒体**（守卫测试钉，`rendererUtil/fileUrl.ts` 已删）。

### 渲染层
- `renderer.js` — Vue 启动；`App.vue` — 主框架（侧边栏 + 页面，新页面以 `src/components/**.vue` 独立组件挂载，禁止继续内联扩张）
- `components/` — 独立页面/对话框组件（案件页、归档对话框等，2026-09 起）
- `types.d.ts` — `electronAPI` 类型声明（新增 IPC 必须同步）

## 4. 关键开发约定

- 新模块 TS；纯逻辑（分类器、规则、清单）必须配 Vitest 表驱动测试；不允许真实网络/设备依赖进单测。
- DB 变更只允许在 `initDb()` 内追加**幂等**迁移（CREATE TABLE IF NOT EXISTS / ALTER+try/catch / 条件回填），不得删除或重定义旧表。
  **唯一例外**：`cases` 表一次性重建（去 `case_number NOT NULL UNIQUE`，PRD v0.4 D7，2026-09-17 用户拍板）——检测幂等（旧 CREATE 语句含 `UNIQUE` 才重建，新形状不含该词故重跑为 no-op，无 marker 表），执行体 `db/domainMigration.ts`，数据等价断言见 `test/db/domainMigration.test.ts`；此例外仅限 cases 表、仅限这一种形状变化，新表 DDL 永远不得依赖"重建旧表"。
- 设置项存 `settings` KV 表；任何密钥/token/webhook 只能来自设置，绝不入库源码。
- 路径与中文文件名：Windows 非法字符清洗、长文件名截断、重名 `_2/_3` 处理沿用既有工具函数。
- 主进程新增能力顺序：service(.ts) → main.js 注册 IPC → preload 暴露 → types.d.ts 声明 → 组件调用。
- **“一件事只允许一个出处”是硬要求**：口径/阈值类判定放 `wavUtil`（`describeCoverage`），
  面向用户的文案放 `coverageDisplay.ts` / `dialogue.ts`（零依赖纯函数、可单测），
  store/组件只转发。同一套规则在两处各写一遍，已被证明必然不一致（本仓两次靠评审才抟回来）。
- **Vue watch 的源不得返回新建数组/对象**：`watch(() => [a, b, store.x?.id], cb)` 里 getter 返新数组
  时 Vue 只能按引用比较 ⇒ 回调只要写了任一依赖就会自触发。复核弹窗“只有转圈”就是这个死循环
  （取数→写 `store.current`→再取数）。源用原始值（如 `openKey`），同步草稿另起一个只读 watcher。
- 相关设计文档：**通话录音接手先读 `docs/交接文档-通话录音.md`**（模块地图、坑清单、功能限制、评审遗留、复测清单）；其余：`docs/竞品分析-法穿AICopilot-SWOT.md`、`docs/文书卷宗能力优化计划.md`、`docs/开发任务书-通话录音.md`（末尾有**契约变更**：双向混音已永久废弃）、`docs/开发任务书-文书卷宗.md`、`docs/评审与修复记录-文书卷宗.md`（**含两项待决许可证风险：mupdf=AGPL、`lcm.npaicu.cn` 代理与宪法①冲突**）、`docs/案号正则提取算法.md`、`docs/通话录音方案调研.md` + `docs/通话录音实测记录-2026-09-11.md`（**通话录音：不 Root 的唯一可行路径＝以 `adb shell`(uid 2000) 身份跑 `app_process` 采集；SM-G9880/Android 13 已真机验证**）。
- **仅有设计、尚无代码**的探索：`docs/技术方案探索-蜂窝电话实时对话代理.md`（蜂窝来电由智能体实时对话的可行性与四条通路对比）
  → 选定主路线细化在 `docs/技术方案预览-R2-PC作蓝牙耳机实时对话代理.md`（PC 以 HFP 耳机身份承载双向音频；
  本机已取证：手机把这台 PC 当耳机 `HEADSET=100`、Windows 有 `Hands-Free HF Audio` 端点、shell 持 `ANSWER_PHONE_CALLS`）。
  **开工前先读该文档 §4（端点方向语义是待验证假设，必须先跑 E2-a）与 §6（两项配置无法 ADB 化，必须人工做一次）**。

- `callAudio/`（2026-09-11 起，通话录音；**接手必读 `docs/交接文档-通话录音.md`**，逐轮修复见 `docs/通话录音真机缺陷诊断-2026-09-11.md`）— `wavUtil.ts`（RIFF 块链解析/修头/**声道形态实测 `analyzeChannels` + 串音检测 `detectSpeakers`（三态：检出/未检出/无结论）+ 发声片段 `splitVoicedRuns` + 按声道切片 `channelSliceWav`**/分帧增益 `applyAdaptiveGain`/主档 `toMasterWav`【**布局由实测决定**】/`describeCoverage`；零 IO 纯函数）、`paths.ts`（scrcpy 四级解析与录音目录命名）、`scrcpyRunner.ts`（以 `adb shell` 特权采集；只回收自 spawn PID + 自有 scid，**严禁全局 pkill**；`ownInstances` “自己人”登记；**设备侧扫描必须免 fork 且排除脚本自身**，旧写法单轮 24.2s 导致 scid 永学不到与 `conflictSuspect` 恒真）、`mimoAsr.ts`+`asrQueue.ts`（MiMo-V2.5-ASR，≤180s 分片、退避重试、enabled+合规确认+key 三重门禁；**对话式转写：按声道×发声片段逐句送**）、`callAudioService.ts`（每设备一路状态机，250ms 轻量通话态轮询，未 finalize 不可播；墙钟/包时长/有声时长分开记账）、`coverageDisplay.ts`（**「录到了谁」文案唯一出口**：`coverage` 管线口径 + `selfBleedSuspected` 串音实测双字段→徽标/tooltip，零依赖可单测，store 只转发）、`dialogue.ts`（**对话式转写规划/气泡分组/降级理由**，主进与渲层共用）、`mirrorService.ts`（**投影模式**：单实例 scrcpy 镜像，`--no-audio` 与录音并存，同设备幂等/异设备搬家+失败回退/抛错不起第二路）、`bootstrap.ts`（boot 幂等闩与 dispose、`callAudio:mirrorStart/Stop` 薄封装）。新表 `call_recordings`（`device_serial` 为第一维度，`integrity_json` 存 coverage/selfBleedSuspected/verdict/wallSec-packetSec-voicedSec/collectorDiedEarly 等实测账；新列只能走 `CALL_RECORDINGS_ADD_COLUMNS` 幂等 ALTER），IPC 域 `callAudio:*`，前端 `stores/callRecordings.ts` + `components/CallRecording{Page,Workspace,Settings}.vue`（D8-1 起复核为**全页工作区** CallRecordingWorkspace.vue：三段式=顶栏/时间轴主体/右侧栏，旧复核弹窗与气泡视图已退役删除）+ `CallTranscriptTimeline.vue`（时间轴，`<audio>` 属主）+ `MirrorModeControl.vue`（投影开关，首页/录音页共用）。scrcpy 随包于 `resources/scrcpy/`（**不含 adb.exe**，否则会重启 adb server）。
