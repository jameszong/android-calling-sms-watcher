/**
 * 「这条录音到底录到了谁」的**唯一文案口径**（纯函数，可单测）。
 *
 * 为什么要单独成模块：这段判定原来长在 Pinia store 里（`coverageLabel` / `coverageNote`），
 * 而 store 需要 electronAPI 假桩才能测 ⇒ 规则本身永远没测试。决策 C 要求
 * 「coverage + selfBleedSuspected 双字段同时如实呈现」，这是**面向律师的证据标注**，
 * 写错一个字都比不写更坏，所以把规则抽到零依赖模块，store 与单测共用同一份。
 *
 * 决策 C（用户 2026-09-12 拍板）：
 *  - `coverage` 只说**管线口径**（从哪条通路、什么声道形态产出）；
 *  - `selfBleedSuspected` 只说**串音实测**（那条轨里是不是还有第二人）；
 *  - 界面必须两个都说：既不得只写「仅对端」（藏起实测到的串音），
 *    也不得只写 `duplicated-mono`/`both-mixed`（拿测量结果冒充分支口径）。
 *
 * 本文件刻意零依赖（连 wavUtil 都不 import）：它会被渲染层打包进去，
 * 而阈值这类数字在这里只用来"分开说三种状态"，不参与测量。
 */

export type CoverageTone = 'info' | 'warning' | 'success';

/** 与 wavUtil.SPEAKER_MIN_TOTAL 同值：少于这么多浊音帧就没有结论（≈2.4 秒人声） */
export const SPEAKER_MIN_TOTAL = 24;

/** 参与判定的最小行形状（integrity_json 解出来的字段 + channels） */
export interface CoverageInput {
  /** 管线口径；缺失 = 该行进 DB 时还没有这个字段（历史数据） */
  coverage?: string | null;
  /** 串音实测旗标；缺失 = 没测过或**样本不够没有结论**，不得当成 false 报“确认无串音” */
  selfBleedSuspected?: boolean | null;
  /** 串音实测证据（framesSampled < SPEAKER_MIN_TOTAL 或只分出一簇 ⇒ 无结论） */
  selfBleedEvidence?: { separation?: number; clustersHz?: number[]; framesSampled?: number } | null;
  channels?: number | string | null;
  micFilePath?: string | null;
  /**
   * 声道形态实测判定。只用于 note 末尾给排障线索：同样标「仅对端通道」的两条，
   * 后面是 `duplicated`（两声道同源）还是 `mixed-in-both`（部分相关）差得很远。
   */
  verdict?: string | null;
}

export interface CoverageDisplay {
  /** 徽标文案（列表「对方」列下方、复核工作区「录到了谁」） */
  text: string;
  type: CoverageTone;
  /** tooltip / 详情说明：把口径与实测各自说清 */
  note: string;
}

/** 已知口径（含历史值）——新数据只可能产前面这几个 */
const CALIBERS = new Set([
  'peer-only',
  'self-only',
  'stereo-self-peer',
  'both-mixed',
  'silent',
  // 历史值：smart-mix（dc1e815）与 R2（445a2db）写过，存量行必须仍可如实呈现
  'duplicated-mono',
  'mixed-self-peer',
  'peer + mic-file',
]);

function clustersText(hz: Array<number | null | undefined> | undefined): string {
  const list = (hz ?? []).filter((n): n is number => typeof n === 'number' && n > 0);
  if (list.length < 2) return '';
  return `实测基频簇约 ${list.map((n) => `${Math.round(n)}Hz`).join(' / ')}`;
}

/**
 * 串音实测到底算不算"有结论"。**没结论的情况必须与“测过且未检出”分开说**：
 *  1. 历史行/失败行根本没跑过这个检测（无证据）；
 *  2. 浊音帧不足 SPEAKER_MIN_TOTAL（短通话、安静下行、被噪声地板压住的件）。
 * 注意：分得出浊音帧但只分出一个簇 = “单一说话人”，那是**结论**而不是“无结论”。
 */
export type BleedVerdict = 'suspected' | 'clear' | 'inconclusive';

export function bleedVerdict(input: Pick<CoverageInput, 'selfBleedSuspected' | 'selfBleedEvidence'>): BleedVerdict {
  if (input.selfBleedSuspected === true) return 'suspected';
  const ev = input.selfBleedEvidence;
  if (input.selfBleedSuspected === false) {
    if (!ev) return 'inconclusive';
    if (ev.framesSampled == null || ev.framesSampled < SPEAKER_MIN_TOTAL) return 'inconclusive';
    return 'clear';
  }
  return 'inconclusive';
}

/** 排障线索后缀（有 verdict 才加；不写“大概是”这种猜话） */
function verdictHint(verdict?: string | null): string {
  return verdict ? `（声道形态实测：${verdict}）` : '';
}

/**
 * 双字段 → 用户可见文案。
 * 输入是 `integrity_json` 解析结果 + `channels`；任何字段缺失都按“未知”处理，
 * 未知就宁可少说，绝不能把未知渲染成承诺。
 */
export function coverageDisplay(input: CoverageInput): CoverageDisplay {
  const cov = input.coverage && CALIBERS.has(input.coverage) ? input.coverage : null;
  const ch2 = Number(input.channels) === 2;
  const bleed = bleedVerdict(input);
  const ev = input.selfBleedEvidence;
  const evText = ev ? clustersText(ev.clustersHz) : '';
  const sepText = ev?.separation ? `，分离度 ${ev.separation.toFixed(2)}` : '';
  const hint = verdictHint(input.verdict);

  switch (cov) {
    case 'stereo-self-peer':
      return {
        text: '双声道：L=我方 / R=对方',
        type: 'success',
        note:
          '实测两声道分属两个不同说话人，主档保留了双声道（同一时间基准，可直接分轨试听）。'
          + '左=我方、右=对方是本机 HAL 的声道约定；戴上耳机各听一侧即可复核。',
      };
    case 'self-only':
      return {
        text: '仅我方通道',
        type: 'info',
        note:
          '管线口径：本条只取到我方这一路（采集源是我方侧，或实测只有上行那一路有声）。'
          + '对方声音不在主档里。' + hint,
      };
    case 'both-mixed':
      return {
        text: '双方混在一条轨',
        type: 'warning',
        note:
          '实测两声道本可分离，但主档被降成了单声道 ⇒ 双方在**同一条轨**里、无分轨。'
          + '默认设置不会产生这种形态（只有显式强制单声道才会）。',
      };
    case 'silent':
      return {
        text: '未采到声音',
        type: 'warning',
        note:
          '文件有字节但全段在噪声地板以下（peak/有声时长≈0）。'
          + '这通常意味着通路被并发占用或被系统策略静音，请做「立即自检」再打一通验证。',
      };
    case 'peer-only':
      if (bleed === 'suspected') {
        return {
          text: '仅对端通道，检测到疑似我方串音',
          type: 'warning',
          note:
            '管线口径仍是**仅对端通道**（单条通路降成的单声道主档）；'
            + `但实测该单声道里存在两个基频可分开的说话人${evText ? `（${evText}${sepText}）` : ''}，`
            + '最常见成因是听筒/外放声被回采进对端通路。'
            + '因此本条既不能当“完整双向录音”（两方不同轨、未对齐），也不能当“只有对方”。'
            + '引用前请先试听确认。',
        };
      }
      if (bleed === 'clear') {
        return {
          text: '仅对端通道',
          type: 'info',
          note:
            '管线口径：主档只有一条通路（对端侧）降成的单声道。'
            + '串音实测已跑且只测出单一说话人的音高特征。'
            + ' 边界：同性别两人（基频差小于约 8 半音）本方法分不出来；'
            + '音高估计抖动（同一个人的倍频跳变）也可能造成误报，所以这条只写“疑似”。' + hint,
        };
      }
      // 没结论就说没结论——把“没测出来”写成“实测未见”是决策 C 要消灭的那类错话的反向版本
      return {
        text: '仅对端通道（未做串音判定）',
        type: 'info',
        note:
          '管线口径：主档只有一条通路（对端侧）降成的单声道。'
          + (ev?.framesSampled != null
            ? `但浊音帧只有 ${ev.framesSampled} 帧（不足 ${SPEAKER_MIN_TOTAL} 帧），样本不足以判定有没有第二个人。`
            : '本条没有可用的串音实测结果（早于该检测上线，或封存时未测）。')
          + ' 因此既不说“只有对方”，也不说“检出串音”。' + hint,
      };
    case 'duplicated-mono':
      return {
        text: '单声道（两声道同源·旧口径）',
        type: 'info',
        note:
          '历史口径：本行将“实测两声道内容相同、降成单声道”写进了 coverage。'
          + '该写法把**测量结果**当成了**管线口径**，决策 C 起已拆成 coverage + 串音检测双字段；'
          + '本条按存量数据如实呈现，不回填推定。',
      };
    case 'mixed-self-peer':
      return {
        text: '双方混音（未验证）',
        type: 'warning',
        note:
          '历史口径：本行把 MIC 路混进了左声道。两路时间基准不同（MIC 连续产包、下行静音期不产包），'
          + '左右声道会时间错位且两路都可能削顶，仅供本机试验，勿当同轴双轨使用。混音路径已删除。',
      };
    case 'peer + mic-file':
      return {
        text: '主档仅对端 + 我方另存',
        type: 'warning',
        note:
          `主档只有对端。我方声音在独立文件（不同时间基准，不可当成同轴双轨）：${input.micFilePath ?? '未生成'}。`
          + '该口径已由决策 C 取代（新数据看 coverage + 串音检测两个字段）。',
      };
    default:
      // 没有 coverage：本行进 DB 时这个字段还不存在。只能按声道数给最保守的说法。
      if (ch2) {
        return {
          text: '旧双路（时间轴未对齐）',
          type: 'warning',
          note:
            '本行是“仅对端”默认之前的旧双路件：左右声道分属两路采集，两路时间基准不同，'
            + '可能存在时间错位。新录音不再产出该形态。',
        };
      }
      return {
        text: '仅对端通道（未实测标注）',
        type: 'info',
        note:
          '本行封存时还没有声道实测，无法从数据里断定主档内容归属；'
          + '按当时的通路默认它是“只有对方”。请试听确认，勿直接当完整双向通话录音引用。',
      };
  }
}
