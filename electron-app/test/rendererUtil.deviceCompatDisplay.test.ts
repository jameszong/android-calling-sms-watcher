/**
 * L-C 老机型兼容用户面 · rendererUtil/deviceCompatDisplay.ts 表驱动钉 + 跨模块字节等价钉
 * （D7-6B / coverageDisplay 先例：文案唯一出口由逐字钉看住；与后端同串的两处由
 *  readSrc 文面包含钉看住，改一处必红另一处。M2 起第三串 miuiTranscribeDisabledReason
 *  随「导入件不可转写」语义退役，本测试同步翻案）。
 *
 * 另钉三条红线（本卡验收判据）：
 *  ① 任何用户可见句不得承诺 pm grant / 「安全设置」可修（Android 9 实测被拒，工具侧无开通口）；
 *  ② unknown 一律中性（fail-open），不得渲染成「不可用」；
 *  ③ A13 supported 设备零新增告警噪音（能力全 supported ⇒ 无 danger/warning、alert 空行）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  capabilityLabel,
  capabilityTagType,
  capabilityGuidance,
  capabilityViewOf,
  callAudioCapabilityView,
  callAudioCapabilityViewOrUnknown,
  capabilityTags,
  unsupportedNoticeLines,
  unsupportedAlertText,
  unsupportedPagePointer,
  syncFailureSummary,
  syncAllFailedTitle,
  syncPartialFailedTitle,
  syncCompletedEventParts,
  MIUI_BUILTIN_AUDIO_SOURCE,
  isMiuiImportedRow,
  miuiRecordingSourceLabel,
  miuiRowSourceView,
  miuiRecordingSingleChannelNote,
  miuiTimelineEmptyText,
  miuiTimelineMonoText,
  failedEvidenceRowText,
  failedEvidenceRowLine,
  miuiWorkspaceNote,
  miuiFailedNoPlayText,
  miuiImportHowToNote,
  miuiEnabledDefaultNote,
  miuiScanSummaryText,
  HELPER_APP_NAME,
  HELPER_PACKAGE_NAME,
  helperGrantPath,
  helperChannelNote,
  helperInstallNote,
  helperPendingGrantNote,
  helperInstallConfirmMessage,
  helperInstallDoneText,
  helperOpenSettingsDoneText,
  helperOfflineDisabledHint,
  helperApkInfoText,
  miuiNoDualTrackNote,
  helperStatusView,
  helperStatusViewOrUnknown,
  helperCountsText,
  helperNoDeviceHint,
  helperProbeHint,
  helperRescueLine,
  helperAlertLine,
  syncSkippedCapabilityLine,
  syncSkippedCapabilityLines,
  syncSkippedCapabilitySet,
  syncSkippedPhaseTag,
  type CapabilityKind,
  type CapabilityView,
  type CapsLike,
  type HelperLike,
} from '../src/rendererUtil/deviceCompatDisplay';
import type { CapabilityItem } from '../src/deviceCompat';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const item = (state: CapabilityItem['state'], reason = 'r'): CapabilityItem => ({
  state,
  reason,
  checkedAt: 1700000000000,
});

/** 五项全 supported 的「健康 A13」快照（零噪音判据的基准夹具） */
const allSupported = (): CapsLike => ({
  smsHistory: item('supported'),
  callLogHistory: item('supported'),
  mmsHistory: item('supported'),
  callAudio: item('supported'),
  miuiRecordingImport: item('unsupported', '非 MIUI 机型'),
});

/* ==================== ① 三态 → 标签 / 颜色 / 指引 ==================== */

describe('deviceCompatDisplay · 能力三态表（逐字钉）', () => {
  const labelCases: Array<[CapabilityKind, CapabilityView['state'], string]> = [
    ['smsHistory', 'supported', '短信历史可读'],
    ['smsHistory', 'unsupported', '短信历史不可读'],
    ['smsHistory', 'unknown', '短信历史未检测'],
    ['callLogHistory', 'supported', '通话记录可读'],
    ['callLogHistory', 'unsupported', '通话记录不可读'],
    ['callLogHistory', 'unknown', '通话记录未检测'],
    ['mmsHistory', 'supported', '彩信可读'],
    ['mmsHistory', 'unsupported', '彩信不可读'],
    ['mmsHistory', 'unknown', '彩信未检测'],
    ['callAudio', 'supported', '录音直采可用'],
    ['callAudio', 'unsupported', '录音直采不可用'],
    ['callAudio', 'unknown', '录音直采未检测'],
    ['miuiRecordingImport', 'supported', 'MIUI 导入可用'],
    ['miuiRecordingImport', 'unsupported', 'MIUI 导入不可用'],
    ['miuiRecordingImport', 'unknown', 'MIUI 导入未检测'],
  ];
  for (const [kind, state, want] of labelCases) {
    it(`capabilityLabel(${kind}×${state}) === 「${want}」`, () => {
      expect(capabilityLabel({ kind, state })).toBe(want);
    });
  }

  const typeCases: Array<[CapabilityView['state'], 'success' | 'danger' | 'info']> = [
    ['supported', 'success'],
    ['unsupported', 'danger'],
    ['unknown', 'info'],
  ];
  for (const [state, want] of typeCases) {
    it(`capabilityTagType(${state}) → ${want}`, () => {
      expect(capabilityTagType({ kind: 'smsHistory', state })).toBe(want);
    });
  }

  it('unknown 指引中性：不宣判不可用、含「重新检测」出口（fail-open）', () => {
    const g = capabilityGuidance({ kind: 'callAudio', state: 'unknown' });
    expect(g).toContain('暂不下结论');
    expect(g).toContain('重新检测');
    expect(g).not.toContain('不可用');
  });

  it('红线①：全部用户可见句零「pm grant / 安全设置 / 开发者选项」承诺', () => {
    const kinds: CapabilityKind[] = ['smsHistory', 'callLogHistory', 'mmsHistory', 'callAudio', 'miuiRecordingImport'];
    const states: CapabilityView['state'][] = ['supported', 'unsupported', 'unknown'];
    const sentences: string[] = [
      unsupportedAlertText(),
      unsupportedPagePointer(),
      miuiImportHowToNote(),
      miuiEnabledDefaultNote(),
      miuiTimelineMonoText(),
    ];
    for (const kind of kinds) {
      for (const state of states) {
        const v: CapabilityView = { kind, state };
        sentences.push(capabilityLabel(v), capabilityGuidance(v));
      }
      sentences.push(callAudioCapabilityView({ [kind]: item('unsupported') } as unknown as CapsLike)?.guidance ?? '');
    }
    for (const s of sentences) {
      expect(s).not.toMatch(/pm\s+grant/i);
      expect(s).not.toContain('安全设置');
      expect(s).not.toContain('开发者选项');
    }
  });

  it('capabilityViewOf：caps 缺失/形状异常 ⇒ null（组件按未检测降级，不崩）', () => {
    expect(capabilityViewOf(null, 'smsHistory')).toBeNull();
    expect(capabilityViewOf({}, 'smsHistory')).toBeNull();
    expect(capabilityViewOf({ smsHistory: null }, 'smsHistory')).toBeNull();
    expect(capabilityViewOf({ smsHistory: { state: 42 } } as unknown as CapsLike, 'smsHistory')).toBeNull();
    expect(capabilityViewOf({ smsHistory: item('unknown', 'why') }, 'smsHistory')).toEqual({
      kind: 'smsHistory',
      state: 'unknown',
      reason: 'why',
    });
  });
});

/* ==================== ② 通话录音合并视图 ==================== */

describe('deviceCompatDisplay · callAudioCapabilityView 合并口径', () => {
  it('caps 缺失 ⇒ null；OrUnknown 变体 ⇒ 「录音直采未检测」中性态（设置页兜底零字面量）', () => {
    expect(callAudioCapabilityView(null)).toBeNull();
    expect(callAudioCapabilityView({})).toBeNull();
    const f = callAudioCapabilityViewOrUnknown(null);
    expect(f).toEqual({
      text: '录音直采未检测',
      type: 'info',
      guidance: capabilityGuidance({ kind: 'callAudio', state: 'unknown' }),
    });
  });

  it('直采 unsupported ∧ MIUI 导入 supported ⇒ 合并为「MIUI 系统录音导入」warning + 自动录音指引', () => {
    const v = callAudioCapabilityView({
      callAudio: item('unsupported'),
      miuiRecordingImport: item('supported'),
    })!;
    expect(v.text).toBe('MIUI 系统录音导入');
    expect(v.type).toBe('warning');
    expect(v.guidance).toContain('需在手机拨号器开启自动录音');
    expect(v.guidance).toContain('录音保留在手机，工具只复制导入');
  });

  it('直采 unsupported ∧ 无替代通路（miui unsupported/缺项）⇒ 维持 danger 原判', () => {
    for (const miui of [item('unsupported'), undefined]) {
      const v = callAudioCapabilityView({ callAudio: item('unsupported'), miuiRecordingImport: miui })!;
      expect(v.text).toBe('录音直采不可用');
      expect(v.type).toBe('danger');
    }
  });

  it('红线③：直采 supported 的设备（A13+）不受 miui 态影响，恒「录音直采可用/success」零噪音', () => {
    for (const miui of [item('supported'), item('unsupported'), undefined]) {
      const v = callAudioCapabilityView({ callAudio: item('supported'), miuiRecordingImport: miui })!;
      expect(v).toEqual({
        text: '录音直采可用',
        type: 'success',
        guidance: capabilityGuidance({ kind: 'callAudio', state: 'supported' }),
      });
    }
  });
});

describe('deviceCompatDisplay · capabilityTags / unsupportedNoticeLines', () => {
  it('caps 整体缺失 ⇒ tags null（列灰显「未检测」）；健康 A13 ⇒ 4 枚标签全 success、alert 零行', () => {
    expect(capabilityTags(null)).toBeNull();
    const tags = capabilityTags(allSupported())!;
    expect(tags.map((t) => t.key)).toEqual(['smsHistory', 'callLogHistory', 'mmsHistory', 'callAudio']);
    expect(tags.every((t) => t.type === 'success')).toBe(true);
    expect(unsupportedNoticeLines([{ label: 'Pixel 3', caps: allSupported() }])).toEqual([]);
  });

  it('unsupported 标签 tooltip 附后端检测记录原文；supported 不附', () => {
    const caps = allSupported();
    caps.smsHistory = item('unsupported', '系统拒绝了 ADB Shell 读取短信（content query 报权限错误）');
    const tags = capabilityTags(caps)!;
    const sms = tags.find((t) => t.key === 'smsHistory')!;
    expect(sms.type).toBe('danger');
    expect(sms.tooltip).toContain('（检测记录：系统拒绝了 ADB Shell 读取短信');
    const audio = tags.find((t) => t.key === 'callAudio')!;
    expect(audio.tooltip).not.toContain('检测记录');
  });

  it('alert 行：仅 unsupported 出行（unknown/supported 零行）；通话录音走合并口径——MIUI 可替代时不出「不可读」行', () => {
    const caps = {
      smsHistory: item('unsupported'),
      callLogHistory: item('unknown'),
      mmsHistory: item('supported'),
      callAudio: item('unsupported'),
      miuiRecordingImport: item('supported'),
    };
    expect(unsupportedNoticeLines([{ label: '小米 9', caps }])).toEqual([
      // 短信不可读出行；直采不可用被 MIUI 导入替代 ⇒ 不出行；unknown/彩信 ⇒ 零行
      '小米 9：短信历史不可读',
    ]);
    const capsNoMiui = { ...caps, miuiRecordingImport: item('unsupported') };
    expect(unsupportedNoticeLines([{ label: '小米 9', caps: capsNoMiui }])).toEqual([
      '小米 9：短信历史不可读',
      '小米 9：录音直采不可用',
    ]);
  });

  it('alert 总句含「工具侧无法开通」诚实断言与实时采集保留承诺，彩信不承诺实时', () => {
    const t = unsupportedAlertText();
    expect(t).toContain('工具侧无法开通');
    expect(t).toContain('新到达的短信/通话仍会实时采集');
    expect(unsupportedPagePointer()).toContain('MIUI 系统录音导入');
  });
});

/* ==================== ③ 同步失败汇总（用户报修主面） ==================== */

describe('deviceCompatDisplay · syncFailureSummary 三态', () => {
  it('completed 缺失 ⇒ 空汇总（不得凭空造失败）', () => {
    for (const c of [undefined, null]) {
      expect(syncFailureSummary(c)).toEqual({ failedKeys: [], lines: [], attemptedCount: 0, allFailed: false });
    }
  });

  it('全相位成功 ⇒ failedKeys 空（绿色「同步完成」原样保留的路径门）', () => {
    const s = syncFailureSummary({
      calls: { inserted: 5, skipped: 1 },
      sms: { inserted: 3 },
      mms: { inserted: 0, skipped: 2 },
    });
    expect(s.failedKeys).toEqual([]);
    expect(s.allFailed).toBe(false);
  });

  it('部分相位 queryFailed ⇒ 逐相位行「通话记录：未读取（系统限制）——<首行>」，allFailed=false', () => {
    const s = syncFailureSummary({
      calls: { inserted: 0, skipped: 0, queryFailed: true, queryError: 'SecurityException: 拒绝读取\n	at com.android.xx\n' },
      sms: { inserted: 3 },
    });
    expect(s.failedKeys).toEqual(['calls']);
    expect(s.attemptedCount).toBe(2); // mms 键缺失（水位裁剪没跑）不进分母
    expect(s.lines).toEqual(['通话记录：未读取（系统限制）——SecurityException: 拒绝读取']);
    expect(s.allFailed).toBe(false);
  });

  it('全部尝试相位失败 ⇒ allFailed=true（含只跑了一个相位且失败）；queryError 缺失走中性成因句（P2-3，不判死「系统限制」）', () => {
    expect(
      syncFailureSummary({
        calls: { queryFailed: true },
        sms: { queryFailed: true, queryError: '   \n  Provider not found  ' },
        mms: { queryFailed: true, queryError: 'x' },
      }),
    ).toMatchObject({ allFailed: true, failedKeys: ['calls', 'sms', 'mms'], lines: [
      '通话记录：未读取——本轮未读到数据（连接中断或系统限制）',
      '短信：未读取（系统限制）——Provider not found',
      '彩信：未读取（系统限制）——x',
    ] });
    expect(syncFailureSummary({ calls: { queryFailed: true } }).allFailed).toBe(true);
    // queryError 为纯空白 ⇒ 同缺失（firstErrorLine 剥空），不得带破折号尾巴
    expect(syncFailureSummary({ calls: { queryFailed: true, queryError: ' \n  ' } }).lines).toEqual([
      '通话记录：未读取——本轮未读到数据（连接中断或系统限制）',
    ]);
    // 有报错原文才归因「系统限制」
    expect(syncFailureSummary({ calls: { queryFailed: true, queryError: 'SecurityException: x' } }).lines).toEqual([
      '通话记录：未读取（系统限制）——SecurityException: x',
    ]);
  });

  it('queryFailed 非 true（undefined/false）不算失败；两标题逐字钉', () => {
    expect(syncFailureSummary({ calls: { inserted: 1, queryFailed: false } }).failedKeys).toEqual([]);
    expect(syncAllFailedTitle()).toBe('同步未完成：系统限制/设备不支持');
    expect(syncPartialFailedTitle()).toBe('同步结束，但部分未读取');
    expect(syncAllFailedTitle()).not.toContain('同步完成');
  });
});

/* ==================== ③b App 事件流一行（L-C 评审 P2-5） ==================== */

describe('deviceCompatDisplay · syncCompletedEventParts', () => {
  it('零失败路径与旧 App.vue 内联模板串逐字节一致（绿色「同步完成 通话N 短信N 彩信N」不变量）', () => {
    const p = syncCompletedEventParts({
      calls: { inserted: 5, skipped: 1 },
      sms: { inserted: 3, skipped: 0, pdfCount: 2 },
      mms: { inserted: 7, skipped: 0 },
    });
    expect(p).toEqual({ type: '同步完成', data: '通话5 短信3 彩信7' });
    // 旧内联 `通话${d.calls?.inserted || 0} 短信${...} 彩信${...}` 的缺键/零值等价形
    expect(syncCompletedEventParts({}).data).toBe('通话0 短信0 彩信0');
    expect(syncCompletedEventParts(null)).toEqual({ type: '同步完成', data: '通话0 短信0 彩信0' });
  });

  it('存在 queryFailed 相位 ⇒ type 降为「同步结束」，失败相位报「未读取」不报 0；成功相位仍报条数', () => {
    expect(
      syncCompletedEventParts({
        calls: { inserted: 0, skipped: 0, queryFailed: true, queryError: 'Permission Denial' },
        sms: { inserted: 3 },
      }),
    ).toEqual({ type: '同步结束', data: '通话未读取 短信3' });
    expect(
      syncCompletedEventParts({
        calls: { queryFailed: true },
        sms: { queryFailed: true },
        mms: { queryFailed: true },
      }),
    ).toEqual({ type: '同步结束', data: '通话未读取 短信未读取 彩信未读取' });
    // 绝不出现「同步完成」字样配 0 计数（失败相位谎报完成＝本钉的否定面）
    const all = syncCompletedEventParts({ calls: { inserted: 0, queryFailed: true } });
    expect(all.type).not.toContain('完成');
    expect(all.data).toBe('通话未读取');
  });
});

/* ==================== ④ MIUI 导入件行级呈现 ==================== */

describe('deviceCompatDisplay · MIUI 导入件呈现', () => {
  const miui = (status: string | null = 'ready') => ({ audio_source: MIUI_BUILTIN_AUDIO_SOURCE, status });

  it('isMiuiImportedRow：只认 audio_source 落库值；null/旧行/其它来源 ⇒ false', () => {
    expect(isMiuiImportedRow(miui())).toBe(true);
    expect(isMiuiImportedRow({ audio_source: null, status: 'ready' })).toBe(false);
    expect(isMiuiImportedRow(undefined)).toBe(false);
    expect(isMiuiImportedRow({ audio_source: 'scrcpy' })).toBe(false);
  });

  it('来源徽标：正常 info「MIUI 系统录音（单声道）」；failed 或 probeFailed ⇒ danger（不成假绿）', () => {
    expect(miuiRowSourceView(miui())).toEqual({ text: 'MIUI 系统录音（单声道）', type: 'info' });
    expect(miuiRowSourceView(miui('failed'))!.type).toBe('danger');
    expect(miuiRowSourceView(miui('ready'), true)!.type).toBe('danger');
    expect(miuiRowSourceView({ audio_source: null })).toBeNull();
    expect(miuiRecordingSourceLabel()).toBe('MIUI 系统录音（单声道）');
    expect(miuiRecordingSourceLabel()).not.toContain('双向');
  });

  it('失败证据句只对 MIUI 行成立（非导入 failed 行不在射程，维持既有呈现）', () => {
    expect(failedEvidenceRowText({ audio_source: 'scrcpy', status: 'failed' }, true)).toBeNull();
    expect(failedEvidenceRowText(miui(), false)).toBeNull();
    expect(failedEvidenceRowText(miui('failed'), false)).toBe('文件格式未识别，已保留证据');
    expect(failedEvidenceRowText(miui('ready'), true)).toBe('文件格式未识别，已保留证据');
    expect(failedEvidenceRowLine(miui('failed'), false)).toBe('文件格式未识别，已保留证据，可在「更多 → 打开所在目录」查看留存文件');
    expect(failedEvidenceRowLine(miui(), false)).toBeNull();
  });

  it('工作区注句：正常件=后端 integrity.note 同串；失败件指真实出口（侧栏按钮，不指「更多」）', () => {
    expect(miuiWorkspaceNote(miui(), false)).toBe(miuiRecordingSingleChannelNote());
    expect(miuiWorkspaceNote(miui('failed'), false)).toContain('下方「打开所在目录」');
    expect(miuiWorkspaceNote(miui('failed'), false)).not.toContain('更多');
  });

  it('时间轴（M2 翻案后）：空态句只在尚无整片正文时呈现（P2-6 去重不回归，证据句唯一住播放条）；有正文走单声道提示句', () => {
    // M2-文案批（2026-11-18）：空态句保留「单声道/无波形/暂无分句转写」事实，并新增
    // 「单声道不影响转写」澄清 + 门禁下一步（设置 → 通话录音 开启并配 Key 后会自动转写）。
    const t = miuiTimelineEmptyText();
    expect(t).toContain('单声道');
    expect(t).toContain('无波形');
    expect(t).toContain('暂无分句转写');
    // 新机门槛澄清：单声道不是转写不了的原因（用户把「单声道 + 未转写」误读成因果）
    expect(t).toContain('单声道不影响转写');
    expect(t).toContain('设置 → 通话录音');
    // 两句重复的回归门：正文不得再夹带「文件格式未识别/不提供播放器」（同一事实两处各说一遍＝必漂移）
    expect(miuiTimelineEmptyText()).not.toContain('文件格式未识别');
    expect(miuiTimelineEmptyText()).not.toContain('不提供播放器');
    // 禁词钉：不得把「单声道」渲染成转写能力的否定（谎报原因红线）
    expect(miuiTimelineEmptyText()).not.toContain('无法转写');
    expect(miuiTimelineEmptyText()).not.toContain('不支持转写');
    // M2：done 出正文后的提示句——明写单声道事实（红线：绝不伪造说话人区分）、指真实出口
    expect(miuiTimelineMonoText()).toContain('单声道转写（无法区分说话人）');
    expect(miuiTimelineMonoText()).toContain('校对 / 编辑整片文本');
    expect(miuiTimelineMonoText()).not.toContain('待后续支持');
    expect(miuiTimelineMonoText()).not.toContain('转写完成后自动出现');
    expect(miuiFailedNoPlayText(miui(), false)).toBeNull();
    expect(miuiFailedNoPlayText(miui('failed'), false)).toContain('不提供播放器');
    expect(miuiFailedNoPlayText(miui('failed'), false)).toContain('文件格式未识别');
  });

  it('M2 文案批：单声道族全句禁词钉——任何 MIUI 单声道句不得把单声道说成转写不了的原因', () => {
    for (const s of [
      miuiTimelineEmptyText(),
      miuiTimelineMonoText(),
      miuiNoDualTrackNote(),
      miuiRecordingSingleChannelNote(),
      miuiWorkspaceNote(miui(), false),
      miuiWorkspaceNote(miui('failed'), false),
      miuiFailedNoPlayText(miui('failed'), false) ?? '',
    ]) {
      expect(s).not.toContain('无法转写');
      expect(s).not.toContain('不支持转写');
      expect(s).not.toContain('不可转写');
    }
  });

  it('M2 语义翻案防复活：「不可转写」文案族的**导出**全部消失（说明注释点名不构成违规，export 形态才红）', () => {
    const src = readSrc('src/rendererUtil/deviceCompatDisplay.ts');
    for (const gone of ['miuiTranscribeDisabledReason', 'miuiAsrSkippedLabel', 'miuiBatchTranscribeNote']) {
      expect(src).not.toMatch(new RegExp(`export function ${gone}\\s*\\(`));
    }
    expect(src).not.toContain('待后续支持');
  });

  it('开关回读提示逐字钉', () => {
    expect(miuiEnabledDefaultNote()).toContain('按后端默认「开启」显示');
  });

  it('miuiScanSummaryText：errorCount=0 不出现「失败」段；>0 如实带出（数字零改写）', () => {
    expect(miuiScanSummaryText({ scanned: 9, imported: 2, skipped: 7, errorCount: 0 })).toBe(
      '扫描 9 个文件，导入 2 条，跳过 7 条',
    );
    expect(miuiScanSummaryText({ scanned: 3, imported: 0, skipped: 1, errorCount: 2 })).toBe(
      '扫描 3 个文件，导入 0 条，跳过 1 条，失败 2 条',
    );
  });
});

/* ==================== ⑥ B2 辅助 APK（L-C 前端，2026-11-13） ==================== */

/** helper 条目夹具：默认「装而未授权」（available∧installed∧¬providerOk＝后端归 unknown 的 pending 面） */
const hlp = (over: Partial<HelperLike> = {}): HelperLike => ({
  available: true,
  installed: true,
  providerOk: false,
  state: 'unknown',
  ...over,
});

describe('deviceCompatDisplay · B2 helperStatusView 四态（逐字钉＋不伪造钉）', () => {
  it('providerOk ⇒ 已授权 success；装而未授权 ⇒ 待授权 warning＋任务书逐字指引', () => {
    const ready = helperStatusView(hlp({ providerOk: true, state: 'supported' }))!;
    expect(ready).toEqual({
      key: 'ready',
      text: '辅助 APK：已授权',
      type: 'success',
      guidance: '辅助 APK 已授权可读：历史短信/通话记录经辅助 APK 通道同步，工具自动走该通道。',
    });
    const pending = helperStatusView(hlp())!;
    expect(pending.key).toBe('pending');
    expect(pending.text).toBe('辅助 APK：待授权');
    expect(pending.type).toBe('warning');
    expect(pending.guidance).toBe(
      `${helperGrantPath()}；授权后历史短信/通话记录即可经辅助 APK 读取，工具会自动走该通道。`,
    );
    expect(helperGrantPath()).toBe('请在手机设置→应用管理→APM 辅助读取器→权限，允许短信/通话记录');
  });

  it('证实未安装 ⇒ 未安装 info；够不着设备 ⇒ 中性未检测（**不得**谎成未安装/待授权＝不伪造红线）', () => {
    const absent = helperStatusView(hlp({ installed: false, state: 'unsupported' }))!;
    expect(absent.key).toBe('absent');
    expect(absent.text).toBe('辅助 APK：未安装');
    expect(absent.type).toBe('info');
    const unknown = helperStatusView(hlp({ available: false, installed: false, state: 'unknown' }))!;
    expect(unknown.key).toBe('unknown');
    expect(unknown.text).toBe('辅助 APK：未检测');
    expect(unknown.type).toBe('info');
    expect(unknown.guidance).toContain('不代表未安装或未授权');
  });

  it('helper 键缺失（B2 前旧缓存快照）⇒ null（呈现整体缺席）；OrUnknown 变体恒出未检测（组件零兜底字面量）', () => {
    expect(helperStatusView(undefined)).toBeNull();
    expect(helperStatusView(null)).toBeNull();
    expect(helperStatusViewOrUnknown(null)).toEqual(helperStatusView(hlp({ available: false, installed: false }))!);
    expect(helperStatusViewOrUnknown({ helper: hlp({ providerOk: true, state: 'supported' }) }).key).toBe('ready');
  });

  it('helperCountsText：providerOk 才谈计数；0 如实显 0（空库可读）；单侧 null 不冒充 0；未授权 ⇒ 空串', () => {
    expect(helperCountsText(hlp({ providerOk: true, state: 'supported', smsCount: 128, callCount: 0 }))).toBe(
      '辅助最近读数：短信 128 条、话单 0 条',
    );
    expect(helperCountsText(hlp({ providerOk: true, state: 'supported', smsCount: null, callCount: 5 }))).toBe(
      '辅助最近读数：话单 5 条',
    );
    expect(helperCountsText(hlp({ providerOk: true, state: 'supported' }))).toBe('辅助通道可读（本轮读数未返回计数）');
    expect(helperCountsText(hlp())).toBe('');
    expect(helperCountsText(null)).toBe('');
  });
});

describe('deviceCompatDisplay · B2 via=helper 能力项标签与指引（任务书①④）', () => {
  const viaSms: CapabilityView = { kind: 'smsHistory', state: 'supported', via: 'helper' };
  const viaCall: CapabilityView = { kind: 'callLogHistory', state: 'supported', via: 'helper' };

  it('标签＝名词+「（辅助 APK）」后缀（任务书示例逐字）；颜色 success', () => {
    expect(capabilityLabel(viaSms)).toBe('短信历史（辅助 APK）');
    expect(capabilityLabel(viaCall)).toBe('通话记录（辅助 APK）');
    expect(capabilityTagType(viaSms)).toBe('success');
    expect(capabilityTagType(viaCall)).toBe('success');
  });

  it('指引＝「辅助 APK 可读（授权后）」族：零「不可读」、零「系统限制」（任务书④负向钉）', () => {
    for (const v of [viaSms, viaCall]) {
      const g = capabilityGuidance(v);
      expect(g).toContain('辅助 APK 可读（授权后）');
      expect(g).not.toContain('不可读');
      expect(g).not.toContain('系统限制');
      expect(g).not.toContain('备份/导出'); // 旧无 helper 时代的劝退句不得再出现
    }
  });

  it('缺省逻辑保留：无 via / 脏 via / 脏组合 unsupported+via 全落回原三态表（含 mms 无 helper 通道）', () => {
    expect(capabilityLabel({ kind: 'smsHistory', state: 'supported' })).toBe('短信历史可读');
    expect(capabilityLabel({ kind: 'smsHistory', state: 'unsupported', via: 'helper' })).toBe('短信历史不可读');
    expect(capabilityLabel({ kind: 'mmsHistory', state: 'supported', via: 'helper' })).toBe('彩信可读');
    expect(capabilityGuidance({ kind: 'mmsHistory', state: 'supported', via: 'helper' })).toBe(
      KIND_SUPPORTED_NOTE_TEXT,
    );
  });

  it('capabilityViewOf 透传 via；非 helper 脏值丢回缺省', () => {
    const caps = {
      smsHistory: { ...item('supported'), via: 'helper' },
      callLogHistory: { ...item('supported'), via: 'x' },
    } as unknown as CapsLike;
    expect(capabilityViewOf(caps, 'smsHistory')!.via).toBe('helper');
    expect(capabilityViewOf(caps, 'callLogHistory')!.via).toBeUndefined();
  });
});

/** 缺省 supported 说明句（引用实现再比对＝只钉「via 脏值不得劫持缺省句」这一事实） */
const KIND_SUPPORTED_NOTE_TEXT = '检测可读：历史彩信可同步到本机。';

describe('deviceCompatDisplay · B2 capabilityTags helper 行＋救援句', () => {
  const a9 = (helper: HelperLike | undefined): CapsLike => ({
    smsHistory: item('unsupported', '系统拒绝了 ADB Shell 读取短信（content query 报权限错误）'),
    callLogHistory: item('unsupported', 'r2'),
    mmsHistory: item('unsupported', 'r3'),
    callAudio: item('supported'),
    miuiRecordingImport: item('unsupported'),
    ...(helper !== undefined ? { helper } : {}),
  });

  it('helper 行排在标签集末尾（key=helper）；无 helper 键的旧快照零 helper 行（回归）', () => {
    const keys = capabilityTags(a9(hlp()))!.map((t) => t.key);
    expect(keys).toEqual(['smsHistory', 'callLogHistory', 'mmsHistory', 'callAudio', 'helper']);
    expect(capabilityTags(a9(undefined))!.map((t) => t.key)).toEqual([
      'smsHistory',
      'callLogHistory',
      'mmsHistory',
      'callAudio',
    ]);
  });

  it('待授权：不可读项 tooltip 补「辅助 APK 可读（授权后）」＋授权路径；mms 项不补（无 helper 通道）', () => {
    const tags = capabilityTags(a9(hlp()))!;
    const sms = tags.find((t) => t.key === 'smsHistory')!;
    expect(sms.type).toBe('danger');
    expect(sms.tooltip).toContain('辅助 APK 可读（授权后）');
    expect(sms.tooltip).toContain(helperGrantPath());
    expect(sms.tooltip).toMatch(/（检测记录：系统拒绝了 ADB Shell 读取短信/); // 救援句插在检测记录之前，旧尾巴形状不变
    expect(tags.find((t) => t.key === 'mmsHistory')!.tooltip).not.toContain('辅助 APK 可读');
    expect(tags.find((t) => t.key === 'helper')!.text).toBe('辅助 APK：待授权');
  });

  it('未安装：tooltip 补「安装并授权后」句；helper 行未安装 info', () => {
    const tags = capabilityTags(a9(hlp({ installed: false, state: 'unsupported' })))!;
    expect(tags.find((t) => t.key === 'smsHistory')!.tooltip).toContain('辅助 APK 可读（安装并授权后）');
    expect(tags.find((t) => t.key === 'helper')!.text).toBe('辅助 APK：未安装');
  });

  it('已授权（via 改写面）：项标签带后缀 success、无救援句；helper 行已授权 success', () => {
    const caps: CapsLike = {
      smsHistory: { ...item('supported'), via: 'helper' },
      callLogHistory: { ...item('supported'), via: 'helper' },
      mmsHistory: item('unsupported', 'r3'),
      callAudio: item('supported'),
      miuiRecordingImport: item('unsupported'),
      helper: hlp({ providerOk: true, state: 'supported', smsCount: 9, callCount: 4 }),
    };
    const tags = capabilityTags(caps)!;
    expect(tags[0].text).toBe('短信历史（辅助 APK）');
    expect(tags[0].tooltip).not.toContain('如需历史数据');
    expect(tags.find((t) => t.key === 'helper')!.type).toBe('success');
  });
});

describe('deviceCompatDisplay · B2 页头 alert 门控（任务书②：A13 不误报，已授权不出噪音）', () => {
  const base = (over: Partial<CapsLike>): CapsLike => ({
    smsHistory: item('supported'),
    callLogHistory: item('supported'),
    mmsHistory: item('supported'),
    callAudio: item('supported'),
    miuiRecordingImport: item('unsupported'),
    ...over,
  });

  it('A13 全 supported × helper 未安装/待授权 ⇒ 零行（helper 与该机无关，不出指引）', () => {
    for (const helper of [hlp({ installed: false, state: 'unsupported' }), hlp()]) {
      expect(unsupportedNoticeLines([{ label: 'Pixel 8', caps: base({ helper }) }])).toEqual([]);
    }
  });

  it('A9 短信/话单被系统拒 × 待授权 ⇒ 逐能力行后追加一条 helper 指引行（pending 逐字）', () => {
    const caps = base({
      smsHistory: item('unsupported'),
      callLogHistory: item('unsupported'),
      helper: hlp(),
    });
    expect(unsupportedNoticeLines([{ label: '红米 Note 3', caps }])).toEqual([
      '红米 Note 3：短信历史不可读',
      '红米 Note 3：通话记录不可读',
      `红米 Note 3：辅助 APK 待授权——${helperGrantPath()}；授权后历史短信/通话记录即可经辅助 APK 读取，工具会自动走该通道。`,
    ]);
    expect(unsupportedNoticeLines([{ label: '红米 Note 3', caps }])[2]).toContain('辅助 APK 待授权');
  });

  it('未安装同门出行；仅彩信 unsupported（helper 救不了彩信）⇒ 不出 helper 行；helper 未检测 ⇒ 无行（fail-open）', () => {
    const absentCaps = base({ smsHistory: item('unsupported'), helper: hlp({ installed: false, state: 'unsupported' }) });
    const lines = unsupportedNoticeLines([{ label: 'D', caps: absentCaps }]);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('辅助 APK 未安装——');
    // 只有彩信被拒：短信/话单可读 ⇒ helper 不相关 ⇒ 彩信行照出、helper 行不出
    expect(unsupportedNoticeLines([{ label: 'D', caps: base({ mmsHistory: item('unsupported'), helper: hlp() }) }])).toEqual([
      'D：彩信不可读',
    ]);
    // 够不着设备（unknown）：无证据不指路
    expect(
      unsupportedNoticeLines([
        { label: 'D', caps: base({ smsHistory: item('unsupported'), helper: hlp({ available: false, installed: false }) }) },
      ]),
    ).toEqual(['D：短信历史不可读']);
  });

  it('helper 已授权（via 改写，项无 unsupported）⇒ helper 指引零行（已授权不出噪音）', () => {
    const caps = base({
      smsHistory: { ...item('supported'), via: 'helper' } as never,
      callLogHistory: { ...item('supported'), via: 'helper' } as never,
      mmsHistory: item('unsupported'),
      helper: hlp({ providerOk: true, state: 'supported' }),
    });
    expect(unsupportedNoticeLines([{ label: '红米 Note 3', caps }])).toEqual(['红米 Note 3：彩信不可读']);
  });
});

describe('deviceCompatDisplay · B2 单源函数直钉＋红线①扩展', () => {
  it('helperRescueLine：只认 sms/call × pending/absent 两态；ready/unknown 与 mms/callAudio/miui 恒空串', () => {
    expect(helperRescueLine('smsHistory', 'pending')).toContain('辅助 APK 可读（授权后）');
    expect(helperRescueLine('callLogHistory', 'absent')).toContain('辅助 APK 可读（安装并授权后）');
    for (const k of ['ready', 'unknown'] as const) {
      expect(helperRescueLine('smsHistory', k)).toBe('');
      expect(helperRescueLine('callLogHistory', k)).toBe('');
    }
    for (const kind of ['mmsHistory', 'callAudio', 'miuiRecordingImport'] as CapabilityKind[]) {
      expect(helperRescueLine(kind, 'pending')).toBe('');
    }
  });

  it('helperAlertLine：ready/unknown ⇒ 空串（调用方不出行）', () => {
    expect(helperAlertLine('X', 'ready')).toBe('');
    expect(helperAlertLine('X', 'unknown')).toBe('');
    expect(helperAlertLine('X', 'pending')).toBe(
      `X：辅助 APK 待授权——${helperGrantPath()}；授权后历史短信/通话记录即可经辅助 APK 读取，工具会自动走该通道。`,
    );
  });

  it('红线①扩展：helper 全句族零「pm grant / 安全设置 / 开发者选项 / 一键」承诺（授权只可能是用户手机端手动）', () => {
    const sentences = [
      helperGrantPath(),
      helperChannelNote(),
      helperInstallNote(),
      helperNoDeviceHint(),
      helperProbeHint(),
      helperStatusView(hlp({ providerOk: true, state: 'supported' }))!.guidance,
      helperStatusView(hlp())!.guidance,
      helperStatusView(hlp({ installed: false, state: 'unsupported' }))!.guidance,
      helperStatusView(hlp({ available: false, installed: false }))!.guidance,
      helperRescueLine('smsHistory', 'pending'),
      helperRescueLine('smsHistory', 'absent'),
      helperAlertLine('X', 'pending'),
      helperAlertLine('X', 'absent'),
      capabilityGuidance({ kind: 'smsHistory', state: 'supported', via: 'helper' }),
      capabilityGuidance({ kind: 'callLogHistory', state: 'supported', via: 'helper' }),
    ];
    for (const s of sentences) {
      expect(s).not.toMatch(/pm\s+grant/i);
      expect(s).not.toContain('安全设置');
      expect(s).not.toContain('开发者选项');
      expect(s).not.toContain('一键');
    }
  });
});

describe('deviceCompatDisplay · B2 跨模块同串/防伪造钉', () => {
  it('HELPER_PACKAGE_NAME 与 src/helper/helperClient.ts HELPER_PACKAGE 字节等价（改一处必红另一处）', () => {
    expect(HELPER_PACKAGE_NAME).toBe('com.zongxin.androidphonemonitor.helper');
    expect(readSrc('src/helper/helperClient.ts')).toContain(
      `export const HELPER_PACKAGE = '${HELPER_PACKAGE_NAME}';`,
    );
  });

  it('HELPER_APP_NAME 与 B1 APK strings.xml app_name 同串', () => {
    expect(HELPER_APP_NAME).toBe('APM 辅助读取器');
    expect(readSrc('helper-apk/res/values/strings.xml')).toContain(
      `<string name="app_name">${HELPER_APP_NAME}</string>`,
    );
  });

  it('防伪造：helper 是只读通道——卡面文案零「发送短信」承诺，且 B1 manifest 至今无 SEND_SMS（任务书草稿口径纠偏钉）', () => {
    expect(helperChannelNote()).toContain('不发送短信');
    expect(readSrc('helper-apk/AndroidManifest.xml')).not.toContain('SEND_SMS');
    expect(readSrc('src/helper/helperClient.ts')).toContain(
      `export const HELPER_AUTHORITY = '${HELPER_PACKAGE_NAME}.exports';`,
    );
  });
});

/* ==================== ⑤ 跨模块字节等价 / 文面漂移钉（既有 MIUI 同串族） ==================== */

describe('deviceCompatDisplay · 与后端同串钉（改一处必红另一处）', () => {
  it('M2 翻案：前端不再镜像 MIUI_IMPORTED_ASR_NOTE 展示串（后端常量只剩存量迁移识别键）', () => {
    // 只钉「串已消失」，不钉符号名（display 的退役说明注释合法点名后端常量）
    const src = readSrc('src/rendererUtil/deviceCompatDisplay.ts');
    expect(src).not.toContain('MIUI 系统录音（单声道 MP3）：自动转写待后续支持');
  });

  it('miuiRecordingSingleChannelNote() 与 miuiImportService 写库 integrity.note 文面同串（包含钉）', () => {
    expect(readSrc('src/callAudio/miuiImportService.ts')).toContain(`'${miuiRecordingSingleChannelNote()}'`);
  });

  it('MIUI_BUILTIN_AUDIO_SOURCE 与后端落库/分派值同串（M2：拒绝分支退役，字面量锚点随分派移入 asrQueue）', () => {
    expect(MIUI_BUILTIN_AUDIO_SOURCE).toBe('miui-builtin');
    expect(readSrc('src/db/callRecordingService.ts')).toContain(`'${MIUI_BUILTIN_AUDIO_SOURCE}',`);
    // M1 时代锚在 bootstrap.callAudioTranscribe 的拒绝分支；M2 撤销拒绝后，
    // 全仓唯一的运行期判定＝asrQueue 的 MP3 路径分派（意图不变：改串必红）。
    expect(readSrc('src/callAudio/asrQueue.ts')).toContain(`row.audio_source === '${MIUI_BUILTIN_AUDIO_SOURCE}'`);
    expect(readSrc('src/callAudio/bootstrap.ts')).not.toContain(`row.audio_source === '${MIUI_BUILTIN_AUDIO_SOURCE}'`);
  });
});

/* ==================== ⑦ B5 辅助 APK 初始化引导文案族（2026-11-13） ==================== */

describe('deviceCompatDisplay · B5 helper 初始化引导文案（逐字钉＋不伪造钉）', () => {
  it('helperPendingGrantNote：任务书逐字（权限页族路径＋两项读取权限），应用名经常量注入零裸串', () => {
    expect(helperPendingGrantNote()).toBe(
      '请在手机设置→应用管理→APM 辅助读取器→权限，允许读取短信信息/读取通话记录',
    );
    expect(helperPendingGrantNote()).toContain(HELPER_APP_NAME);
    // 红线①：不承诺 pm grant / 安全设置可修
    expect(helperPendingGrantNote()).not.toContain('pm grant');
    expect(helperPendingGrantNote()).not.toContain('安全设置');
  });

  it('helperInstallConfirmMessage：四事实齐（随包本地/无 INTERNET/仅读取/改应用列表）＋指真实授权路径', () => {
    const m = helperInstallConfirmMessage();
    expect(m).toContain('随包');
    expect(m).toContain('本地');
    expect(m).toContain('INTERNET');
    expect(m).toContain('读取短信与通话记录');
    expect(m).toContain('应用列表');
    // 文面必须引用 HELPER_APP_NAME 常量与待授权指引句（单源复用，零第二份措辞）
    expect(m).toContain(HELPER_APP_NAME);
    expect(m).toContain(helperPendingGrantNote());
    // 红线①＋不谎报：确认框不承诺自动授权、不承诺 pm grant
    expect(m).not.toContain('自动授权');
    expect(m).not.toContain('pm grant');
    // 诚实口径：与 helperChannelNote 同族（不发送短信/不录音）之外的过度承诺不得出现
    expect(m).not.toContain('不会修改');
  });

  it('helperInstallDoneText：只说「已安装，请授权」——**不得**谎报已授权（授权与否以下轮 helper 状态为准）', () => {
    expect(helperInstallDoneText()).toBe('已安装，请授权');
    expect(helperInstallDoneText()).not.toContain('已授权');
  });

  it('helperOpenSettingsDoneText：转述「已打开页面」事实并指「刷新状态」真出口，不承诺已授权', () => {
    const t = helperOpenSettingsDoneText();
    expect(t).toContain('已在手机上打开应用授权页面');
    expect(t).toContain('刷新状态');
    expect(t).not.toContain('已授权');
  });

  it('helperOfflineDisabledHint：离线禁用说明一句（三钮共用单源）', () => {
    expect(helperOfflineDisabledHint()).toContain('设备离线');
  });

  it('helperApkInfoText 表驱动：未读/失败/成功（SHA 前 12＋KB）/字段缺失各态如实', () => {
    expect(helperApkInfoText(null)).toBe('随包 APK：未读取（点「刷新状态」重读）');
    expect(helperApkInfoText(undefined)).toBe('随包 APK：未读取（点「刷新状态」重读）');
    expect(helperApkInfoText({ ok: false, error: '未找到随包辅助 APK' })).toBe(
      '随包 APK：未定位到（未找到随包辅助 APK）',
    );
    expect(helperApkInfoText({ ok: false })).toBe('随包 APK：未定位到（后端未返回原因）');
    expect(helperApkInfoText({ ok: true, sha256: 'a'.repeat(64), size: 2 * 1024 * 1024 })).toBe(
      '随包 APK 已定位（SHA-256 前 12 位 aaaaaaaaaaaa · 2048 KB）',
    );
    // 校验值/大小缺失＝各自缺席，不冒充、不报错
    expect(helperApkInfoText({ ok: true, sha256: '', size: 0 })).toBe(
      '随包 APK 已定位（SHA-256 前 12 位 校验值未读到）',
    );
    expect(helperApkInfoText({ ok: true, size: 1500 })).toBe(
      '随包 APK 已定位（SHA-256 前 12 位 校验值未读到 · 1 KB）',
    );
    // 不伪造：读不到≠「未安装」结论
    expect(helperApkInfoText({ ok: false, error: 'boom' })).not.toContain('未安装');
  });
});

/* ==================== ⑧ B5 单声道「无对轨」说明（对轨区文案单源） ==================== */

describe('deviceCompatDisplay · B5 miuiNoDualTrackNote（无对轨说明）', () => {
  it('任务书逐字钉：MIUI 自动录音＋听筒+麦克风单声道混音＋无法区分/对轨＋单声道逐字稿', () => {
    expect(miuiNoDualTrackNote()).toBe(
      '该录音来自 MIUI 系统自动录音，是听筒+麦克风的单声道混音，无法区分/对轨两个声道；转写为单声道逐字稿。',
    );
  });

  it('呈现分工钉：与转写区 mono 提示句**互不包含**（两句各管对轨区/转写区，择一展示防叠放）', () => {
    expect(miuiNoDualTrackNote()).not.toBe(miuiTimelineMonoText());
    expect(miuiNoDualTrackNote()).not.toContain(miuiTimelineMonoText());
    expect(miuiTimelineMonoText()).not.toContain(miuiNoDualTrackNote());
  });

  it('诚实红线：不承诺可切双轨/重录出双轨、不伪造说话人归属', () => {
    expect(miuiNoDualTrackNote()).not.toContain('重新录音');
    expect(miuiNoDualTrackNote()).not.toContain('切换');
    expect(miuiNoDualTrackNote()).not.toContain('我方');
    expect(miuiNoDualTrackNote()).not.toContain('对方');
  });
});

/* ==================== ⑨ E3B 能力跳过呈现（2026-11-16） ==================== */

describe('deviceCompatDisplay · E3B 能力跳过文案（逐字钉＋禁词钉）', () => {
  it('syncSkippedCapabilityLine 三类型逐字钉（任务书 §5 口径：系统限制已跳过，不导入）', () => {
    expect(syncSkippedCapabilityLine('mms')).toBe('彩信：该机型系统限制，已跳过（不导入）');
    expect(syncSkippedCapabilityLine('sms')).toBe('短信：该机型系统限制，已跳过（不导入）');
    expect(syncSkippedCapabilityLine('calls')).toBe('通话记录：该机型系统限制，已跳过（不导入）');
  });

  it('禁词钉：skip 行**绝不**含「未读取」「失败」「错误」「不可用」——skip 不是一次失败的读取', () => {
    for (const t of ['calls', 'sms', 'mms'] as const) {
      const line = syncSkippedCapabilityLine(t);
      expect(line).not.toContain('未读取');
      expect(line).not.toContain('失败');
      expect(line).not.toContain('错误');
      expect(line).not.toContain('不可用');
      expect(line).not.toContain('不可读');
    }
  });

  it('syncSkippedCapabilityLines：数组逐字透传、按后端序；缺键/非数组 ⇒ 空数组', () => {
    expect(
      syncSkippedCapabilityLines({ calls: { inserted: 3 }, skippedByCapability: ['mms'] }),
    ).toEqual(['彩信：该机型系统限制，已跳过（不导入）']);
    expect(
      syncSkippedCapabilityLines({ skippedByCapability: ['sms', 'mms'] }),
    ).toEqual([
      '短信：该机型系统限制，已跳过（不导入）',
      '彩信：该机型系统限制，已跳过（不导入）',
    ]);
    for (const c of [undefined, null, {}, { skippedByCapability: 'x' }, { skippedByCapability: [] }]) {
      expect(syncSkippedCapabilityLines(c as never)).toEqual([]);
    }
  });

  it('syncSkippedCapabilitySet：集合查询（相位 tag 判定唯一出处）；非数组 ⇒ 空集', () => {
    const s = syncSkippedCapabilitySet({ skippedByCapability: ['mms'] });
    expect(s.has('mms')).toBe(true);
    expect(s.has('sms')).toBe(false);
    expect(s.has('calls')).toBe(false);
    expect(syncSkippedCapabilitySet(null).size).toBe(0);
    expect(syncSkippedCapabilitySet({}).size).toBe(0);
  });

  it('syncSkippedPhaseTag：中性 info 灰「跳过」（不冒充 success/danger）', () => {
    expect(syncSkippedPhaseTag()).toEqual({ text: '跳过', type: 'info' });
  });

  it('skip 不污染 syncFailureSummary：被剔除相位从未发起查询，不进 attemptedCount/failedKeys', () => {
    // E3A：skippedByCapability 的相位没有 phase 键 ⇒ 天然不进失败分母（结构保证）
    const s = syncFailureSummary({
      calls: { inserted: 5 },
      skippedByCapability: ['mms'],
    });
    expect(s.failedKeys).toEqual([]);
    expect(s.attemptedCount).toBe(1); // 只有实际跑过的 calls
    expect(s.allFailed).toBe(false);
    // 即使调用方误把 skippedByCapability 与 queryFailed 并存，failures 只认 phase 键
    const s2 = syncFailureSummary({
      calls: { inserted: 5 },
      skippedByCapability: ['mms'],
    });
    expect(s2.lines).toEqual([]);
  });
});
