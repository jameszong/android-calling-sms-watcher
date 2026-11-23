/**
 * EC20 面板/卡片文案与视图投影**唯一出处**（P1-U1，2026-11-23）。
 *
 * 单一出处纪律（CLAUDE.md §4）：组件只转发本模块产出，零本地文案；
 * 判定类逻辑（状态→标签、信号→文本、可点性→门禁）全部表驱动纯函数、可单测。
 *
 * 形状唯一事实源＝types.d.ts 的 declare global 全局别名（纯转发
 * src/ec20/status.ts / src/ec20/smsOutbound.ts）；本文件再转发一次供组件/测试
 * import（同 _CommSmsRow 先例），不 import ../ec20/*（status.ts 经由 store.ts
 * 链到 node:crypto，渲染层禁引）。
 *
 * 红线：
 *  - 完整 IMEI 绝不出现在任何标签/文案（只许用 IPC 已脱敏的 imeiMasked 尾 4 位）；
 *  - 「屏幕投影」恒为不支持（EC20 无屏幕）；「通话能力」U1 恒为未接入（S3 才落地）；
 *  - 短信发送状态诚实——submitted 只写「已提交」，绝不伪造「已送达」；
 *  - 信号 99/未读 = 「未知」，绝不谎报 0 格。
 */

/* ============================== 形状（types.d.ts 全局别名） ============================== */

/**
 * Ec20Status / Ec20DeviceView / Ec20SmsSendResult 的渲染层别名
 * （declare global 全局别名纯转发，见 types.d.ts 尾部）。
 */
export type Ec20Status = globalThis.Ec20Status;
export type Ec20DeviceView = globalThis.Ec20DeviceView;
export type Ec20SmsSendResult = globalThis.Ec20SmsSendResult;

/* ============================== ① 状态标签 ============================== */

type ElTagType = 'success' | 'warning' | 'danger' | 'info' | 'primary';

const STATE_LABELS: Readonly<Record<Ec20Status['state'], string>> = {
  absent: '未检测到模块',
  discovering: '正在查找模块',
  connecting: '正在连接',
  ready: '已就绪',
  'needs-reinit': '需要重新初始化',
  error: '错误',
  stopped: '已停止',
};

const STATE_TAG_TYPES: Readonly<Record<Ec20Status['state'], ElTagType>> = {
  absent: 'info',
  discovering: 'warning',
  connecting: 'warning',
  ready: 'success',
  'needs-reinit': 'warning',
  error: 'danger',
  stopped: 'info',
};

/** 服务状态 → 中文标签（闭集，唯一出处）。 */
export function ec20StateLabel(state: Ec20Status['state']): string {
  return STATE_LABELS[state] ?? '未知状态';
}

/** 服务状态 → el-tag type（闭集）。 */
export function ec20StateTagType(state: Ec20Status['state']): ElTagType {
  return STATE_TAG_TYPES[state] ?? 'info';
}

const REGISTRATION_LABELS: Readonly<Record<NonNullable<Ec20Status['registration']>, string>> = {
  registered: '已注册',
  roaming: '漫游注册',
  searching: '搜网中',
  denied: '注册被拒',
  'not-registered': '未注册',
  unknown: '注册状态未知',
};

/** +CEREG 注册态 → 中文标签；null（未读到）=「未读取」，不等于「未注册」。 */
export function ec20RegistrationLabel(reg: Ec20Status['registration']): string {
  if (reg === null || reg === undefined) return '未读取';
  return REGISTRATION_LABELS[reg] ?? '注册状态未知';
}

/**
 * 信号 → 文本。signal 为 null 或越界（含 99）→「未知」（绝不谎报 0 格）；
 * dbm 缺失时只给格数。
 */
export function ec20SignalText(signal: number | null, signalDbm: number | null): string {
  if (signal === null || !Number.isInteger(signal) || signal < 0 || signal > 31) return '未知';
  if (signalDbm === null || !Number.isFinite(signalDbm)) return `${signal}`;
  return `${signal} (${signalDbm} dBm)`;
}

/* ============================== ② 能力标签 ============================== */

export interface Ec20CapabilityTag {
  key: string;
  text: string;
  supported: boolean;
  tooltip: string;
  type: ElTagType;
}

/**
 * EC20 能力表（首期 U1 口径，唯一出处）：
 *  - 短信已接入（S2 落地）；通话未接入（S3 才落地，**可见文案**如实标「未接入」，
 *    不得只藏 tooltip——评审核查 P2）；
 *  - 屏幕投影**恒不支持**（EC20 无屏幕，不接入 scrcpy/ADB/镜像）；
 *  - 彩信/USSD/联系人同步首期不做（需求规格 §1 非目标）。
 */
export function ec20CapabilityTags(): Ec20CapabilityTag[] {
  return [
    {
      key: 'sms',
      text: '短信',
      supported: true,
      tooltip: '收发短信已接入（与手机同一管线）',
      type: 'success',
    },
    {
      key: 'call',
      text: '通话：未接入',
      supported: false,
      tooltip: '通话能力未接入（后续切片落地）',
      type: 'info',
    },
    {
      key: 'projection',
      text: '屏幕投影：不支持',
      supported: false,
      tooltip: 'EC20 无屏幕，不支持屏幕投影/镜像',
      type: 'info',
    },
    {
      key: 'mms',
      text: '彩信：不支持',
      supported: false,
      tooltip: '首期不做彩信',
      type: 'info',
    },
  ];
}

/** 通话能力占位文案（U1 面板固定提示；不得伪造拨号/接听/挂断按钮）。 */
export function ec20CallCapabilityNote(): string {
  return '通话能力未接入';
}

/**
 * 「短信记录」入口文案（P1-2，评审核查）：跳转只切 tab、无号码预筛能力，
 * 文案不得夹带号码谎称「最近短信(<number>)」。死参数已随文案一并移除。
 */
export function ec20SmsHistoryLabel(): string {
  return '短信记录';
}

/* ============================== ③ 短信校验（提示级预检） ============================== */

/**
 * 渲染层提示级预检（权威校验仍在主进程 smsOutbound.validateSmsDestination；
 * 两套规则同口径——白名单 + 紧急号，防止 AT 注入面进入输入框）。
 * 返回 null = 通过；非 null = 可直接展示的用户可读原因。
 */
export function ec20SmsValidationMessage(input: { destination: string; text: string }): string | null {
  const dest = input.destination ?? '';
  const text = input.text ?? '';
  if (!dest) return '收件号码不能为空';
  if (!text) return '短信内容不能为空';
  if (/\s/.test(dest)) return '收件号码不得包含空白/换行';
  // 控制字符（NUL 等不可见注入面；CR/LF 已被 \s 覆盖）
  if (/[\u0000-\u001f\u007f]/.test(dest)) return '收件号码不得包含控制字符';
  if (!/^[+0-9]+$/.test(dest)) return '收件号码只允许数字与开头的 +';
  if (!dest.startsWith('+') && dest.includes('+')) return '+ 只能出现在号码开头';
  if (dest.indexOf('+', 1) !== -1) return '收件号码最多只能有一个 +';

  const rawDigits = dest.startsWith('+') ? dest.slice(1) : dest;
  const hasZeroPrefix = !dest.startsWith('+') && dest.startsWith('00');
  const digits = dest.startsWith('+') ? dest.slice(1) : hasZeroPrefix ? dest.slice(2) : dest;

  // 紧急号码：原始数字串与剥前缀后的数字串**双向精确匹配**（与主进程同口径）。
  // 普通手机号含 110/120 片段绝不误杀（精确匹配，非后缀/包含）。
  const EMERGENCY: ReadonlySet<string> = new Set([
    '110',
    '112',
    '119',
    '120',
    '122',
    '911',
    '999',
    '000',
    '86110',
    '86112',
    '86119',
    '86120',
    '86122',
    '1911',
    '44999',
    '61000',
  ]);
  if (EMERGENCY.has(rawDigits) || EMERGENCY.has(digits)) {
    return '紧急号码禁止用于短信发送，请使用手机拨打';
  }
  if (/^0+$/.test(rawDigits) || /^0+$/.test(digits)) return '无效的收件号码（全零）';
  if (digits.length > 15) return '收件号码过长（最多 15 位数字）';
  if (!/^\d+$/.test(digits) || digits.length === 0) return '收件号码缺少有效数字';
  // 00 国际前缀后的最短数字位数——与主进程 EC20_SMS_MIN_INTERNATIONAL_DIGITS=5 同口径
  // （截短的 001/009 等不是可路由号码；本地短号不写 00 前缀不受影响）。
  if (hasZeroPrefix && digits.length < 5) {
    return '00 国际前缀后的号码长度不合理（至少 5 位数字）';
  }
  return null;
}

/* ============================== ④ 设备标签 ============================== */

/**
 * EC20 设备行 → 展示名：display_name 优先（用户命名唯一源 = ec20_devices.display_name），
 * 空时兜底 `EC20 尾号<imeiMasked 后4>`。imeiMasked 本身已脱敏（尾 4 位可见），
 * 输出绝不出现 15 位完整 IMEI。
 */
export function ec20DeviceLabel(view: Pick<Ec20DeviceView, 'displayName' | 'imeiMasked'>): string {
  const name = (view.displayName ?? '').trim();
  if (name) return name;
  const tail = (view.imeiMasked ?? '').replace(/\*+/g, '').trim();
  return tail ? `EC20 尾号${tail}` : 'EC20';
}

/** 尾号歧义标签（尾 4 被多台已登记模块共享时如实标注，绝不张冠李戴）。 */
function ec20AmbiguousTailLabel(tail: string): string {
  return `EC20 尾号${tail}（多模块）`;
}

/** imeiMasked 串 → 尾号（剥 `*`；空 → ''）。 */
function maskedTail(imeiMasked: string | null | undefined): string {
  return (imeiMasked ?? '').replace(/\*+/g, '').trim();
}

/**
 * `ec20:` device_id → 展示名 的映射构建（ec20:list 视图为唯一数据源）。
 * 登记键：`ec20:<imeiMasked 尾4>`（DB device_id=`ec20:<完整IMEI>` 渲染层拿不到，
 * sms/calls 行 device_id 的尾 4 位即匹配键）与 display_name 本身（直查兜底）。
 * **尾号冲突显式处理**：同一尾 4 被多台设备共享时，该尾键直接登记歧义标签
 * 「EC20 尾号<tail>（多模块）」——查表结果如实标注，绝不返回任一具体命名。
 * 完整 IMEI 绝不作键、绝不出 label。
 */
export function buildEc20LabelMap(devices: readonly Ec20DeviceView[]): Map<string, string> {
  const tailCount = new Map<string, number>();
  for (const d of devices) {
    const tail = maskedTail(d.imeiMasked);
    if (tail) tailCount.set(tail, (tailCount.get(tail) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  const register = (key: string | null | undefined, label: string): void => {
    const k = (key ?? '').trim();
    if (!k || map.has(k)) return;
    map.set(k, label);
  };
  for (const d of devices) {
    const label = ec20DeviceLabel(d);
    const tail = maskedTail(d.imeiMasked);
    if (tail) {
      // 尾键：单享→具体名，共享→歧义标签（唯一同步口，重复登记同值幂等）
      register(`ec20:${tail}`, (tailCount.get(tail) ?? 0) > 1 ? ec20AmbiguousTailLabel(tail) : label);
    }
    register(d.displayName, label);
  }
  return map;
}

/** 键尾 4 位数字提取（`ec20:<15位IMEI>` / `ec20:<尾4>` 同路；取不到 → null）。 */
function tail4Of(key: string): string | null {
  const m = /(\d{4})$/.exec(key);
  return m ? m[1] : null;
}

/**
 * device_id/键 → 展示名：
 *  - `ec20:` 前缀键（P0）：先直查映射；miss 时按**键尾 4 位**再查 `ec20:<尾4>`
 *    （生产形状 `ec20:<15位IMEI>` 由此命中 masked map）；仍 miss 回退
 *    「EC20 尾号<tail>」（取不到尾号回退「EC20」），**绝不原样穿透完整 IMEI**；
 *  - 非 `ec20:` 键（ADB serial/canonical）：映射命中返回，未命中原样返回
 *    ——ADB 行为零变化。
 */
export function ec20LabelForDeviceId(map: Map<string, string>, deviceId: string): string {
  const key = (deviceId ?? '').trim();
  if (!key) return '';
  const direct = map.get(key);
  if (direct !== undefined) return direct;
  if (!key.startsWith('ec20:')) return key;
  const tail = tail4Of(key.slice('ec20:'.length).trim());
  if (!tail) return 'EC20';
  const viaTail = map.get(`ec20:${tail}`);
  if (viaTail !== undefined) return viaTail;
  return `EC20 尾号${tail}`;
}

/* ============================== ④b 活动设备标签 ============================== */

/**
 * 活动状态快照 → 卡片/面板「设备」列标签（P1-1，评审核查）：
 * `devices[0]`（created_ms 最老）与活动 status 可能不是同一模块——双设备
 * 时拿 devices[0] 命名即张冠李戴。判定顺序：
 *  1. status.displayName 非空 → 直接采用（主进程已解析的权威名）；
 *  2. status.imeiMasked 尾号在 devices 中**唯一**命中 → 该设备命名；
 *     多台命中 → 歧义如实标注「EC20 尾号<tail>（多模块）」；
 *     零命中 → 「EC20 尾号<tail>」（不拿 devices[0] 顶包）；
 *  3. status 无尾号：唯一已登记设备可用其命名；多设备/零设备如实回「EC20」。
 */
export function ec20ActiveDeviceLabel(
  status: Pick<Ec20Status, 'displayName' | 'imeiMasked'> | null | undefined,
  devices: readonly Ec20DeviceView[],
): string {
  const name = (status?.displayName ?? '').trim();
  if (name) return name;
  const tail = maskedTail(status?.imeiMasked);
  if (tail) {
    const hits = devices.filter((d) => maskedTail(d.imeiMasked) === tail);
    if (hits.length === 1) return ec20DeviceLabel(hits[0]);
    if (hits.length > 1) return ec20AmbiguousTailLabel(tail);
    return `EC20 尾号${tail}`;
  }
  if (devices.length === 1) return ec20DeviceLabel(devices[0]);
  return 'EC20';
}

/* ============================== ⑤ open-panel 门禁 ============================== */

export interface Ec20OpenPanelGate {
  /** ready 才可点开面板；其余态禁用并如实给原因。 */
  enabled: boolean;
  /** 禁用原因（enabled=true 时为空串）。 */
  reason: string;
}

/**
 * 「打开面板」可点性投影：只有 ready 可点；离线/缺席/错误如实说明，
 * 不伪造可点性（需求评审 P0-4：不可用时按钮禁用并说明原因）。
 */
export function ec20OpenPanelGate(status: Ec20Status | null | undefined): Ec20OpenPanelGate {
  // 快照未达（null/undefined）≠ 模块缺席——如实标「检测中」，不伪装 absent
  if (status == null) return { enabled: false, reason: '正在检测模块状态' };
  const state = status.state;
  if (state === 'ready') return { enabled: true, reason: '' };
  const base = ec20StateLabel(state);
  const lastError = (status?.lastError ?? '').trim();
  return {
    enabled: false,
    reason: state === 'error' && lastError ? `${base}：${lastError}` : base,
  };
}

/* ============================== ⑥ 发送结果文案 ============================== */

/**
 * 发送结果 → 用户文案（诚实口径）：
 *  - ok + submitted → 「已提交」（+CMGS 已回；+CDS 未接，绝不写「已送达」）；
 *  - ok + delivered → 「已送达」（仅当主进程真给到 delivered）；
 *  - failed → error 原文转述，无 error 时兜底「发送失败」。
 */
export function ec20SmsSendResultText(result: Ec20SmsSendResult): string {
  if (result.ok) {
    if (result.status === 'delivered') return '已送达';
    return '已提交';
  }
  const err = (result.error ?? '').trim();
  return err || '发送失败';
}
