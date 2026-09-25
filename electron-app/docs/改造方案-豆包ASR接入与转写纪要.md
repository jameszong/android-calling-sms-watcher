# 改造方案：ASR 切换豆包录音文件识别标准版（volc.seedasr.auc）＋ 异步通话纪要

> 版本：v1.0（20026-09-21）。基于当前代码逐文件取证；与代码冲突时以代码为准并回写本文件。
> 前置阅读：`docs/可行性方案-通话录音转写导出.md`、`docs/交接文档-通话录音.md`。
>
> **覆盖裁决（2026-09-22 三路评审 + 用户拍板；本文相关章节以下列裁决为准，落地在 refactor 战场卡）**：
> ① key 设计（§1.2/§3.1）：「留空则复用 AI Key」回退链**废止**——豆包 key `asrApiKeyDoubao`（openspeech UUID）**独立配置**，与 MiMo key `asrApiKey` **二选一**，供应商决定用哪把，**无任何回退**（D-ASR 卡）；
> ② §3.5 全局 poller/任务注册表：**推迟**（D6）；30 分钟轮询不响应 stop() 入 D-ASR 修复面；
> ③ 「插话截断」（字级拆句）：**废止**——设计裁决「停切」为一票否决硬前置，数据层不切，重叠由展示层现算，落库完整句 + words（`doubaoAsr.ts` 已修）；
> ④ 纪要（§4）：**默认开启**（用户裁决，隐私以火山引擎隐私协议为准），MiMo done 也触发（**单一出口＝asrQueue 泵**，§4.2「transcribeDoubao 落库后触发」口径作废），无 key 落 **skipped** 态（非 §4.2「直接 failed」：零网络零重试、不轰炸）；**boot 全历史补挂（§4.2/§5.1「历史补挂扫描」）废止**——boot 只捡 `queued`/`failed`（崩溃恢复＋失败重试），`none`（转写 done 未入队／功能上线前存量）**永不自动上传**，防全历史批量上云；手动「重新生成纪要」可达（D-SUM 卡收口）。

## 0. 目标与范围

1. **ASR 供应商切换**：现有 MiMo-V2.5-ASR（同步、只回纯文本、无时间戳）→
   火山引擎「豆包录音文件识别标准版 / 模型 2.0」，资源 ID 固定 `volc.seedasr.auc`，
   异步 submit→query，返回**句级 + 字级时间戳**与说话人信息。
2. **转写导出**（原需求）：带行号、每句时分秒区间的转写文本，时间戳由豆包真实给出，
   不再依赖本地能量切片。
3. **异步纪要（本次新增）**：ASR 完成后，把转写全文投递给当前用于 OCR/案号识别的
   火山方舟模型（复用 `settingsService.loadVisionApiConfig()`），异步产出**不超过 200 字**
   的浓缩纪要，落库展示。
4. **API Key 复用**：不新增第二套火山凭证。ASR 用 key 的解析链
   `callAudio.asrApiKey（为空则回退）→ 全局 settings.ai_api_key`；纪要直接用 `ai_api_key`。

### 关键取证结论

| 事实 | 证据 |
|---|---|
| 标准版 submit 端点实际接受 `audio.data`（base64），可免 TOS/免 URL/免额外配置 | 真实生产项目 `Windy3f3f3f3f/vibetalking/transcribe.py`：POST `/api/v3/auc/bigmodel/submit`，payload `audio:{data:b64,format}`，resource `volc.seedasr.auc`，正常返回并轮询成功（官方文档仅写 `url`，data 属可用未文档化能力） |
| 新版控制台鉴权仅需 header `X-Api-Key` | 官方「任务提交-HTTP」`docs/6561/1354868` |
| 结果查询 POST `/api/v3/auc/bigmodel/query`，状态码走响应头 `X-Api-Status-Code`/`X-Api-Message`，body 在完成后返回 `result.text/utterances` | 同上 + 结果查询页 `docs/6561/2606792` |
| `utterances[]`：`text/start_time/end_time(ms)/words[]{text,start_time,end_time,blank_duration}/additions{speaker,channel_id}` | 官方应答示例 + 结果查询页 |
| 现有 OCR/案号模型配置 = `ai_api_url`（默认 `https://ark.cn-beijing.volces.com/api/v3/chat/completions`）+ `ai_api_key` + `ai_model`（默认 `doubao-vision-pro-32k`） | `src/settingsService.ts:229-257`（loadVisionApiConfig），调用处 `src/main.js:1492-1503` |
| 主档时间轴连续（toMasterWav 只重采样+增益，不删静音、不变速） | `src/callAudio/wavUtil.ts:395-451` |

### 风险预告

- `audio.data` 是**可用但官方文档未列**的入参形态 → 实现时必须先做一次真机 submit 冒烟；
  若网关拒绝（45000001/超限），退路见 §7（分片多任务，或二期接 TOS URL）。
- base64 放大 4/3：16k 单声道 ≈ 42.7k 字符/秒。建议直传上限 **18MB base64**
  （≈ 单声道 6 分钟 / 立体声 3 分钟）。通话多为分钟级，绝大多数一次提交。
- 时间戳语义不变：仍是**录音文件内位置（0 起算，毫秒）**，不是通话墙钟。

---

## 1. 落库规划（第一部分：表结构）

### 1.1 `call_recordings` 新增列

只允许幂等 ALTER，追加进 `src/db/schema.ts` 的 `CALL_RECORDINGS_ADD_COLUMNS`
（执行口已存在：`callRecordingService.ts:48-57` ensureCallRecordingSchema，
以及 `src/database.js` initDb 的同模式补列；两处共用常量即可）：

```ts
export const CALL_RECORDINGS_ADD_COLUMNS: string[] = [
  'asr_dialogue_json TEXT',
  'physical_device_id TEXT',
  // ── 豆包 ASR（v1）──
  'asr_task_id TEXT',          // submit 时生成的 UUID（= X-Api-Request-Id），重启后只 query 不重提
  // ── 异步纪要（v1）──
  'summary_status TEXT DEFAULT \'none\'',  // none/queued/running/done/failed
  'summary_text TEXT',         // ≤200 字纪要
  'summary_error TEXT',
  'summary_requested_at INTEGER',
  'summary_completed_at INTEGER',
];
```

> ASR 状态沿用既有 `asr_status`：豆包「已提交、轮询中」=`running`（并写 `asr_task_id`）。
> 不新增 asr 状态枚举，避免历史查询分叉。

### 1.2 设置项（KV，`callAudio.*` 前缀）

在 `src/db/types.ts` `CallAudioSettings` 增加：

```ts
  /** ASR 供应商：豆包标准版为默认；mimo 仅保留兼容（存量用户可切回） */
  asrProvider: 'doubao' | 'mimo';
  /** 豆包：说话人聚类分离（仅单声道主档生效；双声道走 channel_split） */
  asrSpeakerInfo: boolean;
  /** 豆包：标点 / ITN 数字规整 / 顺滑（去嗯啊重复） */
  asrEnablePunc: boolean;
  asrEnableItn: boolean;
  asrEnableDdc: boolean;
  /** ASR 完成后异步生成 ≤200 字纪要（复用 ai_api_key / ark 模型） */
  summaryEnabled: boolean;
```

默认值（`applySettingsDefaults`，callRecordingService.ts:958）：

```ts
asrProvider: s.asrProvider === 'mimo' ? 'mimo' : 'doubao',
asrSpeakerInfo: s.asrSpeakerInfo ?? true,
asrEnablePunc: s.asrEnablePunc ?? true,
asrEnableItn: s.asrEnableItn ?? true,
asrEnableDdc: s.asrEnableDdc ?? false,
summaryEnabled: s.summaryEnabled ?? true,
```

KV 键名登记：`SETTINGS_BOOL_KEYS` 加 `asrSpeakerInfo/asrEnablePunc/asrEnableItn/asrEnableDdc/summaryEnabled`；
`SETTINGS_STR_KEYS` 加 `asrProvider`。

### 1.3 `asr_dialogue_json` 结构扩展（不改表）

`DialogueTranscript` 增可选字段，保留字级时间与供应商溯源：

```ts
interface DialogueTranscript {
  // ...既有
  provider?: 'doubao' | 'mimo';
  resourceId?: string;                 // volc.seedasr.auc
  segments: DialogueSegment[];         // 每段可带 words
}
interface DialogueSegment {
  ch: 0 | 1;
  startSec: number; endSec: number;
  text: string;
  words?: Array<{ text: string; startSec: number; endSec: number; blankSec?: number }>;
  /** 单声道聚类时豆包给的原始 speaker 号（'1'/'2'…），供事后人工绑定我方/对方 */
  rawSpeaker?: string;
}
```

---

## 2. 新增模块：`src/callAudio/doubaoAsr.ts`

对标 `mimoAsr.ts`：**请求构造/响应解析全部纯函数**，网络层一个薄壳；零密钥明文落日志。

### 2.1 常量与类型

```ts
export const DOUBAO_BASE = 'https://openspeech.bytedance.com';
export const DOUBAO_SUBMIT_URL = `${DOUBAO_BASE}/api/v3/auc/bigmodel/submit`;
export const DOUBAO_QUERY_URL = `${DOUBAO_BASE}/api/v3/auc/bigmodel/query`;
export const DOUBAO_RESOURCE_ID = 'volc.seedasr.auc';
export const DOUBAO_DATA_BASE64_MAX = 18_000_000; // 直传保护阈（字符）

/** 豆包任务状态码（响应头 X-Api-Status-Code） */
export const DOUBAO_CODES = {
  ok: '20000000', processing: '20000001', queued: '20000002',
  silent: '20000003', badRequest: '45000001', emptyAudio: '45000002',
  tooBig: '45000132', badFormat: '45000151',
} as const;
```

### 2.2 纯函数（全部表驱动测试）

```ts
/** 组装 submit 请求。新版控制台仅 X-Api-Key。data/url 二选一。 */
export function buildDoubaoSubmit(input: {
  apiKey: string; taskId: string;
  /** data(base64) 或 url 二选一 */
  data?: string; url?: string;
  format: 'wav' | 'mp3' | 'ogg' | 'raw';
  language?: string;            // 空=中英+方言自动；'zh-CN' 等
  channel: 1 | 2;
  req: {
    speakerInfo?: boolean;     // enable_speaker_info（单声道聚类）
    channelSplit?: boolean;    // enable_channel_split（双声道，配 vadSegment）
    punc?: boolean; itn?: boolean; ddc?: boolean;
    vadSegment?: boolean;
    hotwords?: string[];       // corpus.context 热词直传（≤5000）
  };
}): { url: string; headers: Record<string,string>; body: string }

/** 从 submit 响应头判定（body 为空）：{ok, code, message} */
export function parseDoubaoSubmit(status: number, headers: Record<string,string>): DoubaoSubmitResult

/** 组装 query 请求（body 恒为 {}） */
export function buildDoubaoQuery(input: { apiKey: string; taskId: string }): AsrRequestSpec

/** 解析 query：状态取 body.header.code ?? 响应头 X-Api-Status-Code */
export function parseDoubaoQuery(status: number, headers: Record<string,string>, payload: unknown):
  | { phase: 'pending' }                                         // 20000001/20000002
  | { phase: 'silent' }                                          // 20000003
  | { phase: 'failed'; error: string; retryable: boolean }
  | { phase: 'done'; text: string; utterances: DoubaoUtterance[] }

interface DoubaoUtterance {
  text: string; startMs: number; endMs: number;
  words?: Array<{ text: string; startMs: number; endMs: number; blankMs: number }>;
  additions?: { speaker?: string; channel_id?: string };
}

/**
 * utterances → DialogueSegment[]。坐标映射规则（单一出处）：
 *  - 双声道 channelSplit：additions.channel_id '1'→ch0（我方）、'2'→ch1（对方），可靠；
 *  - 单声道 speakerInfo：additions.speaker 只是聚类号，无身份 ⇒ ch 一律先归 ch0 不行，
 *    会把两人都画成我方。改为：保留 rawSpeaker，ch 用「聚类号首次出现顺序」映射为
 *    0/1（1→0, 2→1），UI 标注「说话人1/2（身份待确认）」并提供人工对调。
 */
export function utterancesToSegments(u: DoubaoUtterance[], mode: 'channel' | 'cluster'): DialogueSegment[]

/** 豆包全文/分轨拼 asr_text：channel 模式走 dialogueToText；cluster 模式写「说话人N：」 */
export function utterancesToText(u: DoubaoUtterance[], mode: 'channel' | 'cluster'): string
```

### 2.3 网络薄壳

```ts
export async function submitDoubaoTask(spec, fetchImpl?): Promise<DoubaoSubmitResult>
export async function queryDoubaoTask(spec, fetchImpl?, timeoutMs=30_000): Promise<ReturnType<typeof parseDoubaoQuery>>
```

错误归一：网络异常 `retryable:true`，不抛含 URL/header 的原始信息（沿用 mimoAsr 纪律）。

---

## 3. ASR 队列改造：`src/callAudio/asrQueue.ts`

### 3.1 供应商分发（transcribeOne 内，门禁与读文件之后）

```
resolveGating（三重门禁不变：asrEnabled/consent/apiKey）
  → apiKey 解析：row/cfg.asrApiKey.trim() || getSetting('ai_api_key')
  → if cfg.asrProvider === 'doubao': return await transcribeDoubao(...)
    else:                              现有 MiMo 全流程（保持不动）
```

> `resolveGating` 当前只检查 `asrApiKey`。需把「key 来源」改为可注入回退：
> 新增纯函数 `resolveAsrKey(cfg, fallbackKey)`，门禁判定用解析后的有效 key，
> 其余 gating 语义逐字节不变。测试补 key 回退用例。

### 3.2 豆包转写主流程 `transcribeDoubao`

```
1. 已存在 row.asr_task_id？          // 重启恢复或同任务重试
   ├─ 有：跳过 submit，直接进轮询（绝不重复提交，不重复计费）
   └─ 无：taskId = uuid v4
          buildDoubaoSubmit({
            data: buf.toString('base64'),   // wav 容器
            format: 'wav', channel: buf.channels,
            language: mapLang(cfg.asrLanguage),   // 'zh'→'zh-CN'，'auto'→undefined
            req: 按声道形态选择（见 §3.3）
          })
          updateAsr({asr_status:'running', asr_task_id:taskId,
                     asr_provider:'doubao', asr_model:'volc.seedasr.auc', asr_error:null})
          submitDoubaoTask；失败按 retryable 走 backoff（沿用 backoffMs/shouldRetry）
2. 轮询 query（每 5s，指数退避上限 15s；总时长保护 30min）：
   done   → 第 3 步
   silent → asr_status='skipped'，asr_error=豆包静音码说明（复用 no-voice-skip 语义）
   failed → retryable 且 attempts<MAX_ASR_ATTEMPTS：保留 task_id 继续 query；否则 asr_status='failed'
   pending→ sleep 继续
3. 映射并落库：
   mode = buf.channels===2 ? 'channel' : 'cluster'
   segments = utterancesToSegments(utterances, mode)
   t: DialogueTranscript = {mode:'dialogue', provider:'doubao', resourceId,
       speakers:{self:'我方',peer:'对方（对端）'}, segments,
       requests:1, partial:false, audioSec:duration}
   updateAsr({
     asr_status:'done', asr_task_id:保留, asr_chunks:1,
     asr_text: utterancesToText(utterances, mode),   // LIKE 检索/摘要不破坏
     asr_dialogue_json: JSON.stringify(t),
     asr_seconds,tokens（若豆包返回）, asr_completed_at:now})
4. 触发纪要：cfg.summaryEnabled → ports.enqueueSummary(row.id)
```

### 3.3 声道形态 → 豆包参数

| 主档形态 | 提交参数 | 身份可靠性 |
|---|---|---|
| 2 声道（coverage=stereo-self-peer） | `enable_channel_split:true, vad_segment:true`（官方：双声道通常配 VAD 分句）；不传 speaker_info | 高：channel_id 直接定我方/对方 |
| 单声道 | `enable_speaker_info:true, ssd_version:'200'`（language 空或 zh-CN 才生效） | 中：聚类号需人工绑定身份 |
| 单声道且关 speakerInfo | 两者都不传 | 纯全文，无说话人列 |

热词：从案件名/当事人姓名/法院名构造 `corpus.context.hotwords`（可选增强，
二期；需要拿到 case 上下文，经 service 注入）。

### 3.4 超大音频兜底（base64 > 18MB）

按时间切 **N 个 ≤150s 的 submit 任务**（切点优先用 `splitVoicedRuns` 找到的静音点，
避免句中切），每任务独立 query；segments 时间坐标 = `chunkStart + utteranceMs` 偏移合并。
边界相邻两句若文本可拼接（上句无句末标点）做纯文本合并，时间取并集。
该路径 `asr_chunks=N`。**二期**：接火山 TOS + 预签名 URL（SDK 纯 JS，
`@volcengine/tos-sdk`，依赖无 node-gyp，已核实），彻底免分片。

### 3.5 轮询可靠性、并发模型与长等待（关键设计）

**为什么不用固定 5s 轮询、不在 pump() 里同步等待**：query 虽幂等可靠（task_id 持久化、
网络抖动下一拍重试、重启续查），但现有 AsrQueue 是串行的——若一通录音在服务端排队数分钟，
同步轮询会把后面所有录音堵死。**本地串行去等服务端异步是错误模型**。

**目标架构：任务注册表 + 全局唯一 poller（提交与等待解耦）**

```
submit（并发上限 2，base64 大 body 保护内存/上行）
  → 20000000 即登记 task_id、asr_status=running、立即返回，队列继续下一通
poller（全局一个）：取 next_poll_at 到期的在途任务，query 并发上限 4
  → 多通录音/多分片可同时在途；在途任务总数默认 ≤8（背压，做成设置项）
某分片 done → 按 chunkStart 偏移合并 segments、增量落库
全部分片 done → 录音 done → enqueueSummary
某分片失败耗尽 → partial=true，只补失败分片（断点续传）
```

> **收口注记（2026-09-22，D-UI 修复轮 T-1）**：纪要队列「关了再开」唤醒缺口（关闭期滞留 queued 行无唤醒路径、卡假「生成中」且无入口）暂以 `callAudioWriteSettings` 的 **wake-on-enable 钩子**收口（bootstrap → `summaryQueue.wake()`，复用 schedule 单飞通道、不绕过泵顶 loadEnabled 门禁）——该钩子是现串行队列形态的临时收口，任务注册表卡（D6）落地时随 asr/summary 重试记账一并收编到全局 poller 的唤醒/排期统一出处。

**自适应轮询间隔（取代固定 5s，±20% 抖动）**：提交后首查 2s；处理中 2→3→5→8s 封顶 10s；
排队中(20000002) 15→30s。状态同时读响应头与 `body.header.code`；空 body 不判失败。

**长等待处理**：

| 情况 | 处理 |
|---|---|
| 处理中 >10min（软期限） | 轮询降到 60s，UI「识别中·已等待 X 分」，继续等不判失败 |
| 排队中 | 15–30s 长轮询，UI「服务繁忙排队中」 |
| >30min（硬期限） | failed + 可呈现原因 + 手动重试（先 query 不重提，task_id 保留） |
| 用户取消 | 本地 cancelled，忽略后到结果，不影响其他在途任务 |
| 重启 | boot 收拢遗留 running，poller 续查全部在途 task_id |

豆包 `callback` 对本项目不可用（本机无公网端点、且违背本地优先），轮询是正确解。

**减少分片的根本手段（冒烟期一并验证）**：① 改传 MP3/OGG（纯 JS 编码器
`@breezystack/lamejs`，体积小 8–16×，多数一通一任务）；② 实测 audio.data 真实大小上限
（18MB 为保守估值，或可更高）；③ 主档降 8kHz 再减半（轻微音质损失）。

---

## 4. 异步纪要：新增 `src/callAudio/summaryService.ts`

### 4.1 纯函数

```ts
export const SUMMARY_MAX_CHARS = 200;

/** 给 ark 文本模型的纪要 prompt（约束字数与输出形态） */
export function buildSummaryPrompt(transcript: string): string
// 「请把以下通话转写浓缩为一段不超过200个汉字的纪要：保留通话主题、双方诉求、
//   关键金额/日期/案号、结论或待办；不要分点、不要标题、不要复述原话、不要编造。」

/** 组装 OpenAI 兼容 chat/completions（text-only），config 复用 loadVisionApiConfig */
export function buildSummaryRequest(input: {
  config: VisionApiConfig; transcript: string;
}): { url:string; headers:Record<string,string>; body:string }
// body: {model, messages:[{role:'user',content: prompt}], max_tokens:320, temperature:0.3}

/** 解析 + 长度护栏：>200 字按 200 截断并标记 trimmed */
export function parseSummaryResponse(payload: unknown):
  | { ok:true; text:string; trimmed:boolean }
  | { ok:false; error:string; retryable:boolean }
```

### 4.2 SummaryQueue（独立串行队列，异步）

与 AsrQueue 同构但更轻（无外部轮询依赖，每条仅一次文本请求）：

```
class SummaryQueue {
  enqueue(id)                       // ASR 完成回调 / boot 补挂
  pump():
    pendingIds = pendingSummaryIds(limit)   // 见 §4.3
    for each: summary_status='running' → buildSummaryRequest → fetch
      done   → summary_status='done', summary_text, summary_completed_at
      failed → retryable 且 attempts<2: 退避 5s/20s（attempts 塞 integrity_json.summaryAttempts）
               否则 summary_status='failed', summary_error
}
```

- **门禁**：`summaryEnabled && ai_api_key 非空 && asr_status='done' && asr_text 非空`。
  key 缺失 → 直接 failed 并给可呈现原因（「未配置 AI API Key，无法生成纪要」），不静默。
- **合规**：纪要内容是已过 ASR 合规确认的同一份通话内容，不新增确认门禁；
  但纪要设置项旁文案写明「将调用火山方舟文本模型」。
- 触发点：`transcribeDoubao` 落库 done 后 `ports.enqueueSummary(id)`；
  历史「asr done、summary none」行由 boot 扫描补挂（开关打开时一次性入队）。

### 4.3 数据层新增（callRecordingService.ts）

```ts
export interface SummaryPatch {
  summary_status?: 'none'|'queued'|'running'|'done'|'failed';
  summary_text?: string|null; summary_error?: string|null;
  summary_requested_at?: number|null; summary_completed_at?: number|null;
}
export function updateSummary(id, patch): void
/** asr done 且摘要未成功（含失败重试、历史补挂），到期可取 */
export function pendingSummaryIds(limit): number[]
/** boot：崩溃遗留 running → queued */
export function requeueStaleSummary(maxAgeMs): number
```

行类型 `src/db/types.ts` CallRecording 增加对应 6 个字段。

---

## 5. 转写导出：新增 `src/callAudio/transcriptExport.ts`

零 IO 纯函数（渲染层与主进程共用），消费带真实时间戳的 segments：

```ts
export interface LinedTranscriptOptions {
  lineWidth: 4;                 // 行号 0001
  speakers: { self:string; peer:string };
  header: TranscriptHeader;     // 案号/号码/通话起止墙钟/设备/录音文件名
}
/** segments（已按 startSec 排序）→ {lines:string[], text:string} */
export function buildLinedTranscript(segments: DialogueSegment[], opts): string
export function buildSrt(segments: DialogueSegment[]): string   // 增强项
```

输出样例（行式 txt，UTF-8 BOM，记事本兼容）：

```
通话录音转写
案号：（2026）云0381民初3259号    对方号码：138****0000
通话开始：2026-09-21 08:29:10（墙钟，时长 4分30秒）
录音文件：2026-09-21_082910_13800000000.wav（文件时长 3:58）
说明：下列时间为「录音位置」（相对录音文件，静音期不产帧故与墙钟可能不一致）。
------------------------------------------------------------
0001 [00:00:00-00:00:03] 我方：喂你好。
0002 [00:00:03-00:00:09] 对方：请问是李律师吗？
...
```

排序前置：在 `dialogue.ts` 抽 `orderSegments()`（当前 parseDialogue 只过滤不排序），
`toBubbles`/导出/写库统一调用。

落盘：IPC `callAudio:saveTranscript(id)` 默认确定性路径
`<主档基名>.转写.txt`（命名走 sanitizePathSegment、重名 `_2`，沿用 pathUtil）；
渲染层另可 buildLinedTranscript → Blob 下载 / 复制全文。

---

## 6. 接线层与 UI

### 6.1 `src/callAudio/bootstrap.ts`

- buildAsrQueue：注入 `enqueueSummary: (id) => summaryQueue.enqueue(id)`；
  loadJob 增返 `asr_task_id`。
- 新建 `buildSummaryQueue()`（端口：loadVisionApiConfig 等价注入、updateSummary、
  pendingSummaryIds、requeueStaleSummary、setTimer unref），随 getCallAudio 单例化。
- boot：`asrQueue.start()` + `summaryQueue.start()`（崩溃恢复 + 历史补挂扫描）。

### 6.2 IPC（main.js，域 `callAudio:*`；preload.js；types.d.ts 三处同步）

| IPC | 作用 |
|---|---|
| `callAudio:saveTranscript(id)` | 生成并确定性落盘，返回 {ok,path} |
| `callAudio:buildTranscriptText(id)` | 返回行式文本（渲染层复制/另存） |
| `callAudio:retrySummary(id)` | 失败纪要手动重跑（enqueueNow） |
| `callAudio:bindSpeaker(id, rawSpeaker, ch)` | 聚类说话人人工绑定我方/对方（增强） |

行返回：callAudio:get/list 已返回整行，自然带 summary_*，无需额外接口。

### 6.3 组件

- **CallRecordingSettings.vue**：
  - 新增「ASR 服务商」单选（豆包标准版 / MiMo）；选 mimo 才显示 RPM/TPM/dialogue；
  - 豆包参数：说话人分离、标点、ITN、顺滑开关；「通话纪要」开关 + 文案
    （调用火山方舟、≤200 字、复用已配置 AI Key）；
  - ASR Key 输入框旁注明「留空则复用 AI(火山) Key」。
- **CallRecordingReviewDialog.vue**：
  - 新增「通话纪要」区块：done→正文；running→骨架；failed→原因 + 「重试」；
  - 工具栏加「导出转写 .txt」「复制全文」。
- **CallTranscriptDialogue.vue**：头部加「导出 / 复制」；
  cluster 模式气泡显示「说话人1/2」，支持人工对调（增强）。
- **CallRecordingsPage.vue**：列表行可加「纪要」缩略 tooltip；批量导出（增强）。
- **stores/callRecordings.ts**：summary 状态字段透传 + retrySummary/exportTranscript 动作
  （只转发，不写逻辑）。

---

## 7. 退路与异常分支

| 触发 | 处理 |
|---|---|
| 冒烟发现 submit 不接受 audio.data | 立即转 TOS 方案：新增 TOS AK/SK/bucket/region 设置 → putObject → 预签名 URL submit → 完成后 deleteObject（SDK 纯 JS） |
| base64 >18MB | §3.4 多任务分片（一期内置）/ TOS（二期） |
| query 总时长超 30min | 保留 task_id，asr_status 回 queued 延迟再查；不重提 |
| 豆包 20000003 静音 | asr skipped + 可呈现原因；不触发纪要 |
| 纪要模型超时/5xx | SummaryQueue 重试 2 次；failed 可手动 |
| 纪要超长 | 截断 200 字 + integrity 标记 trimmed |
| MiMo 存量用户 | asrProvider='mimo' 全旧路径可用；历史录音的纪要仍可单独生成 |

---

## 8. 测试计划（全部零网络：纯函数表驱动 + 临时库）

**新增测试文件**

1. `test/doubaoAsr.test.ts`
   - buildDoubaoSubmit：data/url 互斥、header 三件套、channel 参数、缺 key 抛错；
   - parseDoubaoSubmit：各状态头；
   - parseDoubaoQuery：done/pending/silent/failed/body.header 优先、脏 JSON；
   - utterancesToSegments：channel 映射（1→0/2→1）、cluster 首次出现序、
     ms→sec、words 转换、乱序输入排序；
   - utterancesToText 两种模式。
2. `test/summaryService.test.ts`
   - prompt 含 200 字约束；buildSummaryRequest 结构/温度/max_tokens；
   - parseSummaryResponse：正常、超 200 截断+trimmed、空内容、结构错误、5xx retryable。
3. `test/callAudioTranscriptExport.test.ts`
   - 行号位宽、区间格式（跨小时 HH:MM:SS）、表头渲染、排序、空段、SRT 序号/时间格式。
4. `test/callAudioDb.test.ts`（扩展）
   - 新列幂等、updateSummary、pendingSummaryIds（asr 未 done 不取/失败可取/历史补挂）、
   - requeueStaleSummary；asr_task_id 持久化后重启只 query 不重提。
5. `test/asrQueue.test.ts`（扩展）
   - 供应商分发、key 回退链、豆包 submit→pending×N→done 全状态机、
   - silent 分支、submit 失败重试、超大走分片、done 后 enqueueSummary 被调用一次。

**手工验收**：真机一通（单声道/立体声各一）→ 记事本打开 txt（无乱码行号对齐）→
VLC 对照区间 → 纪要 ≤200 字且含关键信息 → 杀进程重启后任务续查。
`npm run lint` / `npx tsc --noEmit` / `npx vitest run` 全绿。

---

## 9. 任务拆分与排期

### 阶段 1｜豆包 ASR 最小闭环（≈ 1–1.5 人日）

- [ ] 真机冒烟：audio.data submit + query 打通（失败即转 §7 TOS 评估）
- [ ] schema 补列（asr_task_id 等 6 列）+ 行类型
- [ ] doubaoAsr.ts 纯函数 + 测试
- [ ] asrQueue 供应商分发 + transcribeDoubao（含重启续查）+ key 回退
- [ ] §3.5 任务注册表 + 全局 poller（自适应间隔、提交/等待解耦、并发 2/4、在途 ≤8）
- [ ] settings 类型/默认/KV + 设置页 provider 与豆包参数
- [ ] bootstrap 接线 + IPC/preload/types

### 阶段 2｜纪要（≈ 0.5–1 人日）

- [ ] summaryService 纯函数 + 测试
- [ ] SummaryQueue + DB 查询/更新 + boot 恢复/历史补挂
- [ ] ASR done 触发；复核弹窗纪要区块 + 手动重试

### 阶段 3｜导出与增强（≈ 1 人日）

- [ ] orderSegments 抽取；transcriptExport.ts + 测试
- [ ] saveTranscript IPC + 确定性落盘；UI 导出/复制
- [ ] SRT；cluster 说话人人工绑定；批量导出；热词；TOS（仅在冒烟失败/需要时）

交付物：以上代码 + 本文件回写实际情况 + `CLAUDE.md` 模块地图（doubaoAsr/summaryService/
transcriptExport、新列、新设置项）更新。

---

## 10. 受影响文件总清单

| 文件 | 改动 |
|---|---|
| `src/db/schema.ts` | ADD_COLUMNS +6 列 |
| `src/db/types.ts` | CallAudioSettings +6 字段；CallRecording 行 +6 字段 |
| `src/db/callRecordingService.ts` | 默认值/KV 键登记/视图；updateSummary、pendingSummaryIds、requeueStaleSummary；loadJob 返 task_id |
| `src/callAudio/doubaoAsr.ts` | **新增** |
| `src/callAudio/summaryService.ts` | **新增** |
| `src/callAudio/transcriptExport.ts` | **新增** |
| `src/callAudio/asrQueue.ts` | 供应商分发、transcribeDoubao、key 回退、纪要触发、分片兜底 |
| `src/callAudio/dialogue.ts` | transcript 结构扩展、orderSegments 抽取 |
| `src/callAudio/bootstrap.ts` | SummaryQueue 装配、端口注入、boot |
| `src/main.js` | +4 IPC（改完必须 `npm run lint`：.js 未定义引用只靠 no-undef） |
| `src/preload.js` / `src/types.d.ts` | API 暴露与类型同步 |
| `src/components/CallRecordingSettings.vue` | provider/豆包参数/纪要开关 |
| `src/components/CallRecordingReviewDialog.vue` | 纪要区块、导出按钮 |
| `src/components/CallTranscriptDialogue.vue` | 导出/复制、说话人绑定 |
| `src/components/CallRecordingsPage.vue` | 纪要缩略、批量（增强） |
| `src/stores/callRecordings.ts` | 字段透传与动作 |
| `test/doubaoAsr.test.ts`、`test/summaryService.test.ts`、`test/callAudioTranscriptExport.test.ts` | **新增** |
| `test/asrQueue.test.ts`、`test/callAudioDb.test.ts` | 扩展 |
