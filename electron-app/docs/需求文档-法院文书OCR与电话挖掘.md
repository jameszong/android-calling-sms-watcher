# 需求文档：法院文书 OCR 与电话挖掘

**文档版本**：v1.0  
**创建日期**：2026-10-21  
**状态**：待用户裁决关键设计决策

---

## 一、需求背景与目标

### 1.1 业务场景
律师在处理法院诉讼案件时，会收到各类法院文书（受理通知书、传票、缴费通知书等）。这些文书中通常包含法院的联系电话（座机号码），对于后续联系法院、确认开庭信息、催办案件等至关重要。

### 1.2 核心需求
1. **文书 OCR 全量文本提取**：对法院文书进行 OCR 识别，将其中文字内容序列化存储
2. **法院电话智能提取**：从 OCR 文本中挖掘法院电话号码（座机格式）
3. **电话信息结构化存储**：记录电话号码、所属部门、来源文书、置信度等元数据
4. **案件详情展示**：在案件工作区显示关联法院的电话列表
5. **时间轴事件**：将"发现法院电话"作为事件记录在案件时间轴中
6. **法院库管理增强**：在法院库中支持多号码管理（添加/编辑/删除/核实）

### 1.3 价值主张
- **自动化**：减少手动录入法院电话的工作量
- **可追溯**：每个电话号码标注来源文书和置信度
- **可核实**：支持人工核实机制，确保数据质量
- **上下文关联**：电话与案件、法院、文书多维度关联

---

## 二、现状分析（基于代码探索验证）

### 2.1 已有能力（已验证）

**✅ AI 视觉模型 OCR（`src/aiPdf.ts`）**
- 已封装豆包/OpenAI 兼容接口（`requestVisionJson` 函数，第 89 行）
- 支持 PDF 首页渲染为 base64 PNG（`pdfPageToBase64`，第 39 行）
- 现有能力：开庭四要素提取、案号提取、交费信息提取
- 配置来源：用户在设置中自配 API Key（符合架构宪法①本地化要求）

**✅ 文书处理链路**
- 下载：`courtPdfDownloader.js`（zxfw.court.gov.cn 直连 API）
- 上传：`legalDocUpload.js`（拖拽/选择/批量）
- 入库：`documentService.ts`（哈希去重、分类、归档）
- 分类：`classifier/documentClassifier.ts`（关键词规则 + 学习规则）

**✅ 法院信息存储（已验证 Schema）**
- `court` 表：法院主数据（name/phone/address/note 等，`schema.ts` 第 317-329 行）
- `court_numbers` 表：号码级法院绑定（用于短信归案，`schema.ts` 第 485-492 行）
- 注意：`court.phone` 是单一字段，只能存一个电话

**✅ 时间轴机制（已验证实现）**
- `caseDomain.ts:collectCaseEvents`（第 2365 行）聚合三类事件：
  - `document`（文书，第 2383-2438 行）
  - `hearing`（开庭，第 2440-2465 行）
  - `sms`（短信，第 2467 行后）
- 事件类型定义：`TimelineEventV2.kind: 'document' | 'hearing' | 'sms'`（第 203-216 行）

**✅ 案件工作区（已验证组件）**
- `CaseWorkspace.vue` 显示审理法院信息（头部区域，第 83-95 行）
- 支持新建/关联法院、查看历史法院

**✅ 文书类型体系（已验证分类器）**
- `classifier/rules.ts` 定义 DocType（第 15-26 行）：
  - `acceptance`（受理通知书）
  - `summons`（传票）
  - `fee_notice`（交费通知书）
  - 等 13 种类型
- 关键词映射（第 115-128 行）

### 2.2 现有缺口（已验证）

**❌ 文书 OCR 无全量文本提取**
- 现状：只提取案号、开庭信息、交费信息等结构化字段
- 缺失：`court_documents` 表无 `ocr_text` 字段存储全量文本（`database.js` 第 168-177 行建表语句）

**❌ 法院电话无自动提取机制**
- 现状：`court.phone` 是手动录入的单一字段
- 缺失：无 OCR 文本挖掘 → 电话提取 → 结构化存储的链路

**❌ 时间轴无"法院电话发现"事件**
- 现状：`TimelineEventV2.kind` 仅三种类型（第 207 行）
- 缺失：需扩展支持 `court_phone` 事件类型

**❌ 案件详情无法院电话展示区**
- 现状：`CaseWorkspace.vue` 头部只显示法院名称（第 83-95 行）
- 缺失：需新增电话列表区块（电话+部门+来源+置信度）

**❌ 法院库无多号码管理能力**
- 现状：`CourtLibrary.vue` 只显示单个 `phone` 字段（第 39-40 行）
- 缺失：需支持多号码列表视图（添加/编辑/删除/核实）

---

## 三、需求拆分（7 卡）

### D14-1：数据库迁移 - 文书 OCR 文本字段
**角色**：Nick 后端  
**依赖**：无  
**优先级**：P0

**任务**：
1. `court_documents` 表增加字段（幂等 ALTER，逐条 try/catch，遵循 `schema.ts` 的 `COURT_DOCUMENTS_ADD_COLUMNS` 模式，第 59-68 行）：
   ```sql
   ALTER TABLE court_documents ADD COLUMN ocr_text TEXT
   ALTER TABLE court_documents ADD COLUMN ocr_status TEXT DEFAULT 'pending'
   -- pending/processing/completed/failed
   ALTER TABLE court_documents ADD COLUMN ocr_model TEXT
   -- 如 "doubao-vision-pro-32k"
   ALTER TABLE court_documents ADD COLUMN ocr_at TEXT
   -- OCR 完成时间（datetime 格式）
   ```

2. 索引（可选，按需查询优化）：
   ```sql
   CREATE INDEX IF NOT EXISTS idx_court_documents_ocr_status 
     ON court_documents(ocr_status)
   ```

3. 更新 `DocumentRow` 接口（`src/db/types.ts` 第 90-124 行）：
   ```typescript
   export interface DocumentRow {
     // ... 现有字段 ...
     ocr_text?: string | null;
     ocr_status?: string | null;
     ocr_model?: string | null;
     ocr_at?: string | null;
   }
   ```

**验收标准**：
- 迁移幂等（重复执行不报错）
- `DocumentRow` 类型声明与新列同步
- 既有文书行 `ocr_status` 默认 `'pending'`

---

### D14-2：数据库迁移 - 法院电话表
**角色**：Nick 后端  
**依赖**：无  
**优先级**：P0

**任务**：
1. 新建 `court_phone` 表（`src/db/schema.ts`，遵循 `CREATE_COURT_NUMBERS_TABLE` 模式，第 485-492 行）：
   ```sql
   CREATE TABLE IF NOT EXISTS court_phone (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     court_id INTEGER NOT NULL REFERENCES court(id),
     phone_number TEXT NOT NULL,
     department TEXT,
     -- 如"立案庭"/"审判庭"/"执行局"/"财务室"
     source_doc_id INTEGER,
     -- 来源文书 ID（关联 court_documents.id）
     confidence REAL,
     -- 置信度（0-1）
     verified INTEGER DEFAULT 0,
     -- 是否已核实（0=未核实，1=已核实）
     note TEXT,
     created_at TEXT DEFAULT (datetime('now'))
   )
   ```

2. 唯一约束与索引：
   ```sql
   -- 同一法院+同一电话不重复
   CREATE UNIQUE INDEX IF NOT EXISTS idx_court_phone_unique 
     ON court_phone(court_id, phone_number)
   
   -- 按法院查询
   CREATE INDEX IF NOT EXISTS idx_court_phone_court 
     ON court_phone(court_id)
   ```

3. 定义行类型（`src/db/types.ts`）：
   ```typescript
   export interface CourtPhoneRow {
     id: number;
     court_id: number;
     phone_number: string;
     department: string | null;
     source_doc_id: number | null;
     confidence: number | null;
     verified: number;
     note: string | null;
     created_at: string;
   }
   ```

**设计决策**：
- **为何新建 `court_phone` 表而不是复用 `court_numbers`？**
  - `court_numbers` 定位是"短信归案号码绑定"（语义：这号是哪个法院的，第 471-483 行注释）
  - `court_phone` 定位是"法院部门电话"（语义：这法院的这部门电话是多少）
  - 两者语义不同，混用会导致查询复杂度和语义模糊

**验收标准**：
- 表结构与索引创建成功
- 唯一约束生效（同法院+同电话不重复插入）
- `CourtPhoneRow` 类型声明完整

---

### D14-3：文书 OCR 全量文本提取
**角色**：Nick 后端  
**依赖**：D14-1  
**优先级**：P0

**任务**：
1. 新增 `ocrFullText()` 函数（`src/aiPdf.ts`，遵循 `extractCaseNumberFromPdf` 模式，第 200-228 行）：
   ```typescript
   export async function ocrFullText(
     pdfPath: string,
     config: VisionApiConfig,
   ): Promise<{ success: boolean; text?: string; error?: string }>
   ```
   - 调用视觉模型提取全量文本（复用 `requestVisionJson`，第 89-165 行）
   - Prompt 设计：
     ```
     你是一个法院文书 OCR 助手。请从这张图片中精确提取所有文字内容，
     保持原始段落结构，以纯文本格式返回（不要 JSON，不要 markdown）。
     ```
   - 返回纯文本字符串

2. 触发时机（**待用户裁决**，见第六节设计决策）：
   - **建议方案 C**：按文书类型选择性触发
     - 自动触发：`acceptance`（受理通知书）、`summons`（传票）、`fee_notice`（交费通知书）
     - 手动触发：其他文书（用户点击"OCR 识别"按钮）
   - 理由：自动触发成本高（视觉模型按 token 计费），优先对含电话概率高的文书类型自动触发

3. 更新 `court_documents` 表：
   ```typescript
   db.prepare(`
     UPDATE court_documents 
        SET ocr_text = ?, ocr_status = 'completed', 
            ocr_model = ?, ocr_at = datetime('now')
      WHERE id = ?
   `).run(text, config.model, docId);
   ```

4. IPC 接口（`src/main.js`，遵循 `extractHearingFromPdf` 模式，第 1554-1559 行）：
   ```javascript
   ipcMain.handle('documents:ocrFullText', async (_event, docId) => {
     const doc = db.prepare('SELECT * FROM court_documents WHERE id = ?').get(docId);
     if (!doc) return { success: false, error: '文书不存在' };
     if (doc.ocr_status === 'completed') {
       return { success: true, text: doc.ocr_text, cached: true };
     }
     // 调用 ocrFullText()
     const result = await ocrFullText(doc.file_path, loadVisionApiConfig());
     if (result.success) {
       db.prepare(`
         UPDATE court_documents 
            SET ocr_text = ?, ocr_status = 'completed', 
                ocr_model = ?, ocr_at = datetime('now')
          WHERE id = ?
       `).run(result.text, loadVisionApiConfig().model, docId);
       return { success: true, text: result.text };
     }
     db.prepare(`
       UPDATE court_documents 
          SET ocr_status = 'failed', ocr_at = datetime('now')
        WHERE id = ?
     `).run(docId);
     return { success: false, error: result.error };
   });
   ```

5. 前端触发入口（`DocumentsPage.vue` 或文书详情页）：
   - 增加"OCR 识别"按钮（仅对非自动触发类型的文书显示）
   - 调用 `electronAPI.documentsOcrFullText(docId)`

**验收标准**：
- `ocrFullText()` 函数可正确调用视觉模型并返回纯文本
- 文书入库后，自动/手动触发 OCR，`ocr_text` 字段存储全量文本
- `ocr_status` 状态正确更新（pending/processing/completed/failed）
- IPC 接口可正常调用

---

### D14-4：法院电话提取与存储
**角色**：Nick 后端  
**依赖**：D14-2, D14-3  
**优先级**：P0

**任务**：
1. 新增 `extractCourtPhonesFromText()` 函数（新建 `src/phoneExtractor.ts`）：
   ```typescript
   export interface ExtractedPhone {
     phoneNumber: string;
     department: string | null;
     confidence: number;
   }
   
   export function extractCourtPhonesFromText(
     ocrText: string,
     docType: string,
   ): ExtractedPhone[]
   ```

2. 电话提取逻辑（**待用户裁决**，见第六节设计决策）：
   - **建议方案 B**：正则初筛 + LLM 确认
     - **Step 1**：正则匹配座机格式
       ```typescript
       const phoneRegex = /0\d{2,3}-\d{7,8}/g;
       const matches = ocrText.match(phoneRegex) || [];
       ```
     - **Step 2**（可选增强）：LLM 辅助确认（防止误提取律所电话）
       - 调用 `requestVisionJson()` 或文本模型确认电话号码是否属于法院
       - 置信度：正则匹配 0.7，LLM 确认 0.9

3. 部门推断逻辑（根据文书类型，参考 `classifier/rules.ts` 第 32-42 行的 `DOC_TYPE_TITLES`）：
   ```typescript
   const DEPARTMENT_BY_DOC_TYPE: Record<string, string> = {
     acceptance: '立案庭',
     summons: '审判庭',
     fee_notice: '财务室',
     // 其他类型可根据实际文书内容扩展
   };
   
   const department = DEPARTMENT_BY_DOC_TYPE[docType] || null;
   ```

4. 写入 `court_phone` 表（去重）：
   ```typescript
   export function saveCourtPhones(
     db: DB,
     courtId: number,
     phones: ExtractedPhone[],
     sourceDocId: number,
   ): void {
     const insert = db.prepare(`
       INSERT OR IGNORE INTO court_phone 
         (court_id, phone_number, department, source_doc_id, confidence)
       VALUES (?, ?, ?, ?, ?)
     `);
     
     for (const phone of phones) {
       insert.run(
         courtId,
         phone.phoneNumber,
         phone.department,
         sourceDocId,
         phone.confidence,
       );
     }
   }
   ```

5. 触发时机：
   - 在 D14-3 的 OCR 完成后自动触发
   - 仅对 `ocr_status === 'completed'` 且 `court_id` 已关联的文书执行

6. IPC 接口（可选，供手动触发或重新提取）：
   ```javascript
   ipcMain.handle('documents:extractPhones', async (_event, docId) => {
     const doc = db.prepare('SELECT * FROM court_documents WHERE id = ?').get(docId);
     if (!doc || !doc.ocr_text) {
       return { success: false, error: '文书未 OCR 或不存在' };
     }
     if (!doc.case_id) {
       return { success: false, error: '文书未归案' };
     }
     // 获取 court_id（通过 case_court 表，参考 schema.ts 第 341-353 行）
     const courtRow = db.prepare(`
       SELECT court_id FROM case_court WHERE case_id = ? AND is_current = 1
     `).get(doc.case_id);
     if (!courtRow) {
       return { success: false, error: '案件未关联法院' };
     }
     
     const phones = extractCourtPhonesFromText(doc.ocr_text, doc.doc_type);
     saveCourtPhones(db, courtRow.court_id, phones, docId);
     return { success: true, count: phones.length };
   });
   ```

**验收标准**：
- 从 OCR 文本中正确提取座机格式电话号码
- 根据文书类型推断部门
- 写入 `court_phone` 表，同法院+同电话不重复
- 置信度标记正确（正则 0.7，LLM 确认 0.9）

---

### D14-5：时间轴事件扩展
**角色**：Nick 后端  
**依赖**：D14-2, D14-4  
**优先级**：P1

**任务**：
1. 扩展 `TimelineEventV2` 类型（`src/db/caseDomain.ts` 第 203-216 行）：
   ```typescript
   export interface TimelineEventV2 {
     at: string;
     epoch_ms: number | null;
     kind: 'document' | 'hearing' | 'sms' | 'court_phone'; // 新增
     case_number_id: number | null;
     case_number_label: string;
     court_name: string | null;
     text: string;
     ref_kind: string;
     ref_id: number;
   }
   ```

2. 在 `collectCaseEvents()` 中新增"法院电话发现"事件（第 2365 行后，参考文书事件第 2383-2438 行）：
   ```typescript
   // 4) 法院电话
   const phoneRows = db.prepare(`
     SELECT cp.id, cp.phone_number, cp.department, cp.created_at, cp.source_doc_id,
            cd.download_time
       FROM court_phone cp
       JOIN case_court cc ON cc.court_id = cp.court_id
       LEFT JOIN court_documents cd ON cd.id = cp.source_doc_id
      WHERE cc.case_id = ? AND cc.is_current = 1
   `).all(caseId) as Array<{
     id: number;
     phone_number: string;
     department: string | null;
     created_at: string;
     source_doc_id: number | null;
     download_time: string | null;
   }>;
   
   for (const p of phoneRows) {
     const deptText = p.department ? `（${p.department}）` : '';
     events.push({
       at: '',
       epoch_ms: toEpochMs(p.download_time || p.created_at),
       kind: 'court_phone',
       case_number_id: null, // 或从 source_doc_id 推断
       case_number_label: '诉前', // 或从文书推断
       court_name: currentCourtName,
       text: `发现法院电话：${p.phone_number}${deptText}`,
       ref_kind: 'court_phone',
       ref_id: p.id,
     });
   }
   ```

3. 更新 `listCaseTimeline()` 的 `objectType` 过滤（第 2524-2528 行）：
   ```typescript
   if (input?.objectType) {
     const kind = input.objectType as TimelineEventV2['kind'];
     if (kind !== 'document' && kind !== 'hearing' && kind !== 'sms' && kind !== 'court_phone') {
       return err('objectType 非法');
     }
     events = events.filter((e) => e.kind === kind);
   }
   ```

**验收标准**：
- `TimelineEventV2.kind` 支持 `'court_phone'`
- `collectCaseEvents()` 正确聚合法院电话事件
- 事件文本格式：`发现法院电话：${phone_number}（${department}）`
- 时间轴过滤支持 `objectType: 'court_phone'`

---

### D14-6：案件详情法院电话展示
**角色**：Mary 前端  
**依赖**：D14-2, D14-4, D14-5  
**优先级**：P1

**任务**：
1. 在 `CaseWorkspace.vue` 头部增加"法院电话"区块（审理法院区下方，第 95 行后）：
   ```vue
   <!-- 法院电话区 -->
   <div class="hdr-line" v-if="courtPhones.length">
     <span class="lbl">法院电话：</span>
     <el-tag 
       v-for="phone in courtPhones" 
       :key="phone.id" 
       size="small"
       :type="phone.verified ? 'success' : 'warning'"
     >
       {{ phone.phone_number }}
       <span v-if="phone.department" class="muted">（{{ phone.department }}）</span>
       <el-tooltip 
         v-if="!phone.verified" 
         content="未核实电话，请确认后标记" 
         placement="top"
       >
         <el-icon style="margin-left: 4px"><Warning /></el-icon>
       </el-tooltip>
     </el-tag>
     <el-button size="small" plain @click="openPhoneManageDialog">管理电话</el-button>
   </div>
   ```

2. 数据来源（store 或直接在组件中调用 IPC）：
   ```typescript
   const courtPhones = ref<CourtPhoneRow[]>([]);
   
   async function loadCourtPhones() {
     if (!currentCourt.value?.court_id) return;
     courtPhones.value = await electronAPI.courtListPhones(currentCourt.value.court_id);
   }
   ```

3. 电话管理对话框（支持标记"已核实"、手动添加/编辑）：
   ```vue
   <el-dialog v-model="phoneDlg.visible" title="法院电话管理" width="600px">
     <el-table :data="courtPhones" size="small">
       <el-table-column prop="phone_number" label="电话号码" width="140" />
       <el-table-column prop="department" label="部门" width="120" />
       <el-table-column label="来源" min-width="160">
         <template #default="{ row }">
           <span v-if="row.source_doc_id">文书 #{{ row.source_doc_id }}</span>
           <span v-else>手动添加</span>
         </template>
       </el-table-column>
       <el-table-column label="置信度" width="100">
         <template #default="{ row }">
           {{ row.confidence ? (row.confidence * 100).toFixed(0) + '%' : '-' }}
         </template>
       </el-table-column>
       <el-table-column label="状态" width="100">
         <template #default="{ row }">
           <el-tag :type="row.verified ? 'success' : 'warning'" size="small">
             {{ row.verified ? '已核实' : '未核实' }}
           </el-tag>
         </template>
       </el-table-column>
       <el-table-column label="操作" width="180">
         <template #default="{ row }">
           <el-button 
             v-if="!row.verified" 
             size="small" 
             type="success"
             @click="verifyPhone(row.id)"
           >
             标记已核实
           </el-button>
           <el-button size="small" @click="editPhone(row)">编辑</el-button>
           <el-button size="small" type="danger" @click="deletePhone(row.id)">删除</el-button>
         </template>
       </el-table-column>
     </el-table>
     
     <el-button plain @click="addPhone" style="margin-top: 12px">＋ 手动添加电话</el-button>
   </el-dialog>
   ```

4. IPC 接口调用（需 preload.js 暴露，参考第 268-269 行的 `courtList`/`courtSave` 模式）：
   ```javascript
   // preload.js
   courtListPhones: (courtId) => ipcRenderer.invoke('court:listPhones', courtId),
   courtAddPhone: (input) => ipcRenderer.invoke('court:addPhone', input),
   courtUpdatePhone: (phoneId, updates) => ipcRenderer.invoke('court:updatePhone', phoneId, updates),
   courtDeletePhone: (phoneId) => ipcRenderer.invoke('court:deletePhone', phoneId),
   ```

**验收标准**：
- 案件工作区头部显示法院电话列表
- 电话标签显示电话号码、部门、核实状态
- 支持标记"已核实"、手动添加/编辑/删除电话
- 数据来源正确（按 `court_id` 过滤）

---

### D14-7：法院库电话管理增强
**角色**：Mary 前端  
**依赖**：D14-2, D14-4  
**优先级**：P1

**任务**：
1. 在 `CourtLibrary.vue` 增加电话列表视图（表格新增列或展开行，第 39-40 行后）：
   ```vue
   <el-table-column label="电话" min-width="200">
     <template #default="{ row }">
       <div v-if="row.phones && row.phones.length">
         <el-tag 
           v-for="phone in row.phones" 
           :key="phone.id" 
           size="small"
           style="margin-right: 4px"
         >
           {{ phone.phone_number }}
           <span v-if="phone.department" class="muted">（{{ phone.department }}）</span>
         </el-tag>
       </div>
       <span v-else class="muted">—</span>
     </template>
   </el-table-column>
   ```

2. 编辑对话框增加电话管理区（复用 D14-6 的电话管理对话框逻辑，第 95-97 行 phone 字段扩展）

3. 新增 IPC 接口（与 D14-6 共用）：
   ```javascript
   // src/main.js
   ipcMain.handle('court:listPhones', (_event, courtId) => {
     const db = openDb();
     try {
       return db.prepare(`
         SELECT cp.*, cd.document_name AS source_doc_name
           FROM court_phone cp
           LEFT JOIN court_documents cd ON cd.id = cp.source_doc_id
          WHERE cp.court_id = ?
          ORDER BY cp.verified DESC, cp.confidence DESC, cp.created_at DESC
       `).all(courtId);
     } finally {
       db.close();
     }
   });
   
   ipcMain.handle('court:addPhone', (_event, input) => {
     const db = openDb();
     try {
       const { courtId, phoneNumber, department, sourceDocId, confidence } = input;
       const result = db.prepare(`
         INSERT OR IGNORE INTO court_phone 
           (court_id, phone_number, department, source_doc_id, confidence)
         VALUES (?, ?, ?, ?, ?)
       `).run(courtId, phoneNumber, department, sourceDocId || null, confidence || 1.0);
       return { success: result.changes > 0 };
     } finally {
       db.close();
     }
   });
   
   ipcMain.handle('court:updatePhone', (_event, phoneId, updates) => {
     const db = openDb();
     try {
       const fields = [];
       const values = [];
       if (updates.department !== undefined) {
         fields.push('department = ?');
         values.push(updates.department);
       }
       if (updates.verified !== undefined) {
         fields.push('verified = ?');
         values.push(updates.verified ? 1 : 0);
       }
       if (updates.note !== undefined) {
         fields.push('note = ?');
         values.push(updates.note);
       }
       if (fields.length === 0) return { success: false, error: '无更新字段' };
       values.push(phoneId);
       const result = db.prepare(`
         UPDATE court_phone SET ${fields.join(', ')} WHERE id = ?
       `).run(...values);
       return { success: result.changes > 0 };
     } finally {
       db.close();
     }
   });
   
   ipcMain.handle('court:deletePhone', (_event, phoneId) => {
     const db = openDb();
     try {
       const result = db.prepare('DELETE FROM court_phone WHERE id = ?').run(phoneId);
       return { success: result.changes > 0 };
     } finally {
       db.close();
     }
   });
   ```

4. preload.js 暴露接口（与 D14-6 共用）

**验收标准**：
- 法院库表格显示电话列表（多号码）
- 编辑对话框支持电话管理（添加/编辑/删除/核实）
- IPC 接口正常工作

---

## 四、依赖关系图

```
D14-1 (文书 OCR 字段) ──┐
                        ├──→ D14-3 (OCR 全量提取) ──→ D14-4 (电话提取) ──┐
D14-2 (法院电话表) ─────┘                                                │
                                                                          ├──→ D14-6 (案件详情展示)
                                                                          │
                                                              D14-5 (时间轴) ──┘
                                                                          
D14-2 + D14-4 ──→ D14-7 (法院库增强)
```

**可并行**：
- D14-1 与 D14-2（数据库迁移）
- D14-6 与 D14-7（前端展示）

**必须串行**：
- D14-3 依赖 D14-1
- D14-4 依赖 D14-2 + D14-3
- D14-5 依赖 D14-4
- D14-6 依赖 D14-2 + D14-4 + D14-5
- D14-7 依赖 D14-2 + D14-4

---

## 五、执行顺序建议

**波次 1（数据库基础，1 天）**：
- D14-1 + D14-2（并行，Nick 后端）

**波次 2（后端核心，1-2 天）**：
- D14-3（OCR 全量提取，Nick 后端）

**波次 3（后端核心，1 天）**：
- D14-4（电话提取，Nick 后端）

**波次 4（后端+前端并行，2 天）**：
- D14-5（时间轴，Nick 后端）
- D14-6（案件详情，Mary 前端）
- D14-7（法院库，Mary 前端）

**总计**：7 卡，预计 5-6 天。

---

## 六、关键设计决策（待用户裁决）

| 决策点 | 选项 | 建议 | 理由 |
|--------|------|------|------|
| **OCR 触发时机** | A. 文书入库自动触发<br>B. 用户手动点击<br>C. 按文书类型选择性触发 | **C** | 自动触发成本高（视觉模型按 token 计费）；建议对"受理通知书/传票/缴费通知书"自动触发，其他文书手动 |
| **法院电话表** | A. 新建 `court_phone` 表<br>B. 复用 `court_numbers` 表（扩字段） | **A** | `court_numbers` 定位是"短信归案号码绑定"，语义不同；新表更清晰 |
| **电话提取方法** | A. 纯正则<br>B. 正则+LLM<br>C. 纯 LLM | **B** | 纯正则误报高（如把律所电话当法院）；正则初筛+LLM 确认文书类型推断部门 |
| **OCR 模型** | A. 复用现有豆包视觉模型<br>B. 新增专用 OCR 模型配置 | **A** | 现有 `aiPdf.ts` 已封装豆包接口，复用成本低；用户自配 API Key 即可 |
| **部门推断方法** | A. 纯文书类型映射<br>B. LLM 从文本中提取部门 | **A** | 简单可靠，文书类型与部门对应关系固定；LLM 提取增加成本且收益有限 |

---

## 七、挂账项

1. **OCR 成本控制**
   - 视觉模型调用按 token 计费，需要监控月度调用量
   - 建议在设置中增加"OCR 月度统计"（调用次数、预估费用）
   - 可考虑对用户未主动使用的文书类型不自动 OCR

2. **电话核实机制**
   - 提取的电话需要人工核实（置信度标记），暂不自动外呼
   - 未来可集成"一键拨打"功能（调用系统拨号器）

3. **多法院电话**
   - 一个法院可能有多个电话（立案庭/执行局/书记员），需要支持多号码
   - 当前设计已支持（`court_phone` 表一对多）

4. **OCR 文本存储大小**
   - 长文书 OCR 文本可能较大（数十 KB），考虑压缩或截断策略
   - 当前 SQLite TEXT 类型无长度限制，暂不需特殊处理
   - 如未来存储压力大，可考虑压缩（zlib）或只存关键段落

5. **电话格式归一化**
   - 座机格式：`0\d{2,3}-\d{7,8}`（如 010-12345678、0871-1234567）
   - 是否需要支持分机号？（如 010-12345678-123）
   - 当前设计不支持分机号，如需支持可扩展正则

6. **LLM 确认的电话过滤**
   - 如何防止误提取律所电话、当事人电话？
   - 可在 LLM prompt 中明确："只提取法院官方电话，不包括律所、当事人电话"
   - 置信度标记：正则匹配 0.7，LLM 确认 0.9

---

## 八、验收标准

1. ✅ 文书入库后，自动/手动触发 OCR，`ocr_text` 字段存储全量文本
2. ✅ 从 OCR 文本中提取法院电话，存入 `court_phone` 表
3. ✅ 案件详情显示法院电话列表（电话+部门+来源+置信度）
4. ✅ 时间轴显示"法院电话发现"事件
5. ✅ 法院库可管理电话（添加/编辑/删除/核实）

---

## 九、测试用例建议

### D14-3：OCR 全量提取测试
- Mock 视觉模型响应（返回纯文本）
- 测试 `ocrFullText()` 函数正确调用并返回文本
- 测试 `ocr_status` 状态更新（pending → processing → completed/failed）

### D14-4：电话提取测试
- 正则匹配测试（座机格式）：
  - 输入：`"法院电话：010-12345678，请联系立案庭。"`
  - 输出：`[{ phoneNumber: '010-12345678', department: '立案庭', confidence: 0.7 }]`
- 部门推断测试（根据文书类型）：
  - 输入：`docType = 'acceptance'`
  - 输出：`department = '立案庭'`
- 去重测试（同法院+同电话不重复插入）

### D14-5：时间轴事件测试
- 测试 `collectCaseEvents()` 正确聚合法院电话事件
- 测试事件文本格式：`发现法院电话：010-12345678（立案庭）`
- 测试 `objectType: 'court_phone'` 过滤

### D14-6：前端展示测试
- Vue 组件单元测试（电话列表渲染）
- 测试电话管理对话框（添加/编辑/删除/核实）

### D14-7：法院库管理测试
- IPC 接口测试（`court:listPhones`、`court:addPhone`、`court:updatePhone`、`court:deletePhone`）

---

## 十、附录

### 相关文件路径
- 数据库 Schema：`src/db/schema.ts`、`src/database.js`
- AI/OCR：`src/aiPdf.ts`
- 文书处理：`src/courtPdfDownloader.js`、`src/legalDocUpload.js`、`src/db/documentService.ts`
- 时间轴：`src/db/caseDomain.ts:collectCaseEvents`
- 前端案件：`src/components/CaseWorkspace.vue`
- 前端法院：`src/components/CourtLibrary.vue`
- IPC 注册：`src/main.js`
- preload 暴露：`src/preload.js`
- 类型声明：`src/types.d.ts`（渲染层镜像类型）

### 数据库表结构变更摘要

**`court_documents` 表新增列**：
```sql
ocr_text TEXT
ocr_status TEXT DEFAULT 'pending'
ocr_model TEXT
ocr_at TEXT
```

**新建 `court_phone` 表**：
```sql
CREATE TABLE court_phone (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  court_id INTEGER NOT NULL REFERENCES court(id),
  phone_number TEXT NOT NULL,
  department TEXT,
  source_doc_id INTEGER,
  confidence REAL,
  verified INTEGER DEFAULT 0,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
)
```

### IPC 接口清单
- `documents:ocrFullText(docId)` - OCR 全量文本提取
- `documents:extractPhones(docId)` - 从文书提取法院电话（可选）
- `court:listPhones(courtId)` - 列出法院电话
- `court:addPhone(input)` - 添加法院电话
- `court:updatePhone(phoneId, updates)` - 更新法院电话
- `court:deletePhone(phoneId)` - 删除法院电话

### 类型声明更新
**`src/db/types.ts`**：
```typescript
export interface DocumentRow {
  // ... 现有字段 ...
  ocr_text?: string | null;
  ocr_status?: string | null;
  ocr_model?: string | null;
  ocr_at?: string | null;
}

export interface CourtPhoneRow {
  id: number;
  court_id: number;
  phone_number: string;
  department: string | null;
  source_doc_id: number | null;
  confidence: number | null;
  verified: number;
  note: string | null;
  created_at: string;
}

export interface TimelineEventV2 {
  // ... 现有字段 ...
  kind: 'document' | 'hearing' | 'sms' | 'court_phone';
}
```

**`src/types.d.ts`**（渲染层镜像类型）：
```typescript
// 同步更新 CourtDocumentRow（增加 ocr_text 等字段）
// 新增 CourtPhoneRow 接口
```

---

**文档结束**
