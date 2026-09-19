/**
 * ruleService.ts — 短信转发规则 service 层（⑤a 后端契约，任务书
 * 《docs/开发任务书-设备设置组-切片⑤.md》§4.1/§4.2）。
 *
 * 收口的唯一出处：**wecom_users `string[] | null ⇄ JSON 字符串` 双向转换**（裁决 F/G/Q、
 * 不变量 5）。DB 层（database.js addRule/updateRule/getRules）零改动，表内仍存
 * JSON 字符串；pusher.js 转发消费链（forwardSmsViaRules → getRulesByDevice 的
 * JSON.parse 兜单串）读路径零改。渲染层（⑤b forwardRules store）只见
 * `string[] | null` 形态，逗号串⇄array 的序列化在 store 边界，本模块不碰逗号串。
 *
 * 依赖注入（同 settingsService/quitCleanup 既有口径，main.js 启动时接线一次）：
 * 本模块**不 import database.js / electron**——database.js 顶层即执行 app.getPath，
 * 反向 import 会把 electron 拖进 vitest；纯转换/校验函数因此可直接表驱动单测。
 *
 * 通道契约（envelope 统一 domain:action）：
 *  - rule:list   → { rows: ForwardRuleView[], total }（wecom_users 解析失败 → null，不抛）
 *  - rule:add    → { ok, id } | { ok:false, error }
 *  - rule:update → { ok, changed }（changed = 目标行存在并被 UPDATE 命中）。
 *    ⚠ **整行替换语义**（⑤a 收口 F-6）：载荷由入参整体构造，**省略列 → null 落库**，
 *    不是部分更新（PATCH）——调用方必须回传全字段，防未来部分更新调用方静默清列踩坑。
 *  - rule:delete → { ok, changed }（changed = 目标行存在并被 DELETE 命中）
 */

/** sms_forward_rules 原始行（wecom_users 为 DB 存储态：JSON 字符串 / 历史脏串 / null）。 */
export interface ForwardRuleRow {
  id: number;
  device_serial: string | null;
  sender_number: string | null;
  wecom_agentid: string | null;
  wecom_secret: string | null;
  wecom_name: string | null;
  wecom_corpid: string | null;
  wecom_users: string | null;
  [key: string]: unknown;
}

/** 渲染层视图：wecom_users 已解析为 string[] | null（损坏/缺失/非数组 → null）。 */
export type ForwardRuleView = Omit<ForwardRuleRow, 'wecom_users'> & {
  wecom_users: string[] | null;
};

/** rule:add / rule:update 的入参形态（wecom_users 为数组态；device_serial null=全部设备）。 */
export interface ForwardRuleInput {
  id?: number;
  device_serial?: string | null;
  sender_number?: string | null;
  wecom_agentid?: string | null;
  wecom_secret?: string | null;
  wecom_name?: string | null;
  wecom_corpid?: string | null;
  wecom_users?: string[] | null;
}

export type RuleListResult = { rows: ForwardRuleView[]; total: number };
export type RuleAddResult = { ok: true; id: number } | { ok: false; error: string };
export type RuleMutateResult =
  | { ok: true; changed: boolean }
  | { ok: false; changed?: false; error: string };

export interface RuleServiceDeps {
  getRules: () => ForwardRuleRow[];
  addRule: (rule: ForwardRuleRow) => number | bigint;
  updateRule: (id: number, rule: ForwardRuleRow) => void;
  deleteRule: (id: number) => void;
}

const NOT_INITIALIZED =
  'ruleService 未初始化：main.js 需在模块顶层调用 initRuleService 接线（⑤a）';

let deps: RuleServiceDeps | null = null;

/** 启动接线（main.js 模块顶层调用一次；各函数在调用期才取实现，无时序陷阱） */
export function initRuleService(injected: RuleServiceDeps): void {
  deps = injected;
}

function requireDeps(): RuleServiceDeps {
  if (!deps) throw new Error(NOT_INITIALIZED);
  return deps;
}

/* ===================== 转换唯一出处 ===================== */

/**
 * DB 存储态 → 视图态：**任何输入绝不抛**（任务书 §4.1 rule:list 要点）。
 *  - null/undefined/非 string 非数组 → null；空串/纯空白 → null；
 *  - JSON 数组 → string[]（元素逐个 String()，脏数字不逃逸类型）；
 *  - 其余「string 但非 JSON 数组」的输入（JSON.parse 失败 **或** 合法但非数组的
 *    标量/对象）= 历史逗号串，一律逗号切分兜底：
 *    `text.split(',').map(trim).filter(Boolean)`，非空 → string[]，切分后为空 → null。
 * 逗号切分兜底（⑤b 收口 C-3，James 授权覆写 ⑤a 口径）：恢复基线 editRule/saveRule
 * 的修复通道——pusher 对非 JSON 值有 `[String(users)]` 兜底，单用户历史脏串**当前
 * 可转发**；若此处返回 null，新 UI openEdit 显示 []，用户改任意字段保存即写 "[]"
 * 静默清空收件人 = 断转发真实回归。对象/标量 JSON 按其**原文本**切分属脏数据边角，
 * 测试如实改钉。pusher 转发读路径不经本函数（getRulesByDevice 的 JSON.parse
 * 兜单串语义保持）。
 */
export function parseWecomUsers(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (Array.isArray(v)) return v.map((x) => String(x));
  } catch {
    // 非法 JSON = 历史逗号串，落到下方切分兜底
  }
  const parts = text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.length ? parts : null;
}

/**
 * 视图态 → DB 存储态（写入唯一序列化口）：
 *  - null/undefined → null（列存 NULL，pusher 读到后走其自身兜底）；
 *  - string[] → JSON.stringify（空数组存 "[]"——语义是「显式清空收件人」，
 *    与 null 的「从未设置/脏数据」可区分，转发时 JSON.parse('[]') 得空数组，
 *    for..of 零用户不发送，安全）；
 *  - 其他 → undefined 由调用方校验层拦下（本函数只收 array|null，非分类型入参返回 undefined）。
 */
export function serializeWecomUsers(list: string[] | null | undefined): string | null | undefined {
  if (list === null || list === undefined) return null;
  if (!Array.isArray(list)) return undefined;
  return JSON.stringify(list.map((x) => String(x)));
}

/* ===================== 入参校验 ===================== */

/** 可透传的文本列（DB 列 TEXT 可空；undefined 归一为 null 由调用方处理） */
const TEXT_FIELDS = [
  'device_serial',
  'sender_number',
  'wecom_agentid',
  'wecom_secret',
  'wecom_name',
  'wecom_corpid',
] as const;

function invalidTextField(field: string, value: unknown): string | null {
  if (value === null || value === undefined || typeof value === 'string') return null;
  return `${field} 必须是字符串或 null`;
}

/** 构造 DB 行载荷；校验失败返回 { error }。 */
function toRowPayload(input: ForwardRuleInput): { row: ForwardRuleRow } | { error: string } {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'rule 必须是对象' };
  }
  for (const f of TEXT_FIELDS) {
    const err = invalidTextField(f, (input as Record<string, unknown>)[f]);
    if (err) return { error: err };
  }
  const users = serializeWecomUsers(input.wecom_users);
  if (users === undefined) return { error: 'wecom_users 必须是 string[] 或 null' };
  return {
    row: {
      id: 0, // DB 自增列，INSERT 载荷里无意义（addRule 的 SQL 不引用）；update 同
      device_serial: input.device_serial ?? null,
      sender_number: input.sender_number ?? null,
      wecom_agentid: input.wecom_agentid ?? null,
      wecom_secret: input.wecom_secret ?? null,
      wecom_name: input.wecom_name ?? null,
      wecom_corpid: input.wecom_corpid ?? null,
      wecom_users: users,
    },
  };
}

function errorMessage(e: unknown): string {
  return String((e as Error)?.message ?? e);
}

/* ===================== 四函数（通道实现体，main.js handler 一行直通） ===================== */

/**
 * rule:list：全量读 → wecom_users 解析（解析失败 → null，不抛）。
 * DB 读异常按旧 `getRules` 通道同口径向上抛（渲染层 promise reject，
 * 不伪装成「零条规则」）。device_serial null 原样回（「全部设备」是渲染层显示逻辑）。
 */
export function listRules(): RuleListResult {
  const rows = requireDeps().getRules().map((r) => ({
    ...r,
    wecom_users: parseWecomUsers(r.wecom_users),
  }));
  return { rows, total: rows.length };
}

/** rule:add：校验 → 序列化 → INSERT；返回自增 id。 */
export function addRuleSafe(input: ForwardRuleInput): RuleAddResult {
  const payload = toRowPayload(input);
  if ('error' in payload) return { ok: false, error: payload.error };
  try {
    const id = Number(requireDeps().addRule(payload.row));
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/** rule:update：id 必须正整数；changed = 目标行存在（UPDATE 命中该行）。 */
export function updateRuleSafe(input: ForwardRuleInput): RuleMutateResult {
  const id = Number(input?.id);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: `id 非法: ${String(input?.id)}` };
  const payload = toRowPayload(input);
  if ('error' in payload) return { ok: false, error: payload.error };
  try {
    const d = requireDeps();
    const existed = d.getRules().some((r) => Number(r.id) === id);
    if (!existed) return { ok: true, changed: false };
    d.updateRule(id, payload.row);
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}

/** rule:delete：id 必须正整数；changed = 目标行存在并被删除。 */
export function deleteRuleSafe(input: { id?: number } | null | undefined): RuleMutateResult {
  const id = Number(input?.id);
  if (!Number.isInteger(id) || id <= 0) return { ok: false, error: `id 非法: ${String(input?.id)}` };
  try {
    const d = requireDeps();
    const existed = d.getRules().some((r) => Number(r.id) === id);
    if (!existed) return { ok: true, changed: false };
    d.deleteRule(id);
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, error: errorMessage(e) };
  }
}
