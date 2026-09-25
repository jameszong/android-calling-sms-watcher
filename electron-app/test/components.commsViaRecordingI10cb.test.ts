/**
 * ⑩cB 录音归案⇒通话传导·前端呈现守卫
 *
 * 两层：
 *  1. commCallBadges 表驱动动态单测——**分支顺序硬约束**（先判 via_recording、
 *     再落 party 空态）：via_recording=true 且 party_name 空的派生行必须出中性
 *     「经录音」，**不得**落「未绑定」类待认领兜底或旧空徽标；非派生行原形态逐字不变。
 *  2. readSrc 静态守卫（components.documentsGroupedView.test.ts 先例；零 IO、不起组件）——
 *     CaseWorkspace 通话行确实消费该函数（旧单枚 party 徽标不复活）、sms/mms 的
 *     「未绑定」兜底未被顺手改动、T-5 复核对话框 current-row 走 store 既有读且零新取数。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VIA_RECORDING_LABEL, commCallBadges } from '../src/components/caseDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('commCallBadges · 通话行归属徽标（⑩cB 顺序硬约束）', () => {
  it('via_recording=true + party_name 空（null/undefined/空串/空白）→ 只出「经录音」，不出空徽标也不出「未绑定」', () => {
    for (const party of [null, undefined, '', '   ']) {
      const badges = commCallBadges({ via_recording: true, party_name: party });
      expect(badges).toEqual([{ text: VIA_RECORDING_LABEL, type: 'info' }]);
      expect(badges.some((b) => b.text.includes('未绑定'))).toBe(false);
    }
  });

  it('via_recording=true + party_name 有值 → 当事人徽标原形态原位置在前，「经录音」轻徽标追加在后', () => {
    expect(commCallBadges({ via_recording: true, party_name: '张三' })).toEqual([
      { text: '张三', type: 'success' },
      { text: VIA_RECORDING_LABEL, type: 'info' },
    ]);
  });

  it('via_recording=false（后端号码径显式不标）+ party 有值 → 单枚 success 当事人徽标（原形态）', () => {
    expect(commCallBadges({ via_recording: false, party_name: '李四' })).toEqual([
      { text: '李四', type: 'success' },
    ]);
  });

  it('via_recording 假/缺省 + party 空 → 原兜底不变：单枚空文案 success 徽标（不得冒出「经录音」）', () => {
    for (const via of [false, undefined, null]) {
      expect(commCallBadges({ via_recording: via, party_name: null })).toEqual([
        { text: '', type: 'success' },
      ]);
    }
  });

  it('文案单一出处：VIA_RECORDING_LABEL 为中性「经录音」，不含当事人/绑定字样', () => {
    expect(VIA_RECORDING_LABEL).toBe('经录音');
    expect(VIA_RECORDING_LABEL).not.toMatch('绑定');
  });
});

describe('CaseWorkspace · 通话行消费 commCallBadges（静态钉）', () => {
  const src = readSrc('src/components/CaseWorkspace.vue');
  const callsBlock = src.slice(src.indexOf('class="sec-h">通话'), src.indexOf('class="sec-h">通话录音'));

  it('通话行徽标改由 commCallBadges 驱动；旧单枚 party 徽标写法不在通话段复活', () => {
    expect(callsBlock).toContain('commCallBadges(r)');
    expect(callsBlock).not.toMatch(/<el-tag size="small" type="success" effect="plain">\{\{ str\(r, 'party_name'\) \}\}<\/el-tag>/);
    expect(src).toContain("commCallBadges,");
  });

  it('通话段空态文案不再宣称「绑号无通话」（收口 C-1：⑩c 传导后通话可经录音关联出现；'
    + '⑩c-1B 收口 C-2 扩「经法院」——法院绑号通话同样进此段，D-2.3 精确串同步）', () => {
    expect(callsBlock).toContain('暂无通话记录（绑号/经录音/经法院归案）');
    expect(callsBlock).not.toContain('当事人绑号无通话记录');
  });

  it('「未绑定」兜底仍只在短信/彩信两处原样存在（本卡禁顺手改；通话派生行走徽标函数不进该兜底）', () => {
    const fallbacks = src.match(/\|\| '未绑定'/g) ?? [];
    expect(fallbacks).toHaveLength(2);
  });

  it('录音行归属徽标原形态不动（via_recording 只属通话投影，录音段不得引入）', () => {
    const recBlock = src.slice(src.indexOf('class="sec-h">通话录音'), src.indexOf('class="sec-h">短信'));
    expect(recBlock).not.toContain('commCallBadges');
    expect(recBlock).not.toContain('via_recording');
  });
});

describe('复核宿主（D8-1 起=CallRecordingWorkspace） · T-5 current-row 廉价传参（静态钉，改对象保意图）', () => {
  const src = readSrc('src/components/CallRecordingWorkspace.vue');

  it('CasePickerField 传入 :current-row，行取自 cases store 既有全量读', () => {
    expect(src).toContain('<CasePickerField v-model="caseId" :current-row="pickerCurrentRow" />');
    expect(src).toContain('casesStore.caseSelectRows.find(');
  });

  it('零新取数：本组件不得调 loadCaseSelectRows / searchCaseOptions（宿主页 onMounted 已加载）', () => {
    expect(src).not.toContain('loadCaseSelectRows');
    expect(src).not.toContain('searchCaseOptions');
    expect(src).not.toContain('electronAPI');
  });
});
