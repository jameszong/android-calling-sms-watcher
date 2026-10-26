/**
 * 采集分段（D7-6 USB 断连自动重启续录）的**呈现唯一出口**。
 *
 * 为什么单独成模块：D7-6A 后端把断连续录的账目写进 `integrity_json` 三键
 * （`segments[]` / `splice` / `gapSec`），而「已拼接徽标 / 缺口标记 / 诊断区 / 在采侧实时态」
 * 四处界面都要说同一件事。规则写进组件就四份口径各说一套（本仓两次靠评审才抟回来），
 * 所以判定与文案全部收在这一层：零依赖纯函数、表驱动单测钉死，组件与 store 只转发。
 *
 * 三条不可让渡的口径纪律：
 *  1. **判据只能是 `splice === true`，不得用「有 segments」当拼接判据**。后端在**全空 failed
 *     行**（每一路都没产字节）里同样写 `segments`（那是「确实断过」的盲区账）、且
 *     `splice` 在 ≥2 段时也为 true——但那种行没有主档、没有音频，标「已拼接」就是在宣称
 *     一个不存在的拼接件（`callAudioService.finalize` 两处 exists 分支可核）。因此本模块的
 *     判据是 **`splice === true` ∧ 账目里确有音频**（`rawPath` 已记账或 `packetSec > 0`）；
 *     全空行一律不出徽标也不出诊断区（截断/failed 的事实面由 status 与 integrityHints 承担）。
 *  2. **不猜**：boot 恢复行的段可能缺 `legStartMs`/`endWallMs`（在途件并入账尾时本就没有），
 *     该相邻对的缺口记 null，文案说「未记录」，**不写 0 也不写"无缺口"**；`offsetSec` 缺失
 *     （全空行/半截账）则那处缺口**不落标记**（位置未知就不画）。
 *  3. **缺口秒数=墙钟缺失，不是音频时长**：拼接件时基是音频位置，gap 不进入音频（基线 1
 *     禁伪造静音），所以缺口标记是**呈现层的时间跳变**（播放头到边界处跨过一段无音频区间）。
 *
 * 本文件不做的事：不读文件、不读库、不算偏移（偏移=后端 `computeSpliceLedger` 单点算好写库，
 * 渲染层只消费 `offsetSec`，见 db/types.ts CallRecordingSegment 列注）。
 */
import type { CallRecordingSegmentEndReason } from '../db/types';

/* ============================ ① 段结束原因（七值中文单源） ============================ */

/**
 * 段结束原因的**值集单一出处＝后端**（F-6 收编）：本模块不再就地声明第二份联合类型，
 * 直接把 `db/types.CallRecordingSegmentEndReason` type-only 引进来。
 * type-only import 不进包（`db/types` 只出类型，与 CallRecordingsPage 的
 * `import type { CallRecordingRow }` 同族）；`callAudioService` 是主进程模块，渲染层不得引。
 */
export type { CallRecordingSegmentEndReason };

/**
 * 重启上限（D7-6 / D13-6）：采集自动重启次数上限。
 * 放在本模块（纯函数、零 Node 依赖），渲染层 store 和主进程 service 均从此处取——
 * 避免渲染层 import callAudioService（含 node:path 等，vite 外部化后白屏）。
 *
 * 本常量对渲染层 store 可见是 a56ee05 的刻意决定（白屏修复），F-5 守卫已随之改对象
 * （定义唯一＋组件面禁名＋全渲染层禁数字就地推导），勿按旧字面改回「渲染层不得出现此名」。
 */
export const RESTART_MAX_ATTEMPTS = 3;

/**
 * 七值枚举 → 中文文案（诊断区与缺口标记共用）。
 * 表用 `Record<CallRecordingSegmentEndReason, string>` 标注 ⇒ 后端**加第 8 个值时编译期即红**
 * （旧「恰好 7 键」运行时钉只能拦误删/误加，拦不住值集漂移）；键集与后端类型的交叉钉见单测。
 */
export const SEGMENT_END_REASON_TEXT: Record<CallRecordingSegmentEndReason, string> = {
  'device-lost': '设备失联（USB 断连）',
  'collector-dead': '采集进程自行退出',
  'call-end': '通话正常挂断',
  'disabled': '用户关闭录音',
  'device-gone': '设备被取消监控',
  'shutdown': '应用退出前封存',
  'boot-repair': '启动时按已落盘分段恢复',
};

/**
 * 结束原因 → 中文。**未知值不得猜**：库里的字串没见过（未来版本/脏数据）时如实报「未定义」，
 * 空/缺失时如实报「未记录」——把未知渲染成已知的结束原因是伪证。
 */
export function endReasonText(reason: unknown): string {
  const k = typeof reason === 'string' ? reason : '';
  if (k && Object.prototype.hasOwnProperty.call(SEGMENT_END_REASON_TEXT, k)) {
    return SEGMENT_END_REASON_TEXT[k as CallRecordingSegmentEndReason];
  }
  return k ? `未定义的结束原因（${k}）` : '结束原因未记录';
}

/**
 * 全模块共用的一句事实声明（**同一句话只准有一个出处**）：拼接件的中断区间**没有音频**，
 * 主进程也不会补一段静音进去。徽标 tooltip、缺口标记说明、在采盲区说明、出件打印头都引它，
 * 免得同一件事在四个面上各写一遍（本仓「一个出处」硬要求）。
 */
export const SPLICE_NO_SILENCE_NOTE = '中断期间没有音频、不补静音';

/**
 * 缺口在**播放/出件语境**下的同一句事实（**同一句话只准有一个出处**）。
 * 拼接件的时基是音频位置、缺口不进入音频，所以到边界处是时间跳变而不是静音段——
 * 徽标 tooltip、缺口标记说明、出件打印头都引这一句（F-1 收编：此前打印头是一份手写措辞）。
 */
export const SPLICE_TIME_JUMP_NOTE = '播放到此处是时间跳变，不是静音段';

/**
 * 段账不可核验时的同一句说明（**同一句话只准有一个出处**）。
 * `splice=true` 而 `integrity.segments` 缺失/损坏 ⇒ 徽标 note 与复核工作区诊断区的空态
 * 必须逐字同串：此前弹窗空态是手写第二份，首句抄自本模块、后半句已各自漂移
 * （采集日志文件名只在模块侧）。指路三条＝段数/缺口/结束原因不可核验、取证改走主档
 * SHA-256、分段细节查该行采集日志。
 */
export const SPLICE_LEDGER_UNREADABLE_NOTE =
  '本条被标记为多段拼接件（integrity.splice=true），但段账（integrity.segments）缺失或损坏：'
  + '无法列出逐段明细，段数、缺口秒数与各段结束原因都不可核验。取证改以主档 SHA-256 为准'
  + '（复核工作区「完整性与证据固定」块，主档是单文件、对该列逐字节成立）；需要分段细节请查该行的采集日志'
  + '（采集日志-<行 id>.jsonl）。';

/* ============================ ② parseSpliceLedger（integrity_json 抠取唯一出处） ============================ */

/** 一个采集段的诊断视图（诊断区一行）；字段缺失一律显式 null，不拿 0 冒充已知 */
export interface SpliceSegmentView {
  /** 1-based 段序（=拼接顺序） */
  index: number;
  /** 段件路径（原样；rawPath 未记账 = null） */
  rawPath: string | null;
  /** 段件文件名（诊断区显示用；路径本体进 title） */
  rawName: string | null;
  /** 该段音频秒（packetSec） */
  audioSec: number;
  /** 该段墙钟秒（采集器在位时长） */
  wallSec: number;
  /** 该段有声秒（未测/未记账 = null，不写 0） */
  voicedSec: number | null;
  /** 该段起点在主档音频轴的偏移秒（后端算好；未记账 = null ⇒ 该处缺口不落标记） */
  offsetSec: number | null;
  /** 该段之后到下一段之间的墙钟缺口秒；null＝两端时间戳不全，**不猜**（末段恒 null） */
  gapAfterSec: number | null;
  /** 结束原因中文（七值单源；未知值如实报未定义） */
  endReason: string;
  /** 段件字节数（未记账 = null） */
  bytes: number | null;
}

/** 拼接账（只对「拼接件且确有音频」的行成立；否则 parseSpliceLedger 返回 null） */
export interface SpliceLedger {
  /** 段视图，升序=拼接顺序；账目不可读时为空数组 */
  segments: SpliceSegmentView[];
  /**
   * `integrity.segments` 可读（是长度 ≥1 的数组）。
   * false ⇒ splice 旗标说这是拼接件、但段账缺失/损坏：段数、缺口与分段详情都不可核验
   * （徽标改说「段数未记录」，诊断区给诚实空态）。
   */
  ledgerReadable: boolean;
  /** 段数（账目不可读 = null） */
  segmentCount: number | null;
  /** 其中有音频的段数（rawPath 已记账 或 audioSec>0；账目不可读 = null） */
  withAudioCount: number | null;
  /** 缺口总秒（integrity.gapSec 的有限非负值；其余 = null）。0 合法且**有歧义**，见 spliceDisplay.note */
  gapSec: number | null;
  /**
   * 缺口总秒**只是下界**：账里存在时间戳不全的相邻段对（该对 `gapAfterSec` 为 null）。
   * 后端 `computeSpliceLedger` 把这类对按 0 计入总秒数（未知不等于零），所以真缺口只会更多。
   * 判据＝存在至少一对相邻段时间戳不全（**末段之后不算相邻对**）；账目不可读时为 false
   * （那时连段都没有，整条说明走「段账不可核验」面）。
   * F-3：徽标 text 不带下界限定，下界语由 note 承载（标记/证据格那边已有「至少」）。
   */
  gapLowerBound: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 有限数才认（脏串/NaN/Infinity 一律 null）；不 round 到 0 以保留 0/负的判断 */
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

const round1 = (x: number): number => Math.round(x * 10) / 10;

/** 路径末段（Win/POSIX 分隔符都切）；无路径 → null */
function baseName(p: string): string | null {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

/** 相邻段缺口（后段起点墙钟 − 前段终点墙钟）；**两端时间戳缺一即 null（不猜）** */
function gapBetween(prevEndWallMs: number | null, nextLegStartMs: number | null): number | null {
  if (prevEndWallMs == null || nextLegStartMs == null) return null;
  return round1(Math.max(0, nextLegStartMs - prevEndWallMs) / 1000);
}

/**
 * integrity_json → 顶层对象（脏值/半截 JSON 一律 null，与 dialogue.parseDialogue 同族永不抛）。
 *
 * 导出供 store 复用（D13-6：与 store 的 parseIntegrity 统一，消除双实现）。
 * 带 Map 缓存：同一 JSON 串在热路径（coverageDisplayOf / integrityHints / spliceDisplayOf）
 * 中被反复解析，缓存避免重复 JSON.parse。缓存上限 256 条（LRU 近似，超出清空重建）。
 */
const _integrityCache = new Map<string, Record<string, unknown> | null>();
const INTEGRITY_CACHE_CAP = 256;

export function parseIntegrity(json: string | null | undefined): Record<string, unknown> | null {
  if (!json) return null;
  const cached = _integrityCache.get(json);
  if (cached !== undefined) return cached;
  let result: Record<string, unknown> | null;
  try {
    const v: unknown = JSON.parse(json);
    result = isObj(v) ? v : null;
  } catch {
    result = null;
  }
  if (_integrityCache.size >= INTEGRITY_CACHE_CAP) _integrityCache.clear();
  _integrityCache.set(json, result);
  return result;
}

/**
 * `integrity_json` → 拼接账（拼接徽标/缺口标记/诊断区**唯一数据源**）。
 * 返回 null 的三种情形（渲染侧据此不出任何拼接面）：
 *  1. 无/坏 JSON，或不是对象；
 *  2. `splice !== true`（单段录音、在途半成品账都属此类——只有 ≥2 段终封时才写 splice）；
 *  3. **账目可读但没有任何一段有音频**＝全空 failed 行（每路都没产字节）：那行没有拼接件，
 *     标「已拼接」就是假元件（见文件头纪律 1）。
 * 账目**不可读**（segments 非数组/空数组）但 splice===true 时**不返回 null**：宁少说不少报，
 * 徽标带「段数未记录」，由 note 说明不可核验。
 */
export function parseSpliceLedger(json: string | null | undefined): SpliceLedger | null {
  const it = parseIntegrity(json);
  if (!it || it.splice !== true) return null;
  const rawSegs = it.segments;
  const arr = Array.isArray(rawSegs) ? rawSegs.filter(isObj) : [];
  if (!arr.length) {
    return {
      segments: [],
      ledgerReadable: false,
      segmentCount: null,
      withAudioCount: null,
      gapSec: num(it.gapSec),
      gapLowerBound: false, // 连段都没有：整条说明走「段账不可核验」面，不在这里谈下界
    };
  }
  // 先取几何（legStartMs/endWallMs 只用于算相邻缺口，不进视图）
  const geo = arr.map((s, i) => ({
    rawPath: typeof s.rawPath === 'string' && s.rawPath ? s.rawPath : null,
    audioSec: num(s.packetSec) ?? 0,
    legStartMs: num(s.legStartMs),
    endWallMs: num(s.endWallMs),
    idx: num(s.index),
    i,
  }));
  const withAudioCount = geo.filter((g) => g.rawPath != null || g.audioSec > 0).length;
  if (!withAudioCount) return null; // 全空 failed 行（纪律 1）
  const segments: SpliceSegmentView[] = arr.map((s, i) => {
    const path = geo[i].rawPath;
    return {
      index: geo[i].idx != null ? Math.max(1, Math.round(geo[i].idx as number)) : i + 1,
      rawPath: path,
      rawName: path ? baseName(path) : null,
      audioSec: round1(geo[i].audioSec),
      wallSec: round1(num(s.wallSec) ?? 0),
      voicedSec: num(s.voicedSec) == null ? null : round1(num(s.voicedSec) as number),
      offsetSec: num(s.offsetSec) == null ? null : round1(num(s.offsetSec) as number),
      gapAfterSec: i + 1 < geo.length ? gapBetween(geo[i].endWallMs, geo[i + 1].legStartMs) : null,
      endReason: endReasonText(s.endReason),
      bytes: num(s.bytes),
    };
  });
  return {
    segments,
    ledgerReadable: true,
    segmentCount: segments.length,
    withAudioCount,
    gapSec: num(it.gapSec),
    // 相邻对＝每段到下一段（末段之后没有对）：任一对缺口未知 ⇒ 报出的总秒数只是下界
    gapLowerBound: segments.slice(1).some((s, k) => segments[k].gapAfterSec == null),
  };
}

/* ============================ ③ 徽标文案（列表行 + 复核工作区头部共用） ============================ */

export interface SpliceDisplay {
  /** 徽标文本：`已拼接（N 段·缺 Xs）` / `已拼接（N 段）` / `已拼接（段数未记录）` */
  text: string;
  /** warning＝确知缺了音频或账目不可核验；info＝拼接但缺口未测到/未记（不得当"无缺口"读） */
  type: 'warning' | 'info';
  /** tooltip / 明细说明 */
  note: string;
}

/** 段数 → 中文（账目不可读时不写数——不编造 N） */
function segCountText(n: number | null): string {
  return n != null && n > 0 ? `${n} 段` : '段数未记录';
}

/** 缺口秒 → 文本片段（只有一个出处，别在组件里各 toFixed 一遍） */
function gapTextOf(gapSec: number | null): string {
  return gapSec != null && gapSec > 0 ? `·缺 ${gapSec.toFixed(1)}s` : '';
}

/**
 * 缺口总秒 → 说明句（**四态分写，不许合并**：确知缺口 / 记为 0 / 键缺失 / 无相邻对）。
 * F-2：`0` 与「键缺失」是两件事——键缺失不能说成「记为 0」（那是替库编一个它没写的值）。
 * F-3：账里有时间戳不全的对时，后端按 0 计入总秒数 ⇒ 明说报出的数只是下界（徽标 text 不加，
 * 下界语在这里承载）。
 */
function gapSecSentence(led: SpliceLedger): string {
  const g = led.gapSec;
  const pairCount = led.segmentCount != null && led.segmentCount > 1 ? led.segmentCount - 1 : 0;
  const lower = led.gapLowerBound ? '账里还有时间戳不全的相邻对按 0 计入，实际缺口只会更多。' : '';
  if (g != null && g > 0) {
    return `缺口共 ${g.toFixed(1)} 秒（墙钟缺失时长，不进入音频）：时间轴/迷你图上的缺口标记即此处，${SPLICE_TIME_JUMP_NOTE}。${lower}`;
  }
  if (!pairCount) {
    return '段账里只有一段、没有相邻段对，缺口总秒数不适用。';
  }
  if (g === 0) {
    return led.gapLowerBound
      ? '缺口总秒数记为 0：既可能是已记录到的不足 0.1 秒的极小中断，也可能是时间戳不全的相邻对'
        + '（如崩溃恢复行）被按 0 计入——本条不据此断言「无缺口」，实际缺口只会更多。'
      : '缺口总秒数记为 0：各相邻对时间戳齐全，即为不足 0.1 秒的极小中断（墙钟缺失之和，不进入音频）。';
  }
  return '缺口总秒数未记录（该行缺 integrity.gapSec 键，不等于缺口为 0）：这不等于没有缺口'
    + (led.gapLowerBound ? '，而且账里还有时间戳不全的相邻对' : '')
    + '，需要确证请看采集日志。';
}

/**
 * 拼接账 → 徽标。**与 truncated 正交**：截断＝尾部不完整、拼接＝中段缺口，两者可并存，
 * 所以本徽标自成一面（不并进 ⚠ 完整性提示串，避免语义被读混）。
 */
export function spliceDisplay(ledger: SpliceLedger): SpliceDisplay {
  const text = `已拼接（${segCountText(ledger.segmentCount)}${gapTextOf(ledger.gapSec)}）`;
  if (!ledger.ledgerReadable) {
    return { text, type: 'warning', note: SPLICE_LEDGER_UNREADABLE_NOTE };
  }
  const n = ledger.segmentCount as number;
  const m = ledger.withAudioCount as number;
  const head =
    `本条采集过程断成 ${n} 段（其中 ${m} 段有音频），已按音频顺序拼成单一主档：`
    + `${SPLICE_NO_SILENCE_NOTE}，所以主档时长＝各段音频之和。`;
  return {
    text,
    type: ledger.gapSec != null && ledger.gapSec > 0 ? 'warning' : 'info',
    note: `${head}${gapSecSentence(ledger)}截断（尾部不完整）与拼接（中段缺口）是两个独立事实，可并存。`,
  };
}

/** 一步到位：`integrity_json` → 徽标（null＝不出徽标，判据见 parseSpliceLedger） */
export function spliceDisplayOf(json: string | null | undefined): SpliceDisplay | null {
  const led = parseSpliceLedger(json);
  return led ? spliceDisplay(led) : null;
}

/**
 * 取证提示（**文案单源**，诊断区专用）。
 * D7-6A 偏离 B 的对外说明：拼接行的 raw_sha256 是「整组段件按顺序拼接后的规范件」的哈希，
 * 而 raw_path 列只指向第 1 段——按 raw_path 单文件重算必不匹配，那不是篡改。
 */
export const SPLICE_FORENSIC_NOTE =
  '取证重算须知：拼接行的「原始件 SHA-256」是整组段件按顺序拼接后的规范件的哈希，'
  + '而 raw_path 只指向第 1 段——拿 raw_path 那个文件重算比对必不匹配，这不代表被篡改。'
  + '按 integrity.segments 的段件整组重拼后再哈希，或直接以主档 SHA-256 为准（主档是单文件，对该列逐字节成立）。';

/* ============================ ④ 缺口标记（时间轴/迷你图呈现层） ============================ */

/**
 * 一处采集缺口。**位置＝主档音频轴上的边界秒**（= 后段 `offsetSec`，后端算好）；
 * 时基是音频位置（gap 不进音频），所以标记画在边界处、播放头到此即跨过缺口。
 */
export interface SpliceGapMarker {
  /** 缺口边界在音频轴的位置秒（= 后一段的 offsetSec；缺失 offsetSec 的边界不生成标记） */
  atSec: number;
  /** 缺口墙钟秒（同一位置的多个边界合并求和后）；null＝时间戳不全，不猜 */
  gapSec: number | null;
  /** 合并进去的每个相邻对都有两端时间戳（false ⇒ gapSec 若有也只是部分和下界） */
  gapComplete: boolean;
  /** 缺口**前**一段的结束原因文案 */
  beforeReason: string;
  /** 缺口**后**一段的结束原因文案 */
  afterReason: string;
  /** 缺口后那一段的段号（1-based） */
  nextIndex: number;
  /** 合并了几处相邻边界（>1＝中间夹着零音频段，同一音频位置连续断过多次） */
  boundaries: number;
}

/**
 * 段账 → 缺口标记（迷你图竖线 / 笔录面缺口分隔行共用）。
 *  - 只对**两句都有 offsetSec** 的相邻对生成标记（位置未知不画，纪律 2）；
 *  - 同一 `atSec` 的多个边界合并：gap 求和、`gapComplete` 取交集——中间夹零音频段时
 *    两处缺口落在同一个音频位置，求和才是该段音频前后的真实缺失（不合并会把 3s 说成两次 1.5s）；
 *  - 任一对时间戳不全 ⇒ gapSec 记 null（若另有已知对，则并列 gapComplete=false 明说只是下界）。
 */
export function spliceGapMarkers(ledger: SpliceLedger): SpliceGapMarker[] {
  const segs = ledger.segments;
  /** 内部累积态：knownSum＝已知缺口之和；complete＝并入的每一对时间戳都齐 */
  interface Acc extends SpliceGapMarker {
    knownSum: number;
    complete: boolean;
  }
  const out: Acc[] = [];
  const byAt = new Map<number, Acc>();
  for (let k = 1; k < segs.length; k++) {
    const prev = segs[k - 1];
    const cur = segs[k];
    if (cur.offsetSec == null) continue; // 位置未知（全空行/半截账）：不画
    const at = cur.offsetSec;
    const g = prev.gapAfterSec; // 已在 parse 里按「两端时间戳齐全」判过
    const hit = byAt.get(at);
    if (hit) {
      hit.boundaries += 1;
      hit.complete = hit.complete && g != null;
      hit.knownSum += g ?? 0;
      hit.afterReason = cur.endReason;
      continue;
    }
    const m: Acc = {
      atSec: at,
      gapSec: null,
      gapComplete: g != null,
      beforeReason: prev.endReason,
      afterReason: cur.endReason,
      nextIndex: cur.index,
      boundaries: 1,
      knownSum: g ?? 0,
      complete: g != null,
    };
    byAt.set(at, m);
    out.push(m);
  }
  return out.map((m) => ({
    atSec: m.atSec,
    // 已知对求和；一对都不知道 ⇒ null（"未记录"），部分知道 ⇒ 数值 + gapComplete=false
    gapSec: m.knownSum > 0 || m.complete ? round1(m.knownSum) : null,
    gapComplete: m.complete,
    beforeReason: m.beforeReason,
    afterReason: m.afterReason,
    nextIndex: m.nextIndex,
    boundaries: m.boundaries,
  }));
}

/** 缺口标记 → 一句话（分隔行/证据条/tooltip 同一出处；三种形态全在这里，别在组件里再分支一遍） */
export function gapMarkerText(m: SpliceGapMarker): string {
  if (m.gapSec == null) return '缺口时长未记录（该行缺少段墙钟时间戳）';
  const base = m.gapComplete ? `缺口 ${m.gapSec.toFixed(1)}s 无音频` : `缺口至少 ${m.gapSec.toFixed(1)}s（部分时段未记录）`;
  return base;
}

/** 缺口标记 → 明细说明（why 层面：前后段结束原因 + 不补静音/时间跳变两句同一出处） */
export function gapMarkerNote(m: SpliceGapMarker): string {
  return (
    `此处采集中断：缺口前一段结束原因＝${m.beforeReason}；后一段（第 ${m.nextIndex} 段）结束原因＝${m.afterReason}。`
    + `${gapMarkerText(m)}——${SPLICE_NO_SILENCE_NOTE}，${SPLICE_TIME_JUMP_NOTE}。`
    + (m.boundaries > 1 ? `（同一音频位置连续中断 ${m.boundaries} 次，缺口秒数为各次之和）` : '')
  );
}

/**
 * 缺口标记 → 行间插位（**排序规则单点**：组件只按结果插行，不自己判先后）。
 * 输入 `starts`＝已按音频位置升序的行起点秒（话轮/占位行都算；缺口不是话轮，由调用方决定是否插）。
 * 规则：`atSec ≤ 行起点` 的缺口插在**该行之前**（缺口位置=后段音频起点 ⇒ 该行正是缺口之后第一句）；
 * 落在所有行起点之后 ⇒ 进 `tail`（追加到正文末尾）。
 * `marks` 传入顺序不受约束（内部按 atSec 升序稳定处理）；同一位置只会有一个标记（已在
 * spliceGapMarkers 合并过）。
 */
export function gapInsertBefore(
  starts: number[],
  marks: SpliceGapMarker[],
): { before: SpliceGapMarker[][]; tail: SpliceGapMarker[] } {
  const ordered = [...marks].sort((a, b) => a.atSec - b.atSec);
  const before: SpliceGapMarker[][] = starts.map(() => []);
  const tail: SpliceGapMarker[] = [];
  let gi = 0;
  for (let i = 0; i < starts.length; i++) {
    while (gi < ordered.length && ordered[gi].atSec <= starts[i]) before[i].push(ordered[gi++]);
  }
  while (gi < ordered.length) tail.push(ordered[gi++]);
  return { before, tail };
}

/** 缺口标记集合 → 证据条单元格文案（null＝无缺口、不出该格）。**部分已记录时明说是下界** */
export function gapEvidenceText(marks: SpliceGapMarker[]): string | null {
  if (!marks.length) return null;
  const known = marks.filter((m) => m.gapSec != null);
  if (!known.length) return `${marks.length} 处 · 缺口时长未记录`;
  const sum = round1(known.reduce((a, m) => a + (m.gapSec as number), 0));
  const partial = known.length < marks.length ? '（部分时段未记录，实为下界）' : '';
  return `${marks.length} 处 · 共 ${sum.toFixed(1)}s${partial}`;
}

/* ---------- 诊断区单元格文案（同一份口径：缺失说「未记账/未测」，不拿 0 冒充已知） ---------- */

/** 该段音频秒 → 单元格（0＝这一路没产出任何音频，不是「0 秒的音频」） */
export function segmentAudioCellText(seg: SpliceSegmentView): string {
  return seg.audioSec > 0 ? `${seg.audioSec.toFixed(1)}s` : '无音频';
}

/** 该段墙钟秒 → 单元格（0 ＝ 后端未记账该段的墙钟时长，如崩溃恢复并入的在途件） */
export function segmentWallCellText(seg: SpliceSegmentView): string {
  return seg.wallSec > 0 ? `${seg.wallSec.toFixed(1)}s` : '未记账或不足 0.1s';
}

/** 该段有声秒 → 单元格（未测＝没跑过串音/发声检测，不等于「全程无声」） */
export function segmentVoicedCellText(seg: SpliceSegmentView): string {
  return seg.voicedSec == null ? '未测' : `${seg.voicedSec.toFixed(1)}s`;
}

/** 该段之后的缺口 → 单元格（末段无后段＝「—」；时间戳不全＝「未记录」，不写 0） */
export function segmentGapCellText(seg: SpliceSegmentView, isLast: boolean): string {
  if (isLast) return '—';
  return seg.gapAfterSec == null ? '未记录' : `缺 ${seg.gapAfterSec.toFixed(1)}s`;
}

/* ============================ ⑤ 在采侧实时态（ActiveInfo 四字段 + capture-blind/restart 事件） ============================ */

/** 在采一路的 D7-6 四字段（`getState().active[]`）+ 可选变盲成因（来自 capture-blind 事件） */
export interface CaptureLiveInput {
  /** 当前是否处于变盲区（设备不可达或采集器已死，等重连决定重启） */
  blind: boolean;
  /** 已定格的采集段数 */
  sealedSegments: number;
  /** 已发起的自动重启次数 */
  restartAttempts: number;
  /** 变盲成因（'device-lost'/'collector-dead'；来自事件，state 里不带此字段） */
  blindReason?: string | null;
  /**
   * F-5：本通重启额度已尽、不会再重试（后端 `getState().active[].giveUp` 原样透传）。
   * **只在盲区分支被消费**（非盲时额度用尽与否不影响「此刻是否在录」的呈现）；
   * 上限常量是后端 RESTART_MAX_ATTEMPTS，渲染层不得复制数字来自己推这一点。
   */
  giveUp?: boolean;
}

export interface CaptureLiveDisplay {
  text: string;
  type: 'warning' | 'info';
  note: string;
}

/**
 * 在采一路 → 徽标。**正常单路返回 null**（不产生任何"一切正常"的假徽标——正在录制本身
 * 已由横幅说清）。盲区优先于续录态：盲着的时候说「已续录」会让人以为此刻在录。
 * F-5：盲区内再按 `giveUp` 二分——额度已尽时文案不再承诺「等待设备重连」（三分支优先级：
 * 盲区+额度尽 > 盲区 > 续录态；`giveUp` 在非盲时不被消费，故不影响前两条既有断言）。
 */
export function captureLiveDisplay(input: CaptureLiveInput): CaptureLiveDisplay | null {
  if (input.blind) {
    const why = input.blindReason === 'device-lost'
      ? '设备失联'
      : input.blindReason === 'collector-dead'
        ? '采集进程已退出'
        : '';
    // F-5：额度用尽后若仍说「等待设备重连」，是在承诺一件不会发生的事（实已不再重启）。
    // 故 giveUp 真时收敛为诚实短文案；成因前缀仍按事件如实上屏。
    if (input.giveUp === true) {
      return {
        text: `采集盲区${why ? `（${why}）` : ''}：重启额度已用尽，不再重试`,
        type: 'warning',
        note:
          '这一段时间的音频没有被采集；本通的自动重启额度已用尽，不会再尝试续录，请检查设备连接。'
          + `随后挂断（或关闭录音/取消监控）时按已定格的段封存。${SPLICE_NO_SILENCE_NOTE}。`,
      };
    }
    return {
      text: `采集盲区${why ? `（${why}）` : ''}：等待设备重连`,
      type: 'warning',
      note:
        '这一段时间的音频没有被采集。本工具在监视设备与采集进程：回线且通话仍在 ⇒ 自动重启续录'
        + '（有限重试，额度用尽则不再重试，随后挂断按已有段封存）；通话已挂断 ⇒ 直接按已有段封存并记断连。'
        + `${SPLICE_NO_SILENCE_NOTE}。`,
    };
  }
  const sealed = Math.max(0, Math.floor(num(input.sealedSegments) ?? 0));
  const restarts = Math.max(0, Math.floor(num(input.restartAttempts) ?? 0));
  if (!sealed && !restarts) return null;
  return {
    text: `已续录（定格 ${sealed} 段${restarts ? `·重启 ${restarts} 次` : ''}）`,
    type: 'info',
    note:
      '本通采集过程中断过并已自动重启续录：每段音频各自独立落盘，封存时按音频顺序拼成单一主档'
      + `（${SPLICE_NO_SILENCE_NOTE}）。封存后可在复核工作区的「采集分段诊断」看逐段明细。`,
  };
}

/**
 * 一次自动重启的结局 → 一句话（**横幅活动区与页面告警共用同一串**，两处各写一遍必漂移）。
 * `attemptsLeft` 由后端事件给出（= 上限 − 已试次数），渲染层不复制上限常量。
 *
 * F-4：多设备可同时各启一路，不点名就不知道是哪一路重启了 ⇒ `serial` 给定时带设备前缀。
 * 前缀用**裸 serial**，不用设备显示名：告警条是全局面（设备可能未登记显示名），
 * 且同一事件在两个面必须逐字同串——前缀也走这一个出口，而不是各面各拼一种身份。
 */
export function captureRestartText(r: {
  segment: number;
  ok: boolean;
  attemptsLeft: number;
  serial?: string | null;
}): string {
  const left = Math.max(0, Math.floor(num(r.attemptsLeft) ?? 0));
  const seg = Math.max(1, Math.round(num(r.segment) ?? 1));
  const who = typeof r.serial === 'string' && r.serial.trim() ? `${r.serial.trim()}：` : '';
  if (r.ok) return `${who}已自动重启续录（第 ${seg} 段，剩余额度 ${left}）`;
  return `${who}自动重启失败（第 ${seg} 段，剩余额度 ${left}）`
    + (left > 0 ? '' : '：额度用尽，本通剩余部分不再重试，挂断按已封存的段封存');
}