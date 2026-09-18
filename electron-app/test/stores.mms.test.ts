/**
 * stores/mms.ts 单测（切片④b）。钉：
 * ① mms:query 分页入参与信封；
 * ② mmsAttachments **判别用 'error' in res**（rows:[] 是成功空态不是错误——④a 契约注记，
 *    真值判错会把空附件误报成错误）；
 * ③ mms-arrived 刷新 + App UI 钩子；sync-completed 刷新；
 * ④ T15a attach 幂等 / detach 全量反订阅。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useMmsStore, MMS_PAGE_SIZE } from '../src/stores/mms';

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

function baseHandlers(over: Record<string, unknown> = {}): MockApi {
  const mms = makeBridge();
  const sync = makeBridge();
  return {
    mmsQuery: vi.fn(async () => ({
      rows: [{ id: 7, time: '2026-09-18 09:00:00', direction: '收', number: '13800000000', subject: '送达通知', content: '…' }],
      total: 41,
    })),
    mmsAttachments: vi.fn(async () => ({ rows: [], total: 0 })),
    onMmsArrived: mms.bridge,
    onSyncCompleted: sync.bridge,
    __mms: mms,
    __sync: sync,
    ...over,
  };
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

beforeEach(() => {
  prevWindow = (globalThis as Record<string, unknown>).window;
  setActivePinia(createPinia());
});
afterEach(() => {
  (globalThis as Record<string, unknown>).window = prevWindow;
});

describe('mms store · 行读与分页', () => {
  it('load：mms:query {limit:20, offset:0}；setPage(2) → offset:20', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useMmsStore();
    await s.load();
    expect(h.mmsQuery).toHaveBeenCalledWith({ limit: MMS_PAGE_SIZE, offset: 0 });
    expect(s.rows).toHaveLength(1);
    expect(s.total).toBe(41);
    s.setPage(2);
    await flush();
    expect(h.mmsQuery).toHaveBeenLastCalledWith({ limit: 20, offset: 20 });
  });

  it('DomainError 置错误态、保留旧行', async () => {
    let mode = 'ok';
    const h = baseHandlers({
      mmsQuery: vi.fn(async () =>
        mode === 'ok' ? { rows: [{ id: 7 }], total: 1 } : { error: 'mms 表未就位' }),
    });
    mockElectronAPI(h);
    const s = useMmsStore();
    await s.load();
    expect(s.rows).toHaveLength(1);
    mode = 'err';
    await s.load();
    expect(s.error).toBe('mms 表未就位');
    expect(s.rows).toHaveLength(1);
  });

  it('T-3：refresh in-flight 中 setPage(2) ⇒ 发出第二请求（异 offset），旧响应被 reqSeq 丢弃', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const seenOffsets: number[] = [];
    const h = baseHandlers({
      mmsQuery: vi.fn((input: { offset: number }) => {
        seenOffsets.push(input.offset);
        return new Promise((res) => resolvers.push(res as (v: unknown) => void));
      }),
    });
    mockElectronAPI(h);
    const s = useMmsStore();
    const p1 = s.refresh(); // 第一发 offset=0 未返回
    s.setPage(2); // 与 calls 同口径：不得被 in-flight 去重吞掉
    expect(seenOffsets).toEqual([0, 20]);
    resolvers[1]({ rows: [{ id: 2 }], total: 41 }); // 后发先至
    await flush();
    expect(s.rows[0].id).toBe(2);
    resolvers[0]({ rows: [{ id: 7 }], total: 41 }); // 旧 offset=0 迟到
    await Promise.all([p1]);
    await flush();
    expect(s.rows[0].id).toBe(2); // reqSeq 丢旧响应，表格停在第 2 页
  });
});

describe('mms store · 附件（错误判别形态）', () => {
  it.each([
    ['成功空态（rows 空数组≠错误）', { rows: [], total: 0 }, { ok: true, rows: [] }],
    ['信封错误', { error: '彩信不存在' }, { ok: false, error: '彩信不存在' }],
  ])('%s', async (_name, res, expected) => {
    const h = baseHandlers({ mmsAttachments: vi.fn(async () => res) });
    mockElectronAPI(h);
    const s = useMmsStore();
    const got = await s.loadAttachments(7);
    expect(got).toEqual(expected);
  });

  it('抛异常回结构化错误（不静默吞）', async () => {
    const h = baseHandlers({ mmsAttachments: vi.fn(async () => { throw new Error('boom'); }) });
    mockElectronAPI(h);
    const s = useMmsStore();
    const got = await s.loadAttachments(7);
    expect(got).toEqual({ ok: false, error: 'boom' });
  });
});

describe('mms store · 事件（T15a）', () => {
  it('mms-arrived → 刷新 + App 钩子转发', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useMmsStore();
    const ui = vi.fn();
    s.attach({ onMmsArrived: ui });
    h.mmsQuery.mockClear();
    h.__mms.fire({ serial: 'A', data: { id: 9 } });
    await flush();
    expect(h.mmsQuery).toHaveBeenCalledTimes(1);
    expect(ui).toHaveBeenCalledWith({ serial: 'A', data: { id: 9 } });
  });

  it('sync-completed → 刷新', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useMmsStore();
    s.attach();
    h.mmsQuery.mockClear();
    h.__sync.fire({ serial: 'A' });
    await flush();
    expect(h.mmsQuery).toHaveBeenCalledTimes(1);
  });

  it('attach 幂等 + detach 全量反订阅', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useMmsStore();
    s.attach();
    s.attach();
    expect(h.__mms.size()).toBe(1);
    expect(h.__sync.size()).toBe(1);
    s.detach();
    h.mmsQuery.mockClear();
    h.__mms.fire({ serial: 'A' });
    await flush();
    expect(h.mmsQuery).not.toHaveBeenCalled();
  });
});
