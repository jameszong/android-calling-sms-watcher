/**
 * M4 todoRules 表驱动单测（任务书《开发任务书-工作台待办中心-M4.md》§5.6）。
 * 零 IO、零 electron、零 DB——纯函数直测（任务书 §3.3）；时间全部固定注入。
 */
import { describe, it, expect } from 'vitest';
import { fromEpochMsCst } from '../../src/db/caseService';
import {
  computeDerivedTodos,
  computeSuggestions,
  sortTodoRows,
  HEARING_SOON_DAYS,
  NEW_NUMBER_MIN_COMMS,
  TODO_KINDS,
  TODO_KIND_PRIORITY,
  type DerivedTodoItem,
  type TodoRulesInput,
} from '../../src/db/todoRules';

// 2026-09-18 12:00:00 +08:00
const NOW_MS = Date.UTC(2026, 8, 18, 4, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const cst = (ms: number) => fromEpochMsCst(ms);

function baseInput(over: Partial<TodoRulesInput> = {}): TodoRulesInput {
  return {
    docs: [],
    recordings: [],
    hearings: [],
    activeCases: [],
    courtPendingNumbers: [],
    comms: [],
    numberCases: [],
    courts: [],
    serviceNumbers: [],
    boundNumbers: [],
    ...over,
  };
}

function doc(over: Partial<TodoRulesInput['docs'][number]> = {}): TodoRulesInput['docs'][number] {
  return {
    id: 1,
    documentName: '文书.pdf',
    docTitle: null,
    caseNumber: null,
    caseId: null,
    caseNumberId: null,
    sourceSms: false,
    isSubpoena: false,
    docType: null,
    // court_documents.status；'failed' = 下载失败占位行（驱动 doc_download_failed）
    status: null,
    feeDeadline: null,
    feeAmount: null,
    fallbackDueAt: null,
    ...over,
  };
}

const ALL_ITEMS = ['p01', 'p02', 'p03', 'p04', 'p05', 'p06', 'p07', 'p08', 'p09', 'p10'];

describe('computeDerivedTodos：派生类口径（§4.3 + 2026-10-08 fee_payment_due 扩类）', () => {
  it('常量钉死：N=3、K=3（§2 裁决表）', () => {
    expect(HEARING_SOON_DAYS).toBe(3);
    expect(NEW_NUMBER_MIN_COMMS).toBe(3);
  });

  it('fee_payment_due 注册位：紧随 hearing_soon、先于 summons（TODO_KINDS/PRIORITY 单一出处）', () => {
    expect(TODO_KINDS.indexOf('fee_payment_due')).toBe(TODO_KINDS.indexOf('hearing_soon') + 1);
    expect(TODO_KIND_PRIORITY.indexOf('fee_payment_due')).toBe(TODO_KIND_PRIORITY.indexOf('hearing_soon') + 1);
    expect(TODO_KIND_PRIORITY.indexOf('fee_payment_due')).toBeLessThan(TODO_KIND_PRIORITY.indexOf('summons_unscheduled'));
  });

  describe('doc_unlinked', () => {
    const table: Array<{ name: string; d: ReturnType<typeof doc>; hit: boolean }> = [
      { name: '未归案+未识别案号', d: doc({ id: 11, caseId: null, caseNumber: '未识别案号' }), hit: true },
      { name: '未归案+有号', d: doc({ id: 12, caseId: null, caseNumber: '（2026）云0111民初1号', docTitle: '起诉状' }), hit: true },
      { name: '已归案', d: doc({ id: 13, caseId: 5 }), hit: false },
    ];
    it.each(table)('$name → $hit', ({ d, hit }) => {
      const out = computeDerivedTodos(baseInput({ docs: [d] }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'doc_unlinked');
      expect(items.length).toBe(hit ? 1 : 0);
      if (hit) {
        expect(items[0].todoKey).toBe(`doc_unlinked:${d.id}`);
        expect(items[0].refKind).toBe('document');
        expect(items[0].refId).toBe(d.id);
      }
    });
    it('标题模板：docTitle 优先 document_name 兜底；detail 案号/未识别案号', () => {
      const out = computeDerivedTodos(
        baseInput({
          docs: [
            doc({ id: 1, docTitle: '判决书', documentName: 'x.pdf' }),
            doc({ id: 2, docTitle: null, documentName: '传票.pdf', caseNumber: '（2026）京0105民初2号' }),
            doc({ id: 3, docTitle: null, documentName: null }),
          ],
        }),
        { nowMs: NOW_MS },
      ).filter((i) => i.kind === 'doc_unlinked');
      expect(out.map((i) => i.title)).toEqual([
        '文书未归案：判决书',
        '文书未归案：传票.pdf',
        '文书未归案：文书#3',
      ]);
      expect(out[0].detail).toBe('未识别案号');
      expect(out[1].detail).toBe('案号：（2026）京0105民初2号');
    });

    // 卡⑧裁决 C：「未识别案号」子分支（caseNumber 为空）双豁免 = sms 源 / 程序化告知书清单
    const exemptTable: Array<{
      name: string;
      d: ReturnType<typeof doc>;
      hit: boolean;
    }> = [
      { name: 'sms 源+无案号 → 豁免（批内继承/回填兜底，不产）', d: doc({ id: 61, caseNumber: null, sourceSms: true }), hit: false },
      { name: '手动+无案号 → 仍产（回归：豁免不误伤手动路径）', d: doc({ id: 62, caseNumber: null, sourceSms: false }), hit: true },
      { name: '手动+《廉政监督卡》→ 豁免（程序化告知书清单）', d: doc({ id: 63, documentName: '廉政监督卡.pdf', caseNumber: null, sourceSms: false }), hit: false },
      { name: 'sms 源+有案号未归案 → 仍产（回归：「有号未归案」分支不变）', d: doc({ id: 64, caseNumber: '（2026）云0111民初9号', sourceSms: true }), hit: true },
    ];
    it.each(exemptTable)('$name', ({ d, hit }) => {
      const out = computeDerivedTodos(baseInput({ docs: [d] }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'doc_unlinked');
      expect(items.length).toBe(hit ? 1 : 0);
      if (hit) expect(items[0].todoKey).toBe(`doc_unlinked:${d.id}`);
    });
    it('清单命中按 document_name 判定（裁决 D 口径；sms 旗标与清单独立生效）', () => {
      const out = computeDerivedTodos(
        baseInput({
          docs: [
            doc({ id: 65, documentName: '虚假诉讼风险告知书.pdf', sourceSms: true }),
            doc({ id: 66, documentName: '（2026）京0105民初7号-告知书.pdf', docTitle: '告知书', sourceSms: false }),
          ],
        }),
        { nowMs: NOW_MS },
      );
      expect(out.filter((i) => i.kind === 'doc_unlinked').map((i) => i.todoKey)).toEqual(['doc_unlinked:66']);
    });
  });

  // 2026-10-12（12368 dxqm 卡）：法院链接下载失败占位行 → 派生待办
  describe('doc_download_failed', () => {
    it('注册位：紧随 doc_unlinked（TODO_KINDS/PRIORITY 单一出处，两表同为唯一来源）', () => {
      expect(TODO_KINDS.indexOf('doc_download_failed')).toBe(TODO_KINDS.indexOf('doc_unlinked') + 1);
      expect(TODO_KIND_PRIORITY.indexOf('doc_download_failed')).toBe(TODO_KIND_PRIORITY.indexOf('doc_unlinked') + 1);
      expect(TODO_KIND_PRIORITY.indexOf('doc_download_failed')).toBeLessThan(TODO_KIND_PRIORITY.indexOf('rec_pending'));
    });

    const table: Array<{
      name: string;
      d: ReturnType<typeof doc>;
      hit: boolean;
      title: string;
      caseId: number | null;
    }> = [
      {
        name: 'failed + 已归案（占位行典型形态：建案后 case_id 非空）',
        d: doc({ id: 71, caseId: 5, caseNumber: '（2026）云0111民初1号', status: 'failed' }),
        hit: true,
        title: '文书下载失败：（2026）云0111民初1号',
        caseId: 5,
      },
      {
        name: 'failed + 无案号（未识别案号分支文案）',
        d: doc({ id: 72, caseId: null, caseNumber: null, status: 'failed', sourceSms: true }),
        hit: true,
        title: '文书下载失败（未识别案号）',
        caseId: null,
      },
      { name: 'completed → 不产（负例：正常入库文书）', d: doc({ id: 73, caseId: 5, status: 'completed' }), hit: false, title: '', caseId: null },
      { name: 'status=NULL（旧行）→ 不产', d: doc({ id: 74, caseId: 5, status: null }), hit: false, title: '', caseId: null },
    ];
    it.each(table)('$name', ({ d, hit, title, caseId }) => {
      const out = computeDerivedTodos(baseInput({ docs: [d] }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'doc_download_failed');
      expect(items.length).toBe(hit ? 1 : 0);
      if (!hit) return;
      expect(items[0]).toEqual({
        todoKey: `doc_download_failed:${d.id}`,
        kind: 'doc_download_failed',
        caseId,
        refKind: 'document',
        refId: d.id,
        title,
        detail: '法院链接无法自动下载（可能已过期），请查看短信手动获取',
        dueAt: null,
      });
    });
  });

  describe('rec_pending / rec_asr_failed', () => {
    const table: Array<{
      name: string;
      keep: number | null;
      status: string | null;
      asr: string | null;
      pending: boolean;
      failed: boolean;
    }> = [
      { name: '待确认 finalized', keep: null, status: 'finalized', asr: 'none', pending: true, failed: false },
      { name: '待确认 ready', keep: null, status: 'ready', asr: 'none', pending: true, failed: false },
      { name: '待确认但 processing', keep: null, status: 'processing', asr: 'none', pending: false, failed: false },
      { name: '已决定保留', keep: 1, status: 'finalized', asr: 'none', pending: false, failed: false },
      { name: '已决定丢弃', keep: 0, status: 'finalized', asr: 'failed', pending: false, failed: true },
      { name: '待确认+转写失败（双行）', keep: null, status: 'ready', asr: 'failed', pending: true, failed: true },
    ];
    it.each(table)('$name', ({ keep, status, asr, pending, failed }) => {
      const out = computeDerivedTodos(
        baseInput({
          recordings: [{ id: 7, keepDecision: keep, status, asrStatus: asr, number: '13800138000', contactName: null }],
        }),
        { nowMs: NOW_MS },
      );
      expect(out.some((i) => i.kind === 'rec_pending')).toBe(pending);
      expect(out.some((i) => i.kind === 'rec_asr_failed')).toBe(failed);
      const p = out.find((i) => i.kind === 'rec_pending');
      if (pending) {
        expect(p?.todoKey).toBe('rec_pending:7');
        expect(p?.title).toBe('录音待确认：13800138000');
      }
      const f = out.find((i) => i.kind === 'rec_asr_failed');
      if (failed) expect(f?.todoKey).toBe('rec_asr_failed:7');
    });
    it('contactName 优先显示名', () => {
      const out = computeDerivedTodos(
        baseInput({
          recordings: [{ id: 1, keepDecision: null, status: 'finalized', asrStatus: 'none', number: '138', contactName: '张三' }],
        }),
        { nowMs: NOW_MS },
      );
      expect(out[0].title).toBe('录音待确认：张三');
    });
  });

  describe('checklist_missing', () => {
    const caseRow = (done: string[], primary = true) => ({
      id: 3,
      title: '张某诉李某案',
      doneItems: done,
      hasPrimaryNumber: primary,
    });
    const table: Array<{ name: string; done: string[]; primary: boolean; missing: number }> = [
      { name: '一项未归', done: [], primary: true, missing: 10 },
      { name: '归了 p01', done: ['p01'], primary: true, missing: 9 },
      { name: '全归', done: ALL_ITEMS, primary: true, missing: 0 },
      { name: '重复归档项不重复计', done: ['p01', 'p01'], primary: true, missing: 9 },
      { name: '无主案号 → 不产（listV2 口径同一）', done: [], primary: false, missing: 0 },
    ];
    it.each(table)('$name', ({ done, primary, missing }) => {
      const out = computeDerivedTodos(baseInput({ activeCases: [caseRow(done, primary)] }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'checklist_missing');
      expect(items.length).toBe(missing > 0 ? 1 : 0);
      if (missing > 0) {
        expect(items[0].todoKey).toBe('checklist:3');
        expect(items[0].title).toBe(`卷宗材料缺 ${missing} 项：张某诉李某案`);
        // detail = 缺项名单，段数与缺项数一致；全缺时首项即 p01 立案受理
        expect(items[0].detail!.split('、').length).toBe(missing);
        if (missing === 10) expect(items[0].detail!.startsWith('立案受理')).toBe(true);
        expect(items[0].refKind).toBe('case');
        expect(items[0].refId).toBe(3);
      }
    });
    it('detail = 缺项名单顿号连接（单一出处 classifier/checklist）', () => {
      const out = computeDerivedTodos(
        baseInput({ activeCases: [{ id: 9, title: 't', doneItems: ALL_ITEMS.filter((c) => c !== 'p06' && c !== 'p10'), hasPrimaryNumber: true }] }),
        { nowMs: NOW_MS },
      );
      expect(out[0].detail).toBe('裁判文书、其他材料');
    });
  });

  describe('hearing_soon', () => {
    const hearing = (ms: number, caseId: number | null = 3) => ({
      id: 21,
      hearingTime: cst(ms),
      caseId,
      caseNumberId: null,
    });
    const missingCase = { id: 3, title: '甲案', doneItems: ['p01'], hasPrimaryNumber: true };
    const completeCase = { id: 3, title: '甲案', doneItems: ALL_ITEMS, hasPrimaryNumber: true };
    const table: Array<{ name: string; at: number; expectIn: boolean; cases?: typeof missingCase[] }> = [
      { name: '窗口内(1天后)+不齐 → 产', at: NOW_MS + DAY, expectIn: true },
      { name: '恰 N 天边界 → 产（≤）', at: NOW_MS + HEARING_SOON_DAYS * DAY, expectIn: true },
      // 行时间为秒级 CST 串，+1ms 会被格式化抹平——超窗用例至少超 1 秒
      { name: '超 N 天 → 不产', at: NOW_MS + HEARING_SOON_DAYS * DAY + 1000, expectIn: false },
      { name: '过去时刻 → 不产', at: NOW_MS - 1, expectIn: false },
      { name: '窗口内但清单齐 → 不产', at: NOW_MS + DAY, expectIn: false, cases: [completeCase] },
      { name: '归属解析不出 → 不产', at: NOW_MS + DAY, expectIn: false, cases: [{ ...missingCase, id: 99 }] },
    ];
    it.each(table)('$name', ({ at, expectIn, cases }) => {
      const out = computeDerivedTodos(
        baseInput({ hearings: [hearing(at)], activeCases: cases ?? [missingCase] }),
        { nowMs: NOW_MS },
      );
      const items = out.filter((i) => i.kind === 'hearing_soon');
      expect(items.length).toBe(expectIn ? 1 : 0);
      if (expectIn) {
        expect(items[0].todoKey).toBe('hearing_soon:21');
        expect(items[0].title).toBe('3 日内开庭且材料不齐：甲案');
        expect(items[0].dueAt).toBe(cst(at)); // 东八区归一（§3.8 单一出处）
        expect(items[0].refKind).toBe('hearing');
      }
    });
    it('N 可注入：hearingSoonDays=1 时 2 天后的开庭不产', () => {
      const out = computeDerivedTodos(
        baseInput({
          hearings: [hearing(NOW_MS + 2 * DAY)],
          activeCases: [missingCase],
        }),
        { nowMs: NOW_MS, hearingSoonDays: 1 },
      );
      expect(out.some((i) => i.kind === 'hearing_soon')).toBe(false);
    });
    it('时间不可解析的开庭行不产（防御）', () => {
      const out = computeDerivedTodos(
        baseInput({
          hearings: [{ id: 1, hearingTime: '不是时间', caseId: 3, caseNumberId: null }],
          activeCases: [missingCase],
        }),
        { nowMs: NOW_MS },
      );
      expect(out.some((i) => i.kind === 'hearing_soon')).toBe(false);
    });
  });

  describe('fee_payment_due（2026-10-08 交费通知书→待办）', () => {
    const feeDoc = (over = {}) =>
      doc({
        id: 41,
        documentName: '交纳诉讼费用通知书.pdf',
        caseId: 3,
        caseNumber: '（2026）青1234民初41号',
        docType: 'fee_notice',
        ...over,
      });
    const table: Array<{ name: string; d: ReturnType<typeof doc>; in: boolean }> = [
      { name: '已归案+期限已提取 → 产，dueAt=期限', d: feeDoc({ feeDeadline: '2026-10-15', feeAmount: '520元' }), in: true },
      { name: '无期限+有兜底 → dueAt=fallbackDueAt', d: feeDoc({ feeAmount: null, fallbackDueAt: '2026-10-01 08:00:00' }), in: true },
      { name: '期限兜底皆无 → 仍产（dueAt=null，不静默吞）', d: feeDoc({ feeDeadline: null, feeAmount: null, fallbackDueAt: null }), in: true },
      { name: '未归案 → 本类不产（doc_unlinked 承载，一因一行）', d: feeDoc({ caseId: null, feeDeadline: '2026-10-15' }), in: false },
      { name: '非 fee_notice → 不产', d: feeDoc({ docType: 'judgment', feeDeadline: '2026-10-15' }), in: false },
    ];
    it.each(table)('$name', ({ d, in: expected }) => {
      const out = computeDerivedTodos(baseInput({ docs: [d] }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'fee_payment_due');
      expect(items.length).toBe(expected ? 1 : 0);
      if (expected) {
        expect(items[0].todoKey).toBe(`fee_payment:${d.id}`);
        expect(items[0].refKind).toBe('document');
        expect(items[0].refId).toBe(d.id);
        expect(items[0].caseId).toBe(d.caseId);
        expect(items[0].dueAt).toBe(d.feeDeadline ?? d.fallbackDueAt);
      }
    });
    it('标题口径：金额带括注、无金额不括、docTitle 优先文件名；detail=案号', () => {
      const out = computeDerivedTodos(
        baseInput({
          docs: [
            feeDoc({ id: 41, docTitle: '交费通知书', feeDeadline: '2026-10-15', feeAmount: '520元' }),
            feeDoc({ id: 42, feeDeadline: '2026-10-15', feeAmount: null }),
          ],
        }),
        { nowMs: NOW_MS },
      ).filter((i) => i.kind === 'fee_payment_due');
      expect(out.map((i) => i.title)).toEqual([
        '缴费待处理：交费通知书（520元）',
        '缴费待处理：交纳诉讼费用通知书.pdf',
      ]);
      expect(out[0].detail).toBe('案号：（2026）青1234民初41号');
    });
    it('未归案交费通知书仅产 doc_unlinked（fee 不重复产）', () => {
      const out = computeDerivedTodos(
        baseInput({ docs: [feeDoc({ caseId: null, caseNumber: null, feeDeadline: '2026-10-15' })] }),
        { nowMs: NOW_MS },
      );
      expect(out.map((i) => i.kind)).toEqual(['doc_unlinked']);
    });
  });

  describe('summons_unscheduled', () => {
    const subpoena = (over = {}) => doc({ id: 31, documentName: '传票.pdf', caseId: 3, caseNumberId: 8, isSubpoena: true, ...over });
    const hearingOnNumber = { id: 21, hearingTime: cst(NOW_MS + 10 * DAY), caseId: 3, caseNumberId: 8 };
    const hearingOnCase = { id: 22, hearingTime: cst(NOW_MS + 10 * DAY), caseId: 3, caseNumberId: 9 };
    type HRow = TodoRulesInput['hearings'][number];
    const table: Array<{ name: string; d: ReturnType<typeof doc>; hearings: HRow[]; in: boolean }> = [
        { name: '已归案传票+无开庭 → 产', d: subpoena(), hearings: [], in: true },
        { name: '同 case_number_id 有开庭 → 不产', d: subpoena(), hearings: [hearingOnNumber], in: false },
        { name: '同 case_id 有开庭 → 不产', d: subpoena(), hearings: [hearingOnCase], in: false },
        { name: '未归案传票 → 本类不产（doc_unlinked 承载）', d: subpoena({ caseId: null, caseNumberId: null }), hearings: [], in: false },
        { name: '非传票文书 → 不产', d: doc({ id: 32, documentName: '判决书.pdf', caseId: 3, caseNumberId: 8, isSubpoena: false }), hearings: [], in: false },
    ];
    it.each(table)('$name', ({ d, hearings, in: expected }) => {
      const out = computeDerivedTodos(baseInput({ docs: [d], hearings }), { nowMs: NOW_MS });
      const items = out.filter((i) => i.kind === 'summons_unscheduled');
      expect(items.length).toBe(expected ? 1 : 0);
      if (expected) {
        expect(items[0].todoKey).toBe('summons:31');
        expect(items[0].title).toBe('传票未安排开庭：传票.pdf');
      }
    });
    it('未归案传票仍产 doc_unlinked（一因一行）', () => {
      const out = computeDerivedTodos(baseInput({ docs: [subpoena({ caseId: null, caseNumberId: null })] }), {
        nowMs: NOW_MS,
      });
      expect(out.map((i) => i.kind)).toEqual(['doc_unlinked']);
    });
  });

  describe('court_pending', () => {
    it('每个 court_id IS NULL 的案号一行，key=court_pending:<id>', () => {
      const out = computeDerivedTodos(
        baseInput({
          courtPendingNumbers: [
            { id: 41, caseId: 3, caseNumber: '（2026）云0111民初1号' },
            { id: 42, caseId: 4, caseNumber: '（2026）京0999执2号' },
          ],
        }),
        { nowMs: NOW_MS },
      );
      expect(out.map((i) => [i.todoKey, i.title])).toEqual([
        ['court_pending:41', '代字法院待确认：（2026）云0111民初1号'],
        ['court_pending:42', '代字法院待确认：（2026）京0999执2号'],
      ]);
      expect(out[0].refKind).toBe('case_number');
      expect(out[0].caseId).toBe(3);
    });
  });

  describe('new_number_claim', () => {
    const table: Array<{
      name: string;
      comms: TodoRulesInput['comms'];
      service?: string[];
      bound?: string[];
      k?: number;
      in: boolean;
      expectKey?: string;
    }> = [
      {
        name: '三形态裸串归一合并 ≥K → 产一行',
        comms: [
          { rawNumber: '+8613800138000', calls: 1, sms: 0, mms: 0 },
          { rawNumber: '0086 138-0013-8000', calls: 0, sms: 1, mms: 0 },
          { rawNumber: '13800138000', calls: 0, sms: 1, mms: 0 },
        ],
        in: true,
        expectKey: 'new_number:13800138000',
      },
      {
        name: '总数 <K → 不产',
        comms: [{ rawNumber: '13900139000', calls: 1, sms: 1, mms: 0 }],
        in: false,
      },
      {
        name: '注入 K=2 后同数据产',
        comms: [{ rawNumber: '13900139000', calls: 1, sms: 1, mms: 0 }],
        k: 2,
        in: true,
        expectKey: 'new_number:13900139000',
      },
      {
        name: '12368 服务热线 → 不产',
        comms: [{ rawNumber: '12368', calls: 0, sms: 5, mms: 0 }],
        in: false,
      },
      {
        name: '1069 端口 → 不产',
        comms: [{ rawNumber: '10690123456', calls: 0, sms: 5, mms: 0 }],
        in: false,
      },
      {
        name: '法院总机号（serviceNumbers 注入）→ 不产',
        comms: [{ rawNumber: '01012345678', calls: 5, sms: 0, mms: 0 }],
        service: ['01012345678'],
        in: false,
      },
      {
        name: '已绑当事人（boundNumbers）→ 不产',
        comms: [{ rawNumber: '13700137000', calls: 5, sms: 0, mms: 0 }],
        bound: ['13700137000'],
        in: false,
      },
      {
        name: '「未知」行不计数不产',
        comms: [{ rawNumber: '未知', calls: 9, sms: 0, mms: 0 }],
        in: false,
      },
    ];
    it.each(table)('$name', ({ comms, service, bound, k, in: expected, expectKey }) => {
      const out = computeDerivedTodos(
        baseInput({ comms, serviceNumbers: service ?? [], boundNumbers: bound ?? [] }),
        { nowMs: NOW_MS, newNumberMinComms: k },
      );
      const items = out.filter((i) => i.kind === 'new_number_claim');
      expect(items.length).toBe(expected ? 1 : 0);
      if (expected) {
        expect(items[0].todoKey).toBe(expectKey);
        expect(items[0].refKind).toBe('number');
        expect(items[0].refId).toBeNull();
        expect(items[0].caseId).toBeNull();
      }
    });
    it('标题含总数、detail 分表计数', () => {
      const out = computeDerivedTodos(
        baseInput({
          comms: [
            { rawNumber: '13600136000', calls: 2, sms: 1, mms: 1 },
          ],
        }),
        { nowMs: NOW_MS },
      );
      expect(out[0].title).toBe('陌生号码待认领：13600136000（4 次通信）');
      expect(out[0].detail).toBe('通话 2 / 短信 1 / 彩信 1');
    });
  });

  it('manual 不由派生产生（§4.3：manual 只来自物化表）', () => {
    const out = computeDerivedTodos(
      baseInput({
        docs: [doc({})],
        recordings: [{ id: 1, keepDecision: null, status: 'finalized', asrStatus: 'failed', number: null, contactName: null }],
      }),
      { nowMs: NOW_MS },
    );
    expect(out.every((i) => i.kind !== 'manual')).toBe(true);
  });
});

describe('computeSuggestions：A 层两族（§4.4）', () => {
  const NUM = '（2026）云0111民初1号';

  describe('族 1 文书归案', () => {
    const unlinkedDoc = doc({ id: 51, caseNumber: NUM });
    const nc = (caseId: number): TodoRulesInput['numberCases'][number] => ({
      caseNumber: NUM,
      caseId,
      caseTitle: `案${caseId}`,
      numberBrief: '民初1',
      numberId: caseId * 10,
    });
    const table: Array<{
      name: string;
      docs: TodoRulesInput['docs'];
      numberCases: TodoRulesInput['numberCases'];
      open: Array<{ subjectKind: string; subjectId: number }>;
      expectLen: number;
    }> = [
      { name: '多候选(2) → 产 1', docs: [unlinkedDoc], numberCases: [nc(1), nc(2)], open: [], expectLen: 1 },
      { name: '无候选 → 产（建档式建议）', docs: [unlinkedDoc], numberCases: [], open: [], expectLen: 1 },
      { name: '唯一候选 → 跳过（高确定路径职责）', docs: [unlinkedDoc], numberCases: [nc(1)], open: [], expectLen: 0 },
      { name: '未识别案号（不可解析）→ 不产', docs: [doc({ id: 52, caseNumber: '未识别案号' })], numberCases: [], open: [], expectLen: 0 },
      { name: '已归案文书 → 不产', docs: [doc({ id: 53, caseNumber: NUM, caseId: 1 })], numberCases: [nc(1), nc(2)], open: [], expectLen: 0 },
      { name: '已有 open 同主题 → 幂等不重复产', docs: [unlinkedDoc], numberCases: [nc(1), nc(2)], open: [{ subjectKind: 'court_document', subjectId: 51 }], expectLen: 0 },
    ];
    it.each(table)('$name', ({ docs, numberCases, open, expectLen }) => {
      const out = computeSuggestions(baseInput({ docs, numberCases }), open);
      expect(out.filter((s) => s.subjectKind === 'court_document').length).toBe(expectLen);
    });
    it('多候选：candidates 带案名短标，reasons 说明命中数', () => {
      const out = computeSuggestions(baseInput({ docs: [unlinkedDoc], numberCases: [nc(1), nc(2)] }), []);
      const s = out[0];
      expect(s.engine).toBe('rule');
      expect(s.subjectId).toBe(51);
      expect(s.suggestedCaseId).toBeNull();
      expect(s.candidates).toEqual([
        { caseId: 1, title: '案1', numberBrief: '民初1' },
        { caseId: 2, title: '案2', numberBrief: '民初1' },
      ]);
      expect(s.reasons[0]).toContain('2 个已有案件');
    });
    it('无候选：reasons 声明「采纳后自动建档并归案」', () => {
      const out = computeSuggestions(baseInput({ docs: [unlinkedDoc] }), []);
      expect(out[0].candidates).toEqual([]);
      expect(out[0].reasons[0]).toContain('尚无对应案件，采纳后自动建档并归案');
    });
  });

  describe('族 2 代字法院缺失', () => {
    const numRow = { id: 61, caseId: 5, caseNumber: NUM };
    it('known：代字唯一命中法院主数据 → suggestedCourtId', () => {
      const out = computeSuggestions(
        baseInput({
          courtPendingNumbers: [numRow],
          courts: [{ id: 7, standard_code: '云0111' }],
        }),
        [],
      );
      expect(out.length).toBe(1);
      expect(out[0].subjectKind).toBe('case_number');
      expect(out[0].subjectId).toBe(61);
      expect(out[0].suggestedCourtId).toBe(7);
      expect(out[0].suggestedCaseId).toBe(5);
      expect(out[0].reasons[0]).toContain('唯一命中');
    });
    it('unknown：无命中 → suggestedCourtId=null + 手工建说明', () => {
      const out = computeSuggestions(baseInput({ courtPendingNumbers: [numRow], courts: [] }), []);
      expect(out[0].suggestedCourtId).toBeNull();
      expect(out[0].reasons[0]).toContain('未命中法院主数据');
    });
    it('ambiguous：多命中 → null + 歧义说明（输入形态防御，域内唯一索引正常不出现）', () => {
      const out = computeSuggestions(
        baseInput({
          courtPendingNumbers: [numRow],
          courts: [
            { id: 7, standard_code: '云0111' },
            { id: 8, standard_code: '云0111' },
          ],
        }),
        [],
      );
      expect(out[0].suggestedCourtId).toBeNull();
      expect(out[0].reasons[0]).toContain('2 个法院（歧义）');
    });
    it('已有 open 同主题 → 幂等不重复产；两族同主题互不干扰', () => {
      const out = computeSuggestions(
        baseInput({
          docs: [doc({ id: 51, caseNumber: NUM })],
          courtPendingNumbers: [numRow],
        }),
        [{ subjectKind: 'case_number', subjectId: 61 }],
      );
      expect(out.length).toBe(1);
      expect(out[0].subjectKind).toBe('court_document');
    });
  });
});

describe('sortTodoRows：§4.2 排序口径', () => {
  const row = (over: Partial<DerivedTodoItem> & { createdAt?: string | null }): any => ({
    todoKey: over.todoKey ?? 'k',
    kind: over.kind ?? 'manual',
    dueAt: over.dueAt ?? null,
    createdAt: over.createdAt ?? null,
  });
  it('due_at 非空按时间升序在前', () => {
    const out = sortTodoRows([
      row({ todoKey: 'b', kind: 'hearing_soon', dueAt: cst(NOW_MS + 2 * DAY) }),
      row({ todoKey: 'a', kind: 'hearing_soon', dueAt: cst(NOW_MS + DAY) }),
      row({ todoKey: 'm', kind: 'doc_unlinked' }),
    ]);
    expect(out.map((r) => r.todoKey)).toEqual(['a', 'b', 'm']);
  });
  it('无 due 按 kind 优先级（TODO_KIND_PRIORITY 序）', () => {
    const shuffled = [...TODO_KIND_PRIORITY].reverse().map((k, i) => row({ todoKey: `k${i}`, kind: k }));
    const out = sortTodoRows(shuffled);
    expect(out.map((r) => r.kind)).toEqual([...TODO_KIND_PRIORITY]);
  });
  it('同 kind 按 createdAt、再按 todoKey 稳定', () => {
    const out = sortTodoRows([
      row({ todoKey: 'doc_unlinked:2', kind: 'doc_unlinked', createdAt: '2026-09-18 02:00:00' }),
      row({ todoKey: 'doc_unlinked:1', kind: 'doc_unlinked', createdAt: '2026-09-18 01:00:00' }),
      row({ todoKey: 'doc_unlinked:3', kind: 'doc_unlinked', createdAt: '2026-09-18 01:00:00' }),
    ]);
    expect(out.map((r) => r.todoKey)).toEqual(['doc_unlinked:1', 'doc_unlinked:3', 'doc_unlinked:2']);
  });
});
