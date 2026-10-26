/**
 * D7-6B 采集分段（USB 断连自动重启续录）呈现层表驱动单测 + 组件接线守卫。
 *
 * 规则本体全在 `src/callAudio/spliceDisplay.ts`（零依赖纯函数）。这一层的三件事必须钉死：
 *  ① **判据**：拼接面只认 `splice === true` 且账目里确有音频——「有 segments」不是拼接判据
 *     （全空 failed 行也写 segments），全空行不得出徽标/诊断（否则宣称一个不存在的拼接件）；
 *  ② **不猜**：boot 恢复行缺段墙钟时间戳 ⇒ 缺口时长 null（说「未记录」），offsetSec 缺 ⇒
 *     连标记都不落位；`gapSec === 0` 有歧义（极小中断 or 时间戳缺失）⇒ 文案不得断言「无缺口」；
 *  ③ **单源**：徽标/诊断/缺口标记/在采实时态四处消费同一份文案，组件内零判据（readSrc 守卫）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEGMENT_END_REASON_TEXT,
  SPLICE_FORENSIC_NOTE,
  SPLICE_LEDGER_UNREADABLE_NOTE,
  SPLICE_NO_SILENCE_NOTE,
  SPLICE_TIME_JUMP_NOTE,
  captureLiveDisplay,
  captureRestartText,
  endReasonText,
  gapEvidenceText,
  gapInsertBefore,
  gapMarkerNote,
  gapMarkerText,
  parseSpliceLedger,
  segmentAudioCellText,
  segmentGapCellText,
  segmentVoicedCellText,
  segmentWallCellText,
  spliceDisplay,
  spliceDisplayOf,
  spliceGapMarkers,
  type SpliceGapMarker,
  type SpliceSegmentView,
} from '../src/callAudio/spliceDisplay';
// F-6：段结束原因的值集单一出处=后端 db/types（渲染层不再就地声明第二份联合）
import type { CallRecordingSegmentEndReason } from '../src/db/types';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/**
 * 去注释后再断言（先例 frontend.commGuards.test.ts）：注释里天然会讨论这些措辞
 * （「这里引常量、不重写」），只有**代码/模板文本**里出现才是真的第二份文案。
 */
const plain = (s: string): string =>
  s.replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/* ---------- 造数据（形状逐字对齐后端 callAudioService 写库形态） ---------- */

/** 段 1：正常产音频，被断连打断（endWallMs 与段 2 的 legStartMs 差 12.3s） */
const SEG1 = {
  index: 1,
  rawPath: 'D:/录音/2026_13800000000_out.raw.wav',
  legStartMs: 1_000,
  wallSec: 131.5,
  packetSec: 130,
  voicedSec: 60.2,
  endReason: 'device-lost',
  endWallMs: 132_500,
  bytes: 12_480_000,
  offsetSec: 0,
};
/** 段 2：重启后续录到挂断 */
const SEG2 = {
  index: 2,
  rawPath: 'D:/录音/2026_13800000000_out.seg2.raw.wav',
  legStartMs: 144_800,
  wallSec: 90.2,
  packetSec: 89.5,
  voicedSec: 40.1,
  endReason: 'call-end',
  endWallMs: 235_000,
  bytes: 8_592_000,
  offsetSec: 130,
};
/** boot 恢复行里「在途件并入账尾」的那一段：有产物、但**没有**段墙钟时间戳（后端就不写） */
const SEG_BOOT = {
  index: 2,
  rawPath: 'D:/录音/2026_13800000000_out.seg2.raw.wav',
  wallSec: 0,
  packetSec: 42.5,
  endReason: 'boot-repair',
  bytes: 4_080_000,
  offsetSec: 130,
};

const j = (v: unknown): string => JSON.stringify(v);

describe('endReasonText · 七值枚举中文单源', () => {
  it.each([
    ['device-lost', '设备失联（USB 断连）'],
    ['collector-dead', '采集进程自行退出'],
    ['call-end', '通话正常挂断'],
    ['disabled', '用户关闭录音'],
    ['device-gone', '设备被取消监控'],
    ['shutdown', '应用退出前封存'],
    ['boot-repair', '启动时按已落盘分段恢复'],
  ] as Array<[CallRecordingSegmentEndReason, string]>)('%s ⇒ %s', (reason, text) => {
    expect(endReasonText(reason)).toBe(text);
    expect(SEGMENT_END_REASON_TEXT[reason]).toBe(text);
  });

  it('枚举表恰好七个键（新增/删除枚举值必须显式改这里，不许漂移）', () => {
    expect(Object.keys(SEGMENT_END_REASON_TEXT)).toHaveLength(7);
  });

  it('F-6 值集单源：表键集**与后端类型逐字同名**（表由 Record<CallRecordingSegmentEndReason,...> 标注 ⇒ 后端加第 8 值编译期即红；此处再钉一次运行期键集）', () => {
    // 后端值集（db/types.CallRecordingSegmentEndReason）的显式副本：只在本钉里出现，
    // 目的是让「表 ↔ 类型」的对应关系在运行期也可读（编译期由 Record 标注拦）。
    const BACKEND: CallRecordingSegmentEndReason[] = [
      'device-lost', 'collector-dead', 'call-end', 'disabled', 'device-gone', 'shutdown', 'boot-repair',
    ];
    expect([...Object.keys(SEGMENT_END_REASON_TEXT)].sort()).toEqual([...BACKEND].sort());
  });

  it('没见过的字串 ⇒ 如实报「未定义」并带上原值（把未知渲染成已知＝伪证）', () => {
    expect(endReasonText('some-future-reason')).toBe('未定义的结束原因（some-future-reason）');
  });

  it('缺失/空串/非字符串 ⇒ 「结束原因未记录」，不臆造', () => {
    for (const v of [null, undefined, '', 7, {}, []]) {
      expect(endReasonText(v)).toBe('结束原因未记录');
    }
  });
});

describe('parseSpliceLedger · 判据（拼接面能否成立）', () => {
  it('无 JSON / 坏 JSON / 顶层数组 / 顶层标量 ⇒ null（永不抛，与 parseDialogue 同族）', () => {
    for (const v of [null, undefined, '', '{oops', '[1,2]', '42', '"x"']) {
      expect(parseSpliceLedger(v as never)).toBeNull();
    }
  });

  it('splice 缺失（在途半成品账有 segments 但没 splice）⇒ null', () => {
    expect(parseSpliceLedger(j({ segments: [SEG1, SEG2] }))).toBeNull();
  });

  it('splice=false（显式否定）⇒ null', () => {
    expect(parseSpliceLedger(j({ splice: false, gapSec: 0, segments: [SEG1] }))).toBeNull();
  });

  it('**全空 failed 行**（segments 在、splice=true，但每段都没音频）⇒ null：不得标「已拼接」宣称一个不存在的拼接件', () => {
    const empty = [
      { index: 1, rawPath: null, wallSec: 3.2, packetSec: 0, endReason: 'device-lost' },
      { index: 2, rawPath: null, wallSec: 0.4, packetSec: 0, endReason: 'call-end' },
    ];
    expect(parseSpliceLedger(j({ splice: true, segments: empty }))).toBeNull();
    expect(spliceDisplayOf(j({ splice: true, segments: empty }))).toBeNull();
  });

  it('splice=true 但段账缺失/空数组 ⇒ 不 null：改说「段数未记录」（宁少说不少报）', () => {
    for (const segs of [undefined, null, [], 'x']) {
      const led = parseSpliceLedger(j({ splice: true, gapSec: 12.3, segments: segs }));
      expect(led).not.toBeNull();
      expect(led!.ledgerReadable).toBe(false);
      expect(led!.segmentCount).toBeNull();
      expect(led!.withAudioCount).toBeNull();
      expect(led!.gapSec).toBe(12.3);
      expect(led!.gapLowerBound).toBe(false); // 账都不可读 ⇒ 不谈下界（整条说明走不可核验面）
      expect(led!.segments).toEqual([]);
    }
  });

  it('正常拼接行：段数/有音频段数/缺口秒全量可读，字段逐项透传（含 basename 与缺失即 null）', () => {
    const led = parseSpliceLedger(j({ splice: true, gapSec: 12.3, segments: [SEG1, SEG2] }))!;
    expect(led.ledgerReadable).toBe(true);
    expect(led.segmentCount).toBe(2);
    expect(led.withAudioCount).toBe(2);
    expect(led.gapSec).toBe(12.3);
    expect(led.gapLowerBound).toBe(false); // 相邻对两端时间戳齐全 ⇒ 报出的总秒数不是下界
    expect(led.segments).toHaveLength(2);
    const [a, b] = led.segments;
    expect(a.rawName).toBe('2026_13800000000_out.raw.wav');
    expect(a.offsetSec).toBe(0);
    expect(a.audioSec).toBe(130);
    expect(a.wallSec).toBe(131.5);
    expect(a.voicedSec).toBe(60.2);
    expect(a.bytes).toBe(12_480_000);
    expect(a.endReason).toBe('设备失联（USB 断连）');
    expect(a.gapAfterSec).toBe(12.3); // 144800 − 132500 ms
    expect(b.endReason).toBe('通话正常挂断');
    expect(b.gapAfterSec).toBeNull(); // 末段之后无下一段
  });

  it('未记账字段一律 null（不拿 0 冒充已知）；段件字节缺 ⇒ null', () => {
    const led = parseSpliceLedger(j({
      splice: true,
      segments: [{ index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 5, packetSec: 4.5, endReason: 'disabled', offsetSec: 0, legStartMs: 0, endWallMs: 5000 }, { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 2, packetSec: 1.8, endReason: 'call-end', offsetSec: 4.5, legStartMs: 6000, endWallMs: 8000 }],
    }))!;
    expect(led.segments[0].voicedSec).toBeNull();
    expect(led.segments[0].bytes).toBeNull();
  });

  it('脏段（非对象元素）被过滤且不崩：剩下两段仍是两段', () => {
    const led = parseSpliceLedger(j({ splice: true, segments: [SEG1, 42, 'x', null, SEG2] }))!;
    expect(led.segmentCount).toBe(2);
    expect(led.segments.map((s) => s.index)).toEqual([1, 2]);
  });

  it('段 index 缺失 ⇒ 按位置补 1..N（不写 0/NaN）', () => {
    const led = parseSpliceLedger(j({
      splice: true,
      segments: [{ rawPath: 'D:/r/a.raw.wav', packetSec: 1, wallSec: 1, endReason: 'call-end', offsetSec: 0 }, { rawPath: 'D:/r/a.seg2.raw.wav', packetSec: 1, wallSec: 1, endReason: 'call-end', offsetSec: 1 }],
    }))!;
    expect(led.segments.map((s) => s.index)).toEqual([1, 2]);
  });

  it('gapSec 非有限数（脏值/缺失）⇒ null，不写成 0', () => {
    expect(parseSpliceLedger(j({ splice: true, gapSec: 'x', segments: [SEG1, SEG2] }))!.gapSec).toBeNull();
    expect(parseSpliceLedger(j({ splice: true, segments: [SEG1, SEG2] }))!.gapSec).toBeNull();
    expect(parseSpliceLedger(j({ splice: true, gapSec: 0, segments: [SEG1, SEG2] }))!.gapSec).toBe(0);
  });

  it('F-3 下界旗标：相邻对时间戳不全 ⇒ gapLowerBound=true（后端把未知对按 0 计入，报出的总数只是下界）', () => {
    // 段 2 缺 legStartMs（boot 恢复行在途件并入的形态）⇒ 该对未知
    expect(parseSpliceLedger(j({ splice: true, gapSec: 0, segments: [SEG1, SEG_BOOT] }))!.gapLowerBound).toBe(true);
    // 部分未知（中间段缺时间戳，3 段 2 对里 1 对未知）
    const mixed = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 10, packetSec: 9, endReason: 'device-lost', legStartMs: 0, endWallMs: 10_000, offsetSec: 0 },
      { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 5, packetSec: 4, endReason: 'boot-repair', endWallMs: 15_000, offsetSec: 9 },
      { index: 3, rawPath: 'D:/r/a.seg3.raw.wav', wallSec: 8, packetSec: 7, endReason: 'call-end', legStartMs: 19_000, endWallMs: 27_000, offsetSec: 13 },
    ];
    expect(parseSpliceLedger(j({ splice: true, gapSec: 4, segments: mixed }))!.gapLowerBound).toBe(true);
    // 全部对都未知（整账都没墙钟）也算下界：报出的 0 只是"未知被按 0 计入"
    const allUnknown = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 0, packetSec: 9, endReason: 'boot-repair', offsetSec: 0 },
      { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 0, packetSec: 4, endReason: 'boot-repair', offsetSec: 9 },
    ];
    expect(parseSpliceLedger(j({ splice: true, gapSec: 0, segments: allUnknown }))!.gapLowerBound).toBe(true);
  });

  it('F-3 下界旗标的反面：时间戳全齐（含单段账无相邻对）⇒ false，文案才敢说「各对齐全」', () => {
    expect(parseSpliceLedger(j({ splice: true, gapSec: 12.3, segments: [SEG1, SEG2] }))!.gapLowerBound).toBe(false);
    // 单段账：没有相邻对 ⇒ 不谈下界
    expect(parseSpliceLedger(j({ splice: true, gapSec: 0, segments: [SEG1] }))!.gapLowerBound).toBe(false);
  });

  it('一段无音频（rawPath=null/packetSec=0）但有另一段有音频 ⇒ 仍在射程，有音频段数如实计数', () => {
    const led = parseSpliceLedger(j({
      splice: true,
      gapSec: 3,
      segments: [SEG1, { index: 2, rawPath: null, wallSec: 1.1, packetSec: 0, endReason: 'device-lost', legStartMs: 133_000, endWallMs: 134_100, offsetSec: 130 }],
    }))!;
    expect(led.segmentCount).toBe(2);
    expect(led.withAudioCount).toBe(1);
  });
});

describe('spliceDisplay · 徽标文案与色调', () => {
  const of = (v: unknown) => spliceDisplay(parseSpliceLedger(j(v))!);

  it('缺口已知 > 0 ⇒ 「已拼接（N 段·缺 Xs）」+ warning，且 note 说清不补静音/a 与截断正交', () => {
    const d = of({ splice: true, gapSec: 12.3, segments: [SEG1, SEG2] });
    expect(d.text).toBe('已拼接（2 段·缺 12.3s）');
    expect(d.type).toBe('warning');
    expect(d.note).toContain('2 段');
    expect(d.note).toContain('不补静音');
    expect(d.note).toContain('不进入音频');
    expect(d.note).toContain('可并存');
  });

  it('F-2/F-3 缺口记为 0 且时间戳全齐 ⇒ 敢说「极小中断」；不说「键缺失」，也不挂下界语', () => {
    // 相邻对两端墙钟相等 ⇒ 该对缺口确为 0（与 gapSec 0 一致，不是自相矛盾的样本）
    const d = of({ splice: true, gapSec: 0, segments: [SEG1, { ...SEG2, legStartMs: 132_500 }] });
    expect(d.text).toBe('已拼接（2 段）');
    expect(d.type).toBe('info');
    expect(d.note).toContain('各相邻对时间戳齐全');
    expect(d.note).not.toContain('integrity.gapSec 键');
    expect(d.note).not.toContain('实际缺口只会更多');
  });

  it('F-3 同是 gapSec=0 但账里有未知对 ⇒ 明说是下界、不得读成「无缺口」（后端按 0 计入未知对）', () => {
    const d = of({ splice: true, gapSec: 0, segments: [SEG1, SEG_BOOT] });
    expect(d.text).toBe('已拼接（2 段）');
    expect(d.type).toBe('info');
    expect(d.note).toContain('不据此断言「无缺口」');
    expect(d.note).toContain('实际缺口只会更多');
    expect(d.note).toContain('崩溃恢复行');
  });

  it('F-2 gapSec **键缺失**（历史/半截账）⇒ 说清键缺失、不等于 0，不与「记为 0」混同', () => {
    const d = of({ splice: true, segments: [SEG1, SEG2] });
    expect(d.text).toBe('已拼接（2 段）');
    expect(d.type).toBe('info');
    expect(d.note).toContain('integrity.gapSec 键');
    expect(d.note).not.toContain('记为 0');
    expect(d.note).toContain('不等于没有缺口');
  });

  it('缺口已知 > 0 且账里有未知对 ⇒ 数值 + 下界语并列（下界语只在 note，徽标 text 不变）', () => {
    // 3 段 2 对：前一段缺 endWallMs（该对未知）、后一对已知 4s ⇒ 报出的 4.0s 只是下界
    const mixed = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 0, packetSec: 9, endReason: 'boot-repair', legStartMs: 0, offsetSec: 0 },
      { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 0, packetSec: 0, endReason: 'boot-repair', endWallMs: 15_000, offsetSec: 9 },
      { index: 3, rawPath: 'D:/r/a.seg3.raw.wav', wallSec: 8, packetSec: 7, endReason: 'call-end', legStartMs: 19_000, endWallMs: 27_000, offsetSec: 9 },
    ];
    const d = of({ splice: true, gapSec: 4, segments: mixed });
    expect(d.text).toBe('已拼接（3 段·缺 4.0s）'); // 下界限定不进 text（F-3 裁决）
    expect(d.note).toContain('缺口共 4.0 秒');
    expect(d.note).toContain('实际缺口只会更多');
  });

  it('脏账兜底：splice=true 却只有一段（无相邻对）⇒ 不谈缺口总秒数，不编造', () => {
    const d = of({ splice: true, gapSec: 0, segments: [SEG1] });
    expect(d.text).toBe('已拼接（1 段）');
    expect(d.note).toContain('没有相邻段对');
  });

  it('F-1 段账不可核验 ⇒ 「段数未记录」+ warning + note **逐字等于单源常量**（弹窗空态同一串）', () => {
    const d = of({ splice: true, gapSec: 5, segments: [] });
    expect(d.text).toBe('已拼接（段数未记录·缺 5.0s）');
    expect(d.type).toBe('warning');
    expect(d.note).toBe(SPLICE_LEDGER_UNREADABLE_NOTE);
    expect(SPLICE_LEDGER_UNREADABLE_NOTE).toContain('缺失或损坏');
    expect(SPLICE_LEDGER_UNREADABLE_NOTE).toContain('主档 SHA-256');
    expect(SPLICE_LEDGER_UNREADABLE_NOTE).toContain('采集日志');
  });

  it('与 truncated/collectorDiedEarly **并存不混淆**：徽标文本不出现「截断」字样（独立面）', () => {
    const d = of({
      splice: true,
      gapSec: 4,
      truncated: true,
      collectorDiedEarly: true,
      repaired: true,
      segments: [SEG1, SEG2],
    });
    expect(d.text).not.toContain('截断');
    expect(d.text).toContain('已拼接');
  });

  it('有音频段数不等于段数时如实写进 note（断成 2 段、只 1 段有音频）', () => {
    const d = of({
      splice: true,
      gapSec: 1,
      segments: [SEG1, { index: 2, rawPath: null, wallSec: 0.8, packetSec: 0, endReason: 'device-lost', legStartMs: 133_000, endWallMs: 133_800, offsetSec: 130 }],
    });
    expect(d.note).toContain('断成 2 段');
    expect(d.note).toContain('其中 1 段有音频');
  });
});

describe('spliceGapMarkers · 缺口标记（位置可画就画、时长不知道就说不知道）', () => {
  it('正常拼接：标记落在后段 offsetSec，缺口=前段 endWallMs→后段 legStartMs，前后 endReason 文案齐备', () => {
    const ms = spliceGapMarkers(parseSpliceLedger(j({ splice: true, gapSec: 12.3, segments: [SEG1, SEG2] }))!);
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({
      atSec: 130,
      gapSec: 12.3,
      gapComplete: true,
      beforeReason: '设备失联（USB 断连）',
      afterReason: '通话正常挂断',
      nextIndex: 2,
      boundaries: 1,
    });
    expect(gapMarkerText(ms[0])).toBe('缺口 12.3s 无音频');
    const note = gapMarkerNote(ms[0]);
    expect(note).toContain('设备失联（USB 断连）');
    expect(note).toContain('通话正常挂断');
    expect(note).toContain('时间跳变');
    expect(note).not.toContain('连续中断'); // 单处边界，不加合并说明
  });

  it('boot 恢复行缺段时间戳：标记**照落在音频位置**，时长 null（说「未记录」，不猜 0）', () => {
    const ms = spliceGapMarkers(parseSpliceLedger(j({ splice: true, gapSec: 0, segments: [SEG1, SEG_BOOT] }))!);
    expect(ms).toHaveLength(1);
    expect(ms[0].atSec).toBe(130);
    expect(ms[0].gapSec).toBeNull();
    expect(ms[0].gapComplete).toBe(false);
    expect(gapMarkerText(ms[0])).toBe('缺口时长未记录（该行缺少段墙钟时间戳）');
    expect(gapMarkerNote(ms[0])).toContain('启动时按已落盘分段恢复');
  });

  it('offsetSec 缺失（全空/半截账）⇒ 位置未知就不落标记（不画到 0 秒处假装缺口在那儿）', () => {
    const segs = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 5, packetSec: 4.5, endReason: 'device-lost', endWallMs: 5000 },
      { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 3, packetSec: 2.5, endReason: 'call-end', legStartMs: 9000 },
    ];
    expect(spliceGapMarkers(parseSpliceLedger(j({ splice: true, segments: segs }))!)).toEqual([]);
  });

  it('同一音频位置的多个边界合并：缺口求和 + boundaries 计数（中间夹零音频段时不把 1 处说成 2 处）', () => {
    const segs = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 10, packetSec: 9, endReason: 'device-lost', legStartMs: 0, endWallMs: 10_000, offsetSec: 0 },
      // 第二路仍没产字节（packetSec 0）⇒ 它的 offsetSec 与第三段相同（同一边界）
      { index: 2, rawPath: null, wallSec: 2, packetSec: 0, endReason: 'device-lost', legStartMs: 13_000, endWallMs: 15_000, offsetSec: 9 },
      { index: 3, rawPath: 'D:/r/a.seg3.raw.wav', wallSec: 8, packetSec: 7, endReason: 'call-end', legStartMs: 19_000, endWallMs: 27_000, offsetSec: 9 },
    ];
    const ms = spliceGapMarkers(parseSpliceLedger(j({ splice: true, gapSec: 7, segments: segs }))!);
    expect(ms).toHaveLength(1);
    expect(ms[0].boundaries).toBe(2);
    expect(ms[0].atSec).toBe(9);
    expect(ms[0].gapSec).toBe(7); // 3s + 4s
    expect(ms[0].gapComplete).toBe(true);
    expect(ms[0].beforeReason).toBe('设备失联（USB 断连）'); // 合并后仍取最前一段的结束原因
    expect(ms[0].afterReason).toBe('通话正常挂断'); // 取最后一段
    expect(gapMarkerNote(ms[0])).toContain('连续中断 2 次');
  });

  it('部分时段已记录 ⇒ 数值明说是下界（「至少 X」），不把部分和冒充整段缺失', () => {
    // 防御性形状（在途件并入通常落在账尾，此为中间段缺时间戳的情形）：该边界的一对未知，
    // 另一对已知 ⇒ 数值只作下界，gapComplete=false 明说「部分未记录」。
    const segs = [
      { index: 1, rawPath: 'D:/r/a.raw.wav', wallSec: 10, packetSec: 9, endReason: 'device-lost', legStartMs: 0, endWallMs: 10_000, offsetSec: 0 },
      // 第二段缺 legStartMs，但 endWallMs 在 ⇒ 前一对未知、后一对已知 4s
      { index: 2, rawPath: 'D:/r/a.seg2.raw.wav', wallSec: 5, packetSec: 0, endReason: 'boot-repair', endWallMs: 15_000, offsetSec: 9 },
      { index: 3, rawPath: 'D:/r/a.seg3.raw.wav', wallSec: 8, packetSec: 7, endReason: 'call-end', legStartMs: 19_000, endWallMs: 27_000, offsetSec: 9 },
    ];
    const ms = spliceGapMarkers(parseSpliceLedger(j({ splice: true, segments: segs }))!);
    expect(ms).toHaveLength(1);
    expect(ms[0].gapComplete).toBe(false);
    expect(ms[0].gapSec).toBe(4);
    expect(ms[0].boundaries).toBe(2);
    expect(gapMarkerText(ms[0])).toBe('缺口至少 4.0s（部分时段未记录）');
  });

  it('单段账（不该有标记）与空账 ⇒ 空数组', () => {
    expect(spliceGapMarkers({ segments: [], ledgerReadable: false, segmentCount: null, withAudioCount: null, gapSec: null, gapLowerBound: false })).toEqual([]);
  });
});

describe('gapInsertBefore · 缺口行插位（排序规则单点，组件不得自判先后）', () => {
  const m = (atSec: number): SpliceGapMarker => ({
    atSec, gapSec: 1, gapComplete: true, beforeReason: '', afterReason: '', nextIndex: 1, boundaries: 1,
  });

  it('缺口插在「首个起点 ≥ 缺口位置」的行之前（该行正是缺口之后第一句）', () => {
    const s = gapInsertBefore([0, 10, 20], [m(10)]);
    expect(s.before.map((a) => a.map((x) => x.atSec))).toEqual([[], [10], []]);
    expect(s.tail).toEqual([]);
  });

  it('缺口位置恰等于行起点 ⇒ 在该行之前（不是之后）', () => {
    expect(gapInsertBefore([0, 10], [m(0)]).before.map((a) => a.length)).toEqual([1, 0]);
  });

  it('缺口落在两行之间 ⇒ 归到后一行之前', () => {
    expect(gapInsertBefore([0, 10, 20], [m(12)]).before.map((a) => a.map((x) => x.atSec))).toEqual([[], [], [12]]);
  });

  it('缺口在末行之后 ⇒ tail（追加到正文末尾，不丢）', () => {
    const s = gapInsertBefore([0, 10], [m(99)]);
    expect(s.before.flat()).toEqual([]);
    expect(s.tail.map((x) => x.atSec)).toEqual([99]);
  });

  it('传入顺序不受约束（内部升序）：乱序进来仍按位置落位；同一行之前可落多处', () => {
    const s = gapInsertBefore([0, 10, 20], [m(20), m(5), m(10)]);
    expect(s.before.map((a) => a.map((x) => x.atSec))).toEqual([[], [5, 10], [20]]);
    expect(s.tail).toEqual([]);
    // 每处缺口都落在「首个起点 ≥ 它」的那一行之前（不越位）
    expect(s.before.flat().map((x) => x.atSec)).toEqual([5, 10, 20]);
  });

  it('无缺口 / 无行 ⇒ 全空（调用方据此短路，不出空行）', () => {
    expect(gapInsertBefore([0, 10], [])).toEqual({ before: [[], []], tail: [] });
    expect(gapInsertBefore([], [m(1)])).toEqual({ before: [], tail: [m(1)] });
  });
});

describe('gapEvidenceText · 证据条缺口格（null＝没有缺口就不出这一格）', () => {
  const mk = (marks: Array<Partial<SpliceGapMarker>>): SpliceGapMarker[] =>
    marks.map((m) => ({
      atSec: 0, gapSec: null, gapComplete: false, beforeReason: '', afterReason: '', nextIndex: 1, boundaries: 1, ...m,
    }));

  it('无缺口 ⇒ null', () => {
    expect(gapEvidenceText([])).toBeNull();
  });

  it('全部已知 ⇒ 处数 + 秒数求和', () => {
    expect(gapEvidenceText(mk([{ gapSec: 12.3, gapComplete: true }, { atSec: 90, gapSec: 7, gapComplete: true, nextIndex: 3 }])))
      .toBe('2 处 · 共 19.3s');
  });

  it('一处都没有时长 ⇒ 说「未记录」，不写 0', () => {
    expect(gapEvidenceText(mk([{}]))).toBe('1 处 · 缺口时长未记录');
  });

  it('部分已知 ⇒ 明说是下界（不把部分和冒充整段缺失）', () => {
    expect(gapEvidenceText(mk([{ gapSec: 4, gapComplete: true }, { atSec: 90, nextIndex: 3 }])))
      .toBe('2 处 · 共 4.0s（部分时段未记录，实为下界）');
  });
});

describe('诊断区单元格文案（缺失说「未记账/未测」，不拿 0 冒充已知）', () => {
  const seg = (over: Partial<SpliceSegmentView>): SpliceSegmentView => ({
    index: 1, rawPath: null, rawName: null, audioSec: 0, wallSec: 0, voicedSec: null,
    offsetSec: null, gapAfterSec: null, endReason: '结束原因未记录', bytes: null, ...over,
  });

  it('音频格：0 ⇒ 「无音频」（这一路没产出任何音频，不是「0 秒的音频」）', () => {
    expect(segmentAudioCellText(seg({ audioSec: 130 }))).toBe('130.0s');
    expect(segmentAudioCellText(seg({ audioSec: 0 }))).toBe('无音频');
  });

  it('墙钟格：0 ⇒ 「未记账或不足 0.1s」（后端在途件并入时本就不写段墙钟）', () => {
    expect(segmentWallCellText(seg({ wallSec: 131.5 }))).toBe('131.5s');
    expect(segmentWallCellText(seg({ wallSec: 0 }))).toBe('未记账或不足 0.1s');
  });

  it('有声格：null ⇒ 「未测」（没跑过检测 ≠ 全程无声）', () => {
    expect(segmentVoicedCellText(seg({ voicedSec: 60.2 }))).toBe('60.2s');
    expect(segmentVoicedCellText(seg({ voicedSec: null }))).toBe('未测');
  });

  it('段后缺口格：末段「—」／时间戳不全「未记录」／已知「缺 X.Xs」', () => {
    expect(segmentGapCellText(seg({ gapAfterSec: null }), true)).toBe('—');
    expect(segmentGapCellText(seg({ gapAfterSec: null }), false)).toBe('未记录');
    expect(segmentGapCellText(seg({ gapAfterSec: 12.3 }), false)).toBe('缺 12.3s');
  });
});

describe('SPLICE_NO_SILENCE_NOTE · 同一句话一个出处', () => {
  it('常量本体与三个引用面（徽标/缺口说明/在采盲区）逐字一致', () => {
    expect(SPLICE_NO_SILENCE_NOTE).toBe('中断期间没有音频、不补静音');
    const led = parseSpliceLedger(j({ splice: true, gapSec: 12.3, segments: [SEG1, SEG2] }))!;
    expect(spliceDisplay(led).note).toContain(SPLICE_NO_SILENCE_NOTE);
    expect(gapMarkerNote(spliceGapMarkers(led)[0])).toContain(SPLICE_NO_SILENCE_NOTE);
    expect(captureLiveDisplay({ blind: true, sealedSegments: 0, restartAttempts: 0 })!.note).toContain(SPLICE_NO_SILENCE_NOTE);
  });
});

describe('captureLiveDisplay · 在采侧（盲区优先于续录态）', () => {
  const base = { blind: false, sealedSegments: 0, restartAttempts: 0 };

  it('正常单路 ⇒ null（不产生「一切正常」这种假徽标）', () => {
    expect(captureLiveDisplay(base)).toBeNull();
  });

  it('盲区（无成因）⇒ warning「采集盲区：等待设备重连」，note 说清后续动作与不补静音', () => {
    const d = captureLiveDisplay({ ...base, blind: true })!;
    expect(d.text).toBe('采集盲区：等待设备重连');
    expect(d.type).toBe('warning');
    expect(d.note).toContain('不补静音');
    expect(d.note).toContain('额度用尽');
  });

  it('盲区成因按事件值如实上屏（设备失联 / 采集进程已退出）', () => {
    expect(captureLiveDisplay({ ...base, blind: true, blindReason: 'device-lost' })!.text).toBe('采集盲区（设备失联）：等待设备重连');
    expect(captureLiveDisplay({ ...base, blind: true, blindReason: 'collector-dead' })!.text).toBe('采集盲区（采集进程已退出）：等待设备重连');
    expect(captureLiveDisplay({ ...base, blind: true, blindReason: 'weird' })!.text).toBe('采集盲区：等待设备重连');
  });

  it('盲着的时候不说「已续录」（否则会让人以为此刻在录）', () => {
    const d = captureLiveDisplay({ blind: true, sealedSegments: 2, restartAttempts: 1 })!;
    expect(d.text).not.toContain('已续录');
    expect(d.text).toContain('采集盲区');
  });

  it('F-5 giveUp：盲区文案收敛为「额度已用尽、不再重试」，不再承诺「等待设备重连」', () => {
    const d = captureLiveDisplay({ ...base, blind: true, sealedSegments: 2, restartAttempts: 3, giveUp: true })!;
    // 盲区优先于续录态在 giveUp 下不破：仍不得出现「已续录」
    expect(d.text).not.toContain('已续录');
    expect(d.text).toContain('采集盲区');
    expect(d.text).toContain('重启额度已用尽');
    expect(d.text).not.toContain('等待设备重连');
    expect(d.type).toBe('warning');
    expect(d.note).toContain('不会再尝试续录');
    expect(d.note).toContain(SPLICE_NO_SILENCE_NOTE);
  });

  it('F-5 giveUp 成因前缀照旧如实上屏；giveUp 缺席/为假时旧文案逐字不变', () => {
    expect(captureLiveDisplay({ ...base, blind: true, giveUp: true, blindReason: 'device-lost' })!.text)
      .toBe('采集盲区（设备失联）：重启额度已用尽，不再重试');
    expect(captureLiveDisplay({ ...base, blind: true, giveUp: true, blindReason: 'collector-dead' })!.text)
      .toBe('采集盲区（采集进程已退出）：重启额度已用尽，不再重试');
    expect(captureLiveDisplay({ ...base, blind: true, blindReason: 'weird' })!.text)
      .toBe('采集盲区：等待设备重连'); // giveUp 缺席 ⇒ 旧行为逐字不变
    expect(captureLiveDisplay({ ...base, blind: true, giveUp: false })!.text)
      .toBe('采集盲区：等待设备重连');
  });

  it('F-5 giveUp 只在盲区分支被消费：非盲时不产生徽标、也不把续录态改说成额度用尽', () => {
    expect(captureLiveDisplay({ ...base, giveUp: true })).toBeNull();
    // 非盲的续录态不因 giveUp 变脸（giveUp 是盲区专属收敛）
    expect(captureLiveDisplay({ ...base, sealedSegments: 1, restartAttempts: 3, giveUp: true })!.text)
      .toBe('已续录（定格 1 段·重启 3 次）');
  });

  it('续录态（定格段/重启次数）⇒ info 徽标，两个计数按实际组合', () => {
    expect(captureLiveDisplay({ ...base, sealedSegments: 1, restartAttempts: 1 })!.text).toBe('已续录（定格 1 段·重启 1 次）');
    expect(captureLiveDisplay({ ...base, sealedSegments: 2, restartAttempts: 0 })!.text).toBe('已续录（定格 2 段）');
    expect(captureLiveDisplay({ ...base, sealedSegments: 0, restartAttempts: 1 })!.text).toBe('已续录（定格 0 段·重启 1 次）');
    expect(captureLiveDisplay({ ...base, sealedSegments: 1, restartAttempts: 1 })!.type).toBe('info');
  });

  it('脏计数（NaN/负）不产生假徽标', () => {
    expect(captureLiveDisplay({ ...base, sealedSegments: Number.NaN, restartAttempts: Number.NaN })).toBeNull();
    expect(captureLiveDisplay({ ...base, sealedSegments: -3, restartAttempts: -1 })).toBeNull();
  });
});

describe('captureRestartText · 重启结局一句话（横幅与告警共用同一串）', () => {
  it('成功 ⇒ 段号 + 剩余额度，不挂「额度用尽」尾巴（剩余 0 也是成功）', () => {
    expect(captureRestartText({ segment: 2, ok: true, attemptsLeft: 2 })).toBe('已自动重启续录（第 2 段，剩余额度 2）');
    expect(captureRestartText({ segment: 3, ok: true, attemptsLeft: 0 })).toBe('已自动重启续录（第 3 段，剩余额度 0）');
  });

  it('失败 ⇒ 如实说失败；额度还有就不加戏，额度用尽才补「不再重试」的下一步', () => {
    expect(captureRestartText({ segment: 2, ok: false, attemptsLeft: 2 })).toBe('自动重启失败（第 2 段，剩余额度 2）');
    const last = captureRestartText({ segment: 4, ok: false, attemptsLeft: 0 });
    expect(last).toContain('自动重启失败（第 4 段，剩余额度 0）');
    expect(last).toContain('额度用尽');
    expect(last).toContain('挂断按已封存的段封存');
  });

  it('F-4 给了 serial ⇒ 带设备前缀（多设备各启一路时能分清是哪一路）；成败两条都带', () => {
    expect(captureRestartText({ serial: 'R5CN90784DH', segment: 2, ok: true, attemptsLeft: 2 }))
      .toBe('R5CN90784DH：已自动重启续录（第 2 段，剩余额度 2）');
    expect(captureRestartText({ serial: 'R5CN90784DH', segment: 2, ok: false, attemptsLeft: 0 }))
      .toContain('R5CN90784DH：自动重启失败（第 2 段，剩余额度 0）');
  });

  it('F-4 serial 脏值（空串/空白/非串/缺失）⇒ 退化为无前缀，不产生「:」开头的空点名', () => {
    for (const serial of [undefined, null, '', '   ', 7 as unknown as string]) {
      expect(captureRestartText({ serial, segment: 2, ok: true, attemptsLeft: 2 })).toBe('已自动重启续录（第 2 段，剩余额度 2）');
    }
    // 有值但带空白 ⇒ 去掉空白再用（别把空格带进文案）
    expect(captureRestartText({ serial: ' R5CN90784DH ', segment: 2, ok: true, attemptsLeft: 2 }))
      .toMatch(/^R5CN90784DH：/);
  });

  it('脏值（NaN/负段号）不产生 NaN 上屏', () => {
    expect(captureRestartText({ segment: Number.NaN, ok: false, attemptsLeft: Number.NaN })).toBe('自动重启失败（第 1 段，剩余额度 0）：额度用尽，本通剩余部分不再重试，挂断按已封存的段封存');
    expect(captureRestartText({ segment: -5, ok: true, attemptsLeft: -1 })).toBe('已自动重启续录（第 1 段，剩余额度 0）');
  });
});

describe('SPLICE_FORENSIC_NOTE · 取证提示（D7-6A 偏离 B 的对外说法）', () => {
  it('必须点名「按 raw_path 重算必不匹配」且明说不是篡改，并给出两条正确取证件', () => {
    expect(SPLICE_FORENSIC_NOTE).toContain('必不匹配');
    expect(SPLICE_FORENSIC_NOTE).toContain('不代表被篡改');
    expect(SPLICE_FORENSIC_NOTE).toContain('integrity.segments');
    expect(SPLICE_FORENSIC_NOTE).toContain('主档 SHA-256');
  });
});

describe('D7-6B 接线守卫（readSrc；零 IO、不起组件）', () => {
  // D8-1（2026-09-24）：复核载体由弹窗改全页工作区（CallRecordingReviewDialog 退役删除），
  // 本块原钉 `dialog` 消费者的各条一律**改对象为 ws（CallRecordingWorkspace）而意图不变**——
  // 「一次解析两处消费 / 位置键 / 诚实空态 / 取证提示」这些不变量跟着能力走，不随载体死。
  const mod = readSrc('src/callAudio/spliceDisplay.ts');
  const page = readSrc('src/components/CallRecordingsPage.vue');
  const ws = readSrc('src/components/CallRecordingWorkspace.vue');
  const timeline = readSrc('src/components/CallTranscriptTimeline.vue');
  const store = readSrc('src/stores/callRecordings.ts');

  it('拼接判据单源：`splice === true` 只在 spliceDisplay.ts 出现（组件/store 零判据，不许各写一份）', () => {
    expect(mod).toContain('it.splice !== true');
    for (const [name, src] of [['CallRecordingsPage', page], ['Workspace', ws], ['Timeline', timeline], ['store', store]] as const) {
      expect(plain(src), name).not.toMatch(/splice\s*===\s*true/);
      expect(plain(src), name).not.toMatch(/segments\.length\s*[>=]{1,2}\s*2/);
    }
  });

  it('文案单源：三个组件都不重写「不补静音/缺口未记录/时间跳变/段账缺失」等句子，只转发纯函数出口', () => {
    for (const [name, src] of [['page', page], ['workspace', ws], ['timeline', timeline]] as const) {
      expect(plain(src), name).not.toContain('不补静音');
      expect(plain(src), name).not.toContain('缺口时长未记录');
      expect(plain(src), name).not.toContain('未定义的结束原因');
      // F-1 扩射程：这两句此前各自被手写第二份（弹窗空态首句 / 打印头第三措辞）
      expect(plain(src), name).not.toContain('缺失或损坏');
      expect(plain(src), name).not.toContain('时间跳变');
      expect(plain(src), name).not.toContain('实际缺口只会更多');
    }
    // 时间轴出件行与宿主空态引常量本身（同一句话一个出处，而非就地重写一遍）
    expect(timeline).toContain('SPLICE_NO_SILENCE_NOTE');
    expect(timeline).toContain('SPLICE_TIME_JUMP_NOTE');
    expect(ws).toContain('SPLICE_LEDGER_UNREADABLE_NOTE');
    expect(mod).toContain("export const SPLICE_NO_SILENCE_NOTE = '中断期间没有音频、不补静音'");
    expect(mod).toContain('export const SPLICE_TIME_JUMP_NOTE =');
    expect(mod).toContain('export const SPLICE_LEDGER_UNREADABLE_NOTE =');
    // 常量本体在模块内只有一处字面量（引常量 vs 抄一遍：抄就会让计数 >1）
    const hit = (src: string, s: string) => src.split(s).length - 1;
    expect(hit(mod, SPLICE_TIME_JUMP_NOTE)).toBe(1);
    expect(hit(mod, SPLICE_NO_SILENCE_NOTE)).toBe(1);
  });

  it('F-1（D8-1 修复轮）载体对齐：代码面零「复核弹窗」（防复苏）且指路区名与工作区实际块名逐字同', () => {
    // 弹窗载体已退役改全页工作区：文案里指向的区/块名必须跟着载体走，
    // 只做「弹窗→工作区」四字替换而区名不改＝假指路（N-3 口径）。
    expect(plain(mod), 'spliceDisplay').not.toContain('复核弹窗');
    expect(plain(mod), 'spliceDisplay').not.toContain('ReviewDialog');
    // 指路落点与工作区 h4 / 折叠区标题同名（改名要两处一起改，不许单侧漂移）
    expect(SPLICE_LEDGER_UNREADABLE_NOTE).toContain('完整性与证据固定');
    expect(ws).toContain('完整性与证据固定');
    expect(captureLiveDisplay({ blind: false, sealedSegments: 1, restartAttempts: 1 })!.note)
      .toContain('复核工作区的「采集分段诊断」');
    expect(ws).toContain('采集分段诊断');
  });

  it('F-6 值集单源：模块引后端类型、不再就地声明第二份联合（跨源交叉由 Record 标注编译期拦）', () => {
    expect(plain(mod)).toContain("import type { CallRecordingSegmentEndReason } from '../db/types'");
    expect(plain(mod)).not.toContain('export type SegmentEndReason =');
    expect(mod).toContain('Record<CallRecordingSegmentEndReason, string>');
    // 组件/store 也不许自带第二份值集
    for (const [name, src] of [['page', page], ['workspace', ws], ['timeline', timeline]] as const) {
      expect(plain(src), name).not.toContain("'boot-repair'");
      expect(plain(src), name).not.toContain('SegmentEndReason');
    }
  });

  it('F-8 诊断表行 key＝位置键（脏账重复段号不会撞 key；parse 只补缺失段号不去重）', () => {
    expect(ws).not.toContain(':key="s.index"');
    expect(ws).toContain('segKey(si)');
    expect(ws).toMatch(/function segKey\([\s\S]{0,120}seg-\$\{i\}/);
  });

  it('列表行：徽标来自 spliceDisplayOf，且在**时长列**独立成面（不与 ⚠ 完整性串混在一处）', () => {
    expect(page).toContain('spliceDisplayOf(row.integrity_json)');
    expect(page).toContain('cr-splice-tag');
    // 徽标自成一面：既不在 ⚠ 那串的 el-tooltip 里，也不并进标题文案
    expect(page).toMatch(/spliceOf\(row\)[\s\S]{0,200}class="cr-splice-tag"/);
  });

  it('复核工作区（D8-1 新载体）：顶栏徽标 + 诊断区（逐段表/取证提示/诚实空态）三件齐备', () => {
    expect(ws).toContain('parseSpliceLedger(row.value.integrity_json)');
    expect(ws).toContain('spliceDisplay(spliceLedger.value)');
    expect(ws).toContain('SPLICE_FORENSIC_NOTE');
    expect(ws).toContain('crw-splice');
    expect(ws).toContain('crw-splice-empty');
    expect(ws).toContain('segmentGapCellText(');
    expect(ws).toContain('v-for="(s, si) in spliceLedger.segments"');
  });

  it('时间轴：缺口标记消费 spliceGapMarkers，分隔行可点即真 seek（复用既有 seekTo 单点）', () => {
    expect(timeline).toContain('spliceGapMarkers(');
    expect(timeline).toContain('gapMarkerText(');
    expect(timeline).toContain('gapMarkerNote(');
    expect(timeline).toContain('gapEvidenceText(');
    // 插位排序规则不自判：调 spliceDisplay.gapInsertBefore（单一出处，组件只插行）
    expect(timeline).toContain('gapInsertBefore(');
    expect(timeline).toContain('onGapClick');
    expect(timeline).toMatch(/function onGapClick[\s\S]{0,200}seekTo\(/);
    expect(timeline).toContain('ttl-gap');
    // 出件不藏洞：缺口分隔行的打印规则与打印头缺口行都存在
    expect(timeline).toContain('body.print-timeline .ttl-gap');
    expect(timeline).toContain('采集中断：');
  });

  it('迷你图重绘签名含缺口数（数据变了必须重绘，否则画布残留旧几何）', () => {
    expect(timeline).toContain('gapMarks.value.length');
    expect(timeline).toContain('MINI_COLORS.gapMark');
  });

  it('在采侧：四字段经 captureLiveDisplay 转发，重启结局行走 captureRestartText（同一文案出处）', () => {
    expect(store).toContain('captureLiveDisplay(');
    expect(store).toContain('captureRestartText(');
    expect(store).toContain('sealedSegments');
    expect(store).toContain('restartAttempts');
    // F-5：giveUp 由后端 state 原样透传（渲染层不得自己推）
    expect(store).toContain('giveUp: a.giveUp === true');
    expect(page).toContain('activeLiveHint(');
    expect(page).toContain('store.restartLine');
    expect(page).toContain('restartFailed');
    // 四字段消费落在在采横幅内（盲区/续录徽标），不是首页/别的页面
    expect(page).toMatch(/cr-banner[\s\S]*?liveHint\(a\)[\s\S]*?store\.restartLine/);
  });

  it('F-5 红线：重启上限常量定义唯一 + 渲染层组件面禁名 + 全渲染层禁数字就地推导', () => {
    // a56ee05（D13-6 白屏修复）起常量**刻意**住在 `spliceDisplay`：纯函数、零 Node 依赖，
    // 渲染层 store 可安全 import（从 callAudioService 引会带上 node:path，vite 外部化后白屏）。
    // 故红线改对象、意图不变——防的始终是「渲染层复制数字就地推导额度」：
    //   ① 定义唯一：`export const RESTART_MAX_ATTEMPTS = <数字>` 在模块内恰好 1 次（第二份定义即第二出处）；
    //   ② store：允许 import/使用，但不得自声明第二份定义，且不得用数字字面量判额度；
    //   ③ page/ws/timeline 三个组件：常量名连代码面都不许出现（它们只消费后端派生的 giveUp），
    //      且同样不得用数字字面量就地推导。
    // （用 plain 去注释：注释里点名该常量是「指路」，不是第二出处——本文件同款先例）
    expect(plain(mod).match(/export const RESTART_MAX_ATTEMPTS = \d+/g)).toHaveLength(1);

    const storePlain = plain(store);
    expect(storePlain).not.toContain('const RESTART_MAX_ATTEMPTS'); // 禁自声明第二定义
    expect(storePlain).not.toMatch(/restartAttempts\s*(?:>=|>|===|==)\s*\d/); // 禁数字就地推导

    for (const [name, src] of [['page', page], ['workspace', ws], ['timeline', timeline]] as const) {
      expect(plain(src), name).not.toContain('RESTART_MAX_ATTEMPTS');
      // 不得用「重启次数 ≥ 数字」自己判额度用尽（数字即第二出处）
      expect(plain(src), name).not.toMatch(/restartAttempts\s*(?:>=|>|===|==)\s*\d/);
    }
  });

  it('事件订阅可退订契约不破：capture-blind/capture-restart 走既有 attach/detach 单门（不加新监听）', () => {
    expect(store).toContain("case 'capture-blind':");
    expect(store).toContain("case 'capture-restart':");
    // 订阅仍是唯一一门：全仓渲染层只此一处 onCallRecordingEvent
    expect(page).not.toContain('onCallRecordingEvent');
    expect(ws).not.toContain('onCallRecordingEvent');
    expect(timeline).not.toContain('onCallRecordingEvent');
  });

  it('媒体 URL 红线不破：D7-6B/D8-1 零新增手拼 file:// / appmedia://', () => {
    for (const [name, src] of [['page', page], ['workspace', ws], ['timeline', timeline]] as const) {
      expect(src, name).not.toMatch(/['"`]file:\/\//);
      expect(src, name).not.toMatch(/['"`]appmedia:\/\//);
    }
  });
});