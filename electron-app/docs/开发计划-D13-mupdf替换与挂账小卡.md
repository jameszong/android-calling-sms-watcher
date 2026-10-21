# D13 mupdf 替换 + 挂账小卡

> 日期：2026-10-21
> 状态：✅ 全部完成（2026-10-21）

## 背景

mupdf 为 AGPL-3.0-or-later，项目声明 MIT 且分发 exe，存在合规冲突。
替代方案：pdfjs-dist (Apache-2.0) + @napi-rs/canvas (MIT)。

## 卡序

| 卡号 | 标题 | 角色 | 类型 | 状态 |
|---|---|---|---|---|
| D13-1 | mupdf→pdfjs-dist 替换（pdfKit.ts 重写） | Nick 后端 | 核心替换 | ✅ `eb3ebc1` |
| D13-2 | pdfjs 性能/质量基准测试 | Nick 后端 | 测试 | ✅ 通过（无劣化） |
| D13-3 | 打包配置更新（forge/vite/package.json） | Nick 后端 | 配置 | ✅ 含在 D13-1 |
| D13-4 | 假 tab 小卡 | Mary 前端 | UI | ✅ `0dbe367` |
| D13-5 | iOS SMS 死代码清理 | Nick 后端 | 清理 | ✅ 已结案（非死代码） |
| D13-6 | D7-6C 微卡遗留（event契约/parseIntegrity/提示文案） | Nick 后端 | 修复 | ✅ `73acff8` |
| D13-7 | D8 挂账（横幅/closeDetail/气泡形态等） | Mary 前端 | UI | ✅ 全部过期/已修 |

## 依赖
- D13-1 → D13-2 → D13-3（串行，替换→测试→配置）
- D13-4~7 可独立并行

---

## D13-1 mupdf→pdfjs-dist 替换

### 替换范围

仅 `src/pdfKit.ts` 一个文件直接调用 mupdf API（5 个核心调用）：

| mupdf API | pdfjs-dist 等效 | 备注 |
|-----------|-----------------|------|
| `Document.openDocument(bytes)` | `getDocument({ data })` | 返回 Promise |
| `doc.countPages()` | `pdfDoc.numPages` | 属性 |
| `doc.loadPage(i)` | `pdfDoc.getPage(i+1)` | pdfjs 页码从 1 开始 |
| `page.toPixmap(Matrix.scale(), DeviceRGB)` + `asPNG()` | `page.render({ canvasContext })` + canvas.toBuffer('image/png') | 需 @napi-rs/canvas |
| `page.toStructuredText('preserve-whitespace')` + `asText()` | `page.getTextContent()` → 拼接 items | 需适配 preserve-whitespace 语义 |

辅助 API：
| mupdf API | pdfjs-dist 等效 |
|-----------|-----------------|
| `doc.needsPassword()` | `pdfDoc.password` 检查 |
| `doc.destroy()` | `pdfDoc.destroy()` |

### 性能/质量关注点

1. **渲染速度**：pdfjs-dist 基于 canvas 渲染，需实测 150 DPI 下首页 PNG 生成耗时
2. **文本提取质量**：`getTextContent()` 返回 items 数组（含 x/y 坐标），拼接策略影响正则匹配
3. **首次加载**：pdfjs worker 初始化开销
4. **大文件**：mupdf 对大 PDF（30MB+）的处理已验证，pdfjs-dist 需确认内存占用

### 接口兼容性

保持 `pdfKit.ts` 导出函数签名不变：
- `renderPdfFirstPageBase64(pdfPath, dpi)` → `{ data: string, width: number, height: number }`
- `extractPdfText(pdfPath, maxPages)` → `string`
- `getPdfPageCount(pdfPath)` → `number`
- `mergePdfsWithPageNumbers()` → 不变（已用 pdf-lib）
- `sha256File()` → 不变（已用 hashUtil）

---

## D13-2 性能/质量基准测试

### 测试矩阵

| 测试项 | 方法 | 通过标准 |
|--------|------|----------|
| 渲染速度 | 10 份真实 PDF，首页 150DPI PNG 生成 | 不超过 mupdf 2x |
| 文本提取准确性 | 交费通知书金额提取（已知正确值的 PDF） | 正则命中率 ≥ mupdf |
| 文本提取完整性 | 长文档（20 页）全文提取 | 字符数差异 < 5% |
| 首次加载 | 冷启动到首次渲染可用 | < 3s |
| 内存占用 | 连续处理 50 份 PDF | 无泄漏 |
| 加密 PDF | 加密文件检测 | 正确拒绝 |

### 对照方法
- 替换前后各跑同一批测试 PDF
- 记录耗时、内存峰值、提取文本
- 文本对比：逐字符 diff

---

## D13-4 假 tab 小卡

位置：`CallRecordingsPage.vue:68-85`（已实锤）
复杂度：低

---

## D13-5 iOS SMS 死代码清理

复杂度：低

---

## D13-6 D7-6C 微卡遗留

- event 契约单源化卫生卡
- parseIntegrity 统一缓存 parity
- 「多次中断未产出音频」提示并入警示分级批

---

## D13-7 D8 挂账

- N-2② 横幅在工作区呈现
- N-7 closeDetail 卫生
- F-2 门不对称
- Q-T2 气泡形态
- Q-T3 原型 parity
- Q-T5 v-show 工作区新行为
