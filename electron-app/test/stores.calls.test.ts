/**
 * stores/calls.ts 单测（切片④b）。钉四件事：
 * ① call:query 分页入参（limit=20、offset=(page-1)*20）与信封 {rows,total}；
 * ② DomainError 置错误态、保留旧行 + refresh in-flight 去重；
 * ③ call-state-changed 仅 state===0 触发刷新，App UI 钩子恒转发；
 * ④ T15a：attach 幂等（先卸再装）、detach 全量反订阅、桥面不全不炸。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCallsStore, CALL_PAGE_SIZE } from '../src/stores/calls';

let prevWindow: unknown;
type MockApi = Record<string, any>;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** 假事件桥：反订阅桩真删监听（语义对齐 ipcRenderer.removeListener） */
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
  const state = makeBridge();
  const sync = makeBridge();
  return {
    callQuery: vi.fn(async () => ({
      rows: [{ id: 1, time: '2026-09-18 10:00:00', direction: '呼入', number: '13800000000', duration: '60' }],
      total: 25,
    })),
    onCallStateChanged: state.bridge,
    onSyncCompleted: sync.bridge,
    __state: state,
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

describe('calls store · 行读与分页', () => {
  it('load：call:query 入参 {limit:20, offset:0}，信封落行集', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    await s.load();
    expect(h.callQuery).toHaveBeenCalledWith({ limit: CALL_PAGE_SIZE, offset: 0 });
    expect(s.rows).toHaveLength(1);
    expect(s.total).toBe(25);
    expect(s.error).toBeNull();
  });

  it('setPage(3)：offset=(3-1)*20=40 后重拉', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    h.callQuery.mockClear();
    s.setPage(3);
    await flush();
    expect(h.callQuery).toHaveBeenCalledWith({ limit: 20, offset: 40 });
    expect(s.page).toBe(3);
  });

  it('DomainError：置错误态、保留旧行（宁旧勿白屏）', async () => {
    let mode = 'ok';
    const h = baseHandlers({
      callQuery: vi.fn(async () => (mode === 'ok' ? { rows: [{ id: 1 }], total: 1 } : { error: 'call 表未就位' })),
    });
    mockElectronAPI(h);
    const s = useCallsStore();
    await s.load();
    expect(s.rows).toHaveLength(1);
    mode = 'err';
    await s.load();
    expect(s.error).toBe('call 表未就位');
    expect(s.rows).toHaveLength(1);
  });

  it('T-3：refresh in-flight 中 setPage(2) ⇒ 发出第二请求（异 offset），旧响应被 reqSeq 丢弃', async () => {
    const resolvers: Array<(v: unknown) => void> = [];
    const seenOffsets: number[] = [];
    const h = baseHandlers({
      callQuery: vi.fn((input: { offset: number }) => {
        seenOffsets.push(input.offset);
        return new Promise((res) => resolvers.push(res as (v: unknown) => void));
      }),
    });
    mockElectronAPI(h);
    const s = useCallsStore();
    const p1 = s.refresh(); // 第一发 offset=0 未返回
    s.setPage(2); // 不得被 in-flight 去重吞掉（旧缺陷：命中旧请求返旧页数据）
    expect(seenOffsets).toEqual([0, 20]);
    resolvers[1]({ rows: [{ id: 2 }], total: 25 }); // 后发先至
    await flush();
    expect(s.rows[0].id).toBe(2);
    resolvers[0]({ rows: [{ id: 1 }], total: 25 }); // 旧 offset=0 迟到
    await Promise.all([p1]);
    await flush();
    expect(s.rows[0].id).toBe(2); // reqSeq 丢旧响应，表格停在第 2 页
  });

  it('refresh in-flight 去重：并发两路只发一次请求', async () => {
    let resolveFirst: (v: unknown) => void = () => undefined;
    const h = baseHandlers({
      callQuery: vi.fn(() => new Promise((res) => { resolveFirst = res; })),
    });
    mockElectronAPI(h);
    const s = useCallsStore();
    const p1 = s.refresh();
    const p2 = s.refresh();
    expect(h.callQuery).toHaveBeenCalledTimes(1);
    resolveFirst({ rows: [], total: 0 });
    await Promise.all([p1, p2]);
  });
});

describe('calls store · 事件（T15a）', () => {
  it('state===0 触发刷新且转发 App 钩子；state≠0 只转发不刷新', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    const ui = vi.fn();
    s.attach({ onCallStateChanged: ui });
    h.callQuery.mockClear();
    h.__state.fire({ state: 1, serial: 'A' });
    await flush();
    expect(h.callQuery).not.toHaveBeenCalled();
    expect(ui).toHaveBeenCalledWith({ state: 1, serial: 'A' });
    h.__state.fire({ state: 0, serial: 'A' });
    await flush();
    expect(h.callQuery).toHaveBeenCalledTimes(1);
    expect(ui).toHaveBeenCalledTimes(2);
  });

  it('sync-completed 触发刷新', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    s.attach();
    h.callQuery.mockClear();
    h.__sync.fire({ serial: 'A', calls: { inserted: 3, skipped: 0 } });
    await flush();
    expect(h.callQuery).toHaveBeenCalledTimes(1);
  });

  it('attach 幂等（先卸再装：桥面只剩一路监听）', () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    s.attach();
    s.attach();
    expect(h.__state.size()).toBe(1);
    expect(h.__sync.size()).toBe(1);
  });

  it('detach 全量反订阅：事件再来不刷新', async () => {
    const h = baseHandlers();
    mockElectronAPI(h);
    const s = useCallsStore();
    const ui = vi.fn();
    s.attach({ onCallStateChanged: ui });
    s.detach();
    expect(h.__state.size()).toBe(0);
    h.callQuery.mockClear();
    h.__state.fire({ state: 0, serial: 'A' });
    await flush();
    expect(h.callQuery).not.toHaveBeenCalled();
    expect(ui).not.toHaveBeenCalled();
  });

  it('桥面不全（无事件桥）不炸 attach', () => {
    mockElectronAPI({ callQuery: vi.fn(async () => ({ rows: [], total: 0 })) });
    const s = useCallsStore();
    expect(() => s.attach()).not.toThrow();
  });
});
