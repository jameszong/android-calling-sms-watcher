# 通话录音转写 · HTML 时间轴视图 设计方案（法律科技视角）

> 版本：v1（方案设计阶段）
> 场景：律师通话录音转写工具，25 分钟真实通话 / ~400 段 utterances（含字级 `words[]`）
> 目标：纯前端单文件 HTML，可直接浏览器打开；严肃、清晰、可打印；支持点击跳转播放器 seek
> 定位：**证据呈现与质证工具**，不是聊天软件

---

## 0. 一句话结论

**文本永不截断，时间是显示的坐标。**

把「一段话的时间跨度」与「一段话的文本」解耦：说话人长句保持完整一句，
插话不再从长句中间切开产生 `[14.13-14.21] 说你投诉不立案的情况` 这种 0.08 秒碎片；
重叠只用三种**不破坏文本**的手段表达：① 字级高亮（重叠区当时正在说哪些字）
② 插话括号/徽标（谁打断谁）③ 全局时间尺上的并集色块。
截断只发生在旧数据管线里，展示层必须**拒绝**生成碎片行。

---

## 1. 法律场景定位：这个视图要回答什么

| 质证时的真实问题 | 视图必须给出的答案 | 对应设计 |
|---|---|---|
| 对方第几分钟说了关键话？ | 时间区间 + 说话人 + 完整原话 | 笔录流每行 `[起-止] 说话人：全文` |
| 是哪句话、哪个字被对方抢话？ | 长句内字级重叠标注 | `words[]` 逐字重叠 mask |
| 谁打断谁？谁在抢话/急了？ | 话轮归属 + 插话方向 + 打断统计 | 打断方/被打断方徽标 + 话轮统计条 |
| 金额/日期/案号/承诺/威胁在哪？ | 关键节点可检索、可跳转 | 正则+词典高亮 + 侧栏书签 |
| 打印出来和庭审笔录对得上吗？ | 序号/时间/说话人/内容四列 | 打印样式 + 笔录格式导出 |
| 这份转写能不能当证据用？ | 时间戳来源、精度、截断说明 | 页眉元信息 + 数据完整性声明 |

核心原则（不可让渡）：

1. **完整性**：任何一句在展示层都不被切开；旧碎片在渲染前先做「回并」。
2. **可定位**：每一行都能一键 `seek` 到录音对应位置。
3. **可解释**：时间戳来源/精度、重叠标注是「算法推断」都在界面里写明，不让使用者误读。
4. **可打印**：屏幕视图与纸质笔录是同一份数据的两种排版，不因装饰丢失信息。
5. **本地**：零网络、零框架、单文件；所有高亮/统计在浏览器内完成，符合项目「彻底本地化」宪法。

---

## 2. 核心设计决策：为什么旧方案会「切得很碎很怪」

### 2.1 问题根因

旧管线为消除时间轴重叠，在插话点把长句**物理截断**：

```
对方 [6.37-15.97] 长句原文
   ↓ 在 14.21 处被对方(我方)插话，截断成：
对方 [6.37-14.13] ...这个转过来了，  +  对方 [14.13-14.21] 说你投诉不立案的情况
                                          ↑ 0.08 秒碎片
```

时间流虽然单调了，但**语义单元被破坏**，且碎片时长（0.08s）暴露它是人为产物而非真实发声。

### 2.2 正确做法

- 数据层保留 `DialogueSegment` 原始 `startSec/endSec` 与完整 `text`（现有结构已满足）。
- 渲染层按 `startSec` 排序后**允许区间重叠**；用视觉手段表达重叠。
- 若历史数据已被截断：提供 `remergeFragments()` 回并——同说话人、时间相邻（gap ≤ 0.3s）、
  后继时长 < 0.5s 且语义未完（不以句末标点结尾）→ 合并回上一句，恢复原区间。
- **验收红线**：视图中不得出现时长 < 0.3s 的独立行（除非它是真实的极短应声词，见 §6.3）。

---

## 3. 信息架构与线框图

### 3.1 整体布局（屏幕视图）

```
┌──────────────────────────────────────────────────────────────────────────────┐
│  A. 页眉：案号/通话双方/通话时间/录音文件/文件时长/设备       [打印][导出笔录]   │  ← 固定
├──────────────────────────────────────────────────────────────────────────────┤
│  B. 工具条： 搜索[______]  说话人[全部▾]  类别[金额▾]  ☑播放跟随 ☐折叠应声  ☑含重叠标注 │
├──────────────────────────────────────────────────────────────────────────────┤
│  C. 全局时间尺（Overview ruler，横向比例）                                      │  ← 固定
│     00:00 ├──▓░▓▓░░▓▓▓████░░▓──●──────────────────────────────┤ 25:00        │
│            ▲关键节点    ███=重叠区         ●=播放头（可拖/点击跳转）
├──────────────┬───────────────────────────────────────────────────────────────┤
│ D. 关键节点栏 │  E. 笔录流（主体，可滚动，纵向时间轴）                            │
│  （侧栏）     │  ┌────┬──────────┬──────────────────────────────────────────┐ │
│  ⚑ 金额       │  │序号│ 时间区间  │ 内容（说话人 + 完整句 + 重叠字级标注）      │ │
│   ¥5000 03:12 │  ├────┼──────────┼──────────────────────────────────────────┤ │
│  ⚑ 案号       │  │0001│ 00:02.25 │ 我方：喂                                  │ │
│   (2024)...   │  │0002│ 00:03.69 │ 对方：啊喂，你好，请问钟先生吗？            │ │
│  ⚑ 日期       │  │0003│ 00:05.25 │ 我方：对                                  │ │
│   10月8日     │  │0004│ 00:06.37 │ 对方：你好那个上海铁路运输法院那个信访办的。 │ │
│  ⚑ 承诺       │  │    │ 00:15.97 │      啊，我们听三中院有一个信访登记，这个转 │ │
│   我保证...   │  │    │          │      过来了，说你投诉不立案的情况。⟂被打断 │ │
│  ⚑ 威胁       │  │0005│ 00:14.21 │ 我方：对，是不立案，不是不立案，是不立案以及 │ │
│   ...         │  │    │ 00:19.37 │      不出裁定。  ⟂插话（打断对方）           │ │
│  ─────────    │  └────┴──────────┴──────────────────────────────────────────┘ │
│  F. 话轮统计   │                                                               │
│   我方打断 2   │                                                               │
│   对方打断 5   │                                                               │
│   重叠共 8.4s  │                                                               │
├──────────────────────────────────────────────────────────────────────────────┤
│  G. 证据声明：转写由 AI 生成，时间戳为录音文件内位置；重叠标注为算法推断，以原始音频为准。 │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.2 为什么是「全局尺 + 纵向笔录流」而不是纯横向时间轴

- 25 分钟 × 400 段，纯横向时间轴放不下可读文本；横向只适合做**宏观导航与重叠概览**（C 区）。
- 笔录阅读天然是**纵向、逐行、可打印**的；这也正是书记员/法官熟悉的格式（E 区）。
- 两者共享同一 `data-time` 坐标，`seek` 与播放头联动。

---

## 4. 数据契约（输入 JSON）

沿用现有 `DialogueTranscript` / `DialogueSegment`（`src/callAudio/dialogue.ts`），字符串直接内联进单文件：

```jsonc
{
  "meta": {
    "caseNumber": "（2024）沪7101行初123号",
    "peerNumber": "13800000000",
    "callStartText": "2024-10-08 09:12:03",
    "callDurationText": "25分14秒",
    "fileName": "rec_20241008_091203.m4a",
    "fileDurationText": "25分10秒",
    "deviceName": "Pixel 7"
  },
  "speakers": { "self": "我方", "peer": "对方（对端）" },
  "provider": "doubao",
  "mode": "dialogue",
  "partial": false,
  "segments": [
    {
      "ch": 1,                         // 0=本端(我方) 1=对端(对方)
      "startSec": 6.37,
      "endSec": 15.97,
      "text": "你好那个上海铁路运输法院那个信访办的。啊，我们听三中院有一个信访登记，这个转过来了，说你投诉不立案的情况。",
      "words": [                        // 字级时间戳（豆包路径有；MiMo 可能缺）
        { "text": "你", "startSec": 14.13, "endSec": 14.21 },
        { "text": "说", "startSec": 14.21, "endSec": 14.30 }
      ]
    }
  ]
}
```

关键约束：

- `words[]` 可选。无 `words` 时降级为**段级重叠标注**（整段加边框/底色），不猜测字位置。
- `ch` 是唯一的说话人来源，禁止按文本猜说话人（与 `dialogue.ts` 原则一致）。
- 单文件内通过 `<script id="transcript-data" type="application/json">…</script>` 注入，
  避免转义问题，也便于主进程/导出复用同一份 JSON。

---

## 5. 时间轴呈现方式

### 5.1 全局时间尺（C 区，横向比例）

- 轨道宽度 = 通话文件总时长（`fileDurationText` 解析为秒），`left% = start/dur`，`width% = (end-start)/dur`。
- 两条泳道：上=对方，下=我方（与气泡视图「对端在左/本端在右」不同，横向用上下更易读重叠）。
- **重叠区**：两泳道同 x 区间都有块 ⇒ 在两块交界处叠一层斜纹「重叠带」，颜色中性（不评断）。
- **关键节点**：全局尺上方三角标记，颜色随类别（§7）。
- **播放头**：竖直红线，`timeupdate` 更新；点击/拖动任意位置触发 `seek`。
- **视口窗**：当在纵向列表滚动时，全局尺上高亮当前可视时间范围（半透明框）。

### 5.2 纵向笔录流（E 区，主体）

每行 = 一段完整 utterance：`序号 | 时间区间 | 说话人 + 文本`。

- 时间区间用 `mm:ss.xx`（毫秒级只到 2 位，避免伪精度；完整 `HH:MM:SS` 见导出/打印）。
- 文本**自动换行、绝不省略号**（`white-space: normal; word-break: break-word`）。
- 当前播放行：左侧高亮条 + 浅底；点击整行 `seek(startSec)`。
- 左侧时间轴的连接线（`::before` 竖线 + 圆点）把离散行串成时间流。

---

## 6. 重叠 / 插话处理策略（本方案核心）

### 6.1 判定模型

设段 A、B，`A.ch ≠ B.ch`。若 `max(A.start,B.start) < min(A.end,B.end)` 则二者重叠。

- **重叠区** `[ovStart, ovEnd] = [max(start), min(end)]`。
- **打断方**：重叠且**后开始**的一方（`B.start > A.start`）为「插话/打断方」；
  先开始且被跨越的一方为「被打断方」。
- **应声词不算打断**：B 时长 < 0.6s，或文本 ∈ 应声词典（嗯/啊/对/哦/是/好/行/喂），
  判为「应声/附和」，不计入打断统计，视觉弱化（§6.3）。
- 一人长句对上多个短插话：长句标注「被打断 ×N」，并列出每次插话的时间点。

### 6.2 字级重叠标注（有 `words[]` 时）

对被打断方 A 的每个 word，若其时间区间与任一对方段 B 的重叠区相交，则该 word 落入
「重叠区」。渲染时给这些字加 `.ov-word`（虚线下划线 + 淡底纹）：

```
对方：你好那个上海铁路运输法院那个信访办的。啊，我们听三中院有一个信访登记，
      这个转过来了，说你投诉不立案的情况。
      └───────────────── 重叠时段（我方 14.21 起插话）下划线起的字 ─────┘
      ⟂ 被打断（14:21 我方插话）
我方：对，是不立案，不是不立案，是不立案以及不出裁定。
      ⟂ 插话（打断对方）
```

**文本完整无删改**，只多了一层「当时两人同时在说」的视觉信息。这正是旧方案丢失、
而质证时最想看到的东西：**冲突点落在原话的哪个字上**。

无 `words[]` 时降级：整段 A 加左侧虚线边框 + 「重叠区 ±区间」角标，不逐字标。

### 6.3 应声词折叠

「嗯 / 对 / 啊 / 哦 / 是 / 好 / 行」这类 < 0.6s 的应声，默认**保留但弱化**（小字、灰色、
不占时间轴主线），可由工具条 `☐ 折叠应声` 收起为行内小标签 `[应声×5]`。
法律意义：应声反映「对方是否听懂/认可」，不能直接删，只能弱化。

### 6.4 话轮统计（F 区，回答「谁急了」）

```
话轮总数 214   我方打断 3 次   对方打断 11 次
重叠总时长 8.4s（占通话 0.6%）
最长一次重叠：对方在 14:21 插话，持续 1.76s
```

- 点击统计数字 → 过滤出对应插话行（`filter=interruption`）。
- 纯前端计算，逐段两两比较；400 段 O(n²) 可接受（≈8 万次），若超 2000 段改用扫描线 O(n log n)。

### 6.5 视图切换（可选增强）

工具条提供「重叠呈现」三选一：

| 模式 | 说明 | 适用 |
|---|---|---|
| **完整句（默认）** | 长句不切，重叠字下划线 | 阅读/打印/质证 |
| 并排双栏 | 重叠双方左右并列，突出冲突 | 两人抢话密集处 |
| 纯时间流 | 按起止时间逐行（旧行为，允许碎片） | 与旧数据/字幕对齐 |

---

## 7. 关键节点标注体系

### 7.1 自动识别（纯正则 + 词典，零后端）

| 类别 | 触发 | 颜色 |
|---|---|---|
| 金额 | `[¥￥]?\d[\d,.]*(万|元|块|块钱)`、`几万` | 金 |
| 日期 | `\d{1,4}[年/-]\d{1,2}[月/-]\d{1,2}日?`、`\d+月\d+日`、`\d+号` | 蓝 |
| 案号 | `（\d{4}）[\u4e00-\u9fa5]{1,4}\d{2,4}(民|行|刑|执|知)[初终再]?\d+号?` | 紫 |
| 电话/证件 | 手机号、身份证号 | 青 |
| 承诺 | 我保证/一定/肯定/答应/承诺/绝对不会/放心 | 绿 |
| 威胁/施压 | 报警/告你/起诉你/弄死/走着瞧/曝光/上门 | 红 |
| 关键法律用语 | 不立案/裁定/受理/开庭/证据/判决/信访/执行 | 灰金 |

实现：对每段 `text` 跑 `RegExp.exec`（带全局），记录 `{segId, offset, len, cat}`；
渲染时按 offset 插入 `<mark class="tag tag--money">`。注意**先转义 HTML 再插标签**（XSS/`<` 防注入）。

### 7.2 人工书签（质证笔记）

- 选中文本 → 浮动「⚑ 标记」→ 选择类别/写备注（如「对方承认不立案」）。
- 存入 `localStorage`（键 `timeline.bookmarks.<fileName>`），随文件携带；可导出 JSON。
- 侧栏 D 区按类别分组，点击跳转并闪烁定位。

### 7.3 与自动高亮区分

人工书签用左侧粗色条（⚑），自动识别只做底色/文字色，二者不混淆——**证据解读 vs 机器识别**必须可辨。

---

## 8. 交互设计

| 操作 | 行为 |
|---|---|
| 点击笔录行 / 全局尺任意处 | `seek(sec)`，播放头定位，行高亮 |
| 播放跟随（默认开） | `timeupdate` 时自动滚动到当前行并高亮，手动滚动暂停跟随 3s 后恢复 |
| 键盘 | `↑/↓` 上/下一句；`空格` 播放/暂停；`Enter` 跳到当前句；`/` 聚焦搜索；`J/K` 快退/快进 5s |
| 搜索 | 实时过滤 + 命中词高亮；显示「第 N 处 / 共 M 处」并 ↑↓ 跳转 |
| 说话人过滤 | 全部 / 我方 / 对方 |
| 类别过滤 | 金额 / 日期 / 案号 / 承诺 / 威胁 / 插话 |
| 打印 / 导出 | `window.print()`；`导出笔录(.txt)` 复用 `buildLinedTranscript` 格式 |

### Seek 桥接（单文件同时兼容 Electron 内嵌与独立浏览器）

```js
// 统一出口：宿主优先（Electron 播放器），否则退回内置 <audio>
function seek(sec) {
  if (typeof window.__onSeek === 'function') { window.__onSeek(sec); return; }
  const a = document.getElementById('audio');
  if (a) { a.currentTime = sec; a.play?.(); }
}
window.addEventListener('message', (e) => {
  // 宿主 → 视图：同步播放进度 / 时长
  if (e.data?.type === 'player-time') { onPlaybackTime(e.data.currentTime); }
});
```

---

## 9. 与纸质庭审笔录对齐 & 打印

### 9.1 四列格式（对齐书记员习惯）

沿用现有导出口径 `序号 \t [起-止] \t 说话人：文本`（`transcriptExport.ts`），
打印时改为**表格式**：

```
通话录音转写                                    案号：（2024）沪7101行初123号
对方号码：138…    通话开始：2024-10-08 09:12:03（25分14秒）   设备：Pixel 7
录音文件：rec_20241008_091203.m4a（25分10秒）
────────────────────────────────────────────────────────────────────────
序号  时间区间          内容
0001  00:02.25–00:03.69 我方：喂
0002  00:03.69–00:05.25 对方：啊喂，你好，请问钟先生吗？
…
────────────────────────────────────────────────────────────────────────
说明：下列时间为「录音位置」（相对录音文件；静音期不产帧，与墙钟可能不一致）。
      重叠/插话标注为算法推断，以原始音频为准。转写由 AI 生成，仅供办案参考。
```

### 9.2 打印 CSS

```css
@page { size: A4; margin: 18mm 15mm; }
@media print {
  .toolbar, .ruler-zoom, .fab { display: none; }
  .header, .stmt-footer { position: static; }
  .row { break-inside: avoid; }          /* 一行话不跨页断开 */
  .row-time { font-variant-numeric: tabular-nums; }  /* 时间列对齐 */
  mark, .ov-word, .badge {              /* 打印保留语义：底色转边框/下划线 */
    -webkit-print-color-adjust: exact; print-color-adjust: exact;
  }
  a[href]::after { content: ""; }       /* 不打印 URL 噪声 */
}
```

### 9.3 说话人称谓可配置

质证文书常需「申请人/被申请人」「原告/被告」。页眉提供称谓映射输入，
仅改变行首前缀显示，不改数据（`speakers.self/peer` → `label.self/peer`）。

---

## 10. 证据可信度声明（必须常驻页面）

- **时间戳精度**：ASR 字级时间戳精度约 ±0.1–0.3s；界面统一显示 2 位小数，但声明写明
  精度上限，避免「0.08 秒」这类数字被当成精确事实。
- **录音位置 ≠ 墙钟**：voice-call 源静音期不产帧，文件时长 ≈ 墙钟但非严格相等（现有
  `transcriptExport` 已有同款声明，复用）。
- **重叠标注是推断**：颜色/下划线来自时间区间相交计算，不是人耳确证。
- **完整性**：本视图不删改任何原话；`partial=true`（有片段失败）时页眉挂红条
  「本条转写未完成（已完成 x/y 段）」，不得当作完整证据。
- **可追溯**：每行可一键跳原音；打印件保留文件位置，便于当庭回放核对。

---

## 11. 关键 CSS / JS 逻辑骨架

### 11.1 重叠与字级标注核心（纯函数，可单测）

```js
const empty = (s) => !s || !s.length;

/** 回并旧数据里被物理截断的碎片：同说话人、间隔<0.3s、碎片<0.5s、语义未完 */
function remergeFragments(segs) {
  const out = [];
  for (const s of [...segs].sort((a, b) => a.startSec - b.startSec)) {
    const p = out[out.length - 1];
    const shortFrag = (s.endSec - s.startSec) < 0.5 && !/[。！？；]$/.test(s.text.trim());
    if (p && p.ch === s.ch && s.startSec - p.endSec < 0.3 && shortFrag) {
      p.endSec = Math.max(p.endSec, s.endSec);
      p.text = p.text + s.text;                 // 直接续接，恢复原句
      if (p.words && s.words) p.words = p.words.concat(s.words);
      continue;
    }
    out.push({ ...s, words: s.words ? [...s.words] : undefined });
  }
  return out;
}

/** 计算重叠关系与打断归属 */
function analyzeOverlap(segs) {
  const byId = new Map(segs.map((s, i) => [i, { overlaps: [], interruptedBy: [], isInterrupter: false }]));
  for (let i = 0; i < segs.length; i++) {
    for (let j = 0; j < segs.length; j++) {
      if (i === j) continue;
      const A = segs[i], B = segs[j];
      if (A.ch === B.ch) continue;
      const os = Math.max(A.startSec, B.startSec);
      const oe = Math.min(A.endSec, B.endSec);
      if (os < oe) {
        byId.get(i).overlaps.push({ other: j, start: os, end: oe });
        // B 后开始且落在 A 区间内 ⇒ B 是打断方
        if (B.startSec > A.startSec && B.startSec < A.endSec) {
          byId.get(i).interruptedBy.push(j);
          byId.get(j).isInterrupter = true;
        }
      }
    }
  }
  return byId;
}

/** 字级：把与对方重叠区间相交的 word 标出（用 word 中点判定，避免边界抖动） */
function markOverlapWords(seg, overlaps) {
  if (empty(seg.words) || empty(overlaps)) return seg.words ?? null;
  return seg.words.map((w) => {
    const mid = (w.startSec + w.endSec) / 2;
    const hit = overlaps.some((o) => mid >= o.start && mid < o.end);
    return hit ? { ...w, overlap: true } : w;
  });
}
```

### 11.2 请求动画帧渲染（400 段足够，无需虚拟列表）

```js
function renderList() {
  listEl.innerHTML = '';
  const frag = document.createDocumentFragment();
  for (const seg of viewSegments) {
    const el = document.createElement('div');
    el.className = `row row--${seg.ch === 0 ? 'self' : 'peer'}`;
    el.dataset.start = seg.startSec;
    el.tabIndex = 0;
    el.innerHTML =
      `<div class="row-no">${String(seg.no).padStart(4, '0')}</div>` +
      `<div class="row-time">${clock(seg.startSec)}–${clock(seg.endSec)}</div>` +
      `<div class="row-body">` +
        `<span class="row-speaker">${speakerName(seg.ch)}：</span>` +
        renderText(seg) +                 // 内部先 escapeHtml，再按 offset 插 mark/ov-word
        renderBadges(seg) +               // ⟂插话 / 被打断 / 应声 / ⚑书签
      `</div>`;
    el.addEventListener('click', () => { seek(seg.startSec); setActive(el); });
    frag.appendChild(el);
  }
  listEl.appendChild(frag);
  renderRuler();                          // 同步全局尺
}
```

### 11.3 全局时间尺

```js
function renderRuler() {
  const dur = totalDurationSec();
  rulerTracks.innerHTML = '';
  for (const ch of [1, 0]) {                       // 上=对方 下=我方
    const lane = document.createElement('div');
    lane.className = 'lane';
    for (const seg of segments.filter((s) => s.ch === ch)) {
      const b = document.createElement('i');
      b.className = 'lane-block';
      b.style.left = `${(seg.startSec / dur) * 100}%`;
      b.style.width = `${Math.max(0.3, ((seg.endSec - seg.startSec) / dur) * 100)}%`;
      b.title = `${speakerName(ch)} ${clock(seg.startSec)}`;
      lane.appendChild(b);
    }
    rulerTracks.appendChild(lane);
  }
  // 重叠带：两泳道区间的交集
  for (const { start, end } of overlapBands()) {
    const d = document.createElement('div');
    d.className = 'overlap-band';
    d.style.left = `${(start / dur) * 100}%`;
    d.style.width = `${((end - start) / dur) * 100}%`;
    d.title = `重叠 ${clock(start)}–${clock(end)}`;
    rulerTracks.appendChild(d);
  }
  renderPlayhead();
}
```

### 11.4 播放跟随

```js
function onPlaybackTime(t) {
  playhead.style.left = `${(t / totalDurationSec()) * 100}%`;
  if (!follow) return;
  const row = currentRowAt(t);
  if (row && row !== activeRow) { setActive(row); row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
}
```

### 11.5 关键节点高亮（先转义后插入）

```js
function escapeHtml(s) { return s.replace(/[&<>"]/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;' }[c])); }

const RULES = [
  { cat: 'money', re: /[¥￥]?\d[\d,.]*(?:万|元|块(?:钱)?)/g },
  { cat: 'date',  re: /\d{1,4}[年/-]\d{1,2}(?:[月/-]\d{1,2}日?)?|\d{1,2}月\d{1,2}日|\d{1,2}号/g },
  { cat: 'case',  re: /[（(]\d{4}[）)][\u4e00-\u9fa5]{1,4}\d{2,4}(?:民|行|刑|执|知)[初终再]?\d+号?/g },
  { cat: 'promise', re: /保证|一定|肯定|答应|承诺|绝对不会|放心/g },
  { cat: 'threat',  re: /报警|告你|起诉你|弄死|走着瞧|曝光|上门/g },
];

function tagText(escaped, segId) {
  let html = escaped;
  for (const { cat, re } of RULES) {
    html = html.replace(re, (m) => `<mark class="tag tag--${cat}" data-seg="${segId}">${m}</mark>`);
  }
  return html;
}
```

---

## 12. 完整格式样例（用题给数据渲染）

```
通话录音转写 · 时间轴视图                     案号：（2024）沪7101行初123号
对方号码：138****0000   通话开始：2024-10-08 09:12:03（25分14秒）  设备：Pixel 7
录音文件：rec_20241008_091203.m4a（25分10秒）
────────────────────────────────────────────────────────────────────────────
 序号   时间区间            内容
 0001   00:02.25–00:03.69   我方：喂
 0002   00:03.69–00:05.25   对方：啊喂，你好，请问钟先生吗？
 0003   00:05.25–00:06.37   我方：对
 0004   00:06.37–00:15.97   对方：你好那个上海铁路运输法院那个信访办的。
                                 啊，我们听三中院有一个信访登记，这个转过来了，
                                 说你投诉不立案的情况。
        ▸ 重叠区 14.21–15.97（我方插话）   ⟂ 被打断
 0005   00:14.21–00:19.37   我方：对，是不立案，不是不立案，是不立案以及不出裁定。
        ⟂ 插话（打断对方，重叠 1.76s）
────────────────────────────────────────────────────────────────────────────
话轮统计：我方打断 1 次 · 对方打断 0 次 · 重叠总时长 1.76s
说明：时间为「录音位置」，静音期不产帧，与墙钟可能不一致；重叠/插话为算法推断，
      以原始音频为准；转写由 AI 生成，仅供办案参考。
```

关键差异对比：

| | 旧（截断） | 新（本方案） |
|---|---|---|
| 对方长句 | 被切成 `…转过来了，` + `说你投诉不立案的情况`（0.08s） | 一句完整，区间 `06.37–15.97` |
| 重叠 | 时间单调但语义破碎 | 保留重叠，字级下划线标出冲突点 |
| 插话语义 | 丢失 | `⟂ 被打断` / `⟂ 插话` 徽标 + 统计 |
| 可读性 | 碎片多、像坏数据 | 如庭审笔录，可直接打印质证 |

---

## 13. 边界情况与降级

| 情况 | 处理 |
|---|---|
| `mode=mono`（无说话人分离） | 顶部黄条说明原因（复用 `dialogueFallbackText`），单泳道渲染，隐藏打断统计 |
| `words[]` 缺失（MiMo 路径） | 段级重叠标注（整段虚线边框），不逐字标 |
| `partial=true` | 页眉红条「未完成 x/y 段」，导出文件带同款声明 |
| 历史数据已被截断 | `remergeFragments()` 回并；界面挂「已自动回并 N 处截断」提示，可一键查看原始片段 |
| 段数 > 2000 | 重叠检测改扫描线 O(n log n)；列表虚拟滚动 |
| 极长单句（>200 字） | 完整显示、自动换行，不折叠；提供「聚焦此句」大片阅读模式 |
| 时间戳越界/负值 | 渲染前 `clamp(0, fileDur)`，脏数据跳过并计数 |
| 同时三人以上（多声道） | 当前仅双人；>2 声道时降级为单流 + 说话人标签，不做泳道 |

---

## 14. 验收清单（编码完成自检）

- [ ] 视图内不存在时长 < 0.3s 的独立行（应声词除外，且被识别为应声）。
- [ ] 题给样例中 `06.37–15.97` 对方长句保持一句完整，未产生 `14.13–14.21` 碎片。
- [ ] 重叠区在被打断句内以字级下划线标出（有 `words` 时），且原文字符零增删。
- [ ] 每行点击可 `seek`；播放头随 `timeupdate` 移动并自动跟随高亮。
- [ ] 话轮统计正确：打断方=后开始且跨越对方者；应声词不计入。
- [ ] 金额/日期/案号/承诺/威胁五类自动高亮，offset 正确，HTML 已转义。
- [ ] 人工书签可增删、存 localStorage、侧栏跳转。
- [ ] 打印：A4 四列、行不跨页、时间列对齐、颜色语义保留。
- [ ] 页眉元信息与数据完整性声明齐全；`partial` 有红条。
- [ ] 单文件、无 CDN、无框架；双击浏览器可打开；Electron 内嵌走 `__onSeek` 桥。

---

## 附：与现有代码的衔接点

- 数据：`src/callAudio/dialogue.ts` 的 `DialogueSegment` / `DialogueTranscript` 直接复用。
- 时间格式：`secToClock`（mm:ss）/ `secToHms`（HH:MM:SS）复用，导出沿用 `buildLinedTranscript`。
- Seek：现有 `CallTranscriptDialogue.vue` 的 `emit('seek', sec)` 语义一致；HTML 版通过
  `window.__onSeek` 或 `postMessage` 对接播放器。
- 视觉：本视图是现有气泡视图的**时间轴/质证补充视图**，不是替代；气泡适合快速浏览，
  时间轴适合定位与打印。
