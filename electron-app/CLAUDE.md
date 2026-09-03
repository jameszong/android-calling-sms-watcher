# 项目架构

Vue3 + FastAPI

# 开发规范

- TypeScript
- ESLint
- Composition API

# 主要模块（src/）

- `main.js` — Electron 主进程、IPC Handler、事件转发
- `preload.js` — contextBridge（`electronAPI`）
- `App.vue` — Vue 渲染层（仪表盘 / 通话 / 短信 / 彩信 / 法院文书 / **法律文书** / 批量下载 / 开庭日历 / 设置 / 转发规则 / 设备管理 / AI 配置）
- `database.js` — better-sqlite3 持久化（calls / sms / mms / mms_attachments / sms_forward_rules / **court_documents+source_type** / court_hearings / settings / device_names / sms_pins）
- `deviceMonitor.js` — 多设备轮询引擎（通话/短信/彩信/法院文书自动下载）
- `courtPdfDownloader.js` — 法院文书下载器（`zxfw.court.gov.cn` 解析 + API 调用 + PDF 下载 + 案号正则 + 传票检测 `isSubpoenaFile`）
- `legalDocUpload.js` — **法律文书手动上传模块**（拖拽/选择/批量上传/案号识别/传票高亮/文件夹按案号归档）
- `aiPdfExtractor.js` — AI 提取开庭信息（火山引擎豆包视觉模型）
- `pusher.js` — 推送通道（WeCom Webhook / Telegram / 本地通知）
