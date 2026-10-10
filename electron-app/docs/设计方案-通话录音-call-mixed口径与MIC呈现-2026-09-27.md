# 设计方案：call-mixed 口径与 MIC 伴生件呈现（S23 Ultra 调研驱动）

> 2026-09-27 · 录音功能架构师产出 · 状态：**设计文档，未实施**
> 驱动事实：三星 S23（Android 16）HAL 按 AOSP 规范把 `VOICE_CALL` 实现为**双向混音单路**（再复制成双声道）；
> 现行管线把它判成 `duplicated` → coverage=`peer-only` → UI 说「仅对端通道」——**对这类设备是谎**（文件里双方都在）。
> 同机 MIC 兜底可用，产出 `_我方MIC.wav`，但渲染层零消费（store 已解析、无组件呈现）。

---

## 0. 结论速览（五问五答）

| 问题 | 结论 |
|---|---|
| `call-mixed` 放哪一层 | **CoverageCaliber（口径层），不动 ChannelVerdict（测量层）**。判据 `verdict==='duplicated' && source==='voice-call'`，落点在 `describeCoverage`（零签名变更）。与派单字面（写进 ChannelVerdict）有一处**已论证偏离**，见 §2.3 疑点① |
| 「双方都在」怎么确认 | 复用既有 `selfBleedSuspected` 三态（suspected/clear/inconclusive）作为 call-mixed 的**内容确认子态**，不新增测量、不新增 integrity 键 |
| integrity_json 变更 | **零新键、零 ALTER**；仅 `coverage` 枚举增值 `'call-mixed'`（P2 附带：`streamMode` 增值并收编四处拷贝为单一出处函数） |
| MIC 入口 | 列表行＝被动小徽标「MIC另存」；复核工作区侧栏＝入口块（打开文件/打开目录，走扩展后的 `callAudio:open` 四模式，渲染层只传 id 不传路径）。**不新增 `<audio>`**（D8-1 属主红线） |
| 旧行兼容 | **不回填、不迁移**。仅一条显示层再诠释：`peer-only + duplicated + selfBleedSuspected===true` 的存量行按「双方同轨（实测）」呈现（判据全部来自行内已存事实，确定性、可单测）；其余存量行文案不变 |

---

## 1. 现状机理（为什么 S23 被误报）

现行 `describeCoverage`（wavUtil.ts）对 mono 主档的兜底分支是 `peer-only`，其成立前提是注释里那条**设备约定**：
「voice-call 家族里 L=上行（我方）、R=下行（对方）」。SM-G9880 的 HAL 确实这么给（分轨，判 `separable-speakers` → 立体声）；
S23 的 HAL 按 AOSP 对 `AudioSource.VOICE_CALL` 的定义（**uplink + downlink 混合为一路**）给单路混音、再复制成双声道 ⇒
`analyzeChannels` 实测 `identicalRatio > 0.9` → `duplicated`（这一步是对的，测量没说谎）⇒ coverage 落到 `peer-only`（**这一步是推定**：
把「两声道相同」+「voice-call」推定成「只有对端那一路」）。错就错在口径层拿设备约定当了普适事实。

同时，`toMasterWav` 对 mono 主档已经在跑 `detectSpeakers`（串音实测 `bleed`），S23 这类混音件里**两个基频可分的说话人本来就被测出来了**——
今天这个结果被表述成「疑似我方串音」（警告语气），而对 call-mixed 设备它是**好消息**（双方确实都在）。
测量早已就位，缺的只是口径与文案的正确解读。这是本方案「零新测量」的依据。

---

## 2. 声道判定：分层与新决策树

### 2.1 分层原则（决策 C 的延伸，不新造轮子）

```
测量层  analyzeChannels → ChannelVerdict      「信号长什么样」（纯函数，只吃音频数据，不知道采集源）
口径层  describeCoverage → CoverageCaliber    「管线从哪条通路产出」（吃 verdict + source + layout + bleed）
呈现层  coverageDisplay  → 徽标/语气/note      「对用户怎么说」（吃 integrity 存量字段，唯一文案出处）
```

`call-mixed` 的本质是**口径事实**（voice-call 通路按定义承载双向；设备把它混成一路交给我们），不是新的信号形态
（信号形态仍是「两声道相同」=`duplicated`）。所以落口径层，测量层一字不动。

### 2.2 决策树（★ = 本方案新增节点）

**测量层（analyzeChannels，无改动）**：

```
maxV < 0.3s ──────────────────────────► silent
channels < 2 ─────────────────────────► mixed-in-both
identicalRatio>0.9 或 correlation>0.97 ─► duplicated        ←S23 件落在这里（测量正确，保持）
minV<0.2·maxV 且 maxV>0.5 ────────────► one-sided(activeChannel=较响一路)
f0 分离(>12%) 或 包络独立(corr<0.3 或 overlap<0.6·minV) ─► separable-speakers
其余 ─────────────────────────────────► mixed-in-both
```

**口径层（describeCoverage，分支顺序即优先级）**：

```
silent ──────────────────────────────────────────► coverage=silent
layout=stereo ───────────────────────────────────► coverage=stereo-self-peer
source ∈ {mic, voice-call-uplink} ───────────────► coverage=self-only
one-sided 且 activeChannel=0 ────────────────────► coverage=self-only
★ duplicated 且 source='voice-call' ─────────────► coverage=call-mixed（保留 bleed 三态，见下）
separable-speakers（被强制 mono）────────────────► coverage=both-mixed
其余（含 duplicated@其他源、one-sided@ch1、
     mixed-in-both@非我侧源）────────────────────► coverage=peer-only（bleed 三态，现状不变）
```

★ 分支要点：
- **家族收窄**：只有 `source === 'voice-call'` 精确匹配才进 call-mixed。`voice-call-uplink`（我侧，已有分支）、
  `voice-call-downlink`（对侧单向路，claim 混音即谎）都不进。派单措辞「voice-call 家族」在此**收窄为单值**，见 §2.3 疑点②。
- **bleed 不再 noBleed**：call-mixed 口径下串音实测＝「双方是否实测可分」的确认证据，必须随 coverage 一起写入
  （`CoverageVerdict.selfBleedSuspected` 的 JSDoc「仅在 peer-only 时有意义」同步改为「peer-only 与 call-mixed 两个口径下有意义，语义由呈现层按 coverage 解读」）。
- **零新测量/零新成本**：bleed 在 toMasterWav 的 mono 分支本来就算（duplicated 必走 mono），describeCoverage 只是放行。
- `uplinkMissing/downlinkMissing` 派生自 coverage，call-mixed 时两者皆 undefined（通路承载双向，无缺口claim）——自动正确，无需改。

**call-mixed 的内容确认子态（呈现层消费，判据=既有 bleedVerdict 三态）**：

```
bleed.twoSpeakers=true 且 framesSampled≥24 ─► suspected   「双方实测可分」（success）
selfBleedSuspected=false 且证据帧数足够 ────► clear       「仅测得单一说话人」（info）
其余（帧数不足/未测/证据缺失）─────────────► inconclusive「双方存在性未判定」（info）
```

### 2.3 与派单字面条件的偏离（疑点三段协议，交 James 终裁）

**疑点①：call-mixed 不进 ChannelVerdict 枚举。**
派单条件为「identicalRatio>0.9 + detectSpeakers≥2 簇 + voice-call 家族」。按字面把三条件合取进 verdict 有两个实害：
1. **同性别盲区复现原 bug**：≥2 簇要求基频差 ≥8 半音（SPEAKER_SEP_MIN=1.6 的真机标定），两个男声/两个女声的通话
   测不出第二簇 ⇒ 回落 `duplicated`→`peer-only` ⇒ S23 上**恰好把要修的谎原样保留**给同性别通话。
   而口径判据（source+verdict）不依赖内容测量，同性别件同样得到正确口径「设备混音单路」，内容确认另说（子态 inconclusive/clear）。
2. **测量层被配置污染**：analyzeChannels 今天只吃音频数据，verdict 是纯信号事实；塞进 source 后同一份音频在不同配置下
   verdict 不同，「数据层唯一真值」的含义被稀释，且 toMasterWav/testCapture/离线复算全部签名传染。
分层后派单三条件的语义全部保留：identicalRatio>0.9 ⇒ verdict=duplicated（测量层）；voice-call ⇒ 口径层分支；
≥2 簇 ⇒ 确认子态（suspected）而非口径门槛。**若终裁仍要 verdict 增值**，备选方案 A 的改造面清单见附录 B。

**疑点②：「voice-call 家族」收窄为 `source==='voice-call'` 单值**（理由见 §2.2 ★ 要点第一条）。

---

## 3. 文案映射表（呈现层唯一出处 = coverageDisplay.ts）

徽标＝列表「对方」列下方 + 工作区「录到了谁」；note＝tooltip/详情。verdict 一律只以「（声道形态实测：x）」排障后缀出现。

### 3.1 新口径 call-mixed（三子态）

| 子态 | 徽标 text | tone | note 要点 |
|---|---|---|---|
| suspected | **双方混音（设备特性）** | success | 口径：采集源 voice-call 按定义承载上行+下行，实测两声道内容相同＝设备把双向混音成单路交付，**不是数据损坏**；内容实测检出两个基频可分的说话人（簇 xxHz/yyHz、分离度 z）⇒ 双方语音确在同一轨。边界：无分轨、双方不可单独试听；同性别（基频差<约8半音）本方法测不出，本条是测得出的情形。有 micFilePath 时追加一句指路侧栏「我方 MIC 另存」 |
| clear | 双方混音（设备特性） | info | 口径同上；内容实测只检出单一说话人的音高特征 ⇒ 可能整通只有一方说话（如听 IVR/语音信箱），也可能同性别两人本方法分不出。请试听确认 |
| inconclusive | 双方混音（设备特性·双方存在性未判定） | info | 口径同上；浊音帧仅 N 帧（不足 24）或本行未测 ⇒ 既不说「双方都在」也不说「只有一方」。请试听确认 |

（三态语气纪律：call-mixed 是**设备正常行为**，任何子态都不得用 warning——warning 会制造「狼来了」，与 D7 诊断记录的降噪方向相反。）

### 3.2 既有口径（不变项仅列徽标，全表供实现卡对照）

| coverage | 徽标 | tone | 变化 |
|---|---|---|---|
| stereo-self-peer | 双声道：L=我方 / R=对方 | success | 无 |
| self-only | 仅我方通道 | info | 无 |
| both-mixed | 双方混在一条轨 | warning | 无（与 call-mixed 的区分：both-mixed＝**我们**把可分离内容强制降轨；call-mixed＝**设备**交付时已混） |
| silent | 未采到声音 | warning | 无 |
| peer-only + suspected | 仅对端通道，检测到疑似我方串音 | warning | 无（新行；call-mixed 分流后此态只剩非 voice-call 源） |
| peer-only + clear | 仅对端通道 | info | 无 |
| peer-only + inconclusive | 仅对端通道（未做串音判定） | info | 无 |
| duplicated-mono / mixed-self-peer / peer + mic-file | （历史口径三案） | — | 无，存量如实呈现 |
| （无 coverage）双声道 / 单声道 | 旧双路（时间轴未对齐）/ 仅对端通道（未实测标注） | warning / info | 无 |

### 3.3 存量行显示层再诠释（唯一一条回溯规则，见 §6）

| 行内事实（全部已存） | 呈现 | tone |
|---|---|---|
| coverage=peer-only ∧ verdict=duplicated ∧ selfBleedSuspected=true | **双方语音同轨（实测）** | warning→保持（证据形态未变，只是不再断言「仅对端」） |
| 同上但 suspected≠true | 原文案不动（仅对端通道…） | — |

note：「本行按写入口径为『仅对端通道』（早于 call-mixed 口径上线）；行内串音实测检出两个基频可分的说话人 ⇒ 该单声道里**双方语音都在**（成因：设备把双向混成单路，或对端通路回采我方声音，二者在数据上不可区分）。不回填库内口径，请试听确认。」
——注意徽标刻意**不写「设备特性」**：存量行的机制不可考，只陈述实测内容事实（不猜话纪律）。

### 3.4 ChannelVerdict → 用户可见文案 对照（满足派单交付物字面）

| ChannelVerdict | 可能落到的 coverage | 用户看到 |
|---|---|---|
| separable-speakers | stereo-self-peer / both-mixed | 双声道：L=我方/R=对方 · 双方混在一条轨 |
| **duplicated** | **call-mixed（voice-call 源）★** / peer-only（其他源）/ self-only（我侧源） | **双方混音（设备特性）三子态★** / 仅对端通道三子态 / 仅我方通道 |
| one-sided | self-only(ch0) / peer-only(ch1) | 仅我方通道 / 仅对端通道… |
| mixed-in-both | self-only / peer-only | 同上 |
| silent | silent | 未采到声音 |

---

## 4. UI 设计：MIC 伴生件入口

### 4.1 设计约束（既有裁决，不可违反）

1. **audio 属主红线（D8-1）**：全仓 `<audio>` 仅 CallTranscriptTimeline 与 CaseWorkspace 通信 tab 两处；列表与复核载体零 audio。
   ⇒ MIC **不做应用内播放器**，入口＝系统播放器打开（既有 `shell.openPath` 链）。
2. **时间基准诚实**：MIC 件独立时间基准（连续产包 vs 主路有声才产包），**禁止**任何「与主档同步/对齐播放」的暗示；
   双向混音已永久废弃（开发任务书-通话录音契约变更）。
3. **路径权威在主进程/库**：渲染层只传录音 id，不传路径（appmedia id-only 教义 + callAudioOpen 既有守卫注释同源）。
4. fail-closed：无 micFilePath ⇒ 整块不渲染（不渲染空槽/假元件）。

### 4.2 列表行（CallRecordingsPage「对方」列）——被动标识

```
┌ 对方 ─────────────────────────┐
│ 张三                           │
│ 13800001111                    │
│ [双方混音（设备特性）] [MIC另存] │   ← 覆盖度徽标（既有）+ 新小徽标
└─────────────────────────────────┘
```
- `[MIC另存]`：el-tag size=small type=info，tooltip＝「我方语音另有独立 MIC 文件（独立时间基准，不与主档同轴）；打开入口在复核工作区」。
- 判据单源：store 新纯转发 `micFileOf(row): string | null`（= parseIntegrity(row)?.micFilePath ?? null），组件零解析零判定。
- 不可点击（列表保持 D8-1 精简操作区；点击语义留给工作区）。
- **刻意不并进 ⚠ 完整性串、不并进拼接徽标**：MIC 另存不是缺陷也不是分段事实，是第三正交面（D7-6① 徽标分面先例）。

### 4.3 复核工作区（CallRecordingWorkspace 侧栏）——入口块

位置：「完整性与证据固定」区、既有 [打开文件][打开所在目录] 按钮块之后（同一动作族，就近）：

```
┌ 侧栏 ──────────────────────────────────────┐
│ … 录到了谁: [双方混音（设备特性）] + note     │
│ … SHA-256 两块 …                            │
│ [打开文件] [打开所在目录]                     │
│ ── 我方 MIC 另存 ──────────────────  (v-if) │
│ 我方语音的独立文件（MIC 通路，独立时间基准，  │
│ 不与主档对齐，仅供单独试听我方声音）          │
│ X:\电话录音\S23\2026-09-27\…_我方MIC.wav     │  ← crw-sub 小字 + title 全路径
│ [打开 MIC 文件] [打开 MIC 所在目录]           │
│ … 采集分段诊断 / 完整性原始账（既有折叠区）…   │
└─────────────────────────────────────────────┘
```
- 渲染门：`v-if="micPath"`（store.micFileOf 转发）；打印面：侧栏整列不出件（既有纪律），若要把 MIC 事实上纸，
  在**工作区自管的非 scoped 打印块**加一行「我方 MIC 另存：<文件名>（独立时间基准）」（T2-1 同门不同树先例）——P2，实现卡核对打印头结构后定。
- 打开失败（文件被移走/账本滞后）：IPC 返回 `{ok:false,error}` → ElMessage 报错，文案不装作文件还在。

### 4.4 IPC/store 接线（最小改造面）

| 层 | 改动 |
|---|---|
| `bootstrap.ts callAudioOpen` | mode 扩为 `'file' \| 'folder' \| 'mic' \| 'mic-folder'`；mic 模式：按 id 取行 → 解析 integrity.micFilePath → 无/文件不在 ⇒ `{ok:false,error:'本条没有我方 MIC 另存文件，或文件已被移动'}`；有 ⇒ `shell.openPath`（folder 取 dirname）。路径解析只在主进程 |
| `main.js` | `callAudio:open` 的 mode 白名单归一扩为四值（未知值落 'file'，D7-4A format 白名单先例）；**改 .js 必跑 npm run lint**（宪法 §1.6） |
| `preload.js` / `types.d.ts` | callAudioOpen mode 联合类型同步（契约对归后端卡，前端只消费） |
| `stores/callRecordings.ts` | 新 `micFileOf(row)` 纯转发 + `openFile` mode 类型放宽；零新状态 |

被否方案留档：`appmedia://mic/<id>` + 侧栏 `<audio>`——应用内试听体验更好，但违 D8-1 属主红线，须用户明示豁免才开卡（§8 疑点⑥）。

---

## 5. 数据模型变更

| 项 | 变更 | 说明 |
|---|---|---|
| DB schema | **无** | 零 ALTER、零重建 |
| integrity_json | **无新键**；`coverage` 增值 `'call-mixed'` | 写入点唯一在 describeCoverage（finalize/boot-repair 单段/boot-repair 拼接/testCapture 四处调用同一出口，自动一致） |
| `wavUtil.ts` | `CoverageCaliber` 联合 + JSDoc；`CoverageVerdict.selfBleedSuspected` 注释扩语义 | 类型即文档 |
| `db/types.ts` | 自动跟进（coverage 类型 = `CoverageCaliber \| 历史值`，import 单源） | 无手改 |
| `coverageDisplay.ts` | `CALIBERS` 运行时集合 + `'call-mixed'` case 三子态 + §3.3 再诠释分支 | 文案唯一出处 |
| `streamMode`（P2） | 增值 `'mono-call-mixed'`；四处同表达式拷贝收编为 wavUtil 纯函数 `streamModeOf(layout, coverage, source)` | 现状 call-mixed 行会写 `mono-far`（「far」=对端）＝诊断面谎；该键零渲染层消费者，增值零风险；四拷贝收编是「一件事一个出处」硬要求的机械执行 |
| `types.d.ts` | callAudioOpen mode 四值 | 契约同步 |
| MIC 文件哈希/字节（可选，缓议） | `micFileSha256`/`micFileBytes` 暂**不加** | MIC 件今天定位是「试听辅助」非独立证据出件；若用户要求把它纳入证据固定（出件/上纸/哈希），另开微卡 |

---

## 6. 向后兼容（旧录音行策略）

1. **不回填、不迁移、不重写库内 coverage**（决策 C 先例：「存量行如实呈现，不回填推定」；重写会毁掉「写入口径」的审计痕迹）。
2. **新口径只在写入时产生**：本卡上线后 finalize/恢复路径的新行自动带 call-mixed；已 finalized 的旧行库内永远是 peer-only。
3. **唯一回溯＝显示层再诠释（§3.3）**：`peer-only ∧ duplicated ∧ suspected` 的旧行按「双方语音同轨（实测）」呈现。
   合法性论证：判据三个字段全部是行内已存实测事实，两个基频可分的说话人在单声道里 ⇒「仅对端」必假——这是**演绎**不是推定，
   纯显示函数、零 IO、表驱动可单测。机制（HAL 混音 vs 声学回采）不可考 ⇒ 文案只说内容事实、不写「设备特性」。
   未确认（clear/inconclusive）的旧行**保持原文案**：真·仅对端设备（如 downlink 复制件）与单向通话、同性别通话在存量数据上不可区分，保守呈现。
4. **旧行 MIC 入口自动生效**：呈现门读 integrity.micFilePath，历史上写过账的行（mic-fallback 用户）无需任何迁移即出现入口；
   账本滞后指针由**在途的 S23 改名/删除一致性修复**（工作区未提交 diff：micPathOf 单一出处 + 改名随行 + 删除带走）兜住，
   点不开的残余情形由 openFile 错误文案诚实呈现。**依赖顺序：本方案实施卡必须排在该修复收口之后（或同批）。**
5. **守卫测试兼容**：verdict 枚举不变 ⇒ callAudioChannels.test.ts 的 analyzeChannels 断言零触碰；coverageDisplay.test.ts 增案不改成案。

---

## 7. 测试计划（表驱动，零真实设备/网络）

| # | 用例 | 钉什么 |
|---|---|---|
| 1 | describeCoverage：duplicated+voice-call → call-mixed，bleed 三态各自透传 | ★ 分支与子态 |
| 2 | duplicated+voice-call-downlink → peer-only；duplicated+voice-call-uplink → self-only；duplicated+output → peer-only | 家族收窄（疑点②的钉） |
| 3 | silent 优先于 call-mixed（voice-call 静音件仍 silent） | 分支顺序 |
| 4 | coverageDisplay：call-mixed × {suspected/clear/inconclusive} 徽标逐字 + tone + note 关键词（含「不是数据损坏」「请试听确认」） | 文案单源 |
| 5 | coverageDisplay：call-mixed 任何子态 type≠warning | 语气纪律 |
| 6 | coverageDisplay：存量再诠释三分支（suspected→新文案；clear/inconclusive→原文案逐字不变）；新文案含「不回填」说明、**不含**「设备特性」 | §3.3 |
| 7 | streamModeOf：四旧写点等价 + call-mixed→'mono-call-mixed'（若 P2 采纳） | 收编等价 |
| 8 | callAudioOpen('mic')：无账本→错误信封；有账本→openPath 命中账本路径；'mic-folder'→dirname（DI 假桩） | IPC 守卫 |
| 9 | store micFileOf 无测试基建 ⇒ 逻辑全部留在纯模块（纪律重申，不新增 store 内判定） | — |

真机复测项（S23 + SM-G9880 双机）：S23 自检 voice-call → 徽标=双方混音；S23 打通**男女声**通话 → suspected 子态（success）；
S23 开 mic-fallback → 列表 [MIC另存] + 工作区入口块 + 系统播放器打开成功 + 改名/删除随行（衔接在途修复的复测清单）；
G9880 回归 → 分轨件仍 stereo-self-peer、零文案变化；存量 suspected 行（如有）→ 再诠释文案。

---

## 8. 疑点清单（三段协议：疑点 → 建议 → 待终裁）

| # | 疑点 | 架构师建议 |
|---|---|---|
| ① | call-mixed 落 CoverageCaliber 而非派单字面的 ChannelVerdict（§2.3） | 采纳分层方案；备选 A 改造面见附录 B，若终裁选 A 需接受同性别盲区残留 |
| ② | 「voice-call 家族」收窄为 `'voice-call'` 单值 | 采纳（uplink/downlink 是定向路，claim 混音即谎） |
| ③ | call-mixed 徽标 tone：suspected=success、其余=info、永不 warning | 采纳（设备正常行为不告警） |
| ④ | 存量行显示层再诠释是否违反「不回填推定」 | 采纳：这是显示层对已存实测事实的演绎，库内口径一字不动；若终裁从严，则砍掉 §3.3、旧行全保持原文案（S23 存量行继续显示已知不准确的「仅对端通道」） |
| ⑤ | streamMode 收编（P2）进本卡还是挂账 | 进卡（机械改动 + 四拷贝违反单一出处硬要求）；若嫌卡重可拆微卡 |
| ⑥ | MIC 应用内试听（appmedia://mic/<id> + audio 属主红线豁免） | 本期不做，留档为未来选项，需用户明示豁免才开卡 |

## 9. 非目标 / 红线重申

- 不做 MIC 与主档的混音、对齐、同轴播放（永久废弃契约）；不把 MIC 件送 ASR 做说话人标注（时间基不同，研究级，留档不做）。
- 不新增 `<audio>` 元素；不在列表加操作按钮。
- 不批量回填旧行 coverage；不动 ChannelVerdict 枚举（除非疑点①终裁改判）。
- 设备级「HAL 行为指纹学习」（一次检出 call-mixed 后同设备后续行直接标）＝推定，**不做**。

## 10. 切卡建议（协议 A：单评审 + 门禁×1）

- **卡 1（Nick，后端纯函数层）**：wavUtil（CoverageCaliber+describeCoverage ★ 分支+streamModeOf 收编+JSDoc）、bootstrap callAudioOpen 四模式、main.js 白名单、preload/types.d.ts 契约对、测试 #1–3/7/8。
- **卡 2（Mary，呈现层）**：coverageDisplay（CALIBERS+call-mixed 三子态+再诠释分支）、store micFileOf/openFile 放宽、列表徽标、工作区 MIC 块、（P2）打印头一行、测试 #4–6。
- 卡 2 依赖卡 1 的类型与 IPC；两卡与**在途 S23 改名/删除修复**同批或其后。交接文档-通话录音.md 随卡 2 更新（模块地图+文案口径节）。

---

## 附录 A：S23 件在新管线下的完整数据流（走查）

```
scrcpy --audio-source voice-call（HAL：双向混音 mono → 复制 stereo）
 → raw.wav（48k 立体声，L≡R）
 → toMasterWav：analyzeChannels → identicalRatio>0.9 → verdict='duplicated'
                layout：非 separable → mono（mixChannelsMono，内容无损）
                bleed：detectSpeakers(mono) → 两簇（如 118Hz/231Hz，sep 1.96）→ twoSpeakers=true
 → describeCoverage：duplicated ∧ voice-call → ★coverage='call-mixed'，selfBleedSuspected=true，evidence 照写
 → integrity_json：{coverage:'call-mixed', selfBleedSuspected:true, selfBleedEvidence:{…},
                    verdict:'duplicated', streamMode:'mono-call-mixed'(P2), micFilePath:'…_我方MIC.wav', …}
 → coverageDisplay：「双方混音（设备特性）」success + note（双方实测可分 + 无分轨 + 同性别边界）
 → ASR：mono 整轨送（双方话语都转写，无说话人分离——已知限制，诚实呈现）
```

## 附录 B：备选方案 A（派单字面：ChannelVerdict 增值）改造面清单

若疑点①终裁改判选 A：`analyzeChannels` 增可选参 `source?: string`（缺省永不产 call-mixed，向后兼容），内部用已算好的
`f0Series[0]` 跑 `detectSpeakersInSeries`（零新测量）；判据＝identical∧twoSpeakers∧source 匹配。消费点全审计：
`toMasterWav`（call-mixed 必须与 duplicated 同路 → mono + bleed）、`describeCoverage`（新 verdict 分支）、
`coverageDisplay.verdictHint`（透传字符串，无改）、integrity `verdict` 键值域扩（诊断面/原始账折叠区自动跟随）、
`callAudioChannels.test.ts`/`callAudioService.test.ts` 断言增改、CLAUDE.md §3 callAudio 节 verdict 枚举描述更新。
**残留缺陷（不可修）**：同性别通话 twoSpeakers=false ⇒ verdict 回落 duplicated ⇒ 口径回落 peer-only ⇒ 原误报在该子集原样保留。
