/**
 * eslint-rules/ipcGuards.mjs 的手写声明（T12）。
 * 实现是 .mjs（ESLint flat config 与 vitest 双侧直接 import 运行），不在 tsconfig.include；
 * 本 .d.mts 让 test/ipcGuards.test.ts（TS，受 tsc 门禁覆盖）拿到类型。
 * 改导出的形状必须两侧同步（守卫测试会因结构对不上而红）。
 */

export interface IpcGrandfatherEntry {
  /** 卡时点登记的出现数；规则允许 ≤count，>count 即 error（防增量） */
  count: number;
  /** 摘除预期卡：'T17' 或 '待裁决' */
  removalCard: string;
}

export const LEGACY_WHITELIST: readonly string[];

export const MEMORY_QUERY_GRANDFATHER: Readonly<Record<string, IpcGrandfatherEntry>>;

export interface IpcGuardRuleModule {
  meta: {
    type: string;
    docs?: { description?: string };
    schema: unknown;
    messages: Record<string, string>;
  };
  create(context: any): any;
}

declare const ipcGuardsPlugin: {
  meta: { name: string; version: string };
  rules: Record<string, IpcGuardRuleModule>;
};

export default ipcGuardsPlugin;
