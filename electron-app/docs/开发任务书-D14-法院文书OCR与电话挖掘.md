# 开发任务书 D14：法院文书 OCR 与电话挖掘

**创建日期**：2026-10-21  
**状态**：进行中  
**需求文档**：`docs/需求文档-法院文书OCR与电话挖掘.md`

---

## 一、用户裁决（2026-10-21）

### 1.1 关键设计决策

| 决策点 | 需求文档建议 | 用户裁决 | 影响 |
|--------|--------------|----------|------|
| **OCR 触发时机** | C. 按文书类型选择性触发 | **自动触发所有文书，按 content_hash 去重** | 所有文书入库后自动 OCR，但相同哈希只 OCR 一次（节省成本） |
| **法院电话表** | A. 新建 `court_phone` 表 | **B. 复用 `court_numbers` 表** | 不新建表，扩展 `court_numbers` 字段（department/source_doc_id/confidence/verified/note） |
| **电话提取方法** | B. 正则+LLM | **B. 正则+LLM** | 正则初筛座机格式，LLM 确认是否法院电话 |
| **OCR 模型** | A. 复用豆包视觉模型 | **A. 复用豆包视觉模型** | 使用现有 `aiPdf.ts` 的 `requestVisionJson` |
| **部门推断方法** | A. 纯文书类型映射 | **A. 纯文书类型映射** | 根据 doc_type 映射部门（acceptance→立案庭，summons→审判庭，fee_notice→财务室） |

### 1.2 偏离说明

**偏离 1：OCR 触发时机**
- **需求文档建议**：按文书类型选择性触发（受理通知书/传票/缴费通知书自动，其他手动）
- **用户裁决**：自动触发所有文书，按 `content_hash` 去重
- **影响**：D14-3（OCR 全量提取）需实现自动触发逻辑，但通过 `content_hash` 去重避免重复调用
- **实现要点**：文书入库时检查 `content_hash` 是否已有 OCR 结果，有则跳过，无则触发

**偏离 2：法院电话表**
- **需求文档建议**：新建 `court_phone` 表
- **用户裁决**：复用 `court_numbers` 表
- **影响**：D14-2（数据库迁移）改为扩展 `court_numbers` 表，不新建表
- **实现要点**：`court_numbers` 增加 `department`/`source_doc_id`/`confidence`/`verified`/`note` 字段

---

## 二、卡片清单（7 卡）

### D14-1：数据库迁移 - OCR 字段 + court_numbers 扩展
**角色**：Nick 后端  
**依赖**：无  
**优先级**：P0  
**预计工时**：0.5 天

**任务**：
1. `court_documents` 表增加 OCR 字段（幂等 ALTER）：
   - `ocr_text TEXT`
   - `ocr_status TEXT DEFAULT 'pending'`（pending/processing/completed/failed）
   - `ocr_model TEXT`
   - `ocr_at TEXT`

2. `court_numbers` 表增加字段（幂等 ALTER）：
   - `department TEXT`（部门名称）
   - `source_doc_id INTEGER`（来源文书 ID）
   - `confidence REAL`（置信度 0-1）
   - `verified INTEGER DEFAULT 0`（是否已核实）
   - `note TEXT`（备注）

3. 更新类型声明：
   - `src/db/types.ts`：`DocumentRow` 增加 OCR 字段
   - `src/db/types.ts`：`CourtNumberRow` 增加新字段
   - `src/types.d.ts`：`CourtDocumentRow` 增加 OCR 字段

**验收标准**：
- 迁移幂等（重复执行不报错）
- 类型声明与新列同步
- 既有文书行 `ocr_status` 默认 `'pending'`
- 既有 `court_numbers` 行新字段默认 NULL/0

---

### D14-2：文书 OCR 全量文本提取
**角色**：Nick 后端  
**依赖**：D14-1  
**优先级**：P0  
**预计工时**：1 天

**任务**：
1. 新增 `ocrFullText()` 函数（`src/aiPdf.ts`）：
   - 调用视觉模型提取全量文本（复用 `requestVisionJson`）
   - Prompt：`"你是一个法院文书 OCR 助手。请从这张图片中精确提取所有文字内容，保持原始段落结构，以纯文本格式返回（不要 JSON，不要 markdown）。"`
   - 返回纯文本字符串

2. 自动触发逻辑（文书入库时）：
   - 检查 `content_hash` 是否已有 OCR 结果（`ocr_status = 'completed'`）
   - 有则跳过（或复制 OCR 文本）
   - 无则触发 OCR
   - 更新 `ocr_status`（pending → processing → completed/failed）

3. IPC 接口（`src/main.js`）：
   - `documents:ocrFullText(docId)` — 手动触发 OCR（供调试/重试用）

4. 前端触发入口（可选）：
   - 文书列表增加"OCR 识别"按钮（供手动触发）

**验收标准**：
- `ocrFullText()` 函数可正确调用视觉模型并返回纯文本
- 文书入库后自动触发 OCR（按 hash 去重）
- `ocr_text` 字段存储全量文本
- `ocr_status` 状态正确更新

---

### D14-3：法院电话提取与存储
**角色**：Nick 后端  
**依赖**：D14-1, D14-2  
**优先级**：P0  
**预计工时**：1 天

**任务**：
1. 新增 `extractCourtPhonesFromText()` 函数（新建 `src/phoneExtractor.ts`）：
   - Step 1：正则匹配座机格式（`0\d{2,3}-\d{7,8}`）
   - Step 2：LLM 确认是否法院电话（调用 `requestVisionJson` 或文本模型）
   - 返回 `ExtractedPhone[]`（phoneNumber/department/confidence）

2. 部门推断逻辑（根据文书类型）：
   ```typescript
   const DEPARTMENT_BY_DOC_TYPE: Record<string, string> = {
     acceptance: '立案庭',
     summons: '审判庭',
     fee_notice: '财务室',
   };
   ```

3. 写入 `court_numbers` 表（去重）：
   - 调用 `normalizePhoneNumber()` 归一化
   - `INSERT OR IGNORE`（同法院+同归一化号码不重复）

4. 触发时机：
   - OCR 完成后自动触发
   - 仅对 `ocr_status === 'completed'` 且 `case_id` 已关联的文书执行

5. IPC 接口（可选）：
   - `documents:extractPhones(docId)` — 手动触发电话提取

**验收标准**：
- 从 OCR 文本中正确提取座机格式电话号码
- LLM 确认为法院电话（置信度 0.9）
- 根据文书类型推断部门
- 写入 `court_numbers` 表，同法院+同号码不重复
- 正则匹配置信度 0.7，LLM 确认置信度 0.9

---

### D14-4：时间轴事件扩展
**角色**：Nick 后端  
**依赖**：D14-3  
**优先级**：P1  
**预计工时**：0.5 天

**任务**：
1. 扩展 `TimelineEventV2` 类型（`src/db/caseDomain.ts`）：
   - `kind: 'document' | 'hearing' | 'sms' | 'court_phone'`

2. 在 `collectCaseEvents()` 中新增"法院电话发现"事件：
   - 查询 `court_numbers` 表（按 `case_court` 关联）
   - 事件文本：`发现法院电话：${phone_number}（${department}）`
   - 时间：文书下载时间或号码创建时间

3. 更新 `listCaseTimeline()` 的 `objectType` 过滤：
   - 支持 `objectType: 'court_phone'`

**验收标准**：
- `TimelineEventV2.kind` 支持 `'court_phone'`
- `collectCaseEvents()` 正确聚合法院电话事件
- 时间轴过滤支持 `objectType: 'court_phone'`

---

### D14-5：案件详情法院电话展示
**角色**：Mary 前端  
**依赖**：D14-3, D14-4  
**优先级**：P1  
**预计工时**：1 天

**任务**：
1. 在 `CaseWorkspace.vue` 头部增加"法院电话"区块：
   - 显示电话列表（电话+部门+核实状态）
   - 未核实电话显示警告图标
   - "管理电话"按钮打开管理对话框

2. 电话管理对话框：
   - 表格显示电话列表（电话/部门/来源/置信度/状态）
   - 支持标记"已核实"、手动添加/编辑/删除电话
   - 来源显示：文书名称或"手动添加"

3. IPC 接口调用（需 preload.js 暴露）：
   - `courtListPhones(courtId)` — 列出法院电话
   - `courtAddPhone(input)` — 添加电话
   - `courtUpdatePhone(phoneId, updates)` — 更新电话
   - `courtDeletePhone(phoneId)` — 删除电话

**验收标准**：
- 案件工作区头部显示法院电话列表
- 电话标签显示电话号码、部门、核实状态
- 支持标记"已核实"、手动添加/编辑/删除电话
- 数据来源正确（按 `court_id` 过滤）

---

### D14-6：法院库电话管理增强
**角色**：Mary 前端  
**依赖**：D14-3  
**优先级**：P1  
**预计工时**：1 天

**任务**：
1. 在 `CourtLibrary.vue` 表格增加电话列：
   - 显示电话列表（多号码，带部门）
   - 无电话显示"—"

2. 编辑对话框增加电话管理区：
   - 复用 D14-5 的电话管理对话框逻辑
   - 支持添加/编辑/删除/核实电话

3. IPC 接口（与 D14-5 共用）：
   - `court:listPhones` — 列出法院电话
   - `court:addPhone` — 添加电话
   - `court:updatePhone` — 更新电话
   - `court:deletePhone` — 删除电话

**验收标准**：
- 法院库表格显示电话列表（多号码）
- 编辑对话框支持电话管理（添加/编辑/删除/核实）
- IPC 接口正常工作

---

### D14-7：集成测试与评审
**角色**：Tom 评审 + Jerry 测试  
**依赖**：D14-1..D14-6  
**优先级**：P1  
**预计工时**：1 天

**任务**：
1. Tom 评审：
   - 代码审查（后端+前端）
   - 检查 IPC 链路完整性
   - 检查类型声明同步
   - 检查幂等迁移正确性

2. Jerry 测试：
   - 单元测试：`ocrFullText()`、`extractCourtPhonesFromText()`
   - 集成测试：文书入库 → OCR → 电话提取 → 时间轴事件
   - 前端测试：电话展示、管理对话框

**验收标准**：
- Tom 评审通过（零 P0/P1）
- Jerry 测试通过（单元测试+集成测试）
- 真机复测清单已执行

---

## 三、依赖关系图

```
D14-1 (数据库迁移) ──┬──→ D14-2 (OCR 提取) ──→ D14-3 (电话提取) ──┬──→ D14-4 (时间轴) ──→ D14-5 (案件详情)
                     │                                              │
                     └──────────────────────────────────────────────┴──→ D14-6 (法院库)
                                                                          
D14-1..D14-6 ──→ D14-7 (测试与评审)
```

**可并行**：
- D14-5 与 D14-6（前端展示，不同组件）

**必须串行**：
- D14-2 依赖 D14-1
- D14-3 依赖 D14-1 + D14-2
- D14-4 依赖 D14-3
- D14-5 依赖 D14-3 + D14-4
- D14-6 依赖 D14-3
- D14-7 依赖 D14-1..D14-6

---

## 四、执行顺序

**波次 1（数据库基础，0.5 天）**：
- D14-1（Nick 后端）

**波次 2（OCR 核心，1 天）**：
- D14-2（Nick 后端）

**波次 3（电话提取，1 天）**：
- D14-3（Nick 后端）

**波次 4（时间轴+前端，1.5 天）**：
- D14-4（Nick 后端）
- D14-5（Mary 前端，依赖 D14-3 + D14-4）
- D14-6（Mary 前端，依赖 D14-3，可与 D14-5 并行）

**波次 5（测试与评审，1 天）**：
- D14-7（Tom 评审 + Jerry 测试）

**总计**：7 卡，预计 5 天。

---

## 五、挂账项

1. **OCR 成本控制**
   - 视觉模型调用按 token 计费，需要监控月度调用量
   - 建议在设置中增加"OCR 月度统计"（调用次数、预估费用）
   - 当前通过 `content_hash` 去重避免重复调用

2. **电话核实机制**
   - 提取的电话需要人工核实（置信度标记），暂不自动外呼
   - 未来可集成"一键拨打"功能（调用系统拨号器）

3. **LLM 确认的电话过滤**
   - 如何防止误提取律所电话、当事人电话？
   - 可在 LLM prompt 中明确："只提取法院官方电话，不包括律所、当事人电话"
   - 置信度标记：正则匹配 0.7，LLM 确认 0.9

4. **电话格式归一化**
   - 座机格式：`0\d{2,3}-\d{7,8}`（如 010-12345678、0871-1234567）
   - 是否需要支持分机号？（如 010-12345678-123）
   - 当前设计不支持分机号，如需支持可扩展正则

---

## 六、真机复测清单

1. **OCR 触发**
   - 上传新文书 → 自动触发 OCR → `ocr_text` 字段存储全量文本
   - 上传相同哈希文书 → 跳过 OCR（复用结果）
   - 手动点击"OCR 识别"按钮 → 重新触发 OCR

2. **电话提取**
   - OCR 完成后 → 自动提取法院电话 → 存入 `court_numbers`
   - 案件详情显示法院电话列表
   - 标记"已核实" → 状态更新

3. **时间轴事件**
   - 法院电话发现 → 时间轴显示"发现法院电话"事件
   - 时间轴过滤 → 支持 `objectType: 'court_phone'`

4. **法院库管理**
   - 法院库表格显示电话列表
   - 编辑对话框 → 添加/编辑/删除电话

---

**文档结束**
