/**
 * D14-5 / D14-6 法院电话前端展示（展示口径纯函数 + 源守卫）
 *
 * 钉四组：
 *  1. courtPhoneDisplay 纯函数表驱动：部门括号（无部门不出空括号）、来源（source_doc_id 谓词
 *     ＝后端口径）、置信度（0 是合法值、缺失才占位）、核实状态文案与 tag 配色、待确认判定。
 *  2. caseDisplay 时间线两表同键：court_phone 同时进 LABELS/ICONS（漏一边筛选按钮出空图标）。
 *  3. 共享实现：CourtPhoneManager 被 CaseWorkspace（D14-5）与 CourtLibrary（D14-6）双双消费，
 *     且两处零 electronAPI 直调（CLAUDE.md「组件零直调 IPC」红线）。
 *  4. store 四个电话动作走 need(...) 桥、写后由调用方重取（不在前端就地改行）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  PHONE_DEPARTMENTS,
  PHONE_EMPTY_TEXT,
  hasUnverifiedPhone,
  phoneConfidenceText,
  phoneDepartmentText,
  phoneSourceText,
  phoneTagType,
  phoneVerifiedText,
  unverifiedPhoneCount,
} from '../src/components/courtPhoneDisplay';
import { TIMELINE_KIND_ICONS, TIMELINE_KIND_LABELS } from '../src/components/caseDisplay';

const ROOT = path.resolve(__dirname, '..');
const readSrc = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/**
 * 剥块注释与行注释（**块注释要求前置空白**：源码行注释正文里可能出现斜杠加星号的
 * 字符序列（如 import ../db 那条说明），宽松正则会从那里一路吞到下一个注释结束符，
 * 把整段 import 抹掉，造成「明明有 import 却断言不到」的假红）。
 */
const stripComments = (text: string): string =>
  text
    .replace(/(^|\s)\/\*[\s\S]*?\*\//g, '$1 ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');

describe('courtPhoneDisplay · 部门括号', () => {
  it.each([
    ['立案庭', '（立案庭）'],
    ['  执行局  ', '（执行局）'],
    [null, ''],
    [undefined, ''],
    ['', ''],
    ['   ', ''],
  ])('%s → %s（无部门绝不出空括号）', (input, want) => {
    expect(phoneDepartmentText(input)).toBe(want);
  });
});

describe('courtPhoneDisplay · 来源（source_doc_id 谓词＝后端「自动提取/手动」口径）', () => {
  it.each([
    [12, '文书 #12'],
    [1, '文书 #1'],
    [null, '手动添加'],
    [undefined, '手动添加'],
    [0, '手动添加'],
    // 防御：非整数/负值/字符串数字按手动处理或按其整数形，不得出现「文书 #NaN」
  ])('%s → %s', (input, want) => {
    expect(phoneSourceText(input)).toBe(want);
  });

  it('脏值不产「文书 #NaN」', () => {
    expect(phoneSourceText(Number.NaN)).toBe('手动添加');
    expect(phoneSourceText(3.7)).toBe('手动添加');
    expect(phoneSourceText(-2)).toBe('手动添加');
  });
});

describe('courtPhoneDisplay · 置信度', () => {
  it.each([
    [0.7, '70%'],
    [0.9, '90%'],
    [1, '100%'],
    [0, '0%'],
    [0.333, '33%'],
    [null, PHONE_EMPTY_TEXT],
    [undefined, PHONE_EMPTY_TEXT],
    [Number.NaN, PHONE_EMPTY_TEXT],
    [Number.POSITIVE_INFINITY, PHONE_EMPTY_TEXT],
  ])('%s → %s（0 是合法值，不得当空）', (input, want) => {
    expect(phoneConfidenceText(input)).toBe(want);
  });
});

describe('courtPhoneDisplay · 核实状态与配色', () => {
  it.each([
    [1, '已核实', 'success'],
    [true, '已核实', 'success'],
    [0, '未核实', 'warning'],
    [false, '未核实', 'warning'],
    [null, '未核实', 'warning'],
    [undefined, '未核实', 'warning'],
  ])('verified=%s → %s / %s', (input, text, tag) => {
    expect(phoneVerifiedText(input)).toBe(text);
    expect(phoneTagType(input)).toBe(tag);
  });

  it('hasUnverifiedPhone / unverifiedPhoneCount：同一判定（组件不得就地 filter 数数）', () => {
    expect(hasUnverifiedPhone(null)).toBe(false);
    expect(hasUnverifiedPhone([])).toBe(false);
    expect(hasUnverifiedPhone([{ verified: 1 }])).toBe(false);
    expect(hasUnverifiedPhone([{ verified: 1 }, { verified: 0 }])).toBe(true);
    expect(hasUnverifiedPhone([{ verified: null }])).toBe(true);
    expect(hasUnverifiedPhone([{}])).toBe(true);
    for (const input of [null, [] as never[], [{ verified: 0 }], [{ verified: 1 }, { verified: 0 }]]) {
      expect(hasUnverifiedPhone(input)).toBe(unverifiedPhoneCount(input) > 0);
    }
    expect(unverifiedPhoneCount([{ verified: 1 }, { verified: 0 }, { verified: null }])).toBe(2);
  });

  it('部门建议值含自动推断三值（立案庭/审判庭/财务室）+ 执行局，且不锁死（仅参照）', () => {
    expect(PHONE_DEPARTMENTS).toContain('立案庭');
    expect(PHONE_DEPARTMENTS).toContain('审判庭');
    expect(PHONE_DEPARTMENTS).toContain('财务室');
    expect(PHONE_DEPARTMENTS).toContain('执行局');
  });
});

describe('caseDisplay · 时间线 court_phone 两表同键', () => {
  it('LABELS 含「法院电话」筛选项；ICONS 同键（漏一边＝筛选按钮空图标）', () => {
    expect(TIMELINE_KIND_LABELS.court_phone).toBeTruthy();
    expect(TIMELINE_KIND_ICONS.court_phone).toBeTruthy();
    // 键集必须一致（'全部' 空键仅在 LABELS 中，属筛选按钮占位非事件类型）
    const iconKeys = Object.keys(TIMELINE_KIND_ICONS).sort();
    const labelKeys = Object.keys(TIMELINE_KIND_LABELS)
      .filter((k) => k !== '')
      .sort();
    expect(iconKeys).toEqual(labelKeys);
  });

  it('既有三键逐字不变（向后兼容）', () => {
    expect(TIMELINE_KIND_LABELS.document).toBe('📄 文书');
    expect(TIMELINE_KIND_LABELS.hearing).toBe('🕐 开庭');
    expect(TIMELINE_KIND_LABELS.sms).toBe('💬 短信');
    expect(TIMELINE_KIND_LABELS['']).toBe('全部');
  });
});

describe('D14-5/6 源守卫', () => {
  const WORKSPACE = stripComments(readSrc('src/components/CaseWorkspace.vue'));
  const LIBRARY = stripComments(readSrc('src/components/CourtLibrary.vue'));
  const MANAGER = stripComments(readSrc('src/components/CourtPhoneManager.vue'));
  const STORE = stripComments(readSrc('src/stores/cases.ts'));

  it('电话管理逻辑只有一份：CourtPhoneManager 被工作区与法院库双双消费', () => {
    expect(WORKSPACE).toMatch(/import CourtPhoneManager from '\.\/CourtPhoneManager\.vue'/);
    expect(LIBRARY).toMatch(/import CourtPhoneManager from '\.\/CourtPhoneManager\.vue'/);
    expect(WORKSPACE).toContain('<CourtPhoneManager');
    expect(LIBRARY).toContain('<CourtPhoneManager');
  });

  it('三处组件零 electronAPI 直调（一律走 stores/cases）', () => {
    for (const [name, code] of [
      ['CaseWorkspace.vue', WORKSPACE],
      ['CourtLibrary.vue', LIBRARY],
      ['CourtPhoneManager.vue', MANAGER],
    ] as const) {
      expect(`${name}:${/electronAPI/.test(code) ? 'has-ipc' : 'clean'}`).toBe(`${name}:clean`);
    }
  });

  it('store 四个电话动作经 need() 桥取指（缺桥给可读错误，而非 TypeError）', () => {
    for (const bridge of ['courtListPhones', 'courtAddPhone', 'courtUpdatePhone', 'courtDeletePhone']) {
      expect(STORE).toContain(`need('${bridge}')`);
    }
  });

  it('写动作一律重取列表（不在前端就地改行，防与后端排序分叉）', () => {
    // M3 起 verify 的重取收编进 store.courtVerifyPhone（动作内部 loadCourtPhones +
    // refreshWorkspace），组件内直接 await reload() 只剩增改/删除两处；
    // 核实路径改钉「verify 片断调 store.courtVerifyPhone」（见 test/components.courtPhoneM3.test.ts）。
    expect(MANAGER.match(/await reload\(\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(MANAGER).not.toMatch(/row\.verified\s*=/);
    expect(MANAGER).not.toMatch(/rows\.value\s*=[^=]/);
  });

  it('工作区电话区随当前法院取数（watch 源为原始值 court_id，非新建数组）', () => {
    expect(WORKSPACE).toMatch(/watch\(\s*\(\) => currentCourt\.value\?\.court_id \?\? null/);
    expect(WORKSPACE).toContain('store.loadCourtPhones(id)');
  });

  it('法院库电话列读同一 store 缓存，并只按当前页批量取数', () => {
    expect(LIBRARY).toContain('store.courtPhonesByCourt[courtId]');
    expect(LIBRARY).toContain('store.loadCourtPhonesFor(');
  });
});
