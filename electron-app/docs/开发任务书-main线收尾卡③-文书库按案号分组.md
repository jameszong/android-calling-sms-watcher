# 开发任务书 · main 线收尾卡③：文书库「按案号分组」视图恢复

> 战场：`D:/android-calling-sms-watcher/electron-app`（main worktree）。
> 基点：main @49d5747（卡② 收口后）。基线：**18w / 92f / 2434 passed + 1 skip**。
> 串行：③a（Nick 后端）→ ③b（Mary 前端）。每卡独立走 磁盘核验 → Jerry 取证+门禁 → Tom 大卡评审 → James 五门禁 ×2 → commit。

## 1. 背景与取证

1. 用户真机评审指认回归：文书库没有和老版本一样「按照案件号集中显示」。老版本分组视图（一案号一卡片、可展开看组内文书、未识别案号独立 tab）在 ③b（2026-09-18，commit 83e8f20）被替换为 `DocumentsPage.vue` 的单一平铺表格，同时 `getCourtDocumentGroups / getCourtDocumentsByCaseNumber / searchCourtDocumentsByCaseNumber` 三个分组 IPC 通道被 parity 摘除（`src/main.js:1246-1247` 注释钉记）。
2. 老版本形态（`git show '83e8f20^:electron-app/src/App.vue'`）：
   - 模板 :505-565：`el-tabs`（全部案号 / 未识别案号(N)）；「全部案号」= `el-card v-for` 分组卡（▸ 箭头 + ⚖️ 案号 + `N 份` tag + 最近文书 + 所在文件夹按钮，展开后组内文书行：打开/所在文件夹/编辑/删除）；「未识别案号」= 文书卡片网格（打开/所在文件夹/自动归档/手动归类/编辑/删除）。
   - 脚本 :2329-2355 / :2486-2490：`getCourtDocumentGroups(200)` 后**对每个组立即** `loadGroupDocs`（eager N+1 IPC），默认展开第一组；`visibleCourtDocGroups` 过滤掉 `'未识别案号'` 串。
   - SQL（`83e8f20^` database.js:1689-1723）：
     `SELECT COALESCE(NULLIF(case_number,''),'未识别案号') AS case_number, COUNT(*) AS count, MAX(download_time) AS last_download FROM court_documents GROUP BY COALESCE(NULLIF(case_number,''),'未识别案号') ORDER BY last_download DESC LIMIT ?`
   - CSS :3204-3357（.court-doc-cards/.court-doc-card* 与 .court-case-* 两块，本任务书 §4-6 全文给出，③b 原样移植进 scoped style）。【校准（③b 收口）：尾范围短 1 行——老版 `.court-case-doc-actions` 收尾 `}` 实在 :3358（:3357 为最后属性 `flex-shrink: 0;`），实现含该 `}`，机械 diff 逐字节 148/148】
3. 现有读面（不可破坏）：`documentService.queryDocuments`（court_documents 行读唯一通道，`documents:query`）+ `countDocuments`（`documents:count`）；`stores/documents.ts` 是渲染层唯一读面；`DocumentsPage.vue` 平铺表格 + 工具栏筛选 + 前端分页（③b 收口 P1 成果，保留为二级视图）。

## 2. 口径裁决（James，2026-09-21）

- **A 组键**＝`case_number` 原始串（写入侧零归一是事实，分组口径不得另做归一第二出处）。
- **B 未识别组**＝`case_number IS NULL OR case_number = ''`（老版本 COALESCE(NULLIF) 口径，用户要求「和老版本一样」，忠实还原）。service 返回该组 `case_number: null`，**显示串「未识别案号」归渲染层**（documentsDisplay 单一出口）。
- **C 排序**＝`ORDER BY last_download DESC`，`last_download = MAX(download_time)`（老版本逐字口径；download_time 为 TEXT，混格式行字典序漂移与 DOC_ORDER_BY_SQL 既有记账同口径，不特判）。
- **D limit**＝默认 `DOC_QUERY_DEFAULT_LIMIT`（200），与 `queryDocuments` 同款非负整数校验，非法返回 `{error}`。
- **E 组内行读**＝复用既有 `documents:query`（新参数 `caseNumberEmpty`），**不新开行读通道**（分组汇总才是一个新通道 `documents:groups`，行读仍唯一出处）。
- **F 双「未识别」不是同一件事**：分组视图的「未识别案号」＝**案号串空**（B，老口径）；平铺视图筛选/侧栏徽标的「未识别」＝`case_id IS NULL`（`UNLINKED_WHERE_SQL`，新口径）。两个概念各有一个出处，**不是**「一件事只允许一个出处」违例；UI 同名不同口径，复测清单 §6-8 明确可解释。评审者不得把二者当冲突处理。
- **G 分组视图与工具栏筛选解耦**：工具栏的关键词/来源/类型/归档项/归案三态/清空筛选/分页控件**只在 list 视图渲染**（分组视图下不出现）；批量下载/上传/校验文件位置/学习规则按钮两视图共用。不做跨视图自动切换。
- **H 惰性加载（有意偏离老版本）**：老版本页面加载即对**全部**组各发一次 IPC（eager N+1）是技术债，不继承。新行为＝首次展开才取该组行；**默认展开第一个有案号的组**（视觉默认与老版本一致）。写操作后（`afterWrite`）重置分组视图状态：清空组缓存 → 重拉 groups → 重新默认展开第一组（老版本 loadCourtDocGroups 的语义）。
- **I 组卡头「所在文件夹」**：取该组**已加载**首行的 `file_path` 目录；未加载时按钮隐藏。目录抽取纯函数 `docDirOf` 入 documentsDisplay（老版本 dirOf 同形）。打开动作复用既有 `store.revealFile`（在资源管理器中定位首行文件）——与老版本「直接打开目录」的微差为有意收敛到既有单一 shell 出口，记账不必修。
- **J 组内行操作集（忠实老版本）**：有案号组行＝打开/所在文件夹/编辑/删除；未识别 tab 卡片＝打开/所在文件夹/AI识别（autoArchive，带 loading）/手动归案/编辑/删除。全部复用 `DocumentsPage.vue` 既有 handler（`openRow/revealRow/openEditDialog/removeRow/autoArchiveRow/openAssignDialog`），零新增 IPC、零新增对话框。
- **K 视图默认值**＝`grouped`（用户诉求即默认按案号集中显示）。
- **L 组行 limit**＝200（常量 `DOC_GROUP_FETCH_LIMIT`，documentsDisplay，与 DOC_FETCH_LIMIT 同模式）。

## 3. ③a 规格（Nick · 后端，大卡）

**允许触碰文件（清单外一律不动）**：
1. `src/db/documentService.ts`
2. `src/main.js`（只加 1 个 handler，紧跟 `documents:count` 之后，~:2019）
3. `src/preload.js`（只加 1 行桥，紧跟 `documentsCount` 之后，~:282）
4. `src/types.d.ts`（3 处：顶部 documentService 类型 import 块 ~:54-59 加 `DocumentGroupRow as _DocumentGroupRow`；electronAPI 接口 `documentsCount` 成员 ~:452 之后加 `documentsGroups`；底部 declare global 别名区 ~:710-713 加 `type DocumentGroupRow = _DocumentGroupRow;`）
5. `test/db/documentsQuery.test.ts`（追加用例，夹具 `makeTempDb`/`insertDoc` 同文件既有约定）

**改动 1 · documentService.ts**：
- 新 SQL 常量（与 `UNLINKED_WHERE_SQL`/`DOC_ORDER_BY_SQL` 同区同模式，同文件单一出处）：
  - ~~`export const EMPTY_CASE_NUMBER_KEY_SQL = "COALESCE(NULLIF(case_number, ''))";`~~ **③a 校准（2026-09-21 James 终裁）**：上列字面值在 SQLite 非法（COALESCE 要求 ≥2 参，运行期 `wrong number of arguments to function COALESCE()`，Jerry 独立 in-memory 复现）；老版本用 COALESCE 的唯一理由＝第二参兜底串「未识别案号」，而口径 B 已把显示串移到渲染层 ⇒ 实现取语义逐字等价的合法形态 `export const EMPTY_CASE_NUMBER_KEY_SQL = "NULLIF(case_number, '')";`（分组键；NULL/'' → NULL，即老 SQL 第一参形态。见 §9 执行注记）
  - `export const EMPTY_CASE_NUMBER_WHERE_SQL = "(case_number IS NULL OR case_number = '')";`（queryDocuments 空案号条件）
- 新接口 `export interface DocumentGroupRow { case_number: string | null; count: number; last_download: string | null; }`（`case_number: null` = 未识别组，见口径 B）。
- 新函数 `export function queryDocumentGroups(limit?: number, dbPath?: string): DocumentGroupRow[] | DomainError`：
  - limit 校验同 `queryDocuments`（非负整数，否则 `{error: 'limit 必须为非负整数'}`），默认 `DOC_QUERY_DEFAULT_LIMIT`；
  - SQL：`SELECT ${EMPTY_CASE_NUMBER_KEY_SQL} AS case_number, COUNT(*) AS count, MAX(download_time) AS last_download FROM court_documents GROUP BY ${EMPTY_CASE_NUMBER_KEY_SQL} ORDER BY last_download DESC LIMIT ?`；
  - 短连接开闭同 `queryDocuments`（try/finally close）；空表返回 `[]`。
- `DocumentQueryOptions` 增 `caseNumberEmpty?: boolean;`（注释＝口径 B：案号串空，与 unlinked（case_id IS NULL）是不同概念）；`queryDocuments` 内：
  ```ts
  if (opts.caseNumberEmpty) {
    if (opts.caseNumber != null) return { error: 'caseNumber 与 caseNumberEmpty 不能同时指定' };
    conds.push(EMPTY_CASE_NUMBER_WHERE_SQL);
  }
  ```
  （置于 unlinked 条件之后、caseNumber 块之前；互斥判定在 limit/offset 校验之后即可。）

**改动 2 · main.js**（零逻辑薄转发，逐字同 documents:query 模式）：
```js
// main 线收尾卡③：文书库按案号分组汇总（任务书 §2-口径 A–D；行读仍唯一走 documents:query）
ipcMain.handle('documents:groups', async (_e, opts = {}) => {
  const { queryDocumentGroups } = await import('./db/documentService');
  return queryDocumentGroups(opts?.limit);
});
```

**改动 3 · preload.js**：`documentsGroups: (opts) => ipcRenderer.invoke('documents:groups', opts),`

**改动 4 · types.d.ts**：`documentsGroups: (opts?: { limit?: number }) => Promise<DocumentGroupRow[] | CaseDomainError>;`（声明形态对齐 `documentsQuery` 成员；若 service 返回 `DomainError` 与该声明结构性不兼容，以服务实际返回形状为准并在报告中说明）。

**改动 5 · 测试（表驱动，追加进 documentsQuery.test.ts）**，至少覆盖：
- `queryDocumentGroups`：同案号合并计数 / NULL 与 '' 合并进同一 null 组 / `last_download = MAX(download_time)` / 组间 `last_download DESC` 排序 / 默认 limit 200（种 201 个不同案号验证截断）/ 显式 limit / `limit: -1` → `{error}` / 空表 → `[]`；
- `queryDocuments({caseNumberEmpty: true})`：仅案号串空行（NULL 与 '' 都在）/ `total` 精确 / 与 `keyword` AND 叠加 / 与 `unlinked` AND 叠加（两口径交集）/ 与 `caseNumber` 同传 → `{error}`；
- 常量锁定：`EMPTY_CASE_NUMBER_KEY_SQL` / `EMPTY_CASE_NUMBER_WHERE_SQL` 逐字断言（防口径漂移）；
- 五层同步守卫（readSrc，ipcGuards 先例）：main.js `documents:groups` handler 存在且为单行 lambda 薄转发 / preload 桥存在 / types.d.ts 成员与全局别名存在。
- 用例数 10–14（以磁盘为准）；**不得弱化/删除既有用例**。

**③a 红线（禁触碰）**：`UNLINKED_WHERE_SQL`/`DOC_ORDER_BY_SQL`/`LEGACY_UNRECOGNIZED_GROUP_LABEL` 及 `queryDocuments:150` 的兼容映射（存量遗留，另卡处理）；database.js（本卡无 DB 变更——无新表/新列，纯读聚合）；既有 `documents:query`/`documents:count` 行为（`caseNumberEmpty` 缺省不改变任何现有调用形态）；main.js 其余 handler；stores/组件（③a 不动渲染层）。

**③a 验收**：五门禁全绿；lint 不新增 warning（基线 18w）；测试文件数不变（92f），用例 +N（N 以磁盘为准）；`git status` 恰 5 文件（4 M + 0 ??）。

## 4. ③b 规格（Mary · 前端，大卡）——③a commit 后派单

**允许触碰文件**：
1. `src/stores/documents.ts`（只加分组读面 + 接线，见下）
2. `src/components/documentsDisplay.ts`（新增纯函数/常量）
3. `src/components/DocumentsPage.vue`（加视图切换 + 分组视图模板 + scoped CSS 移植）
4. `test/components.documentsDisplay.test.ts`（追加纯函数用例）
5. `test/components.documentsGroupedView.test.ts`（**新文件**，readSrc 回归守卫）

**改动 1 · documentsDisplay.ts 新增**：
- `export const UNLINKED_GROUP_KEY = '__unlinked__';`（未识别组在前端 map 的键）
- `export const DOC_GROUP_FETCH_LIMIT = 200;`（口径 L）
- `export function groupKeyOf(g: DocumentGroupRow): string` — `g.case_number ?? UNLINKED_GROUP_KEY`（组键映射单一出处）
- `export function splitGroups(groups: DocumentGroupRow[]): { identified: DocumentGroupRow[]; unlinked: DocumentGroupRow | null }` — identified＝`case_number != null`（保持原序＝last_download DESC），unlinked＝`case_number == null` 的那组（至多一组）
- `export function groupHeaderLabel(g: DocumentGroupRow): string` — 有案号＝case_number；未识别＝`'未识别案号'`（显示串单一出处，口径 B）
- `export function lastDocNameOf(docs: DecoratedDocRow[]): string` — `docs[0] ? (docs[0].doc_title || docs[0].document_name || '(未命名)') : '-'`（组已按 DOC_ORDER_BY_SQL 排序，首行即最近）
- `export function docDirOf(fp: string | null | undefined): string` — 空 → `''`；剥最后一段路径（`/` 与 `\` 均处理）；老版本 dirOf 同形
- 全部零依赖纯函数，配表驱动测试。

**改动 2 · stores/documents.ts 新增（分组读面；`DocumentGroupRow` 用全局别名，不 import ../db/*）**：
- 状态：`groups = ref<DocumentGroupRow[]>([])`；`groupsLoading = ref(false)`；`groupDocs = reactive<Record<string, DecoratedDocRow[]>>({})`（键＝`groupKeyOf` 产物）；`groupDocsLoading = reactive<Record<string, boolean>>({})`；`expandedGroups = ref<string[]>([])`。
- `async loadGroups()`：`api.documentsGroups({})` → 成功则**先重置**（`groupDocs` 清空、`groupDocsLoading` 清空）再写 `groups`，并 `expandedGroups = [first identified key]`（无 identified 组则为 `[]`）；失败静默保旧值（同 refreshCounts 口径）。
- `async loadGroupDocs(key: string)`：`key === UNLINKED_GROUP_KEY` → `documentsQuery({ caseNumberEmpty: true, limit: DOC_GROUP_FETCH_LIMIT })`，否则 `documentsQuery({ caseNumber: key, limit: DOC_GROUP_FETCH_LIMIT })`；per-key loading 旗标；in-flight 去重（同 key 在途不重发）；`{error}` 静默保旧值。**已知边界（Jerry ③a 疑点 1，本卡不修）**：key 恰为 `LEGACY_UNRECOGNIZED_GROUP_LABEL` 字面值「未识别案号」（用户可经编辑对话框写入该串、归一正则不剥离）时，组行读会被 `queryDocuments:150` 兼容映射拦成未归案（case_id 空）行集，组头计数与展开行不符——按 identified 组走 caseNumber 分支理解即可，**不得写切换到 caseNumberEmpty 的特判防御**（会造口径第二出处）；根治吸收进 LEGACY 映射退役另卡（复测项 §6-9）。
- `toggleGroup(key: string)`：在 expanded 中则移除；不在则加入，且该组 docs 未加载时触发 `loadGroupDocs(key)`。
- 接线（只改两处既有函数体）：`refreshPage()` 的 `Promise.all([...])` 追加 `loadGroups()`；`afterWrite()` 末尾追加 `resetGroupView()`（＝`groups=[]`+`groupDocs` 清空+`groupDocsLoading` 清空+`expandedGroups=[]`）后 `void loadGroups()`（口径 H）。
- **禁触碰**：写族、attach/detach、suggestions、rules、`load()`/`buildDocumentQuery`/`DocFilterState`/平铺分页（③b 只**加**，不改既有读面行为）。

**改动 3 · DocumentsPage.vue**：
- `<script setup>`：`const viewMode = ref<'grouped' | 'list'>('grouped');`（口径 K）；import documentsDisplay 新增函数；不新增 watch（viewMode 不是 watch 源；分组数据全由 store 驱动）。
- 工具栏：linkState 三态 radio-group **之后**插入
  `<el-radio-group :model-value="viewMode" size="small" @update:model-value="(v: 'grouped'|'list') => viewMode = v"><el-radio-button value="grouped">按案号</el-radio-button><el-radio-button value="list">列表</el-radio-button></el-radio-group>`
  ；关键词输入/来源/类型/归档项/归案三态/清空筛选整段包进 `v-if="viewMode === 'list'"`（口径 G）。
- 主区：建议卡（suggestions）与 `store.error` alert **两视图共用、位置不动**；其后：
  ```
  <template v-if="viewMode === 'grouped'"> …分组视图… </template>
  <template v-else> …既有 el-table + doc-pager 原样… </template>
  ```
- 分组视图（忠实老版本结构 + 新数据接线）：
  - `el-tabs` 两 pane：
    1. 「全部案号」：`splitGroups(store.groups).identified` 逐组 `el-card class="court-case-card"`：
       - 头（`@click="store.toggleGroup(groupKeyOf(g))"`）：▸ 箭头（`class="{expanded: store.expandedGroups.includes(key)}"`）+ `⚖️ {{ g.case_number }}` + `<el-tag size="small" type="info">{{ g.count }} 份</el-tag>` + `最近文书：{{ lastDocNameOf(store.groupDocs[key] || []) }}` + 所在文件夹按钮（`@click.stop`，`v-if="(store.groupDocs[key] || []).length > 0"`，动作＝`revealRow(store.groupDocs[key][0])`，口径 I）；
       - 展开体（`el-collapse-transition` + `v-show`，`v-loading="!!store.groupDocsLoading[key]"`）：组内文书行（📄 + `docCellTitle` + status≠'completed' 时 danger tag + meta＝`formatDocSize · formatDocTime` + 行操作：打开/所在文件夹(`revealRow`)/编辑(`openEditDialog`)/删除(`removeRow`)，口径 J）；
       - identified 为空 → `el-empty description="暂无法院文书记录"`（与未识别组同时为空时）。
    2. `:label="`未识别案号${unlinkedGroup ? ' (' + unlinkedGroup.count + ')' : ''}`"`：`unlinkedGroup ? (store.groupDocs[UNLINKED_GROUP_KEY] || []) : []` 卡片网格（`.court-doc-cards`）：卡头 📄 + warning tag「未识别」；`docCellTitle` + `doc_type_label` tag；meta＝size·time；操作（口径 J）：打开/所在文件夹/AI识别（`autoArchiveRow`，`:loading="autoArchivingId === d.id"`）/手动归案(`openAssignDialog`)/编辑/删除；组未加载时 `v-loading`；无未识别组且无行 → `el-empty description="没有未识别案号的文书"`。
  - 未识别组数据触发：tab 内容为空且 `unlinkedGroup` 存在且 `groupDocs[UNLINKED_GROUP_KEY]` 未加载时，`@tab-change` 或 `onMounted` 后随 `loadGroups()` 返回不自动拉取——**惰性**：首次切到该 tab 时 `watch`？（**不允许新 watch**）→ 用 `el-tabs @tab-change` 回调里判 `name === 'unassigned'` 且未加载则 `store.loadGroupDocs(UNLINKED_GROUP_KEY)`（事件回调，非 watch，合规）。
- scoped style：§4-6 老 CSS 两块**原样移植**（`.court-doc-cards` 起至 `.court-case-doc-actions` 止，不含 `.court-group-header`/`.attachment-card`），类名不改。

**改动 4 · 测试**：
- `components.documentsDisplay.test.ts` 追加：`groupKeyOf`/`splitGroups`/`groupHeaderLabel`/`lastDocNameOf`/`docDirOf`（Windows `\` 与 posix `/` 两形态、空值）表驱动。
- **新文件** `test/components.documentsGroupedView.test.ts`（readSrc 零 IO，防「分组视图再次消失」回归守卫——本卡正是修该回归）：① `DocumentsPage.vue` 含 `viewMode = ref<'grouped' | 'list'>('grouped')`（默认分组）；② 含 `court-case-card` 与 `el-tabs` 且未识别 tab label 含「未识别案号」；③ `stores/documents.ts` 的 `refreshPage` 接线含 `loadGroups`、`afterWrite` 接线含 `resetGroupView`（或等价重置+重拉，断言措辞以交付实现为准但**必须存在**）。

**③b 红线（禁触碰）**：平铺表格/分页/建议卡/全部既有对话框与上传抽屉/批量下载对话框的**行为与结构**（只允许被 `v-if/v-else` 包住）；WorkbenchAcceptDialog；stores 写族与事件 attach；`buildDocumentQuery`/`DocFilterState`；watch 源（保持 `() => props.visible` 唯一）。

**③b 验收**：五门禁全绿；lint 18w 零新增；测试 93f（+1 新文件）/用例 +M；`git status` 恰 5 文件（~~3 M + 2 ??~~ **4 M + 1 ??**【校准（③b 收口）：display 测试为既有文件追加=M，guard 才是唯一 ??，原文算术漂移】）。

## 5. 基线算术

- 起：18w / 92f / 2434+1skip（main @49d5747）。
- ③a 收口后：18w / 92f / (2434+N)（N＝③a 新增用例，磁盘为准）。
- ③b 收口后：18w / 93f / (2434+N+M)。
- 两卡 lint warning 均不得超 18w；超了必须逐条说明。

## 6. 真机复测清单（用户，两卡收口后）

1. 打开文书库＝默认「按案号」视图：一案号一卡片，按最近文书时间倒序，**第一组默认已展开**。
2. 点其他组卡头：展开并加载该组文书（首次展开有短暂 loading，再次开合不重取）；「最近文书」显示正确。
3. 「未识别案号 (N)」tab：无案号串文书集中显示、N 与卡片数一致；AI识别/手动归案按钮可用且成功提示正常。**（收口修复后）停留在该 tab 做写操作（删除/AI识别/手动归案）或切页再切回，tab 内容区出现「点击加载未识别文书」按钮（组行缓存已被重置，唯一惰性触发点是切 tab 事件）——点一下即恢复卡网格且 N 随之更新；三态设计行为，非缺陷。**
4. 组卡头「所在文件夹」（展开后出现）：资源管理器定位该组首份文书。
5. 组内行与未识别卡片的操作：打开/所在文件夹/编辑/删除全可用；删除后分组视图重置、组数/计数刷新、重新默认展开第一组。
6. 切换「列表」：既有平铺表格/筛选/分页一切如常；切回「按案号」：分组视图恢复；分组视图下不出现关键词/来源/类型/归档项/归案三态控件。
7. 归案（手动/AI/采纳建议）后回到文书库：组卡头计数与「未识别案号」tab 数随之变化。
8. **口径 F 说明项（非缺陷）**：侧栏「未识别 N」徽标（＝未归案 case_id 空）与分组 tab 的「未识别案号 (N)」（＝案号串空）可能数值不同——例如「有案号串但未归案」的文书计在徽标、不计在分组 tab。两口径有意并存（老版本分组口径 + 新归案口径），复测时见到差值属预期。
9. **已知边界观察项（LEGACY 字面量错配，本卡不修）**：若库中曾有文书的案号被**字面录入为「未识别案号」四字**（编辑对话框可写入，案号归一正则不剥离），分组视图会出现**两张同名卡**（null 组 + 字面值组），且展开字面值组时显示的实为「未识别（case_id 空）」行集、与组头计数不符（`queryDocuments:150` 兼容映射拦截）。此为已知边界而非回归；根治在 LEGACY 映射退役另卡。

## 7. 有意偏离老版本（记账，不必修）

1. 组内行惰性加载（老版本 eager N+1 IPC，口径 H）。
2. 组内行读复用 `documents:query`（老版本专通道 `getCourtDocumentsByCaseNumber`，口径 E）。
3. 「所在文件夹」复用 `revealFile` 定位首行（老版本直接打开目录，口径 I）。
4. 未识别组数据键 `null` + 前端 `UNLINKED_GROUP_KEY`（老版本 SQL 直接产『未识别案号』串，口径 B）。
5. 分组视图与筛选解耦、分组视图下隐藏筛选控件（老版本是独立搜索模式，口径 G）。

## 8. 禁触碰总清单（两卡共用）

`database.js`（无 DB 变更）；`UNLINKED_WHERE_SQL`/`DOC_ORDER_BY_SQL`/`LEGACY_UNRECOGNIZED_GROUP_LABEL` 及 `queryDocuments:150` 兼容映射（另卡）；`WorkbenchAcceptDialog.vue`/`stores/workbench.ts`/`CasesPage.vue`/App.vue；③a 不动渲染层、③b 不动 `documentService.ts`/`main.js`/`preload.js`/`types.d.ts`（五层同步只在 ③a 一次做全）。

## 9. 执行注记 ③a（James 收口，2026-09-21）

- **交付（Nick，磁盘为准）**：恰 5 文件。numstat＝documentService **+71/−0** · main.js **+6/−0** · preload **+2/−0** · types.d.ts **+7/−0** · test **+150/−1**（唯一 −1＝头注释一行；Nick 自报 test +151 为口算漂移第九例，磁盘为准）。新增 14 用例＝9 it + 2 it.each（BAD_LIMIT 2 行 + TABLE 3 行），全加既有文件，既有用例零改动零弱化（diff 全文件唯一 − 行即该头注释）。
- **规格修正（James 终裁：批准，定性=任务书规格空洞，非执行偏差）**：§3-改动1 常量字面值校准（见该行注记）：SQLite 单参 COALESCE 非法；老版本 COALESCE 的唯一理由＝第二参兜底串，口径 B 已移显示串到渲染层 ⇒ 老 SQL 第一参形态语义逐字等价。三点记账＝service 常量 JSDoc + 测试逐字锁定（含修正理由内联注释）+ 本注记。
- **评审**：Jerry 取证 a–i **零执行偏差**（独立 in-memory 复现规格修正技术成立性：单参 COALESCE 报错 + 同种子老/新 SQL 输出逐行相等【兜底串归一 null】；红线面更强证据=四个 src 文件删除行全为 0）+ 五门禁 ×2 全绿两遍一致（92f/2448+1skip，flake 未复现；lint 18w 全落未改动行）；Tom 大卡**通过，零必修**，P2×3 全记账（T-1 组排序无 tiebreak＝口径 C 混格式记账同族，复测见抖动再另卡／T-2 与 Jerry 疑点 1 同根合并／T-3 preload 段头「写族 7 桥」注释漂移，随后续卡顺收）。
- **裁决**：Jerry 疑点 1（case_number 恰为 LEGACY 字面量的行可经编辑对话框写入可达：新分组产独立同名组 + 兼容映射拦组行读 ⇒ 组头与展开行错配）＝③a 不修（映射为红线，0 删除已证），③b 派单随边界注记（§4-改动2 已钉），复测清单 §6-9 增项，根治吸收进 LEGACY 映射退役另卡。Jerry 疑点 2（任务书与实现磁盘分叉）＝本注记 + §3 校准句关闭。
- **新基线：18w / 92f / 2448 passed + 1 skip**（＝2434+14）。

## 10. 执行注记 ③b（James 收口，2026-09-21）

- **交付（Mary ③b，磁盘为准）**：恰 5 文件（4 M + 1 ??，验收行校准见 §4）。numstat＝DocumentsPage **+293/−6** · documentsDisplay **+56/−1** · stores/documents **+120/−2** · display test **+74/−0** · 新 guard **106 行**（合计 +543/−9）。−6 行逐一点名＝文件头注释 3＋工具栏注释 1＋清空筛选按钮原位改写 1＋「单一表格」注释 1；平铺表格段（旧 :532–612）零行改动（hunk 面证）。
- **评审**：Jerry 取证 a–i **全属实零漂移**（numstat 独立重数／CSS 机械 diff 逐字节 148/148／D-2 `docCellTitle` 逐字等价／既有用例零弱化／基线独立复算 93f=92+1、2474=2448+26）＋五门禁 ×2 全绿两遍一致（93f/2474+1skip，flake 未复现；lint 18w 全落 ③b 未触碰文件，③b 文件零 warning）；Tom 大卡**有条件通过**：F-1 P1 必修＋F-2/F-3/F-4 P2 全记账；设计裁定 10 项落定（代际守卫＝必要非过度设计；loadGroups 无去重＝接受且**不得补去重**；D-1..D-5 实现＝声明）。
- **裁决（James）**：
  - **F-1（P1）＝任务书规格空洞**（§4-改动3 惰性触发只覆盖「首次切 tab」，未覆盖「写/转可见清缓存时用户已停留该 tab」态；老版本 eager 重拉无此窗口）→ 采 Tom 方案 (a) **组件层三态小修**：`v-else-if`「点击加载未识别文书」按钮调既有 `loadGroupDocs`（零新 watch／零 store 改动／零新 IPC／单文件）＋守卫负向钉。Jerry 疑点 1＝**同缺口独立第二发现**（静态证据链＋EP `tabs.mjs` 源码级取证：程序化改 modelValue 不触发 tab-change）；Jerry 建议的 store「已加载键集合」方向**不采**（字面解读不解决写后路径，修复面大于组件层三态）。
  - **F-3 核正（收口实核）**：`resetGroupView` 为 key-deletion 语义（`delete groupDocs[k]`），该语义下 `!groupDocs[key]` 与 `!(key in groupDocs)` 全状态零语义差 ⇒「一 token 修」无修面，记账不修；`[]` 已加载空数组态本就稳定（落 el-empty 不产按钮循环）。
  - **F-2**（分组视图无失败提示通道，首拉失败静默假空「暂无法院文书记录」）＝记账不修（后续卡可加 `groupsError` 读面）。**F-4**（两 `splitGroups` computed）＝接受不修（≤200 线性 ×2 可忽略）。
  - **Jerry 疑点 2**（守卫弱断言＝只钉注释文本）＝收口批 B 项修（三文件负向钉 `== '未识别案号'` 比较形态；合法形态 `??` 兜底/backtick 模板串/「」注释实测均不命中）。
  - **Jerry 疑点 3**（case_number 恰为 `__unlinked__` sentinel 串与未识别 tab 共用 `groupDocs` 键、行读走 caseNumberEmpty 分支）＝记账不修（可达性远低于 LEGACY 字面量；键为 §4-改动1 指定＝任务书级取舍），吸收进 LEGACY 映射退役另卡的值域检查。
  - **4 项老版本差异（任务书 §4 字面指定、未列 §7，Jerry 提示＝接受，记账）**：①「最近文书」doc_title 优先＋(未命名) 兜底（老版只取 document_name）；②组内行状态＝danger tag 且仅 ≠completed 显示（老版直显 status 串）；③未识别卡按钮「AI识别/手动归案」（老版「自动归档/手动归类」＋识别中文案切换）；④未识别 tab 计数＝后端聚合 count（老版＝已载行数；口径 B/L 下 >200 时 label 与卡片数可不等）。
- **收口批（Mary，James 终裁后单批 3 项）**：A＝F-1 三态（DocumentsPage +12＝脚本 5＋模板 7）；B＝守卫负向钉（guard 106→114 行，同 it 替换，用例仍 10）；C＝store「有意不去重」注释 2 行（store +4＝JSDoc 单行扩五行）。**偏差 1 追认**：收口派单给的注释钉正则与 ③b 交付实文不符（实文无「到」字、「不」被 `**不得**` 标记隔断）＝James 规格失实；Mary 首跑失败原样上报、改钉连续实存片段 `/写切换 caseNumberEmpty 的特判/`（严格强于旧弱断言）、注释正文零改动——追认，不另开修复轮。（派单自检预期「71 passed」同为 James 规格口算错，实 61＝51+10，与 ③b 交付基数一致。）禁令清单全合规（`watch(` 仍恰 1、③a 四文件/App.vue/平铺段零改动、`in` 改动与键集合两禁未做）。**终版 numstat＝+305/−6 · +56/−1 · +124/−2 · +74/−0 · guard ??**（合计 +559/−9）。
- **新基线：18w / 93f / 2474 passed + 1 skip**（＝2448+26；收口批用例数零增减：三态修纯模板追加、守卫同 it 替换、注释零行为）。
