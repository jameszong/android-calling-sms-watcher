/**
 * 收尾卡（T16-11）store 增量表驱动测试（任务书 §4.1）：
 *  ① devices `syncOverallPercentage` 纯导出（原 App :392-411 算术逐字：各 phase 33%
 *     权重 / 初始 5% / cap 99）；
 *  ② documents `subpoenaDocsByCaseNumber` mock 桥透传（typed 成员薄转发，§2-E）；
 *  ③ cases `loadCaseSelectRows`（ok rows / DomainError→[] / 桥异常→[]，§2-F）；
 *  ④ clock store（mock NtpBridge：sync 成功/失败不抛 / tick 起停 / 10min 重校准——
 *     timer 用 vi.useFakeTimers，§2-G）。
 * 零真实网络/设备依赖；mock window.electronAPI（environment=node，同 forwardRules 先例）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { syncOverallPercentage } from '../src/stores/devices';
import type { SyncProgressEntry } from '../src/deviceIdentity/syncProgress';
import { useDocumentsStore } from '../src/stores/documents';
import { useCasesStore } from '../src/stores/cases';
import { useClockStore } from '../src/stores/clock';

let prevWindow: unknown;
function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});
afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

describe('syncOverallPercentage（§2-J，App :392-411 算术逐字）', () => {
  const cases: Array<{ name: string; entry: SyncProgressEntry | undefined; want: number }> = [
    { name: '无条目 → 0', entry: undefined, want: 0 },
    { name: 'phase 进行中但无任何 total → 初始 5', entry: { phase: 'calls' }, want: 5 },
    { name: '单 phase 半程 → 17（0.5×⅓→16.67 round）', entry: { phase: 'calls', calls: { current: 50, total: 100 }, sms: { current: 0, total: 0 }, mms: { current: 0, total: 0 } }, want: 17 },
    { name: '三 phase 全满 → cap 99（不满 100）', entry: { phase: 'mms', calls: { current: 9, total: 9 }, sms: { current: 9, total: 9 }, mms: { current: 9, total: 9 } }, want: 99 },
    { name: 'completed 终态 → 99', entry: { phase: 'completed', calls: { current: 3, total: 3 }, sms: { current: 2, total: 2 }, mms: { current: 1, total: 1 }, completed: {} }, want: 99 },
    { name: 'total=0 的 phase 不计权（除零防）', entry: { phase: 'sms', calls: { current: 1, total: 0 }, sms: { current: 0, total: 0 }, mms: { current: 0, total: 0 } }, want: 5 },
    { name: 'starting（初始条目三 0/0）→ 5', entry: { phase: 'starting', calls: { current: 0, total: 0 }, sms: { current: 0, total: 0 }, mms: { current: 0, total: 0 } }, want: 5 },
    { name: 'phase 空串无 total → 0（s.phase 假值不兜 5）', entry: { phase: '' }, want: 0 },
    { name: '两 phase 满 + 一 phase 半 → 83（(2+0.5)/3=83.33 round）', entry: { phase: 'mms', calls: { current: 5, total: 5 }, sms: { current: 5, total: 5 }, mms: { current: 3, total: 6 } }, want: 83 },
  ];
  for (const c of cases) {
    it(c.name, () => {
      expect(syncOverallPercentage(c.entry)).toBe(c.want);
    });
  }
});

describe('documents.subpoenaDocsByCaseNumber（§2-E mock 桥透传）', () => {
  const docRow = { id: 7, file_path: 'D:\\dl\\传票.pdf' } as unknown as DecoratedDocRow;

  it('透传 (caseNumber, limit)，默认 limit=20（旧 App 直调同参）', async () => {
    const spy = vi.fn(async () => [docRow]);
    mockElectronAPI({ getSubpoenaDocumentsByCaseNumber: spy });
    const store = useDocumentsStore();
    const got = await store.subpoenaDocsByCaseNumber('（2026）云0381民初3259号');
    expect(spy).toHaveBeenCalledWith('（2026）云0381民初3259号', 20);
    expect(got).toEqual([docRow]);
  });

  it('显式 limit 原样传', async () => {
    const spy = vi.fn(async () => []);
    mockElectronAPI({ getSubpoenaDocumentsByCaseNumber: spy });
    await useDocumentsStore().subpoenaDocsByCaseNumber('a', 5);
    expect(spy).toHaveBeenCalledWith('a', 5);
  });

  it('桥缺失（无 electronAPI）→ []（store 纪律；不抛）', async () => {
    (globalThis as Record<string, unknown>).window = {};
    await expect(useDocumentsStore().subpoenaDocsByCaseNumber('a')).resolves.toEqual([]);
  });

  it('桥异常原样上抛（不在转发层吞错——由 loadHearingSubpoenas 外层承接，迁移前语义）', async () => {
    mockElectronAPI({ getSubpoenaDocumentsByCaseNumber: async () => { throw new Error('db'); } });
    await expect(useDocumentsStore().subpoenaDocsByCaseNumber('a')).rejects.toThrow('db');
  });
});

describe('cases.loadCaseSelectRows（§2-F：DomainError/异常→[]，原组件 :362-369 语义）', () => {
  const row = { id: 1, title: 't', case_numbers: [], current_court_name: null } as unknown as CaseListRowV2;

  it('ok → 写入 rows，参数 { limit }（默认 300 同旧直调）', async () => {
    const spy = vi.fn(async () => ({ rows: [row], total: 1 }));
    mockElectronAPI({ caseListV2: spy });
    const store = useCasesStore();
    await store.loadCaseSelectRows();
    expect(spy).toHaveBeenCalledWith({ limit: 300 });
    expect(store.caseSelectRows).toEqual([row]);
  });

  // caseListV2 在 store 内经 `.call(window.electronAPI, …)` 转发，mock 只记录实参不记 thisArg
  it('自定义 limit', async () => {
    const spy = vi.fn(async () => ({ rows: [], total: 0 }));
    mockElectronAPI({ caseListV2: spy });
    await useCasesStore().loadCaseSelectRows(5);
    expect(spy).toHaveBeenCalledWith({ limit: 5 });
  });

  it('DomainError → 清空（保交互，不掉空下拉成旧数据）', async () => {
    mockElectronAPI({ caseListV2: async () => ({ error: '域表未就位' }) });
    const store = useCasesStore();
    await store.loadCaseSelectRows();
    expect(store.caseSelectRows).toEqual([]);
  });

  it('桥抛错 → 清空不抛', async () => {
    mockElectronAPI({ caseListV2: async () => { throw new Error('boom'); } });
    await expect(useCasesStore().loadCaseSelectRows()).resolves.toBeUndefined();
    expect(useCasesStore().caseSelectRows).toEqual([]);
  });

  it('与 rows/loadList 独立（过滤语义不混：loadList 的搜索态不污染选择器集）', async () => {
    mockElectronAPI({
      caseListV2: async (opts: { keyword?: string }) =>
        opts?.keyword ? { rows: [], total: 0 } : { rows: [row], total: 1 },
    });
    const store = useCasesStore();
    store.keyword = '搜掉的';
    await store.loadList();
    expect(store.rows).toEqual([]);
    await store.loadCaseSelectRows();
    expect(store.caseSelectRows).toEqual([row]);
  });
});

describe('clock store（§2-G：mock NtpBridge + fake timers）', () => {
  const NTP_MS = 1700000000000;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(1000));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('syncNtpTime 成功 → 写 nowEpochMs/ntpSource；todayDateKey 随动（东八区）', async () => {
    mockElectronAPI({ getNtpTime: async () => ({ epochMs: NTP_MS, source: 'ntp.example' }) });
    const store = useClockStore();
    await store.syncNtpTime();
    expect(store.nowEpochMs).toBe(NTP_MS);
    expect(store.ntpSource).toBe('ntp.example');
    // 1700000000000 = 2023-11-14T22:13:20Z → 东八区 2023-11-15
    expect(store.todayDateKey).toBe('2023-11-15');
  });

  it('桥 reject 不抛（catch console.error），值保持；source 缺省回落 local', async () => {
    const spy = vi.fn(async () => { throw new Error('net'); });
    mockElectronAPI({ getNtpTime: spy });
    const store = useClockStore();
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(store.syncNtpTime()).resolves.toBeUndefined();
    expect(store.nowEpochMs).toBe(1000);
    expect(errSpy).toHaveBeenCalled();
    errSpy.mockRestore();

    mockElectronAPI({ getNtpTime: async () => ({ epochMs: NTP_MS }) });
    await store.syncNtpTime();
    expect(store.ntpSource).toBe('local');
  });

  it('res 无 epochMs → 不写值', async () => {
    mockElectronAPI({ getNtpTime: async () => ({ source: 'x' }) });
    const store = useClockStore();
    await store.syncNtpTime();
    expect(store.nowEpochMs).toBe(1000);
    expect(store.ntpSource).toBe('local');
  });

  it('start：初同步 + 1s tick 自增 + 10min 重校准；stop 双清', async () => {
    const spy = vi.fn(async () => ({ epochMs: NTP_MS, source: 'ntp' }));
    mockElectronAPI({ getNtpTime: spy });
    const store = useClockStore();
    store.start();
    await vi.advanceTimersByTimeAsync(0); // 冲掉初同步的微任务
    expect(spy).toHaveBeenCalledTimes(1);
    expect(store.nowEpochMs).toBe(NTP_MS);

    await vi.advanceTimersByTimeAsync(3000); // 3 次 tick
    expect(store.nowEpochMs).toBe(NTP_MS + 3000);

    // t=3000 → 903000：重校准在 t=600000 回写 NTP_MS，其后 3 个 tick 自增；
    // 若无重校准会是 NTP_MS+603000，此断言足以证明回写发生。
    await vi.advanceTimersByTimeAsync(600000);
    await vi.advanceTimersByTimeAsync(0); // 冲掉重校准 sync 的 promise 回写微任务
    expect(spy).toHaveBeenCalledTimes(2);
    expect(store.nowEpochMs).toBe(NTP_MS + 3000);

    store.stop();
    await vi.advanceTimersByTimeAsync(65000);
    expect(spy).toHaveBeenCalledTimes(2); // 重校准 timer 已停
    expect(store.nowEpochMs).toBe(NTP_MS + 3000); // tick 已停
  });

  it('stop 未 start 不抛（幂等）；重复 start 不叠 timer', async () => {
    const spy = vi.fn(async () => ({ epochMs: NTP_MS }));
    mockElectronAPI({ getNtpTime: spy });
    const store = useClockStore();
    store.stop();
    store.start();
    store.start(); // 二次 start 先清旧 timer 再装（逐字原 initClock 的 clearInterval 防御）
    await vi.advanceTimersByTimeAsync(2000);
    // 若 tick 叠加，自增会是 +4000：
    expect(store.nowEpochMs).toBe(NTP_MS + 2000);
    store.stop();
  });

  it('桥缺失（无 electronAPI）→ sync 静默不写不抛', async () => {
    (globalThis as Record<string, unknown>).window = {};
    const store = useClockStore();
    await expect(store.syncNtpTime()).resolves.toBeUndefined();
    expect(store.nowEpochMs).toBe(1000);
  });
});
