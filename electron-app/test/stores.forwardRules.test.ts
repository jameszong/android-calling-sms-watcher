/**
 * ⑤b 新增：stores/forwardRules.ts —— 短信转发规则（rule:* 契约通道）。
 * 钉死：
 *  ① usersTextToList / listToUsersText 双向转换唯一出口（模板零 split/join；
 *     含脏 JSON 串兜底与损坏输入不抛错的迁移前 editRule 语义）；
 *  ② CRUD envelope 错误分支透出（不抛）、成功后 reload；
 *  ③ update 是**整行替换**（F-6）：回传全字段、editingId 缺失即拒（绝不误伤他行）；
 *  ④ device_serial 空串原样传（行为零变；null=全部设备是显示侧口径，store 不造词）。
 *  ⑤ M1（2026-11-18）：draft 是 reactive——`draft.wecom_users` 是 Proxy 数组，
 *     直接过桥给 ipcRenderer.invoke 会抛 DataCloneError（真机「An object could not
 *     be cloned」报修）。钉死 draftToInput 产出**可结构化克隆**的普通数组。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import {
  useForwardRulesStore,
  newRuleDraft,
  usersTextToList,
  listToUsersText,
} from '../src/stores/forwardRules';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

const rowView = (over: Record<string, unknown> = {}) => ({
  id: 1,
  device_serial: 'emulator-5554',
  sender_number: '1069',
  wecom_agentid: '100',
  wecom_secret: 'sec',
  wecom_name: 'app',
  wecom_corpid: 'ww1',
  wecom_users: ['u1', 'u2'],
  ...over,
});

describe('forwardRules store（⑤b）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  /* ---------------- ① 双向转换纯函数 ---------------- */

  const parseCases: Array<{ name: string; text: string | null | undefined; want: string[] }> = [
    { name: '逗号串 trim+滤空段', text: ' u1 , u2 ,,u3 ', want: ['u1', 'u2', 'u3'] },
    { name: '空/空白/null → []', text: '   ', want: [] },
    { name: 'null → []', text: null, want: [] },
    { name: 'JSON 数组串兜底（ruleService 未解析形态）', text: '["a","b"]', want: ['a', 'b'] },
    { name: '坏 JSON 串（[ 开头）落逗号切分不抛', text: '["a",broken', want: ['["a"', 'broken'] },
    { name: '单值', text: 'solo', want: ['solo'] },
  ];
  for (const c of parseCases) {
    it(`usersTextToList：${c.name}`, () => {
      expect(usersTextToList(c.text)).toEqual(c.want);
    });
  }

  it('listToUsersText：数组→逗号串；null/损坏→空串（不抛）', () => {
    expect(listToUsersText(['u1', 'u2'])).toBe('u1,u2');
    expect(listToUsersText([])).toBe('');
    expect(listToUsersText(null)).toBe('');
    expect(listToUsersText(undefined)).toBe('');
    expect(listToUsersText('oops' as unknown as string[])).toBe('');
  });

  /* ---------------- ② load / openAdd / openEdit ---------------- */

  it('load：rows 解包；rejection → {ok:false,error} 且 rules 不清空', async () => {
    mockElectronAPI({ ruleList: async () => ({ rows: [rowView()], total: 1 }) });
    const store = useForwardRulesStore();
    expect(await store.load()).toEqual({ ok: true });
    expect(store.rules.length).toBe(1);
    mockElectronAPI({ ruleList: async () => { throw new Error('db busy'); } });
    const r = await store.load();
    expect(r.ok).toBe(false);
    expect(r.error).toContain('db busy');
    expect(store.rules.length).toBe(1);
  });

  it('openEdit 回填草稿（users 拷贝不共享引用）；openAdd 清 id 清草稿', () => {
    const store = useForwardRulesStore();
    const row = rowView({ wecom_users: ['u1', 'u2'] });
    store.openEdit(row as never);
    expect(store.editingId).toBe(1);
    expect(store.draft.wecom_users).toEqual(['u1', 'u2']);
    store.draft.wecom_users.push('u3');
    expect(row.wecom_users).toEqual(['u1', 'u2']); // 草稿写不回视图行
    store.openAdd();
    expect(store.editingId).toBe(null);
    expect(store.draft).toEqual(newRuleDraft());
  });

  it('openEdit 容忍 wecom_users=null（损坏行）→ 空数组草稿', () => {
    const store = useForwardRulesStore();
    store.openEdit(rowView({ wecom_users: null }) as never);
    expect(store.draft.wecom_users).toEqual([]);
  });

  /* ---------------- ③ add / update / remove ---------------- */

  it('add：载荷含全 7 字段（users 数组态直传，主进程 ruleService 做 JSON 化）；成功 reload', async () => {
    let sent: Record<string, unknown> | null = null;
    let listCalls = 0;
    mockElectronAPI({
      ruleAdd: async (r: Record<string, unknown>) => { sent = r; return { ok: true, id: 9 }; },
      ruleList: async () => { listCalls += 1; return { rows: [], total: 0 }; },
    });
    const store = useForwardRulesStore();
    Object.assign(store.draft, { device_serial: '', sender_number: '12368', wecom_users: ['a'] });
    const r = await store.add();
    expect(r).toEqual({ ok: true, id: 9 });
    expect(sent).toMatchObject({ device_serial: '', sender_number: '12368', wecom_users: ['a'] });
    expect(Object.keys(sent!)).toEqual([
      'device_serial', 'sender_number', 'wecom_agentid', 'wecom_secret', 'wecom_name', 'wecom_corpid', 'wecom_users',
    ]);
    expect(listCalls).toBe(1);
  });

  it('add 失败（envelope ok:false）：error 透出、不 reload', async () => {
    let listCalls = 0;
    mockElectronAPI({
      ruleAdd: async () => ({ ok: false, error: '缺少企微字段' }),
      ruleList: async () => { listCalls += 1; return { rows: [], total: 0 }; },
    });
    const store = useForwardRulesStore();
    const r = await store.add();
    expect(r).toEqual({ ok: false, error: '缺少企微字段' });
    expect(listCalls).toBe(0);
  });

  it('update（F-6 整行替换）：回传 id+全字段；editingId=null 直接拒绝且不发通道调用', async () => {
    const seen: unknown[] = [];
    mockElectronAPI({
      ruleUpdate: async (input: unknown) => { seen.push(input); return { ok: true, changed: true }; },
      ruleList: async () => ({ rows: [], total: 0 }),
    });
    const store = useForwardRulesStore();
    const reject = await store.update();
    expect(reject.ok).toBe(false);
    expect(seen.length).toBe(0);
    store.openEdit(rowView({ id: 4 }));
    store.draft.wecom_name = '改名后';
    const r = await store.update();
    expect(r.ok).toBe(true);
    expect(seen[0]).toMatchObject({ id: 4, wecom_name: '改名后' });
    expect(Object.keys(seen[0] as object)).toEqual(
      ['id', 'device_serial', 'sender_number', 'wecom_agentid', 'wecom_secret', 'wecom_name', 'wecom_corpid', 'wecom_users'],
    );
  });

  it('update/remove 失败兜底：无 error 字段也有默认文案；rejection 归并不抛', async () => {
    mockElectronAPI({
      ruleUpdate: async () => ({ ok: false }) as never,
      ruleDelete: async () => { throw new Error('gone'); },
      ruleList: async () => ({ rows: [], total: 0 }),
    });
    const store = useForwardRulesStore();
    store.openEdit(rowView());
    const r1 = await store.update();
    expect(r1).toEqual({ ok: false, error: '更新失败' });
    const r2 = await store.remove(3);
    expect(r2.ok).toBe(false);
    expect(r2.error).toContain('gone');
  });

  it('remove：{id} 入参、成功后 reload', async () => {
    let seenId: number | null = null;
    let listCalls = 0;
    mockElectronAPI({
      ruleDelete: async (p: { id: number }) => { seenId = p.id; return { ok: true, changed: true }; },
      ruleList: async () => { listCalls += 1; return { rows: [], total: 0 }; },
    });
    const store = useForwardRulesStore();
    expect(await store.remove(7)).toEqual({ ok: true });
    expect(seenId).toBe(7);
    expect(listCalls).toBe(1);
  });

  /* ---------------- ⑤ M1：reactive Proxy 数组不得直接过桥（DataCloneError 回归钉） ---------------- */

  it('M1：add 载荷可 structuredClone（draft.wecom_users 必须是普通数组，非 reactive Proxy）', async () => {
    let sent: Record<string, unknown> | null = null;
    mockElectronAPI({
      // 主进程 ipcRenderer.invoke 的真实行为：入参经结构化克隆；reactive Proxy 必抛。
      ruleAdd: async (r: Record<string, unknown>) => {
        structuredClone(r); // 修复前：DataCloneError: could not be cloned
        sent = r;
        return { ok: true, id: 1 };
      },
      ruleList: async () => ({ rows: [], total: 0 }),
    });
    const store = useForwardRulesStore();
    // 真实路径：openEdit 回填后 draft.wecom_users 是 reactive Proxy 数组
    store.openEdit(rowView({ wecom_users: ['u1', 'u2'] }) as never);
    store.editingId = null; // 回到新增态（与设置页「新增」按钮同形）
    const r = await store.add();
    expect(r.ok).toBe(true);
    // 载荷 wecom_users 是普通数组（Proxy 判定：toRaw 不等于原对象）且内容不变
    expect(sent!.wecom_users).toEqual(['u1', 'u2']);
    expect(() => structuredClone(sent)).not.toThrow();
  });

  it('M1：update 载荷 {id,...payload} 同形可 structuredClone', async () => {
    let sent: Record<string, unknown> | null = null;
    mockElectronAPI({
      ruleUpdate: async (r: Record<string, unknown>) => {
        structuredClone(r);
        sent = r;
        return { ok: true, changed: true };
      },
      ruleList: async () => ({ rows: [], total: 0 }),
    });
    const store = useForwardRulesStore();
    store.openEdit(rowView({ id: 5, wecom_users: ['a', 'b'] }) as never);
    const r = await store.update();
    expect(r.ok).toBe(true);
    expect(sent).toMatchObject({ id: 5, wecom_users: ['a', 'b'] });
    expect(() => structuredClone(sent)).not.toThrow();
  });
});
