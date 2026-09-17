/**
 * T11b：stores/cases.ts deleteRule 收口（CasesPage 不再直调 docRulesDelete）。
 * 钉死两件事：① 返回主进程结果（recomputedDocs 供组件组织文案）；
 * ② 删除成功后 store 内 reload 规则列表（旧直调路径漏刷新 ⇒ 已修）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCasesStore } from '../src/stores/cases';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

describe('cases store：deleteRule（T11b 唯一删除出口 + reload）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });

  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('删除成功：返回主进程结果（deleted/recomputedDocs 透传）', async () => {
    mockElectronAPI({
      docRulesDelete: async (id: number) => ({ deleted: true, recomputedDocs: 3, id }),
      docRulesList: async () => [],
    });
    const store = useCasesStore();
    const r = await store.deleteRule(7);
    expect(r).toEqual({ deleted: true, recomputedDocs: 3, id: 7 });
  });

  it('删除后 store 内 reload 规则列表：rules 反映删除后的服务端状态', async () => {
    let delCalls = 0;
    mockElectronAPI({
      docRulesDelete: async () => {
        delCalls += 1;
        return { deleted: true, recomputedDocs: 0 };
      },
      // 删除前列表有一行、删除后为空：只有 store 里真正 reload 才能观察到
      docRulesList: async () =>
        delCalls === 0
          ? [{ id: 1, keyword: '传票', item_code: 'p01', scope: 'global', hit_count: 2 }]
          : [],
    });
    const store = useCasesStore();
    await store.loadRules();
    expect(store.rules).toHaveLength(1);
    await store.deleteRule(1);
    expect(store.rules).toHaveLength(0); // 旧组件直调路径做不到这一步
    expect(delCalls).toBe(1);
  });

  it('主进程返回 deleted:false（规则已不存在）：不抛错，仍刷新列表', async () => {
    let listCalls = 0;
    mockElectronAPI({
      docRulesDelete: async () => ({ deleted: false, recomputedDocs: 0 }),
      docRulesList: async () => {
        listCalls += 1;
        return [];
      },
    });
    const store = useCasesStore();
    const r = await store.deleteRule(99);
    expect(r.deleted).toBe(false);
    expect(listCalls).toBe(1); // deleteRule 内部至少刷新了一次
  });
});
