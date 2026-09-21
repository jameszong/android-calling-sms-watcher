/**
 * stores/sms.ts 单测（切片④b）。钉：
 * ① 组列表薄转发（getSmsGroups(20,offset)+count）与组刷新带动身份卡批量；
 * ② 会话角标 getCourtDocCountsBySms 以短信行 id 为键、空会话不请求；
 * ③ pin 后整表重拉；搜索空词退搜索态；
 * ④ caseNumberIdentity 分批 ≤500、失败保旧值不打断页面 error（D-3 渲染层零归一：
 *    store 只透传 numbers，绝不做任何号码变形）；
 * ⑤ 归案写路径：partyContactAdd 固定 label:null（M 裁决）；partyContactRevoke 用
 *    boundPartyId 且转发 changed（D-2/记账 1）；existed 透传；
 * ⑥ 事件（T15a）：sms-arrived 整表重取（F 裁决）/ court-docs-arrived 会话+组 /
 *    sync-completed 组+会话；attach 幂等、detach 全量。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useSmsStore, SMS_GROUP_PAGE_SIZE, SMS_THREAD_LIMIT, SMS_SEARCH_LIMIT } from '../src/stores/sms';

let prevWindow: unknown;
type MockApi = Record<string, any>;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

function makeBridge() {
  const listeners = new Set<(d: any) => void>();
  const bridge = vi.fn((cb: (d: any) => void) => {
    listeners.add(cb);
    return vi.fn(() => {
      listeners.delete(cb);
    });
  });
  return { bridge, fire: (d: any) => listeners.forEach((l) => l(d)), size: () => listeners.size };
}

const group = (number: string, pinned = false) => ({
  number,
  count: 3,
  last_time: '2026-09-18 09:00:00',
  last_content: 'x',
  last_direction: '收',
  pinned_at: pinned ? '2026-09-01 00:00:00' : null,
});

function identityRow(number: string, raws: string[] = [number], partyName = '张三'): NumberIdentityRow {
  return {
    number,
    rawNumbers: raws,
    isService: false,
    bindings: [
      { partyId: 1, boundPartyId: 1, contactId: 9, partyName, side: 'plaintiff', caseNumbers: ['（2026）京01民初1号'] },
    ],
    // ⑩c-1 纯增量字段：本 mock 无法院绑定
    courtBindings: [],
  };
}

function baseHandlers(over: Record<string, unknown> = {}): MockApi {
  const arrived = makeBridge();
  const docs = makeBridge();
  const sync = makeBridge();
  return {
    getSmsGroups: vi.fn(async () => [group('13800000000'), group('13900000000', true)]),
    getSmsGroupsCount: vi.fn(async () => 7),
    getSmsByNumber: vi.fn(async () => [
      { id: 101, number: '13800000000', content: '开庭提醒', time: '2026-09-18 08:00:00', direction: '收' },
    ]),
    searchSms: vi.fn(async () => []),
    pinSmsNumber: vi.fn(async () => ({ success: true })),
    unpinSmsNumber: vi.fn(async () => ({ success: true })),
    getCourtDocCountsBySms: vi.fn(async () => ({ 101: 2 })),
    getCourtDocumentsBySms: vi.fn(async () => [{ id: 555, document_name: '传票.pdf' }]),
    caseNumberIdentity: vi.fn(async () => ({ rows: [identityRow('13800000000', ['+8613800000000', '13800000000'])] })),
    caseListV2: vi.fn(async () => ({ rows: [], total: 0 })),
    caseEnsureByNumber: vi.fn(async () => ({ id: 42, case_number: '（2026）京01民初1号' })),
    caseWorkspace: vi.fn(async () => ({
      id: 42,
      parties: {
        plaintiff: [{ membership_id: 1, side: 'plaintiff', party: { id: 7, name: '张三' }, contacts: [] }],
        defendant: [{ membership_id: 2, side: 'defendant', party: { id: 8, name: '李四' }, contacts: [] }],
        third_party: [],
      },
    })),
    partyContactAdd: vi.fn(async () => ({ contactId: 9 })),
    partyContactRevoke: vi.fn(async () => ({ ok: true, changed: 1 })),
    onSmsArrived: arrived.bridge,
    onCourtDocsArrived: docs.bridge,
    onSyncCompleted: sync.bridge,
    __arrived: arrived,
    __docs: docs,
    __sync: sync,
    ...over,
  };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});
afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

describe('sms store · 组列表与身份卡', () => {
  it('loadGroups：薄转发入参 (20, offset)；组刷新带动 caseNumberIdentity 批量', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.loadGroups();
    expect(h.getSmsGroups).toHaveBeenCalledWith(SMS_GROUP_PAGE_SIZE, 0);
    expect(s.groupsTotal).toBe(7);
    await flush();
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({
      numbers: ['13800000000', '13900000000'],
    });
    expect(s.identities).toHaveLength(1);
  });

  it('身份卡失败保旧值、不写页面 error（宁旧勿假零）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.loadGroups();
    await flush();
    expect(s.identities).toHaveLength(1);
    h.caseNumberIdentity = vi.fn(async () => ({ error: '身份卡通道坏了' }));
    s.error = null;
    await s.loadGroups();
    await flush();
    expect(s.identities).toHaveLength(1);
    expect(s.error).toBeNull();
  });

  it('store 对 numbers 零变形（D-3）：组号原样进 caseNumberIdentity', async () => {
    const h = baseHandlers({ getSmsGroups: vi.fn(async () => [group(' +8613800000000 ')]) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.loadGroups();
    await flush();
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: [' +8613800000000 '] });
  });

  it('caseNumberIdentity 分批上限：501 个号码 → 500 + 1 两批合并', async () => {
    const nums = Array.from({ length: 501 }, (_, i) => `n${i}`);
    const calls: number[] = [];
    const h = baseHandlers({
      caseNumberIdentity: vi.fn(async ({ numbers }: { numbers: string[] }) => {
        calls.push(numbers.length);
        return { rows: numbers.map((n) => identityRow(n)) };
      }),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(nums);
    expect(calls).toEqual([500, 1]);
    expect(s.identities).toHaveLength(501);
  });

  it('refreshIdentity 去重且空集清卡', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['a', 'a', 'b']);
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['a', 'b'] });
    await s.refreshIdentity([]);
    expect(s.identities).toEqual([]);
  });

  it('桥面缺失（无 electronAPI）写路径结构化回错，不抛', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const s = useSmsStore();
    expect(await s.bindNumberToParty({ partyId: 1, rawNumber: 'x' })).toEqual({ ok: false, error: '渲染层未注入 electronAPI' });
    expect(await s.revokeBinding({ boundPartyId: 1, contactId: 2, rawNumber: 'x' })).toEqual({ ok: false, error: '渲染层未注入 electronAPI' });
    expect(await s.partiesOfCase(1)).toEqual({ ok: false, error: '渲染层未注入 electronAPI' });
    expect(await s.bindNumberToCourt({ courtId: 1, rawNumber: 'x' })).toEqual({ ok: false, error: '渲染层未注入 electronAPI' });
    expect(await s.unbindNumberFromCourt({ courtId: 1, rawNumber: 'x' })).toEqual({ ok: false, error: '渲染层未注入 electronAPI' });
  });
});

describe('sms store · 身份卡合并语义（④b 收口 T-1）', () => {
  /** 模拟后端 caseNumberIdentity：只回显「拥有被查询号码」的行（rawNumbers 含输入或 number 相等） */
  function identityServer(getDb: () => NumberIdentityRow[]) {
    return vi.fn(async ({ numbers }: { numbers: string[] }) => ({
      rows: getDb().filter((r) => numbers.some((n) => r.rawNumbers.includes(n) || r.number === n)),
    }));
  }

  it('未查询保留 + 命中替换：单号重取不覆写他号（绑定 A 后同页 B/C 徽标不翻）', async () => {
    let db = [identityRow('A'), identityRow('B'), identityRow('C')];
    const h = baseHandlers({ caseNumberIdentity: identityServer(() => db) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['A', 'B', 'C']);
    expect(s.identities).toHaveLength(3);
    const bRow = s.identities.find((r) => r.number === 'B');
    const cRow = s.identities.find((r) => r.number === 'C');
    // A 换绑新当事人（B/C 行对象不变——旧覆写语义会让它们整屏翻「未绑定」）
    db = [identityRow('A', ['A'], '李四'), ...db.slice(1)];
    const res = await s.bindNumberToParty({ partyId: 7, rawNumber: 'A' }); // 内部只重取 ['A']
    expect(res.ok).toBe(true);
    await flush();
    expect(s.identities).toHaveLength(3);
    expect(s.identities.find((r) => r.number === 'A')?.bindings[0].partyName).toBe('李四');
    expect(s.identities.find((r) => r.number === 'B')).toBe(bRow);
    expect(s.identities.find((r) => r.number === 'C')).toBe(cRow);
  });

  it('确认缺席：查询号无回显 ⇒ 删除其现有条目（含 raw 形态匹配），未查询号保留', async () => {
    let db = [identityRow('13800000000', ['+8613800000000', '13800000000']), identityRow('13900000000')];
    const h = baseHandlers({ caseNumberIdentity: identityServer(() => db) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['13800000000', '13900000000']);
    expect(s.identities).toHaveLength(2);
    db = db.slice(1); // 138 已解绑（后端不再回显）
    // 以 raw 形态输入查询 ⇒ 命中判定与缺席删除都按 rawNumbers/number 两形（零归一 D-3）
    await s.refreshIdentity(['+8613800000000']);
    expect(s.identities).toHaveLength(1);
    expect(s.identities[0].number).toBe('13900000000');
  });

  it('一号码多主体＝多行：命中按归一 number 整组替换（旧行不残留）', async () => {
    let db = [identityRow('A', ['A'], '张三')];
    const h = baseHandlers({ caseNumberIdentity: identityServer(() => db) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['A']);
    expect(s.identities).toHaveLength(1);
    db = [
      identityRow('A', ['A'], '张三'),
      identityRow('A', ['A'], '李四'),
    ]; // 同归一号双主体（④a 行形状：一主体一行）
    await s.refreshIdentity(['A']);
    const aRows = s.identities.filter((r) => r.number === 'A');
    expect(aRows).toHaveLength(2);
    expect(s.identities).toHaveLength(2); // 旧单行被整组替换，无残留
    // 默认 sort 按 UTF-16 码元：张(U+5F20) < 李(U+674E)
    expect(aRows.map((r) => r.bindings[0].partyName).sort()).toEqual(['张三', '李四']);
  });

  it('查询失败/异常：整体保旧值（三态都不施加）', async () => {
    const db = [identityRow('A'), identityRow('B')];
    const h = baseHandlers({ caseNumberIdentity: identityServer(() => db) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['A', 'B']);
    h.caseNumberIdentity = vi.fn(async () => ({ error: '通道坏了' }));
    await s.refreshIdentity(['A']); // A 查询失败 ⇒ A/B 行原样
    expect(s.identities).toEqual(db);
  });

  it('空输入清卡（既定语义）：dialog 侧空号防御见 NumberBindDialog', async () => {
    const h = baseHandlers({ caseNumberIdentity: identityServer(() => [identityRow('A')]) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.refreshIdentity(['A']);
    expect(s.identities).toHaveLength(1);
    await s.refreshIdentity([]);
    expect(s.identities).toEqual([]);
  });
});

describe('sms store · 会话与角标', () => {
  it('selectGroup：getSmsByNumber(number,500) + 按行 id 批量取角标', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.selectGroup('13800000000');
    expect(h.getSmsByNumber).toHaveBeenCalledWith('13800000000', SMS_THREAD_LIMIT);
    expect(h.getCourtDocCountsBySms).toHaveBeenCalledWith([101]);
    expect(s.courtDocCounts).toEqual({ 101: 2 });
    expect(s.currentNumber).toBe('13800000000');
  });

  it('空会话不请求角标且清空旧计数', async () => {
    const h = baseHandlers({ getSmsByNumber: vi.fn(async () => []) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.selectGroup('13800000000');
    expect(h.getCourtDocCountsBySms).not.toHaveBeenCalled();
    expect(s.courtDocCounts).toEqual({});
  });

  it('本案文书 dialog 转发 getCourtDocumentsBySms(smsId)', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.loadCourtDocsForSms(101);
    expect(h.getCourtDocumentsBySms).toHaveBeenCalledWith(101);
    expect(res).toEqual({ ok: true, rows: [{ id: 555, document_name: '传票.pdf' }] });
  });
});

describe('sms store · pin 与搜索', () => {
  it('togglePin 未置顶→pinSmsNumber 后整表重拉；已置顶→unpin', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.togglePin(group('13800000000'));
    expect(h.pinSmsNumber).toHaveBeenCalledWith('13800000000');
    expect(h.getSmsGroups).toHaveBeenCalledTimes(1);
    await s.togglePin(group('13900000000', true));
    expect(h.unpinSmsNumber).toHaveBeenCalledWith('13900000000');
    expect(h.getSmsGroups).toHaveBeenCalledTimes(2);
  });

  it('pin 桥回 success:false → 结构化错误且不重拉', async () => {
    const h = baseHandlers({ pinSmsNumber: vi.fn(async () => ({ success: false })) });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.togglePin(group('13800000000'));
    expect(res).toEqual({ ok: false, error: '置顶操作未生效' });
    expect(h.getSmsGroups).not.toHaveBeenCalled();
  });

  it('search：关键词 trim 后 (kw,500)；空词退搜索态并重拉组', async () => {
    const h = baseHandlers({ searchSms: vi.fn(async () => [{ id: 1, number: '13800000000', content: '民初', time: null, direction: '收' }]) });
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.search('  民初  ');
    expect(h.searchSms).toHaveBeenCalledWith('民初', SMS_SEARCH_LIMIT);
    expect(s.searching).toBe(true);
    expect(s.searchResults).toHaveLength(1);
    h.getSmsGroups.mockClear();
    await s.search('   ');
    expect(s.searching).toBe(false);
    expect(s.searchResults).toHaveLength(0);
    await flush();
    expect(h.getSmsGroups).toHaveBeenCalledTimes(1);
  });

  it('openSearchResult：退搜索并打开该号码会话', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    s.openSearchResult('13800000000');
    await flush();
    expect(s.searching).toBe(false);
    expect(s.currentNumber).toBe('13800000000');
    expect(h.getSmsByNumber).toHaveBeenCalledWith('13800000000', SMS_THREAD_LIMIT);
  });
});

describe('sms store · 归案写路径', () => {
  it('bindNumberToParty：label 固定 null（M 裁决）、existed 透传、成功后重取该号身份卡', async () => {
    const h = baseHandlers({ partyContactAdd: vi.fn(async () => ({ contactId: 9, existed: true })) });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.bindNumberToParty({ partyId: 7, rawNumber: '13800000000' });
    expect(h.partyContactAdd).toHaveBeenCalledWith({ partyId: 7, rawNumber: '13800000000', label: null });
    expect(res).toEqual({ ok: true, contactId: 9, existed: true });
    await flush();
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['13800000000'] });
  });

  it('bind 域错误透传（不建档级联）', async () => {
    const h = baseHandlers({ partyContactAdd: vi.fn(async () => ({ error: '号码形态非法' })) });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.bindNumberToParty({ partyId: 7, rawNumber: 'abc' });
    expect(res).toEqual({ ok: false, error: '号码形态非法' });
  });

  it('revokeBinding：partyId 用 boundPartyId、changed 转发（D-2/记账1）、防御性重取身份卡', async () => {
    const h = baseHandlers({ partyContactRevoke: vi.fn(async () => ({ ok: true, changed: 0 })) });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.revokeBinding({ boundPartyId: 3, contactId: 9, rawNumber: '13800000000' });
    expect(h.partyContactRevoke).toHaveBeenCalledWith({ partyId: 3, contactId: 9 });
    expect(res).toEqual({ ok: true, changed: 0 });
    await flush();
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['13800000000'] });
  });

  it('partiesOfCase：三组拍平为候选（含 side）；域错误结构化回传', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.partiesOfCase(42);
    expect(res).toEqual({
      ok: true,
      parties: [
        { partyId: 7, name: '张三', side: 'plaintiff' },
        { partyId: 8, name: '李四', side: 'defendant' },
      ],
    });
    h.caseWorkspace = vi.fn(async () => ({ error: '案件不存在' }));
    const bad = await s.partiesOfCase(43);
    expect(bad).toEqual({ ok: false, error: '案件不存在' });
  });

  it('ensureCaseByNumber / searchCaseOptions：原样转发（trim 关键词、limit 50）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    const ensured = await s.ensureCaseByNumber('（2026）京01民初1号');
    expect(ensured).toEqual({ id: 42, case_number: '（2026）京01民初1号' });
    await s.searchCaseOptions('  民初1号  ');
    expect(h.caseListV2).toHaveBeenCalledWith({ keyword: '民初1号', limit: 50 });
  });
});

describe('sms store · ⑩c-1 归法院写路径（caseCourtNumberBind/Unbind）', () => {
  /** 写成功后身份卡回显带 courtBindings 的行（courtBindings→徽标第四态的取数闭环） */
  function courtIdentityServer() {
    return vi.fn(async () => ({
      rows: [
        {
          number: '13800000000',
          rawNumbers: ['+8613800000000', '13800000000'],
          isService: false,
          bindings: [],
          courtBindings: [{ courtId: 3, courtName: '上海市浦东新区人民法院', caseCount: 2 }],
        },
      ],
    }));
  }

  it('bindNumberToCourt：入参 {courtId, number=原始串（渲染层零归一）}；changed:true ⇒ 重取身份卡且 courtBindings 落卡', async () => {
    const h = baseHandlers({
      caseCourtNumberBind: vi.fn(async () => ({ ok: true, changed: true })),
      caseNumberIdentity: courtIdentityServer(),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.bindNumberToCourt({ courtId: 3, rawNumber: '+8613800000000' });
    expect(h.caseCourtNumberBind).toHaveBeenCalledWith({ courtId: 3, number: '+8613800000000' });
    expect(res).toEqual({ ok: true, changed: true });
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['+8613800000000'] });
    expect(s.identities[0].courtBindings).toHaveLength(1);
    expect(s.identities[0].courtBindings[0].courtName).toBe('上海市浦东新区人民法院');
  });

  it('bind 幂等（重复绑定）→ {ok:true, changed:false}，仍重取身份卡（回显口径统一）', async () => {
    const h = baseHandlers({
      caseCourtNumberBind: vi.fn(async () => ({ ok: true, changed: false })),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.bindNumberToCourt({ courtId: 3, rawNumber: '13800000000' });
    expect(res).toEqual({ ok: true, changed: false });
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['13800000000'] });
  });

  it('bind 校验失败信封（{ok:false,error} 无 changed 键）→ 错误上浮且**不重取身份卡**（假成功零传染）', async () => {
    const h = baseHandlers({
      caseCourtNumberBind: vi.fn(async () => ({ ok: false, error: '法院不存在' })),
      caseNumberIdentity: vi.fn(async () => ({ rows: [] })),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.bindNumberToCourt({ courtId: 999, rawNumber: '13800000000' });
    expect(res).toEqual({ ok: false, error: '法院不存在' });
    expect(h.caseNumberIdentity).not.toHaveBeenCalled();
  });

  it('unbindNumberFromCourt：按归一键解、成功重取身份卡；重复解绑 changed:false 如实转发', async () => {
    const h = baseHandlers({
      caseCourtNumberUnbind: vi.fn(async () => ({ ok: true, changed: false })),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    const res = await s.unbindNumberFromCourt({ courtId: 3, rawNumber: '13800000000' });
    expect(h.caseCourtNumberUnbind).toHaveBeenCalledWith({ courtId: 3, number: '13800000000' });
    expect(res).toEqual({ ok: true, changed: false });
    expect(h.caseNumberIdentity).toHaveBeenCalledWith({ numbers: ['13800000000'] });
  });

  it('unbind 失败信封不重取身份卡；异常走 catch 结构化（规范⑦不静默吞错）', async () => {
    const h = baseHandlers({
      caseCourtNumberUnbind: vi.fn(async () => ({ ok: false, error: '参数非法' })),
      caseNumberIdentity: vi.fn(async () => ({ rows: [] })),
    });
    mockElectronAPI(h);
    const s = useSmsStore();
    expect(await s.unbindNumberFromCourt({ courtId: 0, rawNumber: 'x' })).toEqual({ ok: false, error: '参数非法' });
    expect(h.caseNumberIdentity).not.toHaveBeenCalled();
    h.caseCourtNumberUnbind = vi.fn(async () => {
      throw new Error('桥炸了');
    });
    expect(await s.unbindNumberFromCourt({ courtId: 3, rawNumber: 'x' })).toEqual({ ok: false, error: '桥炸了' });
  });
});

describe('sms store · 事件（T15a）', () => {
  it('sms-arrived（载荷无 number）→ 组+会话整表重取 + App 钩子', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    const ui = vi.fn();
    await s.selectGroup('13800000000');
    s.attach({ onSmsArrived: ui });
    h.getSmsGroups.mockClear();
    h.getSmsByNumber.mockClear();
    h.__arrived.fire({ serial: 'A', isNew: true });
    await flush();
    expect(h.getSmsGroups).toHaveBeenCalledTimes(1);
    expect(h.getSmsByNumber).toHaveBeenCalledTimes(1);
    expect(ui).toHaveBeenCalledWith({ serial: 'A', isNew: true });
  });

  it('court-docs-arrived → 当前会话角标 + 组刷新', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.selectGroup('13800000000');
    s.attach();
    h.getSmsByNumber.mockClear();
    h.getSmsGroups.mockClear();
    h.__docs.fire({ serial: 'A', smsId: 101, count: 1 });
    await flush();
    expect(h.getSmsByNumber).toHaveBeenCalledTimes(1);
    expect(h.getSmsGroups).toHaveBeenCalledTimes(1);
  });

  it('sync-completed → refresh（组+会话）', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    await s.selectGroup('13800000000');
    s.attach();
    h.getSmsGroups.mockClear();
    h.__sync.fire({ serial: 'A' });
    await flush();
    expect(h.getSmsGroups).toHaveBeenCalledTimes(1);
  });

  it('attach 幂等 + detach 全量反订阅（三桥全卸）', () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useSmsStore();
    s.attach();
    s.attach();
    expect(h.__arrived.size()).toBe(1);
    expect(h.__docs.size()).toBe(1);
    expect(h.__sync.size()).toBe(1);
    s.detach();
    expect(h.__arrived.size()).toBe(0);
    expect(h.__docs.size()).toBe(0);
    expect(h.__sync.size()).toBe(0);
  });
});
