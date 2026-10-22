# D11-5 迁移验证报告（Jerry 取证）

> 验证时间：2026-10-21　工作目录：`D:\android-calling-sms-watcher-refactor`
> 验证对象：`src/courtPdfDownloader.js`（改动）、`scripts/migrate-archive-structure.js`、`scratch/{migration-manifest.json, rollback-migration.ps1, rollback-migration.sql}`
> 数据面：`X:\法院文书`（865 个 PDF）、`%APPDATA%\Android Phone Monitor\android_monitor.db`（`court_documents` 263 行）

## 0. 结论速览

| # | 验证项 | 结论 |
|---|---|---|
| 1 | 代码修复（无案号落 `未识别案号`、案号消毒） | **通过**（含端到端实测与穿越攻击面实测） |
| 2 | 迁移脚本逻辑（SHA-256 / 库查询 / 回退生成） | **通过**，1 处回退脚本缺陷（P1） |
| 3 | 迁移结果 | **N/A — 迁移尚未执行**（清单为 dry-run 产物，磁盘与库均未变更） |
| 4 | 回退脚本 | ps1/sql 映射逐条正确、库副本回放为零改动；**但有 2 个覆盖/静默失败风险（P1×2）** |
| 5 | 端到端（新文书下载） | **通过**，与 `legalDocUpload.js` 逐字同口径 |
| — | 门禁 | lint 0 error（1 条既有 warning）、`tsc --noEmit` 0 error、迁移脚本 36 例全绿 |

**必须先处理的两件 P1**：回退 ps1 遇目标已存在时静默失败（exit 0）；apply 之后重跑 dry-run 会用「剩余条目」覆盖掉已迁移条目的回退件。另有一个**业务口径决策**需要用户拍板：191/192 条在库里有可用案号、其中 187 条已有同名案号目录，按任务书口径落「未识别案号」会把它们从各自案件目录里拆出去。

---

## 1. 代码修复验证（`src/courtPdfDownloader.js`）

### 1.1 静态核对

- `src/courtPdfDownloader.js:12` — `import { sanitizePathSegment } from './pathUtil';` ✓（与 `legalDocUpload.js:24` 同一出处）
- `src/courtPdfDownloader.js:380-382`：
  ```js
  const baseDir = caseNumber
    ? path.join(downloadDir, sanitizePathSegment(caseNumber), getArchiveItemFolder(archiveItem))
    : path.join(downloadDir, '未识别案号', getArchiveItemFolder(archiveItem));
  ```
  与 `src/legalDocUpload.js:155-157` **表达式逐字同构**（同函数名、同字面量「未识别案号」、同 `getArchiveItemFolder`）。
- JSDoc 同步更新（350-351、411-413），无「仅改代码不改注释」的谎述。
- numstat：`10 insertions / 4 deletions`，仅此一个文件——与派单范围一致。

### 1.2 端到端落盘实测（mock `node:https`，临时测试跑完已删）

| 用例 | 实际落盘（相对下载根） | 结论 |
|---|---|---|
| 短信无案号 | `未识别案号\01-立案受理\受理案件通知书_44.pdf` | ✓ 三层，第一层为「未识别案号」 |
| 有案号 `（2026）测01民初1号` | `（2026）测01民初1号\01-立案受理\…` | ✓ |
| 案号为 `..\..\evil` | `.._.._evil\01-立案受理\…`（仍在下载根内） | ✓ 穿越被消毒，`path.resolve` 未逃出 |

归档项由 `matchBuiltin(doc.name)` 决定、未命中落 `p10`。注意 `getArchiveItemFolder('p10')` 产出 `p10-其他材料`（`replace('p0','')` 不命中），磁盘既有目录名正是这个形状，迁移脚本的 `ARCHIVE_FOLDER_RE` 已按 `p\d{2}-` 纳入——两侧一致。

### 1.3 门禁

- `npx eslint src/courtPdfDownloader.js` → **0 error**，仅 `53:10 'httpsRequest' is defined but never used`（HEAD 上既有 warning，非本卡引入）。
- `npx tsc --noEmit` → 0 error。

---

## 2. 迁移脚本验证

### 2.1 SHA-256

脚本用 `crypto.createHash` + `createReadStream` 流式计算。独立重算 **192/192 全量比对：0 不符、0 缺失、192/192 size 一致**（合计 80,584,712 B = 报告 §4 的 76.9 MB）。

`--apply` 执行前逐条重算（`applyMigration` 内 `currentHash !== entry.sha256` 即跳过），沙盒实测该分支生效。

### 2.2 数据库查询与 doc_id 匹配

- 读取：`SELECT id, file_path, case_number, document_name FROM court_documents WHERE file_path IS NOT NULL AND file_path != ''`，dry-run 以 `readonly: true` 打开（实测不改库）。
- 索引键：`\`→`/` 归一 + 小写，Windows 正确（大小写不敏感）。
- **清单 ↔ 库逐条交叉核对：0 处不符**——192 条 `doc_ids` 每行的 `file_path` 归一后均等于清单 `original_path`；193 个 doc_id 全部命中；唯一一条多引用为 `doc_ids=[151,306]`（同物理文件两行），清单与库的行数关系自洽（`dbRowsAtSource=193` vs 清单 192）。
- `doc_id` 无 null、无重复。

### 2.3 目标路径形状

192/192 均为 `<root>\未识别案号\<归档项>\<文件名>`；**无重名、无 `..`、最长 64 字符**（远低于 Windows 260）；源侧 192 条全部落在 8 个顶层归档项目录内（无一漏扫）。

### 2.4 沙盒闭环（合成数据，`%TEMP%`，不触真实档案）

- dry-run → apply：5/5 `moved`，目标哈希与清单一致，源文件消失，库 `file_path` 指向新路径（多行引用同步），`.bak` 生成。
- 三条失败分支：源缺失 / 目标已存在 / 哈希不符 — **均跳过、不改库、不覆盖**，`exit=2`、`failed=3`、原因逐条准确。
- 回退：`rollback-migration.ps1`（**未用** `-ExecutionPolicy Bypass`）+ `rollback-migration.sql` → 文件全部回原位且哈希不变、目标位清空、库 `file_path` 全部复原。

### 2.5 脚本侧发现（P1，见 §6-1 / §6-2）

---

## 3. 迁移结果验证 —— **迁移尚未执行**

证据（全部只读）：

| 证据 | 结果 |
|---|---|
| `scratch/migration-result.json` | **不存在**（只有 `--apply` 才写） |
| `android_monitor.db.bak` | **不存在**（与报告 §1「尚未生成」一致） |
| `X:\法院文书\未识别案号\` | **目录不存在**（`fs.existsSync` = false） |
| 顶层 8 个归档项目录 | 仍为扁平：45/15/10/16/25/4/69/8 = **192 个文件全在原位**，各目录 0 子目录 |
| 库 `file_path` | `dbRowsAtTarget = 0`、`dbRowsAtSource = 193` —— **库未更新** |
| 清单/回退件时间戳 | 2026-10-21 15:22（dry-run 产物），之后未改动 |
| 应用状态 | **4 个 electron.exe 仍在跑**（同一 `--user-data-dir`），报告 §8-2 要求「执行前退出应用」未满足 |

因此 §3 的「文件是否在正确子文件夹下 / `file_path` 是否已更新」**无可验对象**；能验的只有计划本身（§2 已全绿）。

---

## 4. 回退件逐字验证

- **ps1**：`EF BB BF` BOM 在位（PowerShell 5.1 中文路径必需）；192 段 `Move-Item`；解析器 0 error；每段 `Test-Path` 守卫路径 == `Move-Item` 源、`-Destination` == 清单 `original_path`——**方向与原位零错配**；8 个源目录按需 `New-Item` 重建。
- **sql**：193 条 `UPDATE ... WHERE id = N`，逐 id 还原到 `original_path`；**0 缺、0 余、0 错路径**；`BEGIN/COMMIT` 包裹；无 BOM。
- **库副本回放**（当前未迁移库的备份上执行 sql）：**changedRows = 0** —— 即使误跑也无害；清单外 70 行不被触碰。

---

## 5. 端到端（新文书下载）

见 §1.2。补充结论：
- 行为与 `legalDocUpload.js` 一致（同消毒函数、同兜底字面量、同归档项来源）。
- 案号来源为 `extractCaseNumber(smsContent)`，正则与 `db/caseNumber.ts` 的 `CASE_NUMBER_EXTRACT` 同口径（对方注释亦声明「保持同一口径」）。
- 真实库 213 个案号串经 `sanitizePathSegment` **无一被改写**（全角括号/中文数字/「号」结尾均安全），即本次改动对既有路径零扰动。

---

## 6. 发现的问题与修复建议

### P1-1 回退 ps1 在目标已存在时**静默失败且退出码 0**

`Move-Item -LiteralPath <target> -Destination <original>` 未加 `-Force`；当迁移后原位又出现同名文件（新下载、用户手工复制、再跑一次管线）时，PowerShell 报 `FileInfo` IOException，但**脚本继续执行，最终 exit 0**（独立探针实测：`exit=0`、目标文件保持原内容、源文件仍在）。

后果：回退时以为「全部还原」，实际有若干文件留在 `未识别案号` 下，随后跑 sql 把库指回原位 → **库指向不存在的文件**（比不回退更糟），且无任何非零退出码报警。
建议：每段改为显式冲突判定并计数，最后统一 `exit`：
```powershell
if (Test-Path -LiteralPath $dst) { Write-Warning "目标已存在，跳过：$dst"; $skipped++; continue }
Move-Item -LiteralPath $src -Destination $dst
...
if ($failed -gt 0) { exit 1 }
```
或最小改动：`Move-Item -Force`（会覆盖，需在脚本头注明语义）+ 末尾统计。任一方案都应让「有跳过」时返回非零。

### P1-2 apply 之后重跑 dry-run 会**覆盖已迁移条目的回退件**

脚本只用「本次扫描到的扁平文件」重生成 `migration-manifest.json / rollback-migration.ps1 / rollback-migration.sql`，仅在**条目为空**时保留旧件。沙盒实测：2 条迁移完成 → 管线又落 1 个新扁平文件 → 重跑 dry-run → 回退件从 2 段缩为 1 段，**已迁移条目的救生艇被冲掉**（`lost=1`）。

这是运维最自然的动作（「看看还剩什么没搬」），且 `--apply` 里 `manifest` 就是唯一计划来源，一旦被重写，连「刚才搬了哪些」都无从追溯。
建议：
1. 每次 dry-run 写盘前，把既有清单/回退件改名归档为 `migration-manifest.<时间戳>.json` 等（与 `.bak` 归档同先例）；或
2. 追加写入策略：条目按 `target_path` 合并（已迁移的保留在清单里，标记 `status: done`）；
3. 最低成本：在报告 §8 明确写「**apply 成功后请立刻把三件套复制到别处，禁止再跑 dry-run**」，并在 dry-run 覆盖前打印警告。

### P2-1 报告 §3 对「空目录」的描述自相矛盾且与实测不符

§3 写「按约束：**不删除空文件夹**」，紧接着写「沙盒实测：搬空后源归档项目录被清掉」。实测（本次）确认：`removeDirIfEmpty` 生效，**搬空的归档项目录会被删除**。真实数据里 8 个归档项目录的文件数正好等于清单条目数（192/192），即 apply 后 **8 个目录全部消失**（内容全部安全迁走，只是目录壳不在了）。
建议：把 §3 这句话改成单一表述（「搬空即删」），避免执行者按错的预期核对。

### P2-2 业务口径：187 个文件将被搬离各自已有的案号目录

- 192 条中 **191 条**库里有案号，且 191 条全部通过脚本的 `isUsableCaseFolder`；
- 其中 **187 条**的案号与 `X:\法院文书` 下**已存在的 33 个案号目录逐字一致**；
- 按任务书口径（全落 `未识别案号`），这 187 个文件会离开各自案件目录，去 `未识别案号\<归档项>\`，**UI 仍按案号分组显示（库 `case_number` 不变），只有物理位置变了**——「未识别案号」这个目录名与事实相反。
- `--by-case-number` 口径复核（在临时目录跑，未动仓内三件套）：192 条全部落已有/可建案号目录，**冲突 0、与既有案号目录内同名文件碰撞 0**（已实测 0 处同名）。

建议：apply 前请用户拍板一次口径。若选 `--by-case-number`，必须**先带该参数重跑 dry-run、核对清单、再 apply**（`--apply` 只认清单里的 `target_path`，不会重新解释参数——脚本已打印该提示）。

### P2-3 库中 2 行 `content_hash` 与磁盘实际内容不符（与迁移无关，仅记录）

- `id=151`：`file_size=474311`，磁盘实际 247520；`content_hash` 也对应旧文件。
- `id=157`：`content_hash` 与磁盘不符（size 一致）。
- `id=306` 持有同一路径（`广西法院审判流程信息公开告知书（兴业）_29447.pdf`）的当前哈希，与清单/磁盘一致。

影响：`addCourtDocument` 的哈希去重（同案号同哈希）对这 2 行可能失效；迁移脚本只比对 `sha256`（清单=磁盘，正确），**不受影响**，两行（151、306）的 `file_path` 都会正常更新。

### P2-4 根目录 7 个 PDF 在库里没有行（仅记录）

`X:\法院文书` 顶层 54 个 PDF = 49 行（47 个不同路径，2 个路径各重复 1 行）+ **7 个完全未入库**（如 `举证通知书.pdf`、`受理案件通知书.pdf`）。这些不在本卡范围（任务书只搬归档项目录），但「散落 54 个」的表述容易被读成「54 个都已入库」。

### 环境备注（非本卡）

`npx vitest run` 全量：**3738 passed / 6 failed / 1 skipped**。6 个失败与本卡无关（只改了 `courtPdfDownloader.js`，无一测试 import 它），但其中 `test/callAudioSpliceDisplay.test.ts > F-5 红线` 是 **D13-6 白屏修复（a56ee05，常量迁入 `spliceDisplay.ts`）后未同步更新守卫测试**导致的真实红灯：`spliceDisplay.ts:42` 现在确实导出 `RESTART_MAX_ATTEMPTS`，而守卫要求渲染层文件里不出现该串。其余 5 个为 CallRecordingsPage 统计条改 `el-radio-group`（2 例）、`caseDomain` 行键新增 `alias`（1 例）、以及 2 个 5s 超时（feeExtractor、transportRegistry）。

---

## 7. 建议的执行顺序（若用户批准）

1. **退出 Android Phone Monitor**（当前 4 个 electron 进程在用同一 `%APPDATA%` 库）。
2. **拍板口径**（§6 P2-2）；若改 `--by-case-number`，先重跑 dry-run 并把三件套另存一份。
3. 把 `migration-manifest.json / rollback-migration.ps1 / rollback-migration.sql` **复制到仓外**留档（防 §6 P1-2）。
4. `node scripts/migrate-archive-structure.js --apply`（期望 `moved=192 / failed=0`）。
5. `node scratch/verify-migration.mjs` 复核：`dbRowsAtTarget=193`、`dbRowsAtSource=0`、`sourceFilesStillPresent=0`、`targetFilesPresent=192`。
6. 回退件改好 §6 P1-1（跳过即非零退出）之前，回退操作请人工逐步确认。
