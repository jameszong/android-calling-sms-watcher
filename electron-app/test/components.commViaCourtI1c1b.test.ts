/**
 * ⑩c-1B 号码级法院绑定·前端守卫（⑩cB/⑩-0B readSrc 静态先例 + 动态表驱动两层；零 IO 不起组件）
 *
 * 钉四组回归：
 *  1. commCallBadges via_court 分支——**分支顺序硬约束（负向钉）**：绑号(party) 原形态、
 *     via_recording、via_court 三判各先、空态兜底必须最后（源码位置序断言）；
 *     法院独占行只出中性「经法院（法院名）」，不落「未绑定」/空徽标；
 *     非派生行原形态逐字（⑩cB 守卫 test/components.commsViaRecordingI10cb.test.ts 不弱化的镜像钉）。
 *  2. identityBadgeTag 第四态配色（court=primary，四值全覆盖）。
 *  3. NumberBindDialog「归法院」区：el-select-v2 虚拟化（3710 行禁原生 el-option 全量）、
 *     EP2.14.2 value-on-clear=null 卫生、读写经 sms store（组件零 electronAPI）、
 *     courtBindings 回显含 caseCount；claimHint 仅深链入口有值。
 *  4. 认领深链接线（App→SmsPage→NumberBindDialog）：App 只持导航态不挂弹窗实例
 *     （④b「消费者恰三屏」守卫的正面钉）；SmsPage watch 源=原始串（引用比较红线）；
 *     todoNavTarget 的 claim 载荷由 workbenchDisplay 纯函数给出（动态用例在
 *     test/stores.workbench.test.ts，本处只钉消费面）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  VIA_COURT_LABEL,
  VIA_RECORDING_LABEL,
  commCallBadges,
  commRowViaCourt,
  viaCourtLabel,
} from '../src/components/caseDisplay';
import { identityBadgeTag } from '../src/components/commDisplay';
import { NEW_NUMBER_TODO_PREFIX } from '../src/components/workbenchDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('commCallBadges · 通话行 via_court 分支（⑩c-1 顺序硬约束）', () => {
  it('法院独占行（via_court=true，party_name null/缺失）→ 只出「经法院（法院名）」primary，不出空徽标/「未绑定」', () => {
    for (const party of [null, undefined, '', '  ']) {
      const badges = commCallBadges({ via_court: true, courtName: '上海市浦东新区人民法院', party_name: party });
      expect(badges).toEqual([{ text: '经法院（上海市浦东新区人民法院）', type: 'primary' }]);
      expect(badges.some((b) => b.text.includes('未绑定'))).toBe(false);
    }
  });

  it('防御：via_court=true 且归属有值 → 当事人徽标原形态在前、「经法院」轻徽标追加（与 via_recording 分支同构）', () => {
    expect(commCallBadges({ via_court: true, courtName: 'A法院', party_name: '张三' })).toEqual([
      { text: '张三', type: 'success' },
      { text: '经法院（A法院）', type: 'primary' },
    ]);
  });

  it('双派生标记并存（不应发生，后端绑号优先不标 via_court）→ via_recording 先判、via_court 不叠加（先判先出即返回）', () => {
    expect(commCallBadges({ via_recording: true, via_court: true, party_name: null, courtName: 'A法院' })).toEqual([
      { text: VIA_RECORDING_LABEL, type: 'info' },
    ]);
  });

  it('courtName 缺失 → 退回裸「经法院」不出空括号', () => {
    expect(commCallBadges({ via_court: true, party_name: null })).toEqual([
      { text: VIA_COURT_LABEL, type: 'primary' },
    ]);
    expect(viaCourtLabel('')).toBe(VIA_COURT_LABEL);
    expect(viaCourtLabel('B法院')).toBe('经法院（B法院）');
  });

  it('非派生行原形态逐字零扰动（⑩cB 已收口口径镜像，不得被 via_court 分支波及）', () => {
    expect(commCallBadges({ via_court: false, party_name: '李四' })).toEqual([{ text: '李四', type: 'success' }]);
    expect(commCallBadges({ party_name: null })).toEqual([{ text: '', type: 'success' }]);
    expect(commCallBadges({ via_recording: false, via_court: undefined, party_name: '王五' })).toEqual([
      { text: '王五', type: 'success' },
    ]);
  });

  it('文案中性：VIA_COURT_LABEL 不含「绑定」/当事人字样（勿强绑当事人）', () => {
    expect(VIA_COURT_LABEL).toBe('经法院');
    expect(VIA_COURT_LABEL).not.toMatch('绑定');
    expect(VIA_COURT_LABEL).not.toMatch('当事人');
  });
});

describe('commRowViaCourt · 布尔严判（收口 C-1 / Tom T-1 陷阱钉）', () => {
  it('仅真布尔 true 判真；显式 false/缺省/串化形态一律假（str() 把 false 变 \'false\' 真值串的坑）', () => {
    expect(commRowViaCourt({ via_court: true })).toBe(true);
    expect(commRowViaCourt({ via_court: false })).toBe(false);
    expect(commRowViaCourt({})).toBe(false);
    expect(commRowViaCourt({ via_court: undefined })).toBe(false);
    expect(commRowViaCourt({ via_court: 'true' })).toBe(false); // 后端回真布尔，串形态一律不认
    // 组件侧 str() 对照：显式 false 经 str() 得真值串 'false'——正是要防的错显源
    expect(String(({ via_court: false }).via_court ?? '')).toBe('false');
  });

  it('动态负例：显式 via_court:false 的通话行不出法院徽标（落原空态兜底；true 才出 primary）', () => {
    expect(commCallBadges({ via_court: false, party_name: null })).toEqual([{ text: '', type: 'success' }]);
    expect(commCallBadges({ via_court: false, party_name: null, courtName: 'A法院' })).toEqual([
      { text: '', type: 'success' },
    ]);
    expect(commCallBadges({ via_court: false, party_name: '张三' })).toEqual([{ text: '张三', type: 'success' }]);
  });
});

describe('caseDisplay 源码 · 分支顺序硬约束（负向钉，兜底必须最后）', () => {
  const src = readSrc('src/components/caseDisplay.ts');
  const fnStart = src.indexOf('export function commCallBadges');
  const fnEnd = src.indexOf('/** 转写动作按钮文案');
  const fn = src.slice(fnStart, fnEnd);

  // 收口 C-6（Tom T-3）：锚失配 ⇒ slice 退化近全文、断言假绿——两端各钉存在与次序
  it('切片锚有效（起点在、终点在起点之后）', () => {
    expect(fnStart).toBeGreaterThan(-1);
    expect(fnEnd).toBeGreaterThan(fnStart);
  });

  it('判定次序：via_recording → via_court → 空态兜底 return（位置序，兜底不得插队）', () => {
    const iRec = fn.indexOf('r.via_recording');
    const iCourt = fn.indexOf('r.via_court');
    const iFallback = fn.lastIndexOf("return [{ text: party, type: 'success' }]");
    expect(iRec).toBeGreaterThan(-1);
    expect(iCourt).toBeGreaterThan(iRec);
    expect(iFallback).toBeGreaterThan(iCourt);
  });
});

describe('CaseWorkspace 短信/彩信段 · via_court 徽标（收口 C-1 静态钉）', () => {
  const src = readSrc('src/components/CaseWorkspace.vue');
  const smsStart = src.indexOf('class="sec-h">短信');
  const smsEnd = src.indexOf('class="sec-h">彩信');
  const smsBlock = src.slice(smsStart, smsEnd);
  const mmsStart = src.indexOf('class="sec-h">彩信');
  const mmsEnd = src.indexOf('</template>', mmsStart);
  const mmsBlock = src.slice(mmsStart, mmsEnd);

  // 收口 C-6（Tom T-3）同款：段锚失配即切片假绿，两端钉死
  it('短信/彩信段锚有效', () => {
    expect(smsStart).toBeGreaterThan(-1);
    expect(smsEnd).toBeGreaterThan(smsStart);
    expect(mmsStart).toBeGreaterThan(-1);
    expect(mmsEnd).toBeGreaterThan(mmsStart);
  });

  it('两段徽标均经 commRowViaCourt 严判 + viaCourtLabel(str(r, courtName))，禁布尔位走 str() 串化', () => {
    for (const block of [smsBlock, mmsBlock]) {
      expect(block).toContain("commRowViaCourt(r) ? 'primary'");
      expect(block).toContain("commRowViaCourt(r) ? viaCourtLabel(str(r, 'courtName'))");
      expect(block).not.toMatch(/str\(r,\s*'via_court'\)/); // 布尔位串化判 = C-1 陷阱本体，禁止复活
    }
  });

  it('非法院行原形态不回归：success/「未绑定」info 分支仍在两段（⑩cB「恰 2 处」pin 在 commsViaRecordingI10cb.test.ts 把关，本处只钉两段各一）', () => {
    expect((smsBlock.match(/\|\| '未绑定'/g) ?? []).length + (mmsBlock.match(/\|\| '未绑定'/g) ?? []).length).toBe(2);
  });

  it('通话段空态含「经法院」（收口 C-2，与 commsViaRecordingI10cb.test.ts 同步钉）', () => {
    const callsStart = src.indexOf('class="sec-h">通话');
    const callsEnd = src.indexOf('class="sec-h">通话录音');
    expect(callsStart).toBeGreaterThan(-1);
    expect(callsEnd).toBeGreaterThan(callsStart);
    expect(src.slice(callsStart, callsEnd)).toContain('暂无通话记录（绑号/经录音/经法院归案）');
  });
});

describe('todoRules 生产侧 todoKey 前缀（收口 C-5 / Tom T-2：防生产消费手抄漂移静默退化）', () => {
  const tr = readSrc('src/db/todoRules.ts');

  it('new_number_claim 的 todoKey 模板字面量恰为 `new_number:${norm}`（磁盘 todoRules.ts:367 现形钉）', () => {
    expect(tr).toContain('todoKey: `new_number:${norm}`');
  });

  it('消费侧 NEW_NUMBER_TODO_PREFIX 与生产侧前缀同串（双处一旦分叉本钉即红）', () => {
    expect(NEW_NUMBER_TODO_PREFIX).toBe('new_number:');
  });
});

describe('identityBadgeTag · 第四态配色（四值全覆盖）', () => {
  it('party=success / service=warning / court=primary / unbound=info（色板唯一出处）', () => {
    expect(identityBadgeTag('party')).toBe('success');
    expect(identityBadgeTag('service')).toBe('warning');
    expect(identityBadgeTag('court')).toBe('primary');
    expect(identityBadgeTag('unbound')).toBe('info');
  });
});

describe('NumberBindDialog · 归法院区（静态钉）', () => {
  const src = readSrc('src/components/NumberBindDialog.vue');

  it('法院下拉=el-select-v2 虚拟化 + value-on-clear=null（② 卡先例；禁 3710 个原生 el-option）', () => {
    expect(src).toContain('<el-select-v2');
    expect(src).toContain(':value-on-clear="null"');
    expect(src).toContain(':options="courtOptions"');
    // 法院区不得回到原生 el-option 全量渲染（courtOptions 只喂 select-v2）
    expect(src).not.toMatch(/<el-option[^>]*court/i);
  });

  it('选项=cases store 法院主数据缓存；打开时 loadCourts（先复位再取数）；组件零直调 IPC', () => {
    expect(src).toContain('casesStore.courts.map(');
    expect(src).toContain('casesStore.loadCourts()');
    expect(src).not.toContain('electronAPI');
  });

  it('读写经 sms store 法院通道（写成功 store 内重取身份卡 ⇒ 回显与徽标同源刷新）', () => {
    expect(src).toContain('smsStore.bindNumberToCourt(');
    expect(src).toContain('smsStore.unbindNumberFromCourt(');
    expect(src).not.toContain('caseCourtNumberBind');
    expect(src).not.toContain('caseCourtNumberUnbind');
  });

  it('courtBindings 回显含 caseCount 案件数（消费身份卡纯增量字段，零第二取数口）', () => {
    expect(src).toContain('identityRow.value?.courtBindings');
    expect(src).toContain('cb.caseCount');
    expect(src).toContain('courtBindings.length > 0');
  });

  it('claimHint 仅认领深链有值（三屏常规入口不传 ⇒ 零扰动）；原始形态回显用 join（不违 T-5 谓词守卫）', () => {
    expect(src).toContain('props.claimHint');
    expect(src).toContain('identityRow.rawNumbers.join(');
    expect(src).not.toMatch(/rawNumbers\.includes\(/);
  });
});

describe('认领深链接线（App→SmsPage→NumberBindDialog，静态钉）', () => {
  const app = readSrc('src/App.vue');
  const smsPage = readSrc('src/components/SmsPage.vue');
  const wb = readSrc('src/components/WorkbenchPage.vue');

  it('App 只持导航态：smsClaim ref + 切页投递 + claim-handled 复位；**不挂 NumberBindDialog 实例**（④b 恰三屏消费者守卫）', () => {
    expect(app).toContain('smsClaim');
    expect(app).toContain(':claim="smsClaim"');
    expect(app).toContain('@claim-handled="smsClaim = null"');
    expect(app).toContain('nav.claim');
    expect(app).not.toMatch(/import\s+\w+\s+from\s+['"][^'"]*NumberBindDialog\.vue['"]/);
  });

  it('SmsPage：watch 源=原始串 props.claim?.number（引用比较红线）；消费即上抛 claim-handled；hint 转 dialog', () => {
    expect(smsPage).toMatch(/watch\(\s*\(\)\s*=>\s*props\.claim\?\.number,/);
    expect(smsPage).toContain("emit('claim-handled')");
    expect(smsPage).toContain(':claim-hint="claimHint"');
    // 关闭弹窗连 hint 一起复位（hint 只属认领态）
    expect(smsPage).toMatch(/if \(!v\) \{ bindNumber = null; claimHint = '' \}/);
  });

  it('WorkbenchPage 零改动消费面：去处理仍走 todoNavTarget（目的地口径唯一出处，claim 分支在其内部）', () => {
    expect(wb).toContain('todoNavTarget(t)');
    expect(wb).not.toContain('claimNumberFromTodoKey');
  });
});
