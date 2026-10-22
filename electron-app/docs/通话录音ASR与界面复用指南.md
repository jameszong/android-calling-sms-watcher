# 通话录音 ASR 与界面复用指南

> 来源项目：Android Phone Monitor（`D:\android-calling-sms-watcher-refactor\electron-app`，分支 `refactor/frontend`）
> 整理日期：2026-10-21
> 适用范围：**从一个已经就绪的 WAV 文件出发**做云端转写、说话人分离、对话式转写与结果展示。
> 刻意不包含：ADB/scrcpy 采集（`scrcpyRunner.ts` / `mirrorService.ts` / `bootstrap.ts`）、音频文件如何生成（ripple/修头之外的采集链路）。

本文自包含：另一个项目的开发者**不需要读原项目代码**即可照此实现。凡属"原项目特定业务"的部分都单独标注，可整段丢弃。

---

## 目录

- [一、概述](#一概述)
- [二、ASR 转写管线](#二asr-转写管线)
  - [2.1 音频预处理（wavUtil）](#21-音频预处理wavutil)
  - [2.2 ASR 调用（MiMo 同步路径）](#22-asr-调用mimo-同步路径)
  - [2.3 ASR 调用（豆包异步路径，推荐）](#23-asr-调用豆包异步路径推荐)
  - [2.4 对话式转写（dialogue）](#24-对话式转写dialogue)
  - [2.5 ASR 队列与状态机（asrQueue）](#25-asr-队列与状态机asrqueue)
  - [2.6 限流与重试（asrRateLimit / backoff）](#26-限流与重试asrratelimit--backoff)
- [三、界面设计](#三界面设计)
  - [3.1 全页工作区](#31-全页工作区callrecordingworkspacevue)
  - [3.2 时间轴主视图](#32-时间轴主视图calltranscripttimelinevue)
  - [3.3 录音列表页](#33-录音列表页callrecordingspagevue)
  - [3.4 设置页](#34-设置页callrecordingsettingsvue)
  - [3.5 状态管理](#35-状态管理storescallrecordingsts)
  - [3.6 视觉令牌速查](#36-视觉令牌速查)
- [四、复用指南](#四复用指南)
  - [4.1 最小复用集](#41-最小复用集)
  - [4.2 适配要点](#42-适配要点)
  - [4.3 已知坑](#43-已知坑)
- [五、示例代码](#五示例代码)

---

## 一、概述

### 1.1 模块定位

一条**本地优先**的通话录音转写流水线：拿到 WAV 主档后，按需送云端 ASR，产出三类可用物：

| 产物 | 落点 | 用途 |
|---|---|---|
| 纯文本 `asr_text` | 数据库列 | 列表摘要、`LIKE` 检索、与纯文本工具互通 |
| 结构化对话 `asr_dialogue_json` | 数据库列（JSON） | 「谁 · 何时 · 说了什么」，驱动时间轴与出件 |
| 逐句校订 `corrections_json` | 数据库列（JSON） | 人工改字（含删句），导出/打印取"有效读" |

设计前提有三条，直接决定了后文所有取舍：

1. **ASR 接口不保证时间戳**。MiMo 只回一段纯文本；豆包回句级+字级时间戳。因此"某人何时说了什么"在 MiMo 路径下**只能靠切片位置获得**——先切片、再送 ASR、片段坐标即时间坐标。这解释了为什么会有"按声道 × 按发声片段逐句送"这条看起来昂贵的路径。
2. **双声道可能真的分属两个人**，也可能只是同一内容的复制轨。因此声道形态必须**实测**（`analyzeChannels`），不能推定为"L=我方/R=对方"。只有实测 `separable-speakers` 且主档保留立体声时，才允许做分轨对话转写。
3. **证据工具不能撒谎**。文本永不改写（校订另存旁路）、降级必须带可呈现的理由、测不出结论时必须说"无结论"而不是"未检出"。这条贯穿 `dialogue.ts` / `timelineLayout.ts` / `coverageDisplay.ts` 三个模块的设计。

### 1.2 能力清单

| 能力 | 模块 | 是否纯函数（零 IO） |
|---|---|---|
| WAV 解析/修头/切片/拼接/单声道化 | `wavUtil.ts` | ✅ 全部 |
| 声道形态实测（5 态 verdict） | `wavUtil.analyzeChannels` | ✅ |
| 串音检测（三态：检出/未检出/无结论） | `wavUtil.detectSpeakers` | ✅ |
| 发声片段切分 | `wavUtil.splitVoicedRuns` | ✅ |
| 分帧自适应增益 + 软限幅 | `wavUtil.applyAdaptiveGain` | ✅ |
| MiMo 请求构造/响应解析 | `mimoAsr.ts` | ✅（网络壳另有两个函数） |
| 豆包 submit/query 构造与解析 | `doubaoAsr.ts` | ✅（网络壳另有两个函数） |
| 对话式转写规划 + 阶梯降级 | `dialogue.ts` | ✅ 全部 |
| 校订解析/有效读/整片投影 | `dialogue.ts` | ✅ |
| RPM/TPM 滑窗限流 | `asrRateLimit.ts` | ✅（时间由外部注入） |
| 队列/门禁/编排 | `asrQueue.ts` | 纯函数 + 注入端口 |
| 时间轴布局（话轮/重叠/对轨/迷你图/校验） | `timelineLayout.ts` | ✅ 全部 |
| 出件（txt/SRT）与说话人标签 | `transcriptExport.ts` | ✅ 全部 |
| 「录到了谁」文案 | `coverageDisplay.ts` | ✅ 全部 |
| MP3 编码（可选，豆包路径） | `mp3Encode.ts` | 异步纯计算 |

### 1.3 技术栈

| 项 | 选型 | 备注 |
|---|---|---|
| 语言 | TypeScript | 所有 ASR/布局模块均为 `.ts` |
| 运行时 | Node 18+ / Electron 主进程 | 使用全局 `fetch`、`node:crypto` |
| 音频 | 自己实现的 RIFF/PCM 处理 | **无任何音频库依赖**；只用 `Buffer` + `Int16Array` |
| MP3（可选） | `@breezystack/lamejs`（LGPL-3.0） | 仅豆包路径用于压体积；商用分发需附许可证声明 |
| UI | Vue 3 `<script setup lang="ts">` + Pinia + Element Plus | 也可替换为任意框架，布局纯函数与文案层与框架无关 |
| 测试 | Vitest（node 环境） | ASR 相关单测约 147 例（见 §4.1） |

### 1.4 两个 ASR 供应商怎么选

| 维度 | MiMo-V2.5-ASR（同步） | 豆包录音文件识别标准版（异步，推荐） |
|---|---|---|
| 端点 | `POST {base}/chat/completions` | `POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit` + `.../query` |
| 鉴权 | header `api-key` | header `X-Api-Key`（UUID 形状） |
| 模型 | `mimo-v2.5-asr` | resource `volc.seedasr.auc`，`model_name: 'bigmodel'` |
| 时间戳 | ❌ 只有 `content` 文本 | ✅ `utterances[]` 句级 + `words[]` 字级 |
| 说话人 | ❌ | ✅ 双声道 `channel_id`；单声道 `speaker` 聚类号 |
| 长音频 | 必须 ≤180s 分片（base64 上限） | 整段一次提交（MP3 后体积 ≈5%） |
| 成本形态 | 每片 1 次请求 | 一通 1 个任务（submit + N 次 query） |
| 适用 | 只要纯文本；或没有豆包 key | **需要时间轴/对话/出件时的首选** |

**一句话建议**：新项目若要做"谁在何时说了什么"，直接选异步 + 原生时间戳的供应商（豆包形态）。MiMo 路径的价值在于演示了"无时间戳时如何用切片换时间坐标"这套兜底算法——它同样适用于任何只回文本的 ASR。

---

## 二、ASR 转写管线

### 2.0 端到端数据流

```
已有 WAV 主档（16k 或 48k，单/双声道）
        │
        ├─(A) 一次性准备：repairWav → analyzeChannels → toMasterWav
        │        产出：规范 WAV + 声道形态 verdict + voicedSec + 串音证据
        │
        ├─(B) 决策：能不能分人？
        │        planDialogueLadder：
        │          coverage==='stereo-self-peer' && asrDialogue 开启
        │            → 按声道 × 发声片段切片（dialogue 路径）
        │          否则 → 整片单声道分片（mono 路径）
        │
        ├─(C) 送 ASR（队列串行 + 三重门禁 + RPM/TPM 滑窗 + 退避重试）
        │        MiMo：切片 → base64 → chat/completions
        │        豆包：MP3 → submit → 轮询 query
        │
        └─(D) 落库三个产物：
                 asr_text（纯文本投影）
                 asr_dialogue_json（mode/segments/words/reason/partial）
                 corrections_json（人工校订旁路，后置）
                        │
                        └─(E) 展示：timelineLayout 纯函数 → 时间轴 SFC → 打印/导出
```

关键不变量（照抄即可避开一半的坑）：

- **文本只写一次，之后只读**。人工校订写进独立列，读取时用 `applyCorrections` 合成"有效读"。
- **失败不落半截**。整片路径任一失败即整条失败；对话路径允许"已完成 x/y 段"（`partial: true`），但必须显式标记。
- **降级必须带原因**。`asr_dialogue_json.reason` 是枚举 + 人话映射，UI 原样呈现。
- **坐标是录音文件内位置，不是通话墙钟**。这句话必须出现在证据条与导出表头。

---

### 2.1 音频预处理（wavUtil）

文件：`src/callAudio/wavUtil.ts`（1159 行，**零依赖零 IO**，可直接拷走）

#### 2.1.1 解析层：为什么不能假设 `data` 在 offset 44

实测产物在 `fmt ` 之后夹了一个 `LIST` 元数据块（58 字节），真正的 `data` 在 **offset 102**。按固定偏移读会把元数据当 PCM，产出过"首包巨大脉冲"的假结论。另外，录音进程被杀时 `data size` 是占位值（0 或 `0xFFFFFFFF`），播放器会按 0 长度处理——**不报错也不发声**，与"根本没录到"完全无法区分。

```ts
export function walkRiffChunks(buf: Buffer): RiffChunk[]
export function parseWav(buf: Buffer): WavInfo   // 非 WAV / 非 PCM16 → 抛 WavFormatError
export function repairWav(buf: Buffer): RepairResult
```

实现要点（照抄）：

- 子块按 `8 + size + (size % 2)` 前进；遇到 `LIST` 同样按声明长度跳过。
- **遇到 `data` 立刻 break**：未 finalize 时 `data size = 0`，继续走会把音频前 4 字节当块名，算出假块并把可用长度卡成 0。
- 可用字节只认"到下一个块 / 到文件尾"，**不信任头部声明长度**；但声明长度**小于**可用量时以声明值为准（尾部残留垃圾）。
- `dataUsable = available - (available % blockAlign)`，`frames = dataUsable / align`。
- `repairWav` 输出规范 44 头；`headerNeverFinalized = (dataDeclared === 0 || dataDeclared >= 0xfffffff0)`，此时 `lostSec = 0`（否则会算出几万年）。
- 读采样用 `buf.readInt16LE` 逐样本读，**不要**用 `new Int16Array(buf.buffer, buf.byteOffset, n)`——`Buffer` 的 `byteOffset` 不保证 2 字节对齐，视图构造会抛 `RangeError`。

#### 2.1.2 `analyzeChannels`：声道形态实测（唯一真值）

```ts
type ChannelVerdict =
  | 'separable-speakers'  // 两声道分属两个不同说话人 ⇒ 保留立体声
  | 'duplicated'          // 两声道同一内容复制 ⇒ 降单声道
  | 'one-sided'           // 只有一路有声（activeChannel 指出哪路）
  | 'mixed-in-both'       // 两路都有声但高度相关/同音高 ⇒ 分轨无价值
  | 'silent';             // 有字节、无声音（必须告警）

export function analyzeChannels(channels: Int16Array[], sampleRate: number): ChannelAnalysis
```

测量口径（100ms 帧，`VOICE_FLOOR_RMS = 290` ≈ −55dBFS）：

| 指标 | 算法 |
|---|---|
| `voicedSec` | 帧 RMS > 290 的帧数 × 帧长 |
| `overlapSec` | 所有声道**同时**有声的秒数（真实重叠，不是"输出长减输入长"） |
| `identicalRatio` | 只统计"至少一路有声"的样本中 `a === b` 的比例（静音段两边都是 0，计入会造出假 `duplicated`） |
| `correlation` | 全流 lag-0 归一化互相关 |
| `f0MedianHz` | 60–400Hz 自相关取基频，帧级中位数 |

判定顺序（**顺序本身是设计**，勿重排）：

```
maxV < 0.3                                  → silent
channels < 2                                → mixed-in-both
identicalRatio > 0.9 || correlation > 0.97  → duplicated
minV < 0.2*maxV && maxV > 0.5               → one-sided（activeChannel = 有声更久那路）
否则 f0 相对差 > 12% || correlation < 0.3 || overlap < 0.6*minV
                                            → separable-speakers
                                            否则 mixed-in-both
```

基频序列 `pitchSeries` 的两个细节：全流**等步长**取至多 200 帧（`stride = ceil(n/200)`，防长通话把 CPU 花光），并在 `detectSpeakersInSeries` 里做**邻帧一致性剔野**（`dropOctaneOutliers`：孤立且与两侧邻居都成 1.85–2.15 倍频关系 ⇒ 典型八度估计错误，丢弃）。

#### 2.1.3 `detectSpeakers`：串音检测（三态）

```ts
export const SPEAKER_SEP_MIN = 1.6;      // 两簇中心至少分开 1.6 倍（≈8 半音）
export const SPEAKER_MIN_TOTAL = 24;     // 少于此浊音帧数 → 没有结论（≈2.4s 人声）

export function detectSpeakers(samples: Int16Array, sampleRate: number): SpeakerDetection
// { framesSampled, clusters[{centerHz,frames,share}], separation, twoSpeakers }
```

算法：基频序列 → 剔野 → 取 `log2` → **2 均值聚类**。初始化用 5%/95% 分位（不是按下标切半——簇不平衡时切半会得到同一个中心而退化为单簇），按几何中点迭代 25 次。判"检出两人"需同时满足 `separation ≥ 1.6` 且两簇各 `frames ≥ 12`、`share ≥ 0.15`。

**三态是本模块最重要的产品决策**：

| 状态 | 含义 | 呈现 |
|---|---|---|
| `twoSpeakers === true` | 检出两个可分开的基频 | 「检测到疑似串音」 |
| `twoSpeakers === false` 且 `framesSampled ≥ 24` | 测过，只测到单一说话人 | 「仅对端通道」（可加"已跑串音实测"） |
| `framesSampled < 24` 或没有证据 | **没有结论** | 「未做串音判定（浊音帧只有 N 帧）」 |

把第三种写成"实测未见"是取证场景的错话——"没测出来"和"测了没有"是两件事。

已知边界（必须写进产品限制）：只能区分音高差 ≥ 约 8 半音的两人（典型男女声）；同性别两人分不出。因此文案只能写「疑似」并提示试听。

#### 2.1.4 `splitVoicedRuns`：发声片段检测

```ts
export function splitVoicedRuns(samples: Int16Array, sampleRate: number, opts?: {
  frameMs?: number;      // 默认 100
  floorRms?: number;     // 默认 290（与声道分析同一个噪声地板）
  minSec?: number;       // 默认 0.3（更短基本只有"喂/吹"声，ASR 也不稳）
  mergeGapSec?: number;  // 默认 0.45（一句话里的微停不应拆成两句）
  padSec?: number;       // 默认 0.12（句首句尾弱音容易被帧阈值切掉）
}): VoicedRun[]          // { startSec, endSec }[]
```

**致命细节**：帧下标转秒必须乘 `frameMs / 1000`。写成 `sampleRate / frameMs`（=160）会把时间轴压短 16 倍——31.4 秒会变成"2 秒里两段"。这个 bug 真实发生过。

#### 2.1.5 `channelSliceWav`：按声道切片（对话式转写的地基）

```ts
export function channelSliceWav(buf: Buffer, ch: 0 | 1, startSec: number, endSec: number, targetRate = 16000): Buffer
```

产出一个**单声道**、独立可播的 16bit WAV。两条纪律：

- **绝不把两声道一起送**。混音后两个人的语音互相干扰，ASR 会把两边的字捣成一团，而且正好丢掉"是谁说的"这个唯一价值。
- 切片前先 `rawToChannelsAtRate`（回填头 → 拆声道 → 逐声道重采样），再取该声道子区间，重新 `encodeWav`。

#### 2.1.6 `applyAdaptiveGain`：分帧增益 + 软限幅

```ts
export function applyAdaptiveGain(samples, sampleRate, {
  targetDbfs = -20,   // 帧 RMS 目标
  maxGainDb = 18,     // 单帧最大提升，再轻也不无限抬（否则底噪被拉出来）
  minGainDb = -12,    // 最大衰减
  frameMs = 50,
  smooth = 0.35,      // 帧间增益平滑，防"呼吸感"
} = {}): GainResult
```

为什么不用整条流一个峰值增益：实测两声道 RMS 484 vs 897 共存于一条流，共用增益时轻的一路永久低约 5dB；而单路内部（IVR 播报 vs 人声应答）强弱差也超过 10dB。整条峰值归一化只照最大峰值，安静句段依旧埋着。

实现要点：安静帧（`rms <= 290`）**不抬**（否则把数字静音拉成人造噪声，ASR 更容易出幻觉词）；提升后先按 `ceiling/fpk` 预限幅；最终用 tanh 形软限幅（接近 32000 的样本逐次压缩而非直接削平）。

#### 2.1.7 `toMasterWav`：主档生成（布局由实测决定）

```ts
export function toMasterWav(raw: Buffer, opts?: {
  targetRate?: number;                      // 默认 16000
  channelMode?: 'auto'|'mono'|'stereo';     // 默认 auto
  gainMode?: 'adaptive'|'peak'|'none';      // 默认 adaptive
  targetDbfs?: number | null;               // null ⇒ 等价 gainMode:'none'
}): MasterResult
```

流水线：`repairWav` → `splitChannels` → 逐声道重采样到 16k → `analyzeChannels` → **布局决策** → 逐声道 `applyAdaptiveGain` → `encodeWav`。

```
wantStereo = channelMode==='stereo'
          || (channelMode!=='mono' && analysis.verdict==='separable-speakers' && 声道数>=2)
```

- 立体声：`interleaveStereo(shape(L), shape(R))`，较短一路尾部补零。
- 单声道：`one-sided` 且有 `activeChannel` ⇒ 取该路；否则 `mixChannelsMono`（多路求均值）。
- **串音检测在施加增益之前的原始单声道内容上做**：增益会改变帧能量，把阈值以下的噪声帧抬进统计，测量结果就与"听到什么"无关了。立体声主档的 `bleed = null`（两方已分轨，不需要也不得再报"疑似串音"）。

产物自带的账本（写进 `integrity_json` 供事后校听）：`analysis`（含每声道 `voicedSec/rms/peak/f0MedianHz`）、`layout`、`channelGains`、`voicedSec`、`bleed`。

#### 2.1.8 `describeCoverage`：覆盖率口径（唯一出口）

```ts
export function describeCoverage(input: {
  analysis: Pick<ChannelAnalysis,'verdict'|'activeChannel'>;
  source: string;              // 采集源标识（本项目业务字段，可换成你自己的）
  layout: 'mono' | 'stereo';
  bleed?: SpeakerDetection | null;
}): { coverage: CoverageCaliber; selfBleedSuspected?: boolean; bleed: SpeakerDetection | null }
```

**双字段设计**（本项目的关键产品决策，强烈建议照搬）：

- `coverage` 只说**管线口径**：`peer-only` / `self-only` / `stereo-self-peer` / `both-mixed` / `silent`。它回答"主档是从什么形态产出的"，**不回答"里面有没有我"**。
- `selfBleedSuspected` 只说**串音实测**，三态（true / false / 缺失=无结论）。

两个字段必须同时呈现：只写口径会藏起实测到的串音；只写测量会拿测量结果冒充口径（实测证明这会把"其实只有对方 IVR"的行说成"双方混在一轨"）。面向用户的文案在 `coverageDisplay.ts`（零依赖纯函数），store 只转发，组件不判定。

#### 2.1.9 其他必备纯函数

```ts
encodeWav(samples, sampleRate, channels=1): Buffer
splitChannels(info, samples): Int16Array[]
downmixMono(info, samples): Int16Array
resample(samples, srcRate, dstRate): Int16Array     // 48k→16k 走整倍抽取（decim=3），不做抗混叠低通
normalizePeak(samples, targetDbfs=-0.5): NormalizeResult
readPcm16(buf, info): Int16Array
sliceWav(buf, startSec, endSec): Buffer             // 整声道切一段（保持原声道数）
toMonoWavForAsr(buf, targetRate?): Buffer           // 送 ASR 前单声道化（体积减半）
planAsrChunks(totalSec, maxSec=180): ChunkPlan[]
base64Length(byteLength): number                    // ceil(n/3)*4
wavDurationSec(buf): number                          // 解析失败返回 0
concatWavPcm(bufs): Buffer                           // 多段拼接：只连 PCM，**零填充**（缺口=数据缺失，补零是伪造静音）
```

`resample` 不做抗混叠低通是**有依据的选择**：电话通路实测 4.5kHz 以上衰减 >77dB，16k 的奈奎斯特（8kHz）之上基本没有能量可折返。

`toMonoWavForAsr` 的存在理由是一个硬上限：180s@16k **立体声** ≈ 15.4MB base64，直接超过 MiMo 的 10,000,000 字符上限；单声道则约 7.7MB。

---

### 2.2 ASR 调用（MiMo 同步路径）

文件：`src/callAudio/mimoAsr.ts`（195 行）

#### 2.2.1 接口契约

```
POST {base}/chat/completions
headers: { "api-key": <用户自配 key>, "Content-Type": "application/json" }
body: {
  model: "mimo-v2.5-asr",
  messages: [{ role:"user", content: [{ type:"input_audio",
      input_audio: { data: <base64 不含 data: 前缀>, format: "wav" } }] }],
  asr_options: { language: "auto" | "zh" | "en" }
}
→ 200 { choices:[{ message:{ content:"转写文本" } }], usage:{ seconds, total_tokens, ... } }
```

硬限制：**base64 字符串 ≤ 10,000,000 字符**；单次请求只支持一条音频。

#### 2.2.2 三个纯函数 + 一个薄壳

```ts
export const DEFAULT_ASR_BASE = 'https://api.xiaomimimo.com/v1';
export const DEFAULT_ASR_MODEL = 'mimo-v2.5-asr';
export const MIMO_BASE64_LIMIT = 10_000_000;

export function asrEndpoint(base?: string | null): string
// 容忍用户填了带斜杠、或直接填了完整 .../chat/completions 的 base

export function buildAsrRequest(input: {
  base?: string; apiKey: string; model?: string;
  wavBase64: string; format?: 'wav'|'mp3'; language?: AsrLanguage;
}): AsrRequestSpec        // { url, method, headers, body }  —— 不发网络

export function parseAsrResponse(status: number, payload: unknown): AsrParsed
// { ok, text?, error?, seconds?, tokens?, retryable }

export async function transcribeChunk(spec, fetchImpl?, timeoutMs = 120_000): Promise<AsrParsed>
```

`parseAsrResponse` 的重试分类（**直接影响钱和用户体验**）：

| 情况 | `retryable` | 理由 |
|---|---|---|
| 401 / 403 | `false` | key 无效，重试只会再撞一次并浪费额度 |
| 429 | `true` | 上游明确频率限制 |
| 5xx / 408 / status 0 | `true` | 瞬时 |
| 2xx 但缺 `choices[0].message.content` | `false` | 结构异常，重试不会变 |
| 网络异常 | `true` | 但错误文本要截断到 160 字符（原始 message 可能带 URL 凭据） |

```ts
export function maxSecondsForLimit(limit = MIMO_BASE64_LIMIT, sampleRate = 16000, channels = 1): number
// 16k 单声道 PCM16 = 32000 B/s ⇒ base64 ≈ 42667 字符/秒 ⇒ 上限约 234s
```

#### 2.2.3 分片策略

```ts
planAsrChunks(totalSec, maxSec = 180): ChunkPlan[]
```

- `duration <= maxSec` ⇒ 单段 `[0, duration]`。
- 否则按 `maxSec` 顺序切；**若尾巴 < 1s 就并入最后一片**（ASR 对极短片段更不稳）。
- 默认 180s 而非理论上限 234s：留余量，也避免单次请求过大。

分片是串行上传、按序换行拼接（`joinChunkTexts`：丢空片、trim、`\n` 连接）。每片时长记入 `integrity.chunkSeconds` 供事后校时。

#### 2.2.4 三重门禁（不可省）

这是**唯一把用户内容送出本机**的通道，因此必须三道闸同时满足，缺一即一次请求都不发：

```
asrEnabled === true
&& asrConsentAt.trim() !== ''      // 用户显式合规确认（录音可能对方无提示音）
&& resolveAsrKey(cfg) !== ''       // 所选供应商的 key
```

```ts
export function resolveGating(raw): { allowed: boolean; reason: ''|'asrDisabled'|'noConsent'|'noApiKey' }
```

**不做任何 key 回退链**。原项目曾实现"MiMo key 空了就回退用 AI 平台的 key"，实测三家凭证互不通用（三种鉴权头全 401），那条链只是制造"看起来可配、实际必失败"的假象。同理，两个供应商各用各的 key 字段，**通过 provider 决定用哪把**，绝不串联。

#### 2.2.5 脱敏

```ts
scrubSecret(text, key): string   // 截断 300 字符，把 key 明文替换成 ••••
```

上游错误文本可能回显请求头/参数（实测存在这类泄露面）。所有入库前（`asr_error`）、日志里的文本都要过一遍。日志中**不得出现音频内容**。

---

### 2.3 ASR 调用（豆包异步路径，推荐）

文件：`src/callAudio/doubaoAsr.ts`（397 行）

#### 2.3.1 协议事实

```
提交 POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/submit
  headers: Content-Type, X-Api-Key, X-Api-Resource-Id: volc.seedasr.auc,
           X-Api-Request-Id: <task UUID>, X-Api-Sequence: -1
  body: {
    user: { uid: "..." },
    audio: { format: "wav"|"mp3", channel: 1|2, data: <base64>, language?: "zh-CN" },
    request: {
      model_name: "bigmodel", show_utterances: true,
      enable_itn: true, enable_punc: true, enable_ddc: false,
      // channel === 2：enable_channel_split: true, vad_segment: true
      // channel === 1：enable_speaker_info: true, ssd_version: "200"（仅 zh-CN/空语言）
    }
  }
  响应只看响应头：X-Api-Status-Code / X-Api-Message / X-Tt-Logid

查询 POST https://openspeech.bytedance.com/api/v3/auc/bigmodel/query
  同一组 header，body 固定 '{}'
  body.header.code 优先，其次响应头 X-Api-Status-Code
  20000000 成功 / 20000001 处理中 / 20000002 排队中 / 20000003 静音
```

关键实测结论：`audio.data`（base64）**可用但官方文档未列**（文档只写 `url`）。建议首次接入先做一次真实 submit 冒烟；被网关拒绝（45000001 / 超限）时退路是分片多任务，或先传对象存储再给 URL。

#### 2.3.2 MP3 预处理（体积杠杆）

```ts
export async function encodeMp3FromPcm({ channels, sampleRate, samples, kbps?, ... }): Promise<Buffer>
```

- 立体声 48kbps（总码率，≈24/声道），单声道 24kbps。实测 106s 立体声 6.6MB → 311KB（≈5%），使得**几乎所有通话都能一通一个 submit 任务**，从根上消除分片并发问题。
- lamejs 构造器**严格 3 参数**：多传一个 quality 会静默降级成 1ch/44.1k/128k。
- **必须 `await`**：lamejs 是同步 CPU 密集实现（实测吞吐 ≈28–31x 实时），编码 1545s 主档会连续占死调用线程约 54s。原项目因此在主进程上出现过"点重新转写，整程序假死 54 秒"的真实事故。本实现每编码一块（1152 采样）`await` 一次**宏任务**让出（`setImmediate`）——注意 `await Promise.resolve()` 这类微任务**不交还控制权**，等于没修。

#### 2.3.3 utterances → 统一片段结构

```ts
export function utterancesToSegments(
  utterances: DoubaoUtteranceInput[],
  mode: 'channel' | 'cluster',
): MappedSegment[]   // { ch, startSec, endSec, text, rawSpeaker?, words? }
```

- **channel 模式**（双声道）：`additions.channel_id === '2'` → `ch=1`，否则 `ch=0`。此时 ch 有物理声道实测背书，可以译成"我方/对方"。
- **cluster 模式**（单声道聚类）：`additions.speaker` 只是聚类号，按**首现顺序**映射成展示槽位 ch 0/1。**绝不能**把聚类号译成"我方/对方"——身份未经确认。归一不变量：`(speaker ?? '').trim() || '1'`（**不能写 `?? '1'`**：豆包可能返回全空串，那样整件会被误判成 channel 口径而谎报身份）。
- 字段兼容：`startMs ?? start_time`（双字段名都要认，否则时间戳会变 NaN）。
- **数据层不截断重叠话轮**：本句与他人重叠是"话轮之间的关系"，由展示层现算；落库保持完整句 + words 逐字不变。（原项目早期实现过"在插话点精确截断"，产生 0.08s 碎片并静默丢失尾部文本，已整体废止。）
- 输出按 `startSec` 升序、同起点按 `ch` 升序。

#### 2.3.4 查询轮询

```ts
type DoubaoQueryOutcome =
  | { phase:'done'; code; text; utterances }
  | { phase:'silent'; code }
  | { phase:'processing'; code }
  | { phase:'queued'; code }
  | { phase:'failed'; code; message; retryable };
```

自适应间隔：`2s → ×1.6 递增，上限 10s`；`queued` 状态改用 `15s → 30s`；超过 10 分钟软期限改 60s；**硬期限 30 分钟**。

三个容易踩的坑：

1. **`task_id` 只在 submit 发送成功后才落库**。原实现在 submit 前就写 UUID，一次瞬时网络错就让该行带着一个服务端根本不存在的任务号，此后所有重试都走"只查不重提"分支 → 永不可恢复。
2. **等待必须可中断**：把长睡眠按 500ms 分片，每片后查一次停机信号。否则 `stop()` 要等整轮 30s 才可见。
3. **终态先落库再返回**。查询刚花钱拿到的终态结果绝不丢弃；停机由"本轮返回 + 泵不再继续"生效。

---

### 2.4 对话式转写（dialogue）

文件：`src/callAudio/dialogue.ts`（476 行，**零依赖，主进程与渲染层共用**）

#### 2.4.1 为什么需要它

主档能分左右声道（实测 `stereo-self-peer`），文字却转成一坨没有说话人的日志。而 MiMo 只回文本、**不给词级/句级时间戳**——"谁在何时说了什么"只能靠**按声道 + 按发声片段分别送 ASR**，时间坐标 = 切片位置。

#### 2.4.2 规划：预算 + 阶梯降级

```ts
export const SEGMENT_BUDGET_HARD_CAP = 200;
export const SEGMENT_BUDGET_SEC_PER_SEGMENT = 2;

export function segmentBudget(voicedTotalSec: number): number
// = clamp(1, 200, ceil(voicedTotalSec / 2))
// 一通 4 分半、有声合计 246s ⇒ 预算 123 段

export const MERGE_LADDER: MergeAttempt[] = [
  { label: 'gap≤1.2s',        mergeGapSec: 1.2, minSec: 0.3 },
  { label: 'gap≤2.0s·弃<0.6s', mergeGapSec: 2.0, minSec: 0.6 },
];

export function planDialogueLadder(input: {
  stereoSeparable: boolean;
  enabled: boolean;
  voicedTotalSec: number;
  cut: (attempt: MergeAttempt) => { left: VoicedRun[]; right: VoicedRun[] };
  ladder?: MergeAttempt[];
  hardCap?: number;
}): DialogueDecision
```

决策顺序：

```
!stereoSeparable                → { mode:'mono', reason:'not-stereo' }
!enabled                        → { mode:'mono', reason:'disabled' }
逐档试阶梯：
    items = 左右声道各自 splitVoicedRuns(mergeGapSec, minSec)，合并后按时间排序
    items.length === 0          → { mode:'mono', reason:'no-voiced' }
    items.length <= budget      → { mode:'dialogue', items, attempt, tried, budget, audioSec }
走完阶梯仍超                    → { mode:'mono', reason:'too-many-segments', tried }
```

**为什么用"按内容长度算预算 + 阶梯自动放宽"而不是固定段数上限**：原实现拍了一个 `DIALOGUE_MAX_SEGMENTS = 60`（在 30 秒测试件上标定），结果一通 4 分半的正常电话实测 62 段，只差 2 段就被降级成整片——那是"把没实现的东西写成保护"。真额度控制交给 §2.6 的 RPM/TPM 滑窗。

`cut` 由调用方提供（切片在 wavUtil），所以整条决策零文件零网络、可单测。

#### 2.4.3 数据结构

```ts
export interface DialogueSegment {
  ch: 0 | 1;                  // 0=物理左(本端)、1=物理右(对端)
  startSec: number;
  endSec: number;
  text: string;
  words?: DialogueWord[];     // 豆包路径有；MiMo 无
  rawSpeaker?: string;        // cluster 模式的聚类号（身份待人工绑定）
}

export interface DialogueTranscript {
  mode: 'dialogue' | 'mono';
  provider?: 'doubao' | 'mimo';
  resourceId?: string;
  reason?: DialogueFallbackReason | '';   // mode==='mono' 时必填，UI 原样呈现
  speakers?: { self: string; peer: string };
  segments: DialogueSegment[];
  mergeLabel?: string;        // 命中的阶梯档
  budget?: number;
  audioSec?: number;
  requests?: number;          // 送 ASR 的片段数（≠气泡数）
  droppedEmpty?: number;      // ASR 返回空而丢弃的片段数
  plan?: Array<{ ch; startSec; endSec }>;  // 断点续传用的全量计划
  partial?: boolean;          // UI 必须显示"已完成 x/y 段"，不得当作完整转写
}
```

#### 2.4.4 气泡分组（旧气泡视图已退役，但算法仍可用于任何"聊天式"呈现）

```ts
export const BUBBLE_MERGE_GAP_SEC = 1.5;

export function toBubbles(segments: DialogueSegment[], mergeGapSec = 1.5): DialogueBubble[]
```

规则：按时间升序，**同一声道**且间隔 ≤ 1.5s 的连续片段合并成一格，`parts` 记原片段数。**只合并同侧**——跨声道合并会把两个人的话塞进一个气泡，比日志更糟。

左右映射只在**一个函数**里：

```ts
export function bubbleSide(ch: 0 | 1): 'left' | 'right' {
  return ch === 0 ? 'right' : 'left';   // UI 惯例：对端在左、本端在右（≠ 物理声道位置）
}
```

原实现按物理声道位置排（L 在左），把采集约定当成了交互惯例，用户一眼看出反了。

#### 2.4.5 降级理由（必须能原样呈现）

```ts
type DialogueFallbackReason =
  | 'not-stereo'         // 主档不是可分离双声道
  | 'disabled'           // 设置里关了
  | 'too-many-segments'  // 走完阶梯仍超预算
  | 'no-voiced'          // 两个声道都没测到发声片段
  | 'asr-failed'         // 片段请求失败（保留已得片段，标 partial）
  | 'no-voice-skip';     // 整条无有效语音，根本不该送 ASR

export function dialogueFallbackText(reason, extra?): string
```

文案写进 `dialogue.ts` 而不是组件里，理由是"同一个理由在两个屏各写一遍必然不一致"。`too-many-segments` 会带上阶梯每一档切出多少段（数据可回答"为什么降级"）。

#### 2.4.6 校订持久化（D7-3A，强烈建议照搬）

```ts
export function segmentKey(ch: 0|1, startSec: number, endSec: number): string
// `${ch}@${startSec.toFixed(2)}-${endSec.toFixed(2)}`  —— 断点续传与校订共用同一把键

export function parseCorrections(json: string | null | undefined): Map<string, CorrectionEntry>
export function applyCorrections(segments, correctionsJson): DialogueSegment[]
export function segmentsToAsrText(segments): string
export function correctionsAuditNote(json): string | null
```

落库形状（**权威**）：

```json
{ "0@1.00-4.00": { "t": "校订后文本", "at": "2026-09-23T12:00:00.000Z" } }
```

- `parseCorrections` **永不抛**：null / 空串 / 坏 JSON / 顶层非对象 ⇒ 空 Map；单条非对象或 `t` 非字符串只丢该键，不连带毒化其余键。
- `applyCorrections` 是**有效读的唯一出口**：命中 ⇒ `{...seg, text, words: undefined}`（被校订段的 `words` 必清——词级对齐针对 ASR 原文，人工改字后逐字对齐即失定义，留着旧 words 是拿假对齐喂时间轴）；零命中 ⇒ **原样返回原数组引用**（调用方可按引用判"无变化"）。
- `text: ''` 是**合法校订**（用户把该句删空，导出与整片投影会剔除空句）。这条需求来自"出件去名"——某个片段含姓名时必须能整句抹掉，而不是留下一个空壳行。
- `at` 取最大值为「最近一次」；审计行文案由 `correctedBadgeLabel` 派生，两面共用一个词根。

`segmentsToAsrText` 的分支依据是**段自身标记**而非"是否双声道"：

```
任一段 rawSpeaker.trim() !== ''  ⇒ cluster 口径
    过滤空句，逐句 `说话人${rawSpeaker ?? '?'}：${text}`（text 不 trim）
否则                              ⇒ channel 口径
    dialogueToText：`${speakerOf(ch)}：${text.trim()}`
```

---

### 2.5 ASR 队列与状态机（asrQueue）

文件：`src/callAudio/asrQueue.ts`（1165 行）

#### 2.5.1 分层原则：纯函数 / 副作用严格分开

所有副作用的注入在 `AsrPorts`（读设置、读主档、发请求、写库、事件、时钟、日志、sleep）。因此单测零网络、零文件、零设备。

```ts
export interface AsrPorts {
  loadSettings(): Partial<CallAudioSettings>;
  readMasterWav(path: string): Buffer | Promise<Buffer>;   // 同步/异步双收
  request(spec): Promise<AsrParsed>;
  submitDoubao?(spec): Promise<DoubaoSubmitResult>;
  queryDoubao?(spec): Promise<DoubaoQueryOutcome>;
  shutdownRequested?(): boolean;
  updateAsr(id, patch): void;
  now(): number;
  log(msg: string): void;
  onEvent(ev: AsrProgressEvent): void;
  sleep?(ms): Promise<void>;
  enqueueSummary?(id): void;
}
```

`readMasterWav` 允许返回 Promise 是个真实教训：主档可达 ~99MB，同步 `readFileSync` 在用户数据盘上要 3.0–3.4s 连续占住主进程 event loop；改用 `fs.promises.readFile` 即可。`await` 非 Promise 值原样返回，所以旧测试端口不用改。

#### 2.5.2 状态机

```
状态列：none | skipped | queued | running | done | failed

转写主流程：
  shouldSkipAsrForNoVoice?   → skipped（写 reason 的 mono marker）
  resolveGating 未过          → skipped（asr_error = 门禁未通过：<reason>）
  master_path 空 / 读失败 / 时长 0 → failed
  provider !== 'mimo'        → transcribeDoubao（submit → poll → done）
  planDialogueLadder = dialogue → transcribeDialogue（逐片段）
  否则                       → 整片分片路径
```

`asr-progress` 事件相位（UI 据此刷新）：

```ts
type AsrPhase =
  | 'start' | 'rate-limited' | 'gating-skipped'
  | 'chunk-start' | 'chunk-done'
  | 'done' | 'failed' | 'retry-scheduled';
```

**终态三态设计**（UI 必须区分）：`done` / `failed` / `gating-skipped`。三者都触发详情刷新；只有 `done` 才算成功。早期实现只处理了 done/failed 两路，导致"门禁跳过"这条永远不会刷新界面——用户看到的是转圈。

#### 2.5.3 对话路径的执行细节（最贵的路径）

```ts
for (const it of items) {
  const key = segmentKey(it.ch, it.startSec, it.endSec);
  if (done.has(key)) continue;              // 断点续传：已成功过的片段不再花钱
  const piece = channelSliceWav(buf, it.ch, it.startSec, it.endSec);
  for (let attempt = 0; attempt < SEGMENT_MAX_ATTEMPTS; attempt++) {
    await rate.acquire();                   // RPM/TPM 滑窗
    const sentAt = ports.now();
    parsed = await ports.request(buildAsrRequest({ ...wavBase64: piece.toString('base64') }));
    rate.settle(sentAt, parsed.tokens ?? 0); // 用上游实测 tokens 结算预占
    if (parsed.ok) break;
    if (!parsed.retryable) break;
    if (isRateLimited(parsed.error)) rate.penalty();
    if (attempt + 1 < SEGMENT_MAX_ATTEMPTS) await rate.sleep(1500);
  }
  if (!parsed?.ok) { failedAt = i; break; }
  const text = (parsed.text || '').trim();
  if (!text) droppedEmpty += 1;             // 静音/噪声段常回空：丢掉，不造空气泡
  else done.set(key, { ch, startSec, endSec, text });
  persist(true);                            // 每段成功即落库：崩溃也不丢已花钱的文本
}
```

三个刻意的设计：

- **逐段成功即落库**（`persist`），不是全通后一次写。`snapshot(partial)` 会把已完成片段 + `partial: true` 一起写，中断后重跑只补剩余段。
- **失败语义**：有进展（`got > 0`）⇒ `queued` + 退避，错误文案写"已完成 N 段，重试只补剩余 M 段"；一段都没成功且上游不可重试 ⇒ `failed` 终态。**不写半截对话**。
- **空文本是正常结果**，丢弃并累计 `droppedEmpty`，不要造一个"空气泡"。

#### 2.5.4 队列本体

```ts
export class AsrQueue {
  constructor(deps: AsrQueueDeps, opts?: { concurrency?: 1; limit?: number; staleRunningMs?: number });
  start(): { requeued: number };   // 恢复崩溃遗留 running → queued，然后开始泵
  stop(): void;
  enqueue(id: number): void;       // 去重，先旧后新
  enqueueNow(id: number): void;    // 手动重试：插队，不等退避
  get busy(): boolean;
  get processingId(): number | null;
}
```

**串行**（同一时刻只有一条在跑）：既避免并发撞频率限制，也让"哪条在转写"对 UI 是可解释的单一事实。

泵里有一个必须照抄的防死循环设计：

```ts
async pump() {
  if (this.running) return;
  this.running = true;
  const attempted = new Set<number>();      // ← 关键
  try {
    while (!this.shutdown) {
      if (!this.queue.length) {
        const ids = this.deps.pendingIds(this.limit).filter((id) => !attempted.has(id));
        if (!ids.length) break;
        this.queue = ids;
      }
      const id = this.queue.shift();
      ...
      attempted.add(id);
      const out = await transcribeOne(row, this.jobPorts, this.rateOf());
      if (out.ok) this.deps.enqueueSummary?.(id);   // done → 下游的单一出口
    }
  } finally {
    this.running = false;
    if (!this.shutdown && (this.queue.length || this.deps.hasDeferred?.())) this.schedule(2000);
  }
}
```

没有 `attempted` 集合时：本地队列排空后再向 DB 补一批，若这批 id 因任何原因仍是 pending，就会同一批 id 无穷重泵——实际后果不是报错而是**内存打满、进程被 OOM 掉**（单测里真实复现过）。跨轮的退避重试不受影响，因为 `schedule(2s)` 会新建一个 pump 并重置该集合。

`requeueStale(maxAgeMs = 10min)` 在启动时把上次进程崩溃遗留的 `running` 恢复成 `queued`。注意 `asr_requested_at` 的语义是**本轮转写开始时刻**（用于判卡死），不是"向服务端提交任务的时刻"。

#### 2.5.5 "值不值得送"的判定

```ts
export function shouldSkipAsrForNoVoice(row): string   // 返回非空 = 跳过原因
export function autoAsrDecision(input: { allowed; billDurationSec?; noConnect? }): { status; reason }
```

- 内容层：`coverage === 'silent'`、两声道 `peak` 全为 0、或 `voicedTotalSec <= 0` ⇒ 跳过。**字段缺失是"不知道"，不能当成判定依据**（否则老行会被静默跳过）。
- 自动路径额外保守：未接通（`noConnect`）或话单 0 秒 ⇒ 不自动送。**人工点「转写」一律照办**——自动化必须保守，人明确表达的意图必须执行。
- 理由：静音件送云端只会花一次额度，换回上游在静音上编出来的几个字（实测见过 peak=0 的 65 秒件被标成"转写完成"）。

---

### 2.6 限流与重试（asrRateLimit / backoff）

文件：`src/callAudio/asrRateLimit.ts`（138 行）

#### 2.6.1 滑窗模型

```ts
export const DEFAULT_RATE_LIMITS = { rpm: 80, tpm: 9000 };
export const RATE_WINDOW_MS = 60_000;

export function tryAcquire(w, now, limits, estTokens, windowMs?): { ok, waitMs, blockedBy }
export function recordRequest(w, now, estTokens, windowMs?): RateWindow
export function settleTokens(w, matchedAt, actualTokens, windowMs?): RateWindow
export function penaltyForRateLimit(w, now, windowMs?): RateWindow
export function estimateTokensPerRequest(w, fallback = 60): number
export function rateWindowSummary(w, now, limits, windowMs?): string
```

设计要点：

- **时间从外部注入**（`now`），所以窗口边界、等待计算、429 惩罚全部可单测；真正的 `sleep` 由调用方注入。
- 等待时间取"窗口内最早那次请求滑出去"的时刻，RPM/TPM 两条取更大值；`+5ms` 用来越过 `> floor` 的严格比较边界。
- **token 用上游回的 `usage` 实测结算**：请求前按上一段平均 tokens 预占（中位数 × 1.25），回包后用真实值替换。不靠"每秒音频约 10 token"这种估算——估算就是下一次错判的种子。
- 429 也要计入窗口（上游已明确拒绝，占位不能省），并让调用方多等一档。
- **窗口必须跨任务累积**：每条录音新建一个窗口等于没有限流（一批排队的行会把 RPM 同时打满）。`AsrQueue.rateOf()` 持有单只闸门，设置里的 rpm/tpm 变了才重建。

#### 2.6.2 重试参数

```ts
export const MAX_ASR_ATTEMPTS = 3;          // 首发 + 2 次重试
export const BACKOFF_BASE_MS = [2_000, 8_000, 20_000];
export const SEGMENT_MAX_ATTEMPTS = 2;      // 对话路径的单片段
export const SEGMENT_RETRY_MS = 1_500;
export const ASR_POLL_TICK_MS = 500;

export function backoffMs(attemptsUsed, { rateLimited? }): number   // 429 ⇒ base × 2
export function shouldRetry(parsed, attemptsUsed): boolean
```

---

## 三、界面设计

> 本节描述的是**已落地的实现**，不是设计原型。两者有一处重要差别，先说明：
>
> **没有横向时间标尺，也没有"每秒多少像素"的等比时间轴。** 笔录正文是一列**固定宽度网格**的堆叠行（`44px 118px 92px 1fr`），每行自带精确起止时间戳；唯一的 时间→像素 映射在 **62px 高的 Canvas 迷你图**里（`x = sec / totalSec * width`）。
>
> 这是刻意的：早期方案试过"每行两列 + 行首时钟"的等比布局，但长独白（如同一方连续说 300 秒）会让那一行存活到 300 秒，期间所有对方短句被塞进同一行同一列，而行首时钟仍是 `00:00`——**行时钟与列内时间脱节**，同一行内多处重叠也只能标第一对。改成线性话轮列表后，每句时间戳独立可核，重叠以"句下标签 + 字级底色"表达，时间轴（真实等比）交给迷你图承担。**若你要复用，请复用这套"文本归属话轮、几何归属时刻"的分工，而不是去补一根标尺。**

### 3.1 全页工作区（`CallRecordingWorkspace.vue`）

#### 3.1.1 三段式结构

```
┌──────────────────────────────────────────────────────────────────────────┐
│ A  顶栏 .crw-top                                                          │
│    ← 返回 / 案号 / 号码 / 时间 ·徽标(录到了谁·转写状态·已校订N句) │ 导出txt │
│    导出srt │ 重新转写 │ 收起侧栏 │ 关闭返回                                │
├──────────────────────────────────────────────────────────────────────────┤
│ ⚠ 完整性红条（v-if incomplete，横贯全宽）                                  │
├────────────────────────────────────────────┬─────────────────────────────┤
│ B  时间轴主体 .crw-main  (flex:1)           │ C  右侧栏 .crw-side          │
│                                            │    flex: 0 0 380px           │
│  证据可信度条（SHA前12/文件时长/话单/精度） │  ┌ 通话纪要（五态+复制/编辑/ │
│  工具栏（搜索 5 筛选 对轨 校验 打印 图例）   │  │  重新生成）              │
│  Canvas 迷你图（62px）                      │  ├ 完整性与证据固定          │
│  ┌ 正文滚动区 ────────────────────────┐    │  │  （SHA-256 卡片 + 复制） │
│  │ 0001  00:02.25–00:03.69  我方  …    │    │  ├ 采集分段诊断（折叠）      │
│  │ 0002  00:03.69–00:05.25  对方  …    │    │  ├ 完整性原始账（折叠）      │
│  │ …                                    │    │  ├ 转写（整片文字框，仅     │
│  │ （或 对轨模式：两列并排）             │    │  │  无对话结构时）           │
│  └──────────────────────────────────────┘    │  ├ 归入案件                │
│  D 播放条（▶ │ 00:00.00/24:58 │ 滑杆 │ ⎡⎣）  │  ├ 备注                    │
│                                            │  └ 标记丢弃 / 确认保存       │
└────────────────────────────────────────────┴─────────────────────────────┘
```

布局实现（**不是 grid，是 flex 列**）：

```css
.crw      { display:flex; flex-direction:column; height:calc(100vh - 40px); min-height:600px; }
.crw-top  { flex:0 0 auto; display:flex; align-items:center; gap:10px; flex-wrap:wrap;
            padding:8px 12px; background:#fff; border:1px solid var(--el-border-color-lighter);
            border-radius:6px; font-size:13px; }
.crw-actions { margin-left:auto; display:flex; gap:8px; flex-wrap:wrap; }
.crw-body { flex:1; min-height:0; display:flex; gap:10px; margin-top:10px; }
.crw-main { flex:1; min-width:0; display:flex; flex-direction:column; }
.crw-timeline { flex:1; min-height:0; }
.crw-side { flex:0 0 380px; min-width:380px; overflow-y:auto; padding:10px 12px 14px; }
.crw-side.is-collapsed { display:none; }   /* 折叠 = 整列不占位，不是变窄 */
```

`min-height:0` 在 flex 子项上是必须的，否则内部滚动区会把整页撑高。

#### 3.1.2 关键交互

| 交互 | 行为 |
|---|---|
| 导出 txt / srt | 双**显式**按钮（不是下拉），各有独立在途 loading；`exportDisabled` 单源 gate |
| 重新转写 | `transcribe(id, { now: true })`；转写中/纪要生成中禁用 |
| 收起侧栏 | 整列 `display:none`，主体自动占满 |
| 逐句校对 | **不在宿主**：双击时间轴行内编辑，草稿经 `@corrections-payload` 上抛 |
| 确认保存 | `confirm(id, { keep, caseId, asrText?, correctionsJson, note })` |
| 打印 | **不在宿主**：打印按钮在时间轴工具栏，宿主只提供打印期布局释放 |

宿主的 gate 谓词全部是 computed（单一出处，宁可隐藏也不给"按下去必被拒"的按钮）：

```
canEdit             = summary done ∧ ¬编辑中 ∧ ¬busy ∧ ¬生成中 ∧ asr ∉ {queued,running}
canRefineSummary    = 同上 + 有正文
canRegenerateSummary= asr done ∧ summary ∈ {failed,skipped,none}
exportDisabled      = ¬hasDialogue ∨ busy ∨ 生成中 ∨ correctionsPayload !== null
hasDialogue         = parseDialogue(asr_dialogue_json)?.segments.length > 0
incomplete          = truncated === 1 ∨ 话单缺口超阈值
```

`exportDisabled` 里"有未保存校订 ⇒ 禁导出"是一条**证据纪律**：导出必须是用户看到的那份文本；未保存就先保存。

#### 3.1.3 Vue watch 的死循环红线

原项目出过一次 P0：复核弹窗"只有转圈"。根因是

```ts
// ❌ getter 返回新数组 ⇒ Vue 只能按引用比较 ⇒ 回调写任一依赖就自触发
watch(() => [props.modelValue, props.id, store.current?.id], cb)
//   取数 → 写 store.current → 依赖变化 → 再取数 → 无限循环
```

规则：**watch 的源不得返回新建数组/对象**。改原始值：

```ts
watch(openKey, cb);                          // 字符串/数字
watch(() => `${row.id}|${row.corrections_json ?? ''}`, cb);   // 复合身份 → 拼字符串
```

本工作区与时间轴的每一个 watcher 都遵守这条（`miniDrawKey` 也是拼字符串）。

### 3.2 时间轴主视图（`CallTranscriptTimeline.vue`）

#### 3.2.1 垂直结构

```
.ttl (flex column, height:100%, overflow:hidden)
├─ 证据可信度条 .ttl-evidence   —— SHA前12 │ 文件时长 │ 话单时长 │ [采集中断] │ 时间戳精度 │ 时间语义
├─ 工具栏 .ttl-toolbar          —— 搜索(180px)+命中计数+↑↓ │ 5 筛选 │ 对轨 │ 校验 │ 打印 │ 图例 │ N 行
├─ 迷你图 .ttl-miniwrap         —— canvas 100% × 62px
├─ 打印附卷头 (screen:none)
├─ 正文 .ttl-body (flex:1, overflow:hidden)
│   ├─ 笔录模式 main.ttl-transcript (overflow:auto) —— 行 / 占位行 / 缺口行
│   └─ 对轨模式 section.ttl-rows   —— grid 110px 1fr 1fr
├─ 播放条 footer.ttl-player
├─ 校验抽屉 aside.ttl-drawer (absolute, 320px)
├─ 打印重叠清单 (screen:none)
└─ <audio class="ttl-audio" style="display:none">   ← 全组件唯一
```

#### 3.2.2 笔录行：四列固定网格

```css
.ttl-turn {
  display: grid;
  grid-template-columns: 44px 118px 92px 1fr;   /* 行号 | 起止时间 | 说话人 | 正文 */
  gap: 8px; align-items: start;
  padding: 7px 8px; border-radius: 8px;
  border-bottom: 1px solid #f5f5f5;
}
```

```
0004   00:06.37–00:15.97   对方   │ 你好那个上海铁路运输法院那个信访办的。啊，我们听三中院
                                  │ 有一个信访登记，这个转过来了，说你投诉不立案的情况。
      [重叠 0.44s · 与第 0005 行 · 被插话 · 起 00:09.13] [⚠ 字级不一致·已降级]
```

- 行号：`formatLineNo` 补零到 4 位，11px 等宽，右对齐。
- 时间：`formatTurnClock` → `MM:SS.cc`（**floor 截断**，不是四舍五入）。刻意不用 `toFixed(2)`：原型实测出现过 `00:60.00` 这种跨分钟假象；截断保证"显示的时间永不越过实际的时间"，质证时这很重要。
- 说话人：12px/600，左侧 3px 色条；对方=实线、我方=**双线**（打印无彩色时也能分辨）。
- 正文：14px/1.9，`white-space: pre-wrap`，`word-break: break-word`。

行状态：

```css
.ttl-turn.active     { background:#fff7e2; box-shadow: inset 0 0 0 1px #eccb7a; }  /* 播放头所在行 */
.ttl-turn.seekable:hover { background:#eef1f5; }
.ttl-turn.hit        { box-shadow: inset 0 0 0 1px #eccb7a; }                     /* 搜索命中 */
.ttl-turn.hit-cur    { outline:2px solid #b7791f; outline-offset:-2px; }
```

#### 3.2.3 三类特殊行

| 行 | 何时出现 | 样式 | 点击 |
|---|---|---|---|
| turn | 正常话轮 | 见上 | `seekTo(startSec)`；双击进入编辑 |
| tomb（删空占位行） | 某句被校订成空串 | 虚线边框、斜体灰字、无行号 | `seekTo(startSec)`；双击可恢复 |
| gap（采集缺口） | 多段拼接且段间有墙钟缺口 | 上下红虚线、浅红底、11.5px | `seekTo(缺口后边界)` |

**占位行的存在理由**：清空句保存后 `buildTurns` 会剔除它，于是双击编辑入口消失，唯一"恢复"手段只剩重新转写（而重新转写会清掉**全部**校订，毁掉其余句的人工成果）。因此保留一行占位符作为恢复入口，`buildTombstones` 与 `buildTurns` 的剔除口径**严格互补**（零重叠零遗漏）。占位行永不显示 ASR 原文（清空动机常为出件去名），原文只在编辑态的 hint 里出现。

**缺口行**的位置与文案全部出自 `spliceDisplay.ts`（本项目业务模块，可整段丢弃）；要保留的通用思想是：缺口是"墙钟缺失、不进入音频"的**时间跳变**，因此不能画成静音波形（那是伪造静音），只能画成"播放头到边界处跨过一段无音频区间"。

#### 3.2.4 对轨模式（可选二级视图）

```css
.ttl-row { display:grid; grid-template-columns:110px 1fr 1fr; gap:8px;
           padding:6px 8px; border:1px solid #dfe3e9; border-radius:8px; margin-bottom:6px; }
```

左列 = ch0（我方），右列 = ch1（对方）。行分配用 `packRows` 贪心区间着色（`maxSpan = 45s`、`maxPerCol = 3`）：每句必须能落进某行，否则新开一行。双上限防止"一行吞全通"——这正是 v1 方案被否决的原因。

对轨模式是**辅助**视图：默认关闭，切到对轨时筛选只允许"全部"（否则隐藏行会让行槽语义失真）。

#### 3.2.5 重叠的三层表达

| 层 | 数据 | 呈现 |
|---|---|---|
| 时间层（必有） | `buildOverlaps` 的 `chipsByLine` | 句下 chip：`重叠 X.XXs · 与第 000N 行 · 插话/被插话 · 起 MM:SS.cc`，点击 seek 到重叠起点 |
| 字级层（有 words 且校验通过） | `words[]` ∩ 重叠区间并集 | 命中字加深底色/下划线 |
| 打印层 | 无彩色可辨 | 被压字加下边框；插话方双线左边框、被插话方单线；另附一页"重叠清单" |

重叠判定：

```ts
export const DEFAULT_MIN_OVERLAP_SEC = 0.15;
// 端点相接（交集 ≤ 1e-9）不算重叠 —— 那是话轮衔接，不是同时说话
// 实质重叠 = dur ≥ 0.15s
```

注意语义：chip 里的"插话/被插话"是**时间几何描述**（谁后开口），**不是过错定性**。法律文书里不能因为一句"插话"染色，所以关键节点默认不做红/绿定性，机器定性严禁进入打印件。

#### 3.2.6 字级渲染必须校验

```ts
wordsValid = words.map(w => w.text).join('') === text
```

不通过就**整句降级**为一个文本节点（不切字），并挂 ⚠ 警示。**永不"用 words 重建正文"**——那会静默改字，对证据是致命的。原方案里这条是评审否决项。

#### 3.2.7 迷你图（唯一的 时间→像素 映射）

```ts
function drawMini(): void {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(cssW * dpr), h = Math.round(cssH * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const laneH = h / 3;                                  // 三泳道：上=对方 / 中=我方 / 下=重叠
  const x = (sec) => clamp(0, w, (sec / totalSec) * w);
  // 声块：top = ch===0 ? laneH : 0；宽度 max(dpr, x(end)-x(start))
  // 重叠带：第 3 道
  // 视口带：scrollTop/scrollHeight 投影（半透明，仅作全局跳转提示）
  // 缺口标记：x(atSec) 处红色虚线竖线（与播放头实线异形异色）
  // 播放头：始终最后画（画在最上层）
}
```

- 尺寸：CSS `width:100%; height:62px`；backing store 乘 `devicePixelRatio` 防糊。
- 重绘触发靠**原始值字符串签名**：`row.id | totalSec | miniBars.length | miniBands.length | shownTurns.length | dualMode | tombs.length | gapMarks.length`。每个因子都对应一类"几何变了但旧签名没变"的真实 bug（换行后行数恰好相等、切筛选改变 scrollHeight、删空占位行进出滚动流……）。
- 交互：pointer capture 拖拽 → rAF 节流的**预览**（只重画播放头）→ 松手才真正 `seekTo`。松手才 seek 是刻意的：拖拽中连续 seek 会让播放器抖动。

#### 3.2.8 `<audio>` 属主与 seekTo

**整个工作区只有这一个 `<audio>`**（有源守卫测试钉）。列表页与工作区宿主都零 audio。

```html
<audio v-if="audioSrc" ref="audioEl" class="ttl-audio" :src="audioSrc" preload="metadata"
       @loadedmetadata="onMeta" @durationchange="onMeta" @timeupdate="onTick"
       @play="isPlaying = true" @pause="isPlaying = false" @ended="isPlaying = false"
       @error="audioFailed = true" />
```

```ts
const audioSrc = computed(() => (props.playable && props.row ? recordingMediaUrl(props.row.id) : ''));

function seekTo(sec: number): void {
  if (!canPlay.value) return;        // 不可播时不产生假动作（行 title 已说明原因）
  follow.value = false;              // 手动定位即关跟随（单点）
  const el = audioEl.value;
  if (!el) return;
  try { el.currentTime = Math.max(0, sec); curSec.value = Math.max(0, sec); }
  catch { /* 播放器未就绪：忽略，用户再点一次即可 */ }
}
```

所有定位入口都收敛到 `seekTo`：点行 / 点占位行 / 点缺口行 / 点重叠 chip / 上一处下一处重叠 / 滑杆提交 / 迷你图松手 / 搜索跳转。

- URL 只从 `recordingMediaUrl(id)` 取（`appmedia://recording/<id>`），**禁止手拼 `file://`**：dev 模式下页面 origin 是 http，`file:` 子资源被 Chromium 跨源安全**静默拦截**（无报错、点了没反应）。若你的项目不涉及这个协议，请替换成自己的媒体 URL 工厂函数，但保留"URL 只由单一函数产出"这条纪律。
- `playable` 由主进程的 `isPlayable(row)` 判定后传入（`status ∈ {finalized, ready}` ∧ 有主档路径 ∧ 未被丢弃）。**未 finalize 的记录不得给出可播路径**——未回填长度的 WAV 会让播放器静默失败。
- `@error` 时行内显示「播放失败（文件不可读或已移动）」，`src` 变化时复位。

#### 3.2.9 逐句内联校对的状态机

```ts
editingKey: string | null          // 当前编辑中的片段键
editText: string                   // 输入缓冲
draft: Map<key, {text, at}>        // 已提交的校订
persistedRaw: string | null        // 库里的 corrections_json
```

```
双击行 → startEdit(t)：editingKey = key；缓冲 = draft 里的值 ?? ASR 原文；nextTick focus+select
输入   → 只改缓冲（不写 draft）
blur   → commitEdit(t) 三重守卫：
           ① editingKey !== key          → return（取消/卸载后的迟到 blur 不回写）
           ② 当前 draft 文本 === 缓冲      → return（字没改就 blur 不虚盖 at）
           ③ 缓冲 === ASR 原文 ? 删键 : 写 {text, at: now}
Esc    → cancelEdit()：只清 editingKey（缓冲丢弃，draft 不动）
```

- **零新按钮**：没有"保存这句"。保存由宿主的「确认保存」统一提交。
- 空串是合法校订（`d.set(k, { text:'', at })`），保存后该句从导出于打印中消失，但保留占位行可恢复。
- 身份复位：`watch(`${row.id}|${persistedRaw}|${row.asr_dialogue_json}`)` —— 必须包含 `asr_dialogue_json`。重新转写时存量常本就是 NULL（NULL→NULL 不变），只认 id+存量会让草稿持旧失配键不放，保存时把死数据写回库。
- 载荷构造唯一出口：

```ts
correctionsPayloadOf(draft, persistedJson): string | null
// ① 草稿与存量语义等价（键集 + text + at，忽略键序/空白）⇒ null（零写，不误标"人工校订"）
// ② 草稿空但存量解析后非空 ⇒ ''（真清空）
// ③ 永不发 '{}'（空对象会让"有校订"与"无校订"在存量上不可分辨）
// 草稿非空 ⇒ 键升序 JSON.stringify 全量替换（不是增量合并）
```

#### 3.2.10 搜索 / 筛选 / 校验 / 快捷键

| 功能 | 实现要点 |
|---|---|
| 搜索 | **只搜正文**（不搜行号/时间/chip，避免演示脏口径）；命中不换行号；↑↓ 不环绕，到头真禁用 |
| 筛选 5 态 | `all / ov（含重叠）/ self / peer / warn（含警示）`；**只改可见性，绝不重排行号** |
| 数据校验 | 恒 8 项，三态 `pass: true | false | null`；`null` = 未检查（前提数据未知），**不得染绿** |
| 快捷键 | 仅 `/` 聚焦搜索（焦点在输入框内时忽略）。没有空格播放、`[`/`]` 跳重叠——避免与输入冲突 |
| 跟随播放 | 默认开；任意手动定位或滚轮即关；按"播放"重开 |

8 项校验（律师核验面，漏算等于证据结构缺角，必须点名 ✗ 而不是静默通过）：

```
1 行号严格单调且从 1 连续
2 时间合法（0 ≤ start ≤ end）
3 重叠结构自洽（a<b、from<to、dur≥min、每处恰两枚 chip 互指、starts 升序）
4 对轨投影完整（每句都被分配 ∧ 同道内不交叠）
5 字级 join 等于正文
6 句尾不超过文件时长（容差 0.5s；时长未知 ⇒ null）
7 整录级警示为空（外部注入）
8 重叠覆盖完备性（独立 O(n²) 重算并与模型并集比对，点名最多 8 对漏算）
```

第 8 项是"对同一事实的第二次独立计算"——这类**幂等校验**比"信任上一次结果"更适合证据工具。

#### 3.2.11 打印

- 打印是一个加在 `<body>` 上的类（`print-timeline`），只由 `doPrint` / `printDone` 增删。
- `doPrint` 顺序：守卫 `hasTurns` → 复位查询/筛选/对轨/抽屉/编辑态 → 加类 → 注册 `beforeprint`（重挂 gate）与 `afterprint` → **`await nextTick()`** → 注册 2s 兜底计时器 → `window.print()`。
- `await nextTick()` 是必须的：否则 Chromium 可能在 DOM 更新前快照，打出上一次的筛选状态。
- 2s 兜底计时器必须先于 `print()` 注册：`afterprint` 在部分环境下不派发，没有兜底就会永久停留在打印布局。
- 打印 CSS 用**非 scoped** 块（要够到宿主与 Element Plus 的布局链）：释放 `.el-container/.el-main` 的高度与 overflow，隐藏工具栏/迷你图/播放条/抽屉，行改为 `display:block; break-inside:avoid`，正文用宋体 12.5pt/1.75。
- **出件不藏洞**：缺口行照常打印（虚线 #666），重叠清单 `break-before:page` 另起一页。

### 3.3 录音列表页（`CallRecordingsPage.vue`）

```
.cr-page
├─ [v-show="!store.reviewVisible"]          ← 列表整块让位，状态保留
│   ├─ 页头 + 工具栏（设备 / 决策 / 转写状态 / 日期区间 / 关键词 / 刷新 / 投影开关）
│   ├─ 录制中横幅（闪烁圆点 + 每路一行 + 实时提示）
│   ├─ 告警条（冲突 / 不可用 / 通知）
│   ├─ 统计卡（总计/今日/待确认/已保存/失败 + 只读的"转写中/排队" + 占用）
│   ├─ 批量条（选中后出现）：批量转写 / 批量确认 / 批量丢弃 / 批量归案
│   ├─ el-table：勾选40 | 通话时间150 | 设备≥150 | 对方≥170 | 方向70 | 时长140 |
│   │            转写260 | 决策·案件150 | 操作170(fixed right)
│   └─ 页脚：上一页 / 第 N 页·每页 50 / 下一页
├─ CallRecordingWorkspace  v-if="store.reviewVisible"   ← 全页替换列表
└─ 归案对话框
```

列表页的纪律：

- **没有 `<audio>`**：试听一律进工作区。原实现列表里有行内 `<audio>`，导致"列表与复核两套播放器"，用户实测后裁决合并。
- 行操作只有：复核 / 保存 / 丢弃 / 更多（打开文件、打开目录、改归案、重跑匹配、手动补号）。**没有"转写"按钮**（改为在工作区里点，避免两处入口语义漂移）。
- 「转写」列是**摘要 + 状态**，不是完整文本；失败/跳过显示原因（区分"无语音"与"未开启"）。
- 状态文案、覆盖率徽标、完整性提示全部走 store 里的转发函数，不在这里判定。

### 3.4 设置页（`CallRecordingSettings.vue`）

ASR 区块的字段与约束：

| 标签 | 字段 | 控件 / 约束 |
|---|---|---|
| 启用云端转写 | `asrEnabled` | switch；关掉只影响文字，录音照常 |
| ASR 服务商 | `asrProvider` | radio：豆包（录音文件识别标准版 模型2.0）/ MiMo（兼容） |
| 豆包语音 API Key | `asrApiKeyDoubao` | `v-if provider==='doubao'`；password + show-password；placeholder = `已配置（••••abcd），留空则不修改` |
| MiMo API Key | `asrApiKey` | `v-else`；同上 |
| 说话人分离 | `asrSpeakerInfo` | switch（仅单声道主档需要） |
| 标点 / 数字规整 / 顺滑 | `asrEnablePunc` / `asrEnableItn` / `asrEnableDdc` | 三个并排 switch（顺滑=去"嗯啊"重复，默认关） |
| 通话纪要 | `summaryEnabled` | switch（两个供应商都产纪要） |
| 对话式转写 | `asrDialogue` | switch（仅 MiMo 路径需要）；默认开 |
| 本机限流 | `asrRpm` 1–600 / `asrTpm` 500–200000 | 两个 input-number，`disabled` 当对话式转写关闭；默认 80 / 9000 |
| 接口地址 | `asrBase` | 默认 `https://api.xiaomimimo.com/v1` |
| 模型 | `asrModel` | 默认 `mimo-v2.5-asr` |
| 单次分片上限 | `asrMaxSec` | 30–230，step 10，默认 180 |
| 语种 | `asrLanguage` | auto / zh / en |
| 合规确认 | 本地 `consentChecked` → 写 `asrConsentAt` | checkbox + 「已记录确认时间：…」 |

三条表单纪律：

1. **草稿 + 显式保存**。`original` 快照对比出 `dirty`，未 dirty 时保存按钮禁用。
2. **key 永不回显明文**。只显示后 4 位掩码；输入框是"留空则不修改"的语义；保存后清空明文输入。
3. **前端 guard 与后端 gate 同一条文案、同一套判据**（`evaluateAsrSettingsGate` 是纯函数，两边共用）：

```ts
export function evaluateAsrSettingsGate(cfg: CallAudioSettings): { ok: boolean; error: string | null }
// !asrEnabled                → ok（允许先存参数后补 key）
// !asrConsentAt.trim()       → ASR_CONSENT_REQUIRED
// !resolveAsrKey(cfg)        → 该供应商的 key 缺失文案
```

注意判定对象是**合并补丁后的完整设置**，不是 patch 本身：清空已启用供应商的 key、或把供应商切到没配 key 的那家，同样要被拒。

### 3.5 状态管理（`stores/callRecordings.ts`）

#### 3.5.1 状态

```ts
// 列表
rows, loading, page, pageSize=50, hasMore, selectedIds, recent, stats, storage
filters: { deviceSerial, asrStatus, decision:''|'pending'|'kept'|'discarded', pendingOnly, q, range, caseId }
// 详情 / 工作区
current: CallRecordingRow|null
currentPlayable: boolean
detailLoading, reviewVisible, reviewId
// 运行态
state: CallAudioState|null, notice, busyIds:Set<number>, mirrorBusy
```

#### 3.5.2 派生（computed 与纯函数分开）

- computed：`isRecording / activeList / pendingCount / asrBusy / enabled / deviceOptions / restartLine`…
- **纯函数**（被组件当函数调用，不是 computed）：`mismatchSec(row)` / `coverageLabel(row)` / `coverageNote(row)` / `asrStateText(row)` / `integrityHints(row)`。理由：它们需要 `row` 参数，做成 computed 会退化成"当前行专用"。

`asrStateText` 的细节值得抄：`skipped` 必须再分"无语音"与"未开启/门禁未过"，否则用户看到"已跳过"完全不知道下一步该做什么。

#### 3.5.3 事件订阅（关键）

```ts
attach() → window.electronAPI.onCallRecordingEvent(onEvent)   // 幂等，返回 unsubscribe
```

`asr-progress` 的处理**必须三分支**：

```ts
const TERMINAL = new Set(['done', 'failed', 'gating-skipped']);
if (TERMINAL.has(ev.phase)) {
  if (ev.phase === 'failed') warn(ev.error);
  if (ev.phase === 'gating-skipped') warn(`未上传（#${ev.id}）：${ev.error}`);
  if (reviewVisible && reviewId === ev.id) openDetail(ev.id);   // 工作区实时刷新
  refresh();                                                     // 列表刷新
} else {
  loadState();     // start / chunk-start / chunk-done / retry-scheduled：只刷状态灯
}
```

早期只把 `done | failed` 当终态，导致"门禁跳过"的录音界面永远停在转圈——这是"三终态"这条纪律的来源。

#### 3.5.4 渲染层不得 import 主进程模块（白屏级事故）

规则：`src/stores/`、`src/components/`、`src/rendererUtil/` **不得 import** 含 `node:*` / `electron` / `fs` / `path` / `child_process` 的模块，包括任何主进程 service。

真实事故：某次把 `RESTART_MAX_ATTEMPTS` 常量从 `callAudioService.ts`（内含 `import path from 'node:path'`）直接 import 进 Pinia store。Vite dev 下 Node 模块被外部化 → `__dirname is not defined` → Vue app 崩溃 → **整页白屏**。而 `tsc`、`eslint`、`vitest`、代码评审**四道门禁全部没拦住**（类型检查不管运行时模块解析；测试跑在 Node 环境里 `node:path` 可用）。

对策：共享常量/纯函数放在**零依赖模块**里（`dialogue.ts` / `timelineLayout.ts` / `coverageDisplay.ts` / `spliceDisplay.ts`），主进程与渲染层都从那里取。

### 3.6 视觉令牌速查

```css
/* 说话人 */
--peer: #2f5d9e;   --peer-bg: #eef3fa;  --peer-line: #d9e5f5;   /* 对方：实线左边框 */
--self: #8a4b1f;   --self-bg: #fbf2ea;  --self-line: #f2ddca;   /* 我方：双线左边框 */

/* 语义色 */
--active-bg: #fff7e2;  --active-line: #eccb7a;   /* 播放头所在行 / 搜索命中 */
--overlap:   #b7791f;  --overlap-bg: #fff3d6;  --overlap-line: #eccb7a;
--corrected: #123a72;  --corrected-bg: #eef3fa; --corrected-line: #b7cdf0;  /* 已校订 */
--warn:      #a13d3b;  --warn-bg: #fdf0f0;     --warn-line: #e3b7b6;      /* ⚠ 数据质量 */
--gap:       #7f1d1d;  --gap-line: #c0392b;    --gap-bg: #fdf5f5;         /* 采集缺口 */
--border: #dfe3e9;  --border-soft: #ebeef5;
--ink: #181c22;  --sub: #5b6472;  --muted: #8b94a3;  --disabled: #909399;

/* 排版 */
基础 13px；正文 14px/1.9；等宽 11px Consolas/Menlo/monospace；chip 11px；证据条 11.5px

/* 关键尺寸 */
工作区侧栏 380px；笔录网格 44px 118px 92px 1fr；对轨网格 110px 1fr 1fr；
迷你图 62px；校验抽屉 320px；搜索框 180px；命中计数 42px；播放时间 130px
```

**两套警示面必须分离**（这是被评审反复要求的）：

- `⚠` = 数据质量问题（字级不一致、句尾超时长）——机器发现的缺陷；
- `已校订` = 人工干预痕迹（该句被改过）——人对机器的修正。

两者的配色（红系 vs 蓝系）与语义都不同，合并成一个徽标会让律师分不清"这句是 ASR 错了"还是"我改过"。

---

## 四、复用指南

### 4.1 最小复用集

#### 必需（纯函数，可直接拷走，零改动）

| 文件 | 行数 | 作用 | 依赖 |
|---|---|---|---|
| `src/callAudio/wavUtil.ts` | 1159 | RIFF 解析/修头/切片/重采样/增益/声道实测/串音/发声片段/分片规划 | 无（Node `Buffer`） |
| `src/callAudio/dialogue.ts` | 476 | 对话规划/阶梯/气泡/降级理由/校订/整片投影 | 无 |
| `src/callAudio/asrRateLimit.ts` | 138 | RPM/TPM 滑窗 | 无 |
| `src/callAudio/timelineLayout.ts` | 633 | 时间轴布局/重叠/对轨/迷你图数据/搜索/筛选/校验 | 仅 `dialogue.ts` |
| `src/callAudio/transcriptExport.ts` | 240 | 出件（txt/SRT）+ 说话人标签 | 仅 `dialogue.ts` |
| `src/callAudio/coverageDisplay.ts` | 218 | 「录到了谁」文案 | 无 |

#### 必需（含网络，需少量适配）

| 文件 | 行数 | 适配点 |
|---|---|---|
| `src/callAudio/mimoAsr.ts` | 195 | 无（端点/模型可配） |
| `src/callAudio/doubaoAsr.ts` | 397 | `user.uid` 改成你的标识；端点按你的区域 |
| `src/callAudio/asrQueue.ts` | 1165 | **必须按 §4.2 重写端口**；业务字段（`coverage`/`voicedTotalSec`）从你的行模型取 |
| `src/callAudio/mp3Encode.ts` | 104 | 可选；不用 MP3 就删掉这条 fallback |

#### 前端

| 文件 | 行数 | 说明 |
|---|---|---|
| `src/components/CallTranscriptTimeline.vue` | 2015 | 时间轴主视图（**最大的一块，建议整体移植后裁掉业务块**） |
| `src/components/CallRecordingWorkspace.vue` | 1357 | 全页工作区（侧栏的"归案/采集分段诊断/纪要"属本项目业务，可删） |
| `src/stores/callRecordings.ts` | 997 | 可裁剪到"列表 + 详情 + 转写 + 事件"四条线 |
| `src/components/CallRecordingsPage.vue` | 678 | 列表页 |
| `src/components/CallRecordingSettings.vue` | 913 | 只保留「云端转写」区块即可 |

#### 不要移植

- `scrcpyRunner.ts` / `mirrorService.ts` / `bootstrap.ts` / `callAudioService.ts` 的采集部分
- `deviceProbe.ts` / `deviceProfile.ts` / `calibrationService.ts`（设备自适应）
- `sessionLog.ts`（采集日志）
- `spliceDisplay.ts` 与 `integrity` 里的拼接相关字段（若你不需要多段拼接）

### 4.2 适配要点

#### 4.2.1 数据库表结构

最小列集（`call_recordings` 的裁剪版；其余列是采集/业务延伸）：

```sql
CREATE TABLE IF NOT EXISTS call_recordings (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  call_start_ms INTEGER NOT NULL,
  number        TEXT,
  direction     TEXT,                     -- in|out|missed
  bill_duration_sec INTEGER,              -- 话单时长（用于与文件时长交叉校验）
  captured_sec  REAL,                     -- 采集/文件时长
  master_path   TEXT,                     -- 主档 WAV 绝对路径
  master_size   INTEGER,
  master_sha256 TEXT,                     -- 证据固定
  sample_rate   INTEGER,
  channels      INTEGER,
  status        TEXT NOT NULL,            -- capturing|captured|finalized|ready|aborted|failed|discarded
  truncated     INTEGER DEFAULT 0,
  integrity_json TEXT,                    -- {coverage, selfBleedSuspected, verdict, channelStats, ...}
  -- ASR
  asr_status    TEXT DEFAULT 'none',      -- none|skipped|queued|running|done|failed
  asr_text      TEXT,                     -- 纯文本投影
  asr_dialogue_json TEXT,                 -- 结构化对话（本指南的核心产物）
  corrections_json  TEXT,                 -- 人工校订旁路
  asr_task_id   TEXT,                     -- 豆包任务 UUID（重启续查）
  asr_error     TEXT,
  asr_provider  TEXT, asr_model TEXT, asr_language TEXT,
  asr_chunks    INTEGER, asr_seconds REAL, asr_tokens INTEGER,
  asr_attempts  INTEGER DEFAULT 0,
  asr_next_retry_ms INTEGER,
  asr_requested_at  INTEGER,              -- 本轮开始时刻（判卡死，不是提交时刻）
  asr_completed_at  INTEGER,
  keep_decision INTEGER,                  -- NULL 待确认 / 1 保存 / 0 丢弃
  note          TEXT,
  created_at    TEXT DEFAULT (datetime('now','localtime')),
  updated_at    TEXT DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_cr_pending ON call_recordings(keep_decision, status);
CREATE INDEX IF NOT EXISTS idx_cr_asr     ON call_recordings(asr_status, asr_next_retry_ms);
```

迁移纪律：新列一律 **`ALTER TABLE ... ADD COLUMN` + try/catch 吞 duplicate**（幂等），把列清单集中成一个常量数组（原项目叫 `CALL_RECORDINGS_ADD_COLUMNS`），建表与升级两个入口共用。老库上 `CREATE TABLE IF NOT EXISTS` 不会加新列——这是最容易漏的一步。

三列的分工必须想清楚：`asr_text` 保持**可读纯文本**（列表摘要与 LIKE 检索可用），`asr_dialogue_json` 存结构（谁/何时/说了什么，无法从纯文本反推），`corrections_json` 存人工修正（不动原文）。混成一列就会失去其中一种能力。

#### 4.2.2 IPC 接口清单

最小可用集（错误一律返回 `{ ok:false, error }`，不抛）：

| 通道 | 入参 | 返回 | 说明 |
|---|---|---|---|
| `callAudio:list` | `opts` | `{ ok, rows, total }` | 分页 + 筛选 |
| `callAudio:get` | `id` | `{ ok, row, playable }` | `playable` 由主进程判定 |
| `callAudio:transcribe` | `id, { now? }` | `{ ok }` | `now:true` = 手动重试插队 |
| `callAudio:confirm` | `id, { keep, caseId?, asrText?, correctionsJson?, note? }` | `{ ok, error? }` | 保存/丢弃 + 校订 |
| `callAudio:saveTranscript` | `id, format('txt'\|'srt')` | `{ ok, path?, error? }` | 出件落盘 |
| `callAudio:getSettings` | — | `{ ok, view }` | **key 只回掩码** |
| `callAudio:updateSettings` | `patch` | `{ ok, view?, error? }` | 后端再跑一次 gate |
| `callAudio:delete` | `id` | `{ ok }` | 软删 |

事件（主进程 → 渲染层，单通道 + `type` 字段）：

```ts
'call-recording-event' →
  { type:'asr-progress', id, phase, chunkIndex?, chunkCount?, error? }
| { type:'finalized', id, ... }
| { type:'capture-failed', id, error }
| { type:'summary-event', id, phase }
| { type:'error', error }
```

preload 里用 `contextBridge` 暴露扁平方法并返回 unsubscribe：

```js
onCallRecordingEvent: (callback) => {
  const listener = (_e, payload) => callback(payload);
  ipcRenderer.on('call-recording-event', listener);
  return () => ipcRenderer.removeListener('call-recording-event', listener);
}
```

五个层次缺一不可，且必须同步：`service(.ts)` → `main.js` 注册 `ipcMain.handle` → `preload.js` 暴露 → `types.d.ts` 声明 → 组件调用。原项目多次出现"preload 改了 types 没改"导致渲染层拿不到类型保护。

#### 4.2.3 队列端口如何接到你的库

`AsrQueue` 只认 `AsrQueueDeps`。最小接线：

```ts
const deps: AsrQueueDeps = {
  ...createDefaultAsrPorts({
    loadSettings: () => readMySettings(),           // 返回 CallAudioSettings 形状
    updateAsr: (id, patch) => updateAsr(id, patch), // 写 asr_* 列；patch 可能含 integrity 合并
    onEvent: (ev) => win.webContents.send('call-recording-event', ev),
    log: (m) => console.log('[ASR]', m),
  }),
  pendingIds: (limit) => pendingAsrIds(limit),      // 到期 + 已封存 + 未丢弃
  loadJob: (id) => {                                // 把行映射成 AsrJobRow
    const r = getRecording(id);
    return {
      id: r.id, master_path: r.master_path, asr_attempts: r.asr_attempts,
      status: r.status, channels: r.channels,
      coverage: parseIntegrity(r).coverage ?? null,          // 对话路径准入
      voicedTotalSec: sumChannelStat(r, 'voicedSec'),        // 预算
      channelPeaks: channelStats(r).map(c => c.peak),        // 无语音跳过
      asr_dialogue_json: r.asr_dialogue_json, asr_task_id: r.asr_task_id,
    };
  },
  requeueStale: (maxAgeMs) => requeueStaleAsr(maxAgeMs),
  hasDeferred: () => hasDeferredAsr(),
  setTimer: (ms, run) => { const t = setTimeout(run, ms); t.unref?.(); return () => clearTimeout(t); },
};
```

三个坑：

- `voicedTotalSec` / `channelPeaks` 在字段缺失时必须是 `undefined`（"没测过"），**不要用 0 冒充**，否则老行会被静默判成"无语音"。
- `setTimer` 的句柄要 `unref()`，否则退出时会被自己的退避计时器拖住。
- `updateAsr` 的 `integrity` 补丁是**合并**语义（只写给出的键），不要整列覆盖。

#### 4.2.4 配置项清单

```ts
interface AsrSettings {
  asrEnabled: boolean;                    // 默认 false
  asrConsentAt: string;                   // 合规确认时间（空 = 未确认）
  asrProvider: 'doubao' | 'mimo';         // 默认 doubao
  asrApiKey?: string;                     // MiMo
  asrApiKeyDoubao?: string;               // 豆包（openspeech UUID）
  asrBase: string; asrModel: string;
  asrLanguage: 'auto' | 'zh' | 'en';
  asrMaxSec: number;                      // 30..230，默认 180
  asrDialogue: boolean;                   // 默认 true
  asrSpeakerInfo: boolean;                // 默认 true
  asrEnablePunc: boolean; asrEnableItn: boolean; asrEnableDdc: boolean;
  asrRpm: number; asrTpm: number;         // 默认 80 / 9000
  summaryEnabled: boolean;
}
```

默认值集中在一个 `applySettingsDefaults()` 里，并把数值夹到安全区间（`asrMaxSec ∈ [10,200]`、`asrRpm ∈ [1,600]`、`asrTpm ∈ [500,200000]`）。**0 / 负数 / NaN 必须夹回**——否则等待时间会算成 NaN 而永久挂住队列。

> ⚠ 原项目此处有一处**已知不一致**（照抄时请顺手修正）：设置页 `asrMaxSec` 的控件范围是 30–230，而后端夹取区间是 [10,200]——用户填 230 会被静默改成 200，界面上没有任何提示。两处的上下限应来自同一个常量。

#### 4.2.5 「一上手就能跑」的最小路径

如果你只有 WAV 文件、想最快看到结果：

```
1. 拷 wavUtil.ts / dialogue.ts / asrRateLimit.ts
2. 拷 doubaoAsr.ts，配一个 openspeech key
3. 自己写 30 行编排（见 §5.2），不用 AsrQueue
4. 拿到 segments 后，用 timelineLayout.ts 的 buildTurns/buildOverlaps 算结构
5. 用 §5.3 的模板渲染，或直接照 §3.2 的 grid 抄样式
```

队列、限流、断点续传、事件推送都是**规模化之后**才需要的；单文件场景直接从 §5.2 开始。

### 4.3 已知坑

按"现象 → 真因 → 修法"排列。带 ⚠ 的是会造成**错误结论或数据损失**的。

#### 4.3.1 音频与解析

| # | 现象 | 真因 | 修法 |
|---|---|---|---|
| A1 ⚠ | 录音存在但播放器毫无反应（不报错、不发声） | WAV 头部长度是占位值（进程未收尾） | 交给任何消费者前先 `repairWav` 回填；未回填不得进可播列表 |
| A2 ⚠ | "首包巨大脉冲"之类的假结论 | 假设 `data` 在 offset 44，实际因 `LIST` 块在 102 | 按 RIFF 块链遍历；遇到 `data` 立即 break |
| A3 ⚠ | 把静音件送云端，返回几个幻觉字 | 没做"值不值得送"判断 | `shouldSkipAsrForNoVoice`（coverage=silent / peak 全 0 / voicedSec≤0） |
| A4 | 短通话报"疑似两人" | 自相关基频逐帧在 240↔480 跳（八度歧义） | `dropOctaneOutliers` 剔孤立倍频估计 |
| A5 ⚠ | 短通话的"未检出"其实是"没测出来" | 浊音帧不足时把 false 当结论 | 三态：帧数 < 24 ⇒ **无结论**，文案分开写 |
| A6 | 发声片段"31.4 秒只剩两段 0.9 秒" | 帧下标转秒写成 `sampleRate/frameMs` | 必须 `frameMs/1000`，并单测钉死 |
| A7 | 轻的一方听不见 | 无条件降单声道 + 整条共用一个峰值增益 | 先实测声道形态；逐声道分帧增益 |
| A8 | 拼出的立体声"看着同轴其实错开 90 秒" | 用墙钟差去补包序号时间轴 | **不要**用墙钟补音频时间轴；两路不同基准就不混 |

#### 4.3.2 转写与成本

| # | 现象 | 真因 | 修法 |
|---|---|---|---|
| B1 ⚠ | 一通正常电话被写"超过 60 次请求上限"，无气泡也无解释 | 用自造固定段数上限顶替限流（在 30s 测试件上标定，真件要 62 段） | 预算按内容长度 + 阶梯放宽 + 真额度交给滑窗 |
| B2 ⚠ | 62 段里第 61 段失败，重跑要重送前 60 段 | 只有整条级重试 | 逐段成功即落库 + `segmentKey` 跳过已成功段 |
| B3 ⚠ | 豆包任务号是无效 UUID，此后永远查不到 | submit 前就写了 task_id | **发送成功后才落** `asr_task_id`；失败时显式清空 |
| B4 | 退出应用后转写卡在 running | 30s 裸 sleep 期间看不到停机信号 | 长睡眠按 500ms 分片 + 每片查停机 |
| B5 ⚠ | 点「重新转写」整程序假死 54 秒 | lamejs 同步编码占死主进程 event loop | 每块 `await` 一次**宏任务**让出（`setImmediate`，不是 `Promise.resolve()`） |
| B6 ⚠ | 长时间转写占满内存，进程被 OOM | 泵在 DB 补批后对同一批 id 无穷重试 | pump 内 `attempted` 集合 |
| B7 | 门禁跳过时界面永远转圈 | `asr-progress` 只处理了 done/failed | **三终态**：done / failed / gating-skipped |
| B8 | 配了另一家的 key 却一直 401 | key 回退链把不相通的凭证当备用 | 一个供应商一把 key，provider 决定用哪把，**无回退** |
| B9 | 错误文本里出现 key 明文 | 上游回显请求头 | `scrubSecret` 入库前脱敏 |

#### 4.3.3 展示与工程

| # | 现象 | 真因 | 修法 |
|---|---|---|---|
| C1 ⚠ | 点「复核」只有转圈，无限取数 | `watch(() => [a, b, store.x?.id])` 返回新数组 ⇒ 自触发 | watch 源只用原始值（或拼字符串身份） |
| C2 | 气泡左右与聊天惯例相反 | 按物理声道位置排（L 在左） | 左右映射收敛到 `bubbleSide()` 一处 |
| C3 | 长口径文案撑破表格列 | `el-tag` 默认 `nowrap` | 允许换行的 scoped 样式 |
| C4 ⚠ | 整页白屏 | 渲染层 store import 了含 `node:path` 的主进程模块 | 共享常量放零依赖模块 |
| C5 | 打印出来是上一次的筛选状态 | 同步 `window.print()` 早于 DOM 更新 | `await nextTick()` 再打印 |
| C6 | 打印后界面永久卡在打印布局 | `afterprint` 未派发 | 注册 2s 兜底清理 |
| C7 | 双击编辑时 `focus()` 抛 TypeError | `v-for` 里的模板 ref 编译成数组（`ref_for`） | 用函数 ref（`setEditEl`）而不是 `ref="editEl"` |
| C8 | 0.08s 碎片句、尾部文本静默丢失 | 数据层在插话点截断话轮 | **数据层不切**；重叠由展示层现算，落库完整句 |
| C9 ⚠ | 用 words 重建正文导致改字 | 把 `words` 当作正文来源 | 正文只认 `seg.text`；`words.join('')===text` 不通过就整句降级 |

---

## 五、示例代码

以下示例都是**可独立运行的最小骨架**，去掉了项目特定业务。

### 5.1 拿到 WAV 后第一步：体检 + 主档

```ts
import {
  parseWav, repairWav, toMasterWav, wavDurationSec,
  readPcm16, splitChannels, splitVoicedRuns, describeCoverage,
} from './callAudio/wavUtil';
import fs from 'node:fs/promises';

async function inspect(inputPath: string) {
  const raw = await fs.readFile(inputPath);

  // 1) 修头（幂等：已规范则原样返回）
  const repaired = repairWav(raw);
  console.log('时长', repaired.info.durationSec.toFixed(1), 's',
              '| 声道', repaired.info.channels,
              '| 采样率', repaired.info.sampleRate,
              '| 本轮是否改写头', repaired.repaired,
              '| 丢尾', repaired.lostSec.toFixed(2), 's');

  // 2) 生成主档：布局由实测决定（可分离才留立体声），分帧增益
  const master = toMasterWav(raw, { targetRate: 16000 });
  console.log('主档布局', master.layout,
              '| 声道实测判定', master.analysis.verdict,
              '| 有声', master.voicedSec.toFixed(1), 's',
              '| 每声道增益', master.channelGains);

  // 3) 覆盖率口径（双字段，别只写一个）
  const cov = describeCoverage({
    analysis: master.analysis,
    source: 'voice-call',          // ← 换成你的来源标识
    layout: master.layout,
    bleed: master.bleed,
  });
  console.log('口径', cov.coverage,
              '| 疑似串音', cov.selfBleedSuspected);   // undefined = 无结论

  // 4) 能不能分人？——只有 stereo-self-peer 才允许做对话式转写
  if (cov.coverage === 'stereo-self-peer') {
    const info = parseWav(master.buffer);
    const [left, right] = splitChannels(info, readPcm16(master.buffer, info));
    const lRuns = splitVoicedRuns(left, info.sampleRate);
    const rRuns = splitVoicedRuns(right, info.sampleRate);
    console.log('左声道发声片段', lRuns.length, '段 | 右声道', rRuns.length, '段');
    // 逐片段转写的完整流程见 §5.3
  }

  await fs.writeFile(inputPath.replace(/\.wav$/, '.master.wav'), master.buffer);
  return { master, cov, durationSec: wavDurationSec(master.buffer) };
}
```

### 5.2 最小 ASR 调用（异步供应商，单文件，无队列）

```ts
import {
  buildDoubaoSubmit, submitDoubaoTask, buildDoubaoQuery, queryDoubaoTask,
  newTaskId, utterancesToSegments, DOUBAO_CODE,
} from './callAudio/doubaoAsr';
import { encodeMp3FromPcm } from './callAudio/mp3Encode';
import { parseWav, readPcm16 } from './callAudio/wavUtil';
import { segmentsToAsrText } from './callAudio/dialogue';

const KEY = process.env.DOUBAO_SPEECH_KEY!;   // 用户自配，绝不写进源码

export async function transcribe(wav: Buffer, opts: { language?: string } = {}) {
  // 1) 压缩容器：MP3 ≈ PCM 的 5%，几乎任何通话都能一通一任务
  const info = parseWav(wav);
  const pcm = readPcm16(wav, info);
  const mp3 = await encodeMp3FromPcm({
    channels: info.channels, sampleRate: info.sampleRate, samples: pcm,
  });

  // 2) 提交（task_id 只在成功后使用）
  const taskId = newTaskId();
  const submit = await submitDoubaoTask(buildDoubaoSubmit({
    apiKey: KEY,
    taskId,
    data: mp3.toString('base64'),
    format: 'mp3',
    channel: info.channels === 2 ? 2 : 1,
    language: opts.language,
    req: { speakerInfo: true, punc: true, itn: true, ddc: false },
  }));

  if (submit.code !== DOUBAO_CODE.ok) {
    throw new Error(`提交失败（${submit.code}）：${submit.message}`);
  }

  // 3) 轮询（自适应间隔 + 硬期限）
  const spec = buildDoubaoQuery(KEY, taskId);
  const t0 = Date.now();
  let delay = 2000;
  while (Date.now() - t0 < 30 * 60_000) {
    await new Promise((r) => setTimeout(r, delay));
    const q = await queryDoubaoTask(spec);

    if (q.phase === 'done') {
      // 4) 转成统一片段结构（双声道 → channel 模式；单声道 → cluster 模式）
      const segments = utterancesToSegments(
        q.utterances,
        info.channels === 2 ? 'channel' : 'cluster',
      );
      return {
        taskId,
        segments,
        asrText: segmentsToAsrText(segments),   // 纯文本投影（列表/检索用）
        raw: q.text,
      };
    }
    if (q.phase === 'silent') throw new Error('静音音频，未检测到人声');
    if (q.phase === 'failed') throw new Error(`${q.code}：${q.message}`);

    delay = q.phase === 'queued'
      ? (delay >= 15_000 ? 30_000 : 15_000)
      : Math.min(10_000, Math.round(delay * 1.6));
  }
  throw new Error('超过 30 分钟硬期限（任务可能仍在服务端，可凭 taskId 续查）');
}
```

### 5.3 对话式转写（分轨分句，仅立体声可分离）

```ts
import {
  planDialogueLadder, segmentBudget, segmentKey, sumSec,
  DIALOGUE_SPEAKERS, type DialogueTranscript, type DialogueSegment,
} from './callAudio/dialogue';
import {
  parseWav, readPcm16, splitChannels, splitVoicedRuns, channelSliceWav, base64Length,
} from './callAudio/wavUtil';
import { buildAsrRequest, transcribeChunk, MIMO_BASE64_LIMIT } from './callAudio/mimoAsr';

const MIMO_KEY = process.env.MIMO_KEY!;

export async function dialogueTranscribe(
  master: Buffer,
  cfg: { enabled: boolean; language?: 'auto'|'zh'|'en'; maxSec?: number },
): Promise<DialogueTranscript> {
  const info = parseWav(master);

  // 0) 前提：2 声道。真实项目还要叠加 coverage==='stereo-self-peer'
  if (info.channels < 2) {
    return { mode: 'mono', reason: 'not-stereo', segments: [] };
  }
  const [left, right] = splitChannels(info, readPcm16(master, info));

  // 1) 预算来自"实测有声总秒数"（不是拍脑袋的固定段数）
  const l0 = splitVoicedRuns(left, info.sampleRate);
  const r0 = splitVoicedRuns(right, info.sampleRate);
  const voicedTotalSec = sumSec(l0) + sumSec(r0);

  // 2) 阶梯决策：第一档不行就放宽合并阈值，仍超才退回整片
  const decision = planDialogueLadder({
    stereoSeparable: true,
    enabled: cfg.enabled,
    voicedTotalSec,
    cut: (attempt) => ({
      left: splitVoicedRuns(left, info.sampleRate, {
        mergeGapSec: attempt.mergeGapSec, minSec: attempt.minSec,
      }),
      right: splitVoicedRuns(right, info.sampleRate, {
        mergeGapSec: attempt.mergeGapSec, minSec: attempt.minSec,
      }),
    }),
  });

  if (decision.mode === 'mono') {
    return {
      mode: 'mono',
      reason: decision.reason,
      segments: [],
      budget: decision.budget ?? segmentBudget(voicedTotalSec),
      mergeLabel: decision.tried?.map((t) => `${t.label}→${t.segments}段`).join(' | '),
    };
  }

  // 3) 逐片段送 ASR；时间坐标 = 切片位置
  const done = new Map<string, DialogueSegment>();
  let droppedEmpty = 0;

  for (const it of decision.items) {
    const key = segmentKey(it.ch, it.startSec, it.endSec);
    if (done.has(key)) continue;                       // 断点续传：不重复花钱

    const piece = channelSliceWav(master, it.ch, it.startSec, it.endSec);
    if (base64Length(piece.length) > MIMO_BASE64_LIMIT) {
      throw new Error('片段超出 base64 上限');
    }

    const parsed = await transcribeChunk(buildAsrRequest({
      apiKey: MIMO_KEY,
      wavBase64: piece.toString('base64'),
      format: 'wav',
      language: cfg.language ?? 'auto',
    }));

    if (!parsed.ok) {
      // 有进展就值得重跑（断点续传只补失败段）；UI 必须标 partial
      return {
        mode: 'dialogue',
        reason: 'asr-failed',
        speakers: { ...DIALOGUE_SPEAKERS },
        segments: [...done.values()],
        partial: true,
        plan: decision.items,
        budget: decision.budget,
        requests: decision.items.length,
        droppedEmpty,
      };
    }

    const text = (parsed.text || '').trim();
    if (!text) droppedEmpty += 1;                      // 静音段常回空：丢掉，不造空气泡
    else done.set(key, { ch: it.ch, startSec: it.startSec, endSec: it.endSec, text });
  }

  return {
    mode: 'dialogue',
    speakers: { ...DIALOGUE_SPEAKERS },
    segments: decision.items
      .map((it) => done.get(segmentKey(it.ch, it.startSec, it.endSec)))
      .filter((s): s is DialogueSegment => !!s),
    mergeLabel: decision.attempt?.label,
    budget: decision.budget,
    audioSec: decision.audioSec,
    requests: decision.items.length,
    droppedEmpty,
    plan: decision.items,
    partial: false,
  };
}
```

> 若用异步供应商（豆包），这条路径整个可以简化成一次 submit：它自带句级/字级时间戳与 `channel_id`，不需要切片，也就没有"片段级"精度限制。**切片方案只在"ASR 不返时间戳"时才是必需的。**

### 5.4 时间轴渲染（Vue 3，可直接抄结构）

```vue
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  parseDialogue, applyCorrections,
  type DialogueSegment,
} from '../callAudio/dialogue';
import {
  buildTurns, buildOverlaps, buildMiniBars, buildMiniOverlapBands,
  formatTurnClock, formatLineNo, jumpOverlapIndex,
  searchTurns, nextHitIndex, matchesFilter, buildWarnIndex,
  DEFAULT_MIN_OVERLAP_SEC,
} from '../callAudio/timelineLayout';
import { speakerViewLabels } from '../callAudio/transcriptExport';

const props = defineProps<{
  asrDialogueJson: string | null;
  correctionsJson: string | null;
  audioUrl: string;          // 你的媒体 URL 工厂产出（appmedia:// / blob: / http）
  totalSec: number;
}>();

/* ---------- 数据管线：每一步都是纯函数 ---------- */
const parsed = computed(() => parseDialogue(props.asrDialogueJson));
const segments = computed<DialogueSegment[]>(() =>
  applyCorrections(parsed.value?.segments ?? [], props.correctionsJson));
const turns = computed(() => buildTurns(segments.value));
const overlaps = computed(() => buildOverlaps(turns.value, DEFAULT_MIN_OVERLAP_SEC));
const labels = computed(() => speakerViewLabels(segments.value));
const miniBars = computed(() => buildMiniBars(turns.value));
const miniBands = computed(() => buildMiniOverlapBands(overlaps.value));
const warnIndex = computed(() => buildWarnIndex(turns.value, { capturedSec: props.totalSec }));

/* ---------- 播放器（本组件唯一 <audio>） ---------- */
const audioEl = ref<HTMLAudioElement | null>(null);
const curSec = ref(0);
const isPlaying = ref(false);
const follow = ref(true);
/** 音频元数据时长（未加载完成时回退到属性传入的时长） */
const mediaDuration = ref(0);

const totalSec = computed(() => (mediaDuration.value > 0 ? mediaDuration.value : props.totalSec));

/** 播放头所在行 = 最后一个 startSec <= curSec 的话轮（无则 0） */
const activeLineNo = computed(() => {
  let line = 0;
  for (const t of turns.value) {
    if (t.startSec <= curSec.value + 1e-6) line = t.lineNo;
    else break;
  }
  return line;
});

function seekTo(sec: number) {
  follow.value = false;
  const el = audioEl.value;
  if (!el) return;
  try { el.currentTime = Math.max(0, sec); curSec.value = Math.max(0, sec); } catch { /* 未就绪 */ }
}
function onTick() {
  // 拖拽滑杆时不被 timeupdate 抢回（真实实现需要一个 dragging 标志）
  curSec.value = audioEl.value?.currentTime ?? 0;
}
function onMeta() {
  const d = audioEl.value?.duration;
  mediaDuration.value = Number.isFinite(d) && d! > 0 ? d! : 0;
}

/* ---------- 搜索 / 筛选 ---------- */
const query = ref('');
const filterMode = ref<'all' | 'ov' | 'self' | 'peer' | 'warn'>('all');
const hits = computed(() => searchTurns(turns.value, query.value));
const hitIdx = ref(-1);
function gotoHit(dir: 1 | -1) {
  const n = nextHitIndex(hits.value, hitIdx.value, dir);
  if (n < 0) return;
  hitIdx.value = n;
  const line = hits.value[n];
  const t = turns.value.find((x) => x.lineNo === line);
  if (t) { filterMode.value = 'all'; seekTo(t.startSec); }
}
const visible = computed(() =>
  turns.value.filter((t) => matchesFilter(t, filterMode.value, {
    overlapLines: new Set(overlaps.value.chipsByLine.keys()),
    warnLines: new Set(warnIndex.value.keys()),
  })));

/* ---------- 迷你图（唯一的 时间→像素 映射） ---------- */
const miniEl = ref<HTMLCanvasElement | null>(null);
const DPR = () => window.devicePixelRatio || 1;
const MINI = { barSelf: '#8a4b1f', barPeer: '#2f5d9e', band: '#b7791f', head: '#c0392b' };
const miniDrawKey = computed(() =>
  `${miniBars.value.length}|${miniBands.value.length}|${totalSec.value}|${visible.value.length}`);

function drawMini() {
  const c = miniEl.value;
  if (!c) return;
  const dpr = DPR();
  const w = Math.max(1, Math.round(c.clientWidth * dpr));
  const h = Math.max(1, Math.round(c.clientHeight * dpr));
  if (c.width !== w) c.width = w;
  if (c.height !== h) c.height = h;
  const g = c.getContext('2d');
  if (!g) return;
  g.clearRect(0, 0, w, h);
  const total = totalSec.value || 1;
  const laneH = h / 3;
  const x = (s: number) => Math.max(0, Math.min(w, (s / total) * w));

  g.fillStyle = '#e9edf2'; g.fillRect(0, 0, w, laneH * 2);
  g.fillStyle = '#f3e3c4'; g.fillRect(0, laneH * 2, w, laneH);

  for (const b of miniBars.value) {
    const top = b.ch === 0 ? laneH : 0;             // 上道=对方，中道=我方
    g.fillStyle = b.ch === 0 ? MINI.barSelf : MINI.barPeer;
    g.fillRect(x(b.startSec), top + 2 * dpr, Math.max(dpr, x(b.endSec) - x(b.startSec)), laneH - 4 * dpr);
  }
  g.fillStyle = MINI.band;
  for (const bd of miniBands.value) {
    g.fillRect(x(bd.startSec), laneH * 2 + 2 * dpr,
               Math.max(dpr, x(bd.endSec) - x(bd.startSec)), laneH - 4 * dpr);
  }
  g.fillStyle = MINI.head;                          // 播放头最后画
  g.fillRect(x(curSec.value), 0, 1.5 * dpr, h);
}

function onMiniDown(e: PointerEvent) {
  const c = miniEl.value;
  if (!c) return;
  c.setPointerCapture(e.pointerId);
  const r = c.getBoundingClientRect();
  seekTo(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * totalSec.value);
}

watch([curSec, miniDrawKey], () => drawMini());
onMounted(() => {
  drawMini();
  window.addEventListener('resize', drawMini);
});
onBeforeUnmount(() => {
  window.removeEventListener('resize', drawMini);
  audioEl.value?.pause();
});

function sideOf(ch: 0 | 1) { return ch === 0 ? 'self' : 'peer'; }
function labelOf(ch: 0 | 1) { return ch === 0 ? labels.value.self : labels.value.peer; }
function jumpOv(dir: 1 | -1) {
  const i = jumpOverlapIndex(overlaps.value.starts, curSec.value, dir);
  if (i >= 0) seekTo(overlaps.value.starts[i]);
}
</script>

<template>
  <div class="tl">
    <!-- 证据条 -->
    <section class="tl-evidence">
      <span>录音位置 0 – {{ formatTurnClock(totalSec) }}</span>
      <span class="tl-note">坐标为录音文件内位置，非通话墙钟；静音期不产生时间帧。</span>
    </section>

    <!-- 工具栏 -->
    <div class="tl-toolbar">
      <input v-model="query" class="tl-q" placeholder="搜索正文（Enter 下一个）"
             @keydown.enter.prevent="gotoHit(1)" />
      <span class="tl-hits">{{ hitIdx + 1 }}/{{ hits.length }}</span>
      <button @click="gotoHit(-1)">↑</button>
      <button @click="gotoHit(1)">↓</button>
      <button v-for="m in (['all','ov','self','peer','warn'] as const)" :key="m"
              :class="{ on: filterMode === m }" @click="filterMode = m">{{ m }}</button>
      <span class="tl-count">{{ visible.length }} / {{ turns.length }} 行</span>
    </div>

    <!-- 迷你图 -->
    <canvas ref="miniEl" class="tl-mini" @pointerdown="onMiniDown" />

    <!-- 正文 -->
    <main class="tl-body">
      <article v-for="t in visible" :key="t.lineNo"
               class="tl-turn" :class="[sideOf(t.ch), { active: t.lineNo === activeLineNo }]"
               @click="seekTo(t.startSec)">
        <span class="tl-ln">{{ formatLineNo(t.lineNo) }}</span>
        <span class="tl-time">{{ formatTurnClock(t.startSec) }}–{{ formatTurnClock(t.endSec) }}</span>
        <span class="tl-who">{{ labelOf(t.ch) }}</span>
        <div class="tl-main">
          <p class="tl-text">{{ t.text }}</p>
          <div class="tl-chips">
            <button v-for="c in overlaps.chipsByLine.get(t.lineNo) ?? []" :key="c.otherLineNo"
                    class="tl-chip" @click.stop="seekTo(c.fromSec)">
              重叠 {{ c.dur.toFixed(2) }}s · 与第 {{ formatLineNo(c.otherLineNo) }} 行 ·
              {{ c.role === 'interrupter' ? '插话' : '被插话' }} · 起 {{ formatTurnClock(c.fromSec) }}
            </button>
            <span v-for="w in warnIndex.get(t.lineNo) ?? []" :key="w" class="tl-chip warn">⚠ {{ w }}</span>
          </div>
        </div>
      </article>
    </main>

    <!-- 播放条 -->
    <footer class="tl-player">
      <button @click="isPlaying ? audioEl?.pause() : audioEl?.play()">
        {{ isPlaying ? '⏸ 暂停' : '▶ 播放' }}
      </button>
      <span class="tl-cur">{{ formatTurnClock(curSec) }} / {{ formatTurnClock(totalSec) }}</span>
      <input type="range" min="0" max="1000"
             :value="totalSec ? Math.round((curSec / totalSec) * 1000) : 0"
             @change="seekTo(Number((($event.target as HTMLInputElement).value)) / 1000 * totalSec)" />
      <button @click="jumpOv(-1)">⎡ 上一处重叠</button>
      <button @click="jumpOv(1)">下一处重叠 ⎣</button>
    </footer>

    <audio ref="audioEl" :src="audioUrl" preload="metadata"
           @loadedmetadata="onMeta" @durationchange="onMeta" @timeupdate="onTick"
           @play="isPlaying = true" @pause="isPlaying = false"
           @ended="isPlaying = false" style="display: none" />
  </div>
</template>

<style scoped>
.tl { display: flex; flex-direction: column; height: 100%; min-height: 0;
      background: #fff; border: 1px solid #ebeef5; border-radius: 6px; overflow: hidden;
      font-size: 13px; color: #181c22; }
.tl-evidence { display: flex; gap: 14px; flex-wrap: wrap; padding: 5px 12px;
               background: #fbfcfd; border-bottom: 1px solid #dfe3e9;
               font-size: 11.5px; color: #5b6472; }
.tl-note { margin-left: auto; }
.tl-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
              padding: 6px 12px; border-bottom: 1px solid #dfe3e9; }
.tl-q { width: 180px; }
.tl-hits { width: 42px; font-size: 11px; color: #8b94a3; }
.tl-count { margin-left: auto; font-size: 11px; color: #8b94a3; }
.tl-mini { display: block; width: 100%; height: 62px; cursor: crosshair;
           background: #fbfcfd; border-bottom: 1px solid #dfe3e9; }
.tl-body { flex: 1; min-height: 0; overflow: auto; padding: 8px 12px; }
.tl-turn { display: grid; grid-template-columns: 44px 118px 92px 1fr; gap: 8px;
           align-items: start; padding: 7px 8px; border-radius: 8px;
           border-bottom: 1px solid #f5f5f5; cursor: pointer; }
.tl-turn:hover { background: #eef1f5; }
.tl-turn.active { background: #fff7e2; box-shadow: inset 0 0 0 1px #eccb7a; }
.tl-ln { font: 11px/1.7 Consolas, Menlo, monospace; color: #8b94a3; text-align: right; }
.tl-time { font: 11px/1.7 Consolas, Menlo, monospace; color: #5b6472; }
.tl-who { font-size: 12px; font-weight: 600; padding-left: 8px; }
.tl-turn.self .tl-who { border-left: 3px double #8a4b1f; color: #8a4b1f; }
.tl-turn.peer .tl-who { border-left: 3px solid #2f5d9e; color: #2f5d9e; }
.tl-main { padding: 4px 10px; border-radius: 7px; border: 1px solid; }
.tl-turn.peer .tl-main { background: #eef3fa; border-color: #d9e5f5; }
.tl-turn.self .tl-main { background: #fbf2ea; border-color: #f2ddca; }
.tl-text { margin: 0; font-size: 14px; line-height: 1.9; white-space: pre-wrap; word-break: break-word; }
.tl-chips { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 5px; }
.tl-chip { font-size: 11px; padding: 1px 7px; border-radius: 10px; cursor: pointer;
           border: 1px solid #eccb7a; background: #fff3d6; color: #8a5a00; }
.tl-chip.warn { border-color: #e3b7b6; background: #fdf0f0; color: #a13d3b; cursor: default; }
.tl-player { display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
             padding: 7px 12px; border-top: 1px solid #dfe3e9; }
.tl-cur { min-width: 130px; font: 12px/1 ui-monospace, monospace; color: #5b6472; }
.tl-player input[type='range'] { flex: 1; min-width: 120px; accent-color: #b7791f; }
</style>
```

### 5.5 校订 → 保存 → 导出的完整链路

```ts
import {
  parseDialogue, parseCorrections, applyCorrections, segmentKey, correctionsAuditNote,
  type CorrectionEntry, type DialogueSegment,
} from './callAudio/dialogue';
import { correctionsPayloadOf } from './callAudio/timelineLayout';
import {
  buildLinedTranscript, buildSrtArtifact,
} from './callAudio/transcriptExport';

// —— 读取：始终从"有效读"出发 ——
const raw: DialogueSegment[] = parseDialogue(row.asr_dialogue_json)?.segments ?? [];
const effective = applyCorrections(raw, row.corrections_json);

// —— 编辑：草稿是 Map<segmentKey, {text, at}> ——
const draft = new Map<string, CorrectionEntry>(parseCorrections(row.corrections_json));
const key = segmentKey(seg.ch, seg.startSec, seg.endSec);
if (newText === seg.text) draft.delete(key);                 // 改回原文 = 删键
else draft.set(key, { text: newText, at: new Date().toISOString() });

// —— 保存：载荷唯一出口（三规则：null / '' / JSON，永不发 '{}'） ——
const correctionsJson = correctionsPayloadOf(draft, row.corrections_json);
await electronAPI.callAudioConfirm(row.id, {
  keep: 1,
  correctionsJson,          // null ⇒ 后端保留原值；'' ⇒ 真清空；JSON ⇒ 全量替换
  asrText: textDirty ? editedWholeText : undefined,   // 仅整片文本被改过时才传
  note: textDirty || correctionsJson !== null ? '人工校订转写' : undefined,
});

// —— 导出：用保存后的"有效读" ——
const finalSegments = applyCorrections(raw, saved.corrections_json);
const { text: txt } = buildLinedTranscript(finalSegments, {
  header: {
    caseNumber: '2025沪7101信×××',
    peerNumber: '138****8888',
    callStartText: '2026-09-20 10:12:03',
    fileDurationText: '24:58',
    correctionsNote: correctionsAuditNote(saved.corrections_json) ?? undefined,
  },
});
const srt = buildSrtArtifact(finalSegments);   // null = 无有效分段，调用方拒写空文件
if (srt) await fs.writeFile(path, '\uFEFF' + srt, 'utf8');   // BOM：Windows 记事本兼容
```

`buildLinedTranscript` 的输出（一行一句，tab 分隔，便于粘贴进文书）：

```
通话录音转写
案号：2025沪7101信×××
对方号码：138****8888
通话开始：2026-09-20 10:12:03（时长 24:58）
录音文件：101203_13800008888_in.wav（文件时长 24:58）
已校订 3 句（最近一次 2026-09-23T12:00:00.000Z）
说明：下列时间为「录音位置」（相对录音文件；静音期不产帧，故与通话墙钟可能不一致）。
------------------------------------------------------------
0001	[00:00:02-00:00:03]	对方（对端）：喂
0002	[00:00:03-00:00:05]	对方（对端）：啊喂，你好，请问钟先生吗？
0003	[00:00:05-00:00:06]	我方：对
```

聚类件（单声道聚类）的行会写成 `说话人1：…`，并在表头追加一行说明"正文「说话人N」为模型声纹聚类所得编号，身份未经确认"。**导出是外发材料**，把聚类号写成"我方"就是把未经确认的身份暗示进证据。

---

## 附：一页速查

```
拿到 WAV
  → repairWav           （不信头部声明长度，按 RIFF 块链找 data）
  → analyzeChannels     （5 态 verdict；别推定 L=我方）
  → toMasterWav         （布局由实测决定；逐声道分帧增益）
  → describeCoverage    （coverage + selfBleedSuspected 双字段，三态）

决定分人
  → 仅 coverage='stereo-self-peer' 且开关开启
  → planDialogueLadder（预算 = ceil(有声秒/2) ≤ 200；阶梯 1.2s → 2.0s）
  → splitVoicedRuns ×2 → channelSliceWav → 逐片段送 ASR

送 ASR
  → 三重门禁：enabled + consent + 该供应商的 key（无回退）
  → 静音件不送（peak=0 / voicedSec=0 / coverage=silent）
  → 串行队列 + attempted 集合 + RPM/TPM 滑窗 + 2/8/20s 退避
  → 有原生时间戳的供应商优先（省掉整套切片）

落库
  → asr_text（纯文本） + asr_dialogue_json（结构） + corrections_json（人改）

展示
  → buildTurns → buildOverlaps → buildWarnIndex → auditTimeline（8 项）
  → 笔录 = 固定网格 44/118/92/1fr，每行自带时间戳
  → 重叠 = chip（时间）+ 字级底色（words 校验通过才用）
  → 迷你图 = 唯一 时间→像素 映射，x = sec/total*width
  → audio 只此一个；seek 全部收敛到 seekTo()

永远不做
  → 用 words 重建正文（改字）
  → 未 finalize 就给可播路径
  → 把"没测出来"写成"实测未见"
  → 数据层截断话轮
  → watch 源返回新数组/对象
  → 渲染层 import 主进程模块
```
