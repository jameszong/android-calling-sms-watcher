/**
 * 短信转发规则 store（⑤b 新，任务书 §5.1.1；Q 裁决：schema 不加 enabled 列）。
 *
 * 单一出处纪律：
 *  - **逗号串 ⇄ string[]** 的转换只在本文件（`usersTextToList` /
 *    `listToUsersText` 两个导出纯函数，表驱动测试钉死），模板零 split/join；
 *    array ⇄ JSON 字符串在**主进程** ruleService（两层各一处，互不越界）。
 *  - 表单中 wecom_users 以 `string[]` 态流转，提交前直传 `rule:*` 通道。
 *  - `device_serial`：提交侧空串按 '' 原样传（行为零变）；显示侧 null/''
 *    统一「全部设备」（显示文案在组件层，store 不造词）。
 *  - `rule:update` 是**整行替换语义**（⑤a 收口 F-6）：update() 回传全字段，
 *    不做部分更新。
 *
 * 草稿态（draft/editingId）由本 store 持有——设置页左导航切仓不丢编辑中的行
 * （组件 v-show 常驻，状态若放组件则与 store 无异，放 store 便于表驱动测试）。
 */
import { defineStore } from 'pinia';
import { reactive, ref } from 'vue';
import type { ForwardRuleInput, ForwardRuleView } from '../ruleService';

export interface RuleDraft {
  device_serial: string;
  sender_number: string;
  wecom_agentid: string;
  wecom_secret: string;
  wecom_name: string;
  wecom_corpid: string;
  wecom_users: string[];
}

/** 空白草稿（与旧 App.vue resetRuleForm 的 7 键初值一致，users 为数组态） */
export function newRuleDraft(): RuleDraft {
  return {
    device_serial: '',
    sender_number: '',
    wecom_agentid: '',
    wecom_secret: '',
    wecom_name: '',
    wecom_corpid: '',
    wecom_users: [],
  };
}

/**
 * 逗号串 → string[]（编辑输入唯一解析口）：trim 各项、滤掉空段。
 * 兜底：万一传入的是 ruleService 未解析的 JSON 串形态（如 '[\"a\",\"b\"]'）
 * 先按 JSON 数组解，解不动再按逗号切——脏输入不抛错。
 */
export function usersTextToList(text: string | null | undefined): string[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const v: unknown = JSON.parse(raw);
      if (Array.isArray(v)) {
        return v.map((x) => String(x).trim()).filter((x) => x.length > 0);
      }
    } catch {
      /* 非合法 JSON：落到逗号切分 */
    }
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** string[]|null → 逗号串（编辑回填/表格展示唯一序列化口；null/损坏→''） */
export function listToUsersText(list: string[] | null | undefined): string {
  if (!Array.isArray(list)) return '';
  return list.join(',');
}

type RuleResult = { ok: boolean; error?: string };

export const useForwardRulesStore = defineStore('forwardRules', () => {
  const rules = ref<ForwardRuleView[]>([]);
  const loading = ref(false);
  const draft = reactive<RuleDraft>(newRuleDraft());
  /** null = 新增；number = 正在编辑该行 id */
  const editingId = ref<number | null>(null);

  async function load(): Promise<RuleResult> {
    loading.value = true;
    try {
      const r = await window.electronAPI.ruleList();
      rules.value = r.rows ?? [];
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    } finally {
      loading.value = false;
    }
  }

  function openAdd(): void {
    editingId.value = null;
    Object.assign(draft, newRuleDraft());
  }

  /** 编辑回填：wecom_users 视图态已是 string[]|null（损坏→null→''→[]） */
  function openEdit(row: ForwardRuleView): void {
    // ForwardRuleRow 带 [key:string]:unknown 索引签名，Omit<> 重建成员时把显式的
    // id: number 也塌缩成 unknown（TS 索引签名行为）；真实形态见 ruleService:25-35。
    // 本地窄化，不触碰主进程契约文件。
    editingId.value = row.id as number;
    Object.assign(draft, {
      device_serial: row.device_serial ?? '',
      sender_number: row.sender_number ?? '',
      wecom_agentid: row.wecom_agentid ?? '',
      wecom_secret: row.wecom_secret ?? '',
      wecom_name: row.wecom_name ?? '',
      wecom_corpid: row.wecom_corpid ?? '',
      wecom_users: [...(row.wecom_users ?? [])],
    });
  }

  /**
   * 草稿 → 通道入参（device_serial 空串原样传=行为零变；users 直传数组态）。
   * M1（2026-11-18）：`draft` 是 reactive——`draft.wecom_users` 是 Proxy 数组，
   * 原样过桥给 ipcRenderer.invoke 会在结构化克隆时抛 DataCloneError
   * （真机报修「An object could not be cloned.」）。过桥前必须落成普通数组。
   */
  function draftToInput(): ForwardRuleInput {
    return {
      device_serial: draft.device_serial,
      sender_number: draft.sender_number,
      wecom_agentid: draft.wecom_agentid,
      wecom_secret: draft.wecom_secret,
      wecom_name: draft.wecom_name,
      wecom_corpid: draft.wecom_corpid,
      wecom_users: [...draft.wecom_users],
    };
  }

  async function add(): Promise<RuleResult & { id?: number }> {
    try {
      const r = await window.electronAPI.ruleAdd(draftToInput());
      if (!r.ok) return { ok: false, error: r.error };
      await load();
      return { ok: true, id: r.id };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /** 整行替换（F-6）：id 缺失即拒绝，绝不误伤他行 */
  async function update(): Promise<RuleResult> {
    if (editingId.value == null) return { ok: false, error: '缺少规则 id' };
    try {
      const r = await window.electronAPI.ruleUpdate({ id: editingId.value, ...draftToInput() });
      if (!r.ok) return { ok: false, error: 'error' in r ? r.error : '更新失败' };
      await load();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  async function remove(id: number): Promise<RuleResult> {
    try {
      const r = await window.electronAPI.ruleDelete({ id });
      if (!r.ok) return { ok: false, error: 'error' in r ? r.error : '删除失败' };
      await load();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  return {
    rules,
    loading,
    draft,
    editingId,
    load,
    openAdd,
    openEdit,
    add,
    update,
    remove,
  };
});
