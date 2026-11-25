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
 *  - 「屏幕投影」恒为不支持（EC20 无屏幕）；通话能力自 S3b 起已接入（真实
 *    ec20:call* IPC）；
 *  - 短信发送状态诚实——submitted 只写「已提交」，绝不伪造「已送达」；
 *  - 信号 99/未读 = 「未知」，绝不谎报 0 格；
 *  - 完整 ICCID/IMSI 绝不跨 IPC（只消费后端已脱敏的 kind+masked 视图）。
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
 * EC20 能力表（S3b 口径，唯一出处）：
 *  - 短信已接入（S2 落地）；通话已接入（S3a 后端 + S3b UI 落地——
 *    面板拨号/接听/拒接/挂断走真实 ec20:call* IPC）；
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
      text: '通话',
      supported: true,
      tooltip: '拨号/接听/拒接/挂断已接入（需 PC 麦克风/扬声器宿主端点）',
      type: 'success',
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

/* ============================== ⑦ 第三栏（dock）可见性门禁 ============================== */

/**
 * EC20 常驻第三栏可见性（唯一出处；三栏化卡评审 P1 修复）：
 * 只在「模块已登记/已见」时挂 dock——
 *  - devices 非空（D1 已登记过模块，离线也占一席，不闪现）→ 可见；
 *  - status.imeiMasked 非空（本次会话真读到过模块 IMEI）→ 可见；
 *  - state ∈ {ready, connecting, needs-reinit}（这三态只有链上真见过模块
 *    才进得去：connecting 前提是发现到端口，needs-reinit 前提是 ready 过）→ 可见；
 *  - 其余（absent/stopped/discovering/error 且无登记无 IMEI）→ 不可见。
 * 绝不给「从未接过模块」挂空 dock（假存在）：stopped 是服务未启动/未接
 * 模块时的合法快照态，单看 state 无法区分「见过又停了」与「从未见过」——
 * 必须看 devices/imeiMasked 证据。
 */
export function ec20DockVisible(
  status: Pick<Ec20Status, 'state' | 'imeiMasked'> | null | undefined,
  devices: readonly Pick<Ec20DeviceView, 'imeiMasked'>[],
): boolean {
  if (devices.length > 0) return true;
  if (status == null) return false;
  if ((status.imeiMasked ?? '').trim()) return true;
  return status.state === 'ready' || status.state === 'connecting' || status.state === 'needs-reinit';
}

/* ============================== ⑦a 浮层图标可见性与投影（2026-11-25 浮层化改版） ============================== */

/** 浮层可见性判决原因（ec20FloatVerdict 输出；宽限门控按原因分派）。 */
export type Ec20FloatVerdict = 'visible' | 'hidden-no-device' | 'hidden-disabled' | 'hidden-offline';

/** 活跃态闭集：只有链上真见过模块才进得去（列表竞态/首拉未达不判死）。 */
const FLOAT_ACTIVE_STATES: ReadonlySet<Ec20Status['state']> = new Set([
  'ready',
  'connecting',
  'needs-reinit',
]);

/**
 * 浮层图标可见性判决（唯一出处；2026-11-25 评审修订——用户拍板「没有 EC20
 * 时图标消失」，启用但缺席不再永久可见）：
 *  - 全部行已停用 → hidden-disabled（停用是确定用户信号，立即隐，不吃宽限）；
 *  - 快照活跃（ready/connecting/needs-reinit）→ visible（含空表竞态：这三态
 *    前提是真见过模块，列表竞态/首拉未达不得把图标/窗口判死）；
 *  - 无启用行 + 不活跃 → hidden-no-device（「没有 EC20」，立即隐）；
 *  - 有启用行但状态不在线（absent/error/stopped/discovering）→ hidden-offline
 *    （USB 重枚举/错误瞬态；收不收由 createEc20FloatGate 的有界宽限裁决）。
 * 与 ec20DockVisible 不同：那是「第三栏是否挂载」（含离线登记行）；
 * 这是「图标/窗口是否存活」（离线登记但停用即隐、持续缺席最终隐）。
 */
export function ec20FloatVerdict(
  status: Pick<Ec20Status, 'state'> | null | undefined,
  devices: readonly Pick<Ec20DeviceView, 'enabled'>[],
): Ec20FloatVerdict {
  const hasEnabled = devices.some((d) => d.enabled === true);
  if (devices.length > 0 && !hasEnabled) return 'hidden-disabled';
  const s = status?.state;
  if (s !== undefined && FLOAT_ACTIVE_STATES.has(s as Ec20Status['state'])) return 'visible';
  if (!hasEnabled) return 'hidden-no-device';
  return 'hidden-offline';
}

/**
 * 浮层图标即时可见性（唯一出处）：`active && 非全停用`。
 * ⚠️ 组件不要直接消费本函数做显隐/关窗——hidden-offline 的有界宽限在
 * `createEc20FloatGate`（ec20Float.ts）。本函数=即时判定，供测试与门控内部复用。
 */
export function ec20FloatVisible(
  status: Pick<Ec20Status, 'state'> | null | undefined,
  devices: readonly Pick<Ec20DeviceView, 'enabled'>[],
): boolean {
  return ec20FloatVerdict(status, devices) === 'visible';
}

export interface Ec20FloatIconView {
  /** el-tooltip 展示文案：设备名 + 状态标签（脱敏，绝不完整 IMEI）。 */
  tooltip: string;
  /** aria-label（屏幕阅读器可访问名）。 */
  ariaLabel: string;
}

/**
 * 浮层图标投影（唯一出处）：tooltip/aria-label 统一走
 * ec20ActiveDeviceLabel + ec20StateLabel（脱敏尾号 + 中文状态）。
 * 快照未达 → 「正在检测」如实说明；绝不编造设备名/状态。
 */
export function ec20FloatIconView(
  status: Pick<Ec20Status, 'state' | 'displayName' | 'imeiMasked'> | null | undefined,
  devices: readonly Ec20DeviceView[],
): Ec20FloatIconView {
  const label = ec20ActiveDeviceLabel(
    status ? { displayName: status.displayName, imeiMasked: status.imeiMasked } : null,
    devices,
  );
  const stateText = status ? ec20StateLabel(status.state) : '正在检测';
  const body = `${label} · ${stateText}`;
  return { tooltip: `EC20：${body}`, ariaLabel: `打开 EC20 面板（${body}）` };
}

/* ============================== ⑦b dock 头手机号标签 ============================== */

/**
 * dock 头「本机号码」投影（唯一出处）：
 *  - status.phone 非空 → **原样透出完整号码**（手机号非 IMEI，绝不脱敏）；
 *  - null/空/空白 → 诚实兜底「手机号未读取」（不编造、不回退 IMEI）。
 * 完整 IMEI 只允许出现在诊断区（imeiMasked 脱敏串），绝不出现在头区。
 */
export function ec20DockPhoneLabel(phone: string | null | undefined): string {
  const trimmed = (phone ?? '').trim();
  return trimmed || '手机号未读取';
}

/* ============================== ⑦c EC20-U2：dock 设备身份标签 ============================== */

/**
 * dock 头「设备身份」投影（EC20-U2，2026-11-25，用户实测裁决）：
 * 后端 D1 缺省 display_name 形如「EC20 尾号6849」——「尾号」字样与手机号尾号
 * 同形，用户实测把模块身份误读成 SIM 号码（「显示 EC20 尾号6849，但 SIM 卡的
 * 号码不是」）。本投影只在 dock 头区把**默认 IMEI 派生名**改述为
 * 「EC20 设备 <tail>」（模块硬件身份，非手机号），自定义 displayName 原样穿透。
 * 不改后端 display_name（持久化值/日志/横幅唯一源在 src/ec20/*，渲染层零写）。
 *
 * 判定（与 ec20ActiveDeviceLabel 同序，唯一不同＝默认尾号名的措辞）：
 *  1. status.displayName 匹配默认尾号模式 `EC20 尾号<digits>` → 「EC20 设备 <tail>」；
 *     其余非空 displayName（用户命名）原样穿透；
 *  2. displayName 空 → 按 status.imeiMasked 尾号：devices 唯一命中命名设备穿透
 *     自定义名；否则「EC20 设备 <tail>」；
 *  3. 无尾号 → 「EC20 设备」（绝不穿透完整 IMEI、绝不猜尾号）。
 */
export function ec20DockDeviceIdentityLabel(
  status: Pick<Ec20Status, 'displayName' | 'imeiMasked'> | null | undefined,
  devices: readonly Ec20DeviceView[],
): string {
  const name = (status?.displayName ?? '').trim();
  const defaultTail = /^EC20 尾号(\d+)$/.exec(name)?.[1] ?? '';
  if (name && !defaultTail) return name; // 用户自定义名穿透
  if (defaultTail) return `EC20 设备 ${defaultTail}`;
  const tail = maskedTail(status?.imeiMasked);
  if (tail) {
    const hits = devices.filter((d) => maskedTail(d.imeiMasked) === tail);
    // 唯一命中且为自定义名（非默认尾号模式）→ 穿透；默认名/歧义/未命中一律设备尾号
    if (hits.length === 1) {
      const hitName = (hits[0].displayName ?? '').trim();
      if (hitName && !/^EC20 尾号\d+$/.test(hitName)) return hitName;
    }
    return `EC20 设备 ${tail}`;
  }
  if (devices.length === 1) {
    const only = (devices[0].displayName ?? '').trim();
    const onlyTail = /^EC20 尾号(\d+)$/.exec(only)?.[1] ?? '';
    if (only && !onlyTail) return only;
    if (onlyTail) return `EC20 设备 ${onlyTail}`;
  }
  return 'EC20 设备';
}

/* ============================== ⑦d EC20-U2：本机号码（CNUM + 手动兜底） ============================== */

/**
 * dock 头「本机号码」投影（EC20-U2）：
 *  - AT+CNUM（status.phone）非空 → 原样透出（**主来源**，手动值不顶包）；
 *  - CNUM 缺失（null/空/空白）+ 手动填写 → 手动值原样透出（不打码）；
 *  - 两者皆空 → 「手机号未读取」（不编造、绝不回退 IMEI）。
 */
export function ec20DockPhoneDisplay(
  atPhone: string | null | undefined,
  manualPhone: string | null | undefined,
): string {
  const at = (atPhone ?? '').trim();
  if (at) return at;
  const manual = (manualPhone ?? '').trim();
  return manual || '手机号未读取';
}

/**
 * 手动本机号码提示级校验（EC20-U2；空 = 未填写合法，权威使用仍在 AT+CNUM 优先）。
 * 与 ec20CallDialValidationMessage 同一白名单口径（数字/开头 +）；紧急号本卡不禁
 * （这是「本机号码标识」不是拨号目的地，误存 110 也不会被拨出——仅提示位长/字符面）。
 * 返回 null = 通过（含空串）；非空 = 可展示原因。
 */
export function ec20ManualPhoneValidationMessage(raw: string | null | undefined): string | null {
  const value = (raw ?? '').trim();
  if (!value) return null; // 未填写 = 合法
  if (/\s/.test(value)) return '号码不得包含空白/换行';
  if (/[\u0000-\u001f\u007f]/.test(value)) return '号码不得包含控制字符';
  if (!/^[+0-9]+$/.test(value)) return '号码只允许数字与开头的 +';
  if (value.indexOf('+', 1) !== -1 || (!value.startsWith('+') && value.includes('+'))) {
    return '+ 只能出现在号码开头且最多一个';
  }
  const digits = value.replace(/^\+/, '');
  if (/^0+$/.test(digits)) return '无效号码（全零）';
  if (digits.length > 15) return '号码过长（最多 15 位数字）';
  if (digits.length < 3) return '号码过短（至少 3 位数字）';
  return null;
}

/* ============================== ⑦e EC20-U2/A2：宿主音频端点投影 ============================== */

/**
 * ec20:audioDevices 信封里单个端点的最小消费面（形状唯一事实源＝主进程
 * src/ec20/audioDevices.ts 的 Ec20AudioDeviceView；本地接口钉住消费字段，
 * 防渲染层反向依赖 src/ec20/audioBridge——同 Ec20SmsArrivedPayloadLike /
 * Ec20CallStateViewLike 先例）。
 * `id` 为 decibri 稳定 id（settings 存的就是它；`{GUID}` 形态由主进程归一为 guid 键）。
 * 2026-11-25 A2 卡起后端信封带 friendlyName/isEc20/isVirtual/isDefault 与
 * recommendedMic/recommendedSpeaker/registryAvailable/warnings；本地字段一律
 * 可选——桥缺席（旧信封形状）时投影如实降级，绝不崩。
 */
export interface Ec20HostAudioDevice {
  id: string;
  guid: string | null;
  name: string;
  kind: 'input' | 'output';
  isDefault: boolean;
  /** UI 友好名（注册表 SWD FriendlyName/DeviceDesc 优先；缺读回退 decibri 名）。 */
  friendlyName?: string;
  /** 主进程标记（可选）：该端点解析自 EC20 UAC（选它即回环，绝不列入候选）。 */
  isEc20?: boolean;
  /** 虚拟声卡（保守启发式；不参与自动推荐，手动显式选择仍允许）。 */
  isVirtual?: boolean;
}

/** 自动推荐的最小消费面（唯一事实源＝src/ec20/audioDevices.ts Ec20AudioRecommendation）。 */
export interface Ec20HostAudioRecommendation {
  id: string;
  displayLabel: string;
  reason: string;
  reasonCode?: string;
}

/** 信封元数据消费面（registryAvailable=false ⇒ 无法排除 EC20，推荐停用）。 */
export interface Ec20HostAudioMetadata {
  registryAvailable?: boolean;
  warnings?: readonly string[];
  /** 枚举本身失败（ok:false 的 error 原文）；非空 ⇒ 列表不可信，如实说明。 */
  enumerateError?: string | null;
}

export interface Ec20AudioOption {
  /** 下拉 value = 端点稳定 id（settings:save 写库原值）。 */
  value: string;
  /** 可区分展示名（ec20HostAudioOptionLabel 产出：友好名 + 短尾 + 徽标）。 */
  label: string;
}

/**
 * GUID/id → 短尾（可区分同型号多端点；绝不透出整串 GUID）。
 * 优先 guid 末段（`{...-AAAAAAAA}` → `AAAA`）；无 guid 回退 id 尾 4 位。
 */
export function ec20AudioEndpointGuidTail(
  guid: string | null | undefined,
  id?: string | null,
): string {
  const g = (guid ?? '').trim().replace(/[{}]/g, '');
  if (g) {
    const last = g.split('-').pop() ?? '';
    const tail = last.trim().slice(-4);
    if (tail) return tail.toUpperCase();
  }
  const raw = (id ?? '').trim();
  return raw ? raw.slice(-4).toUpperCase() : '';
}

/**
 * 单端点 → 可区分标签（唯一出处）：`友好名 · 尾号 XXXX [默认/虚拟/EC20]`。
 * 同名设备（三台「扬声器」）靠短尾 + 徽标区分；friendlyName 缺失回退
 * decibri name，再缺失 → 「未命名音频设备·尾号 XXXX」——绝不空白、绝不回显
 * 完整 GUID（隐私红线：displayLabel/文案不含 GUID，id 只作选择依据）。
 */
export function ec20HostAudioOptionLabel(device: Ec20HostAudioDevice): string {
  const base =
    (device.friendlyName ?? '').trim() || (device.name ?? '').trim() || '未命名音频设备';
  const tail = ec20AudioEndpointGuidTail(device.guid, device.id);
  const parts = [base];
  if (tail) parts.push(`尾号 ${tail}`);
  const tags: string[] = [];
  if (device.isEc20 === true) tags.push('EC20');
  if (device.isDefault === true) tags.push('默认');
  if (device.isVirtual === true) tags.push('虚拟');
  if (tags.length > 0) parts.push(`[${tags.join('·')}]`);
  return parts.join(' · ');
}

/**
 * 宿主麦克风/扬声器手动下拉候选（唯一出处；2026-11-25 A2 卡改口径）：
 *  - **EC20 UAC 端点永不入列**（用户红线：选了即回环，主进程门禁只是兜底）；
 *  - 系统默认/虚拟端点**保留**在手动候选里并打徽标——自动口径已升级为
 *    「优先非 EC20 非虚拟的系统默认」（hostAudioSelection），手动面不再
 *    沿旧「非默认」排除（否则用户无法把已确认可用的默认物理端点显式固定）；
 *  - 默认选项列表里 EC20 已被剔除，无需再排默认。
 * 按 id 稳定排序；无候选返回空数组（组件据此如实显「无可用端点」，绝不编造）。
 */
export function ec20HostAudioOptions(
  devices: readonly Ec20HostAudioDevice[],
  kind: 'input' | 'output',
): Ec20AudioOption[] {
  return devices
    .filter(
      (d) =>
        d.kind === kind &&
        d.isEc20 !== true &&
        typeof d.id === 'string' &&
        d.id.trim() !== '',
    )
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => ({ value: d.id.trim(), label: ec20HostAudioOptionLabel(d) }));
}

/**
 * 当前选择 → 展示名（唯一出处）：命中选项给可区分标签；未配置/已拔出（id 不在选项）
 * 一律如实「未选择」——不残留旧名谎述已接设备。
 */
export function ec20HostAudioSelectionLabel(
  selectedId: string | null | undefined,
  options: readonly Ec20AudioOption[],
): string {
  const id = (selectedId ?? '').trim();
  if (!id) return '未选择';
  const hit = options.find((o) => o.value === id);
  return hit ? hit.label : '未选择';
}

/** 「自动/手动」模式视图（唯一出处；UI 零本地口径）。 */
export interface Ec20HostAudioModeView {
  /** '' = 自动（未覆盖）；其余 = 手动指定 id。 */
  mode: 'auto' | 'manual';
  /** 标题：「自动选择（推荐）」/「手动指定」。 */
  headline: string;
  /** 副行：推荐 displayLabel / 命中选项标签 / 如实不可用说明。绝不 GUID 整串。 */
  detail: string;
  /** 悬停提示：推荐原因 / 警告 / 手动项 reason。 */
  hint: string;
  /** false = 无法诚实给出可用端点（注册表不可用/无候选/已拔出）——UI 必须显警告。 */
  available: boolean;
}

function joinWarnings(warnings: readonly string[] | undefined): string {
  return (warnings ?? []).filter((w) => typeof w === 'string' && w.trim()).join('；');
}

/**
 * 宿主端点「自动选择（推荐）」模式投影（唯一出处）：
 *  - 自动 + 推荐可用 → 显示推荐 displayLabel（后端保证不含 GUID）+ 原因；
 *  - 自动 + registryAvailable=false → 如实「元数据不可用」警告，**不假推荐**；
 *  - 自动 + 推荐 null（有元数据但无可用候选）→ 如实「未检测到可用端点」；
 *  - 手动覆盖 → 命中选项显可区分标签；id 不在选项（拔出/EC20 剔除）→
 *    如实「已保存的端点当前不可用」，绝不冒充已接设备。
 */
export function ec20HostAudioModeView(
  selectedId: string | null | undefined,
  options: readonly Ec20AudioOption[],
  recommendation: Ec20HostAudioRecommendation | null | undefined,
  metadata?: Ec20HostAudioMetadata | null,
): Ec20HostAudioModeView {
  const id = (selectedId ?? '').trim();
  const warningsText = joinWarnings(metadata?.warnings);
  const enumError = (metadata?.enumerateError ?? '').trim();
  if (enumError) {
    return {
      mode: id ? 'manual' : 'auto',
      headline: id ? '手动指定' : '自动选择（推荐）',
      detail: '无法读取音频设备列表',
      hint: enumError,
      available: false,
    };
  }
  if (id) {
    const hit = options.find((o) => o.value === id);
    if (hit) {
      return {
        mode: 'manual',
        headline: '手动指定',
        detail: hit.label,
        hint: '已显式固定该端点；点「恢复自动」可回到自动选择（推荐）',
        available: true,
      };
    }
    return {
      mode: 'manual',
      headline: '手动指定',
      detail: '已保存的端点当前不可用（已拔出或被排除）',
      hint: warningsText || '可在高级区重新选择端点，或点「恢复自动」回到自动选择',
      available: false,
    };
  }
  if (metadata && metadata.registryAvailable === false) {
    return {
      mode: 'auto',
      headline: '自动选择（推荐）',
      detail: '音频元数据不可用，暂时无法自动推荐',
      hint: warningsText || 'Windows 音频注册表不可用：无法排除 EC20 自身端点，请手动选择或修复后重试',
      available: false,
    };
  }
  if (recommendation) {
    return {
      mode: 'auto',
      headline: '自动选择（推荐）',
      detail: (recommendation.displayLabel ?? '').trim() || '（推荐端点名称缺失）',
      hint: recommendation.reason || warningsText,
      available: true,
    };
  }
  return {
    mode: 'auto',
    headline: '自动选择（推荐）',
    detail: '未检测到可用端点（已排除 EC20 与虚拟设备）',
    hint: warningsText || '没有可自动推荐的宿主端点；可在高级区手动选择，或检查本机音频设备',
    available: false,
  };
}

/* ============================== ⑦g A2：音频测试视图投影（试麦/试听） ============================== */

/** 试麦电平事件的最小消费面（唯一事实源＝src/ec20/audioTest.ts Ec20AudioTestLevelEvent）。 */
export interface Ec20MicLevelEventLike {
  level: number;
  hasData: boolean;
}

export interface Ec20MicLevelView {
  /** 电平条百分比 0..100（钳位；非法值归 0）。 */
  percent: number;
  /** 数值文案：「无数据」/「静音」/「NN%」；未在测试 = 空串。 */
  text: string;
}

/**
 * 试麦电平 → 视图（唯一出处）。诚实红线：
 *  - hasData=false ⇒「无数据」——**绝不把「没收到 PCM」画成 0% 静音**（假电平）；
 *  - level 越界钳位 [0,1]；非有限值按 0；
 *  - running=false 或无事件 ⇒ 空视图（残影不冒充当前电平）。
 */
export function ec20MicLevelView(
  event: Ec20MicLevelEventLike | null | undefined,
  running: boolean,
): Ec20MicLevelView {
  if (!running || !event) return { percent: 0, text: '' };
  if (event.hasData !== true) return { percent: 0, text: '无数据' };
  const raw = typeof event.level === 'number' && Number.isFinite(event.level) ? event.level : 0;
  const clamped = Math.min(1, Math.max(0, raw));
  const percent = Math.round(clamped * 100);
  return { percent, text: percent === 0 ? '静音' : `${percent}%` };
}

/**
 * 音频测试与通话互斥门禁（唯一出处；与主进程 preflightCall 同语义的渲染面）：
 * idle 才可测试；其余 phase（含未知/null 保守）禁用并给真实原因——
 * 「通话进行中，不能测试音频」不伪造可点性。
 */
export function ec20AudioTestCallBlock(
  phase: string | null | undefined,
): { disabled: boolean; reason: string } {
  if (phase === 'idle') return { disabled: false, reason: '' };
  if (phase === 'incoming') return { disabled: true, reason: '来电振铃中，不能测试音频' };
  if (phase === 'dialing' || phase === 'answering' || phase === 'active') {
    return { disabled: true, reason: '通话进行中，不能测试音频（测试与正式通话互斥）' };
  }
  return { disabled: true, reason: '通话状态未知，暂不可测试音频' };
}

/**
 * EC20 录音开关 tooltip（唯一出处；从 WorkbenchPage 本地函数收编，评审修复）：
 *  - 停用行：预置语义（接通后生效）；
 *  - 启用 + 通话进行中：**明示本通不受影响、下一通才生效**（后端切只影响下一通）；
 *  - 启用 + 无通话：原文案。
 */
export function ec20RecordingTip(input: { enabled: boolean; callActive: boolean }): string {
  if (!input.enabled) return '录音预置（当前连接已停用，接通后生效）';
  if (input.callActive) {
    return '该模块的通话录音：当前通话进行中，本通不受影响，开关从下一通开始生效';
  }
  return '该模块的通话录音：开启后每一通通话自动录制并异步转写';
}

/* ============================== ⑦f EC20-U2：Windows 通知点击目的地 ============================== */

/**
 * onEc20NotificationClick 载荷的最小消费面（形状唯一事实源＝主进程
 * src/ec20/notificationClick.ts 的 Ec20NotificationClickPayload；本地接口
 * 钉住消费字段）。kind 闭集外一律按「只开 dock」保守兜底。
 */
export interface Ec20NotificationClickPayloadLike {
  kind: 'sms' | 'call';
  /** 来电/发件号码（主进程归一空串=未知，不编造）；预填回复/展示位共用。 */
  number?: string;
  /** D1 display_name 或尾号兜底（已脱敏）；本投影暂不消费，留作扩展位。 */
  displayName?: string;
}

export interface Ec20NotificationTarget {
  /** 恒 true——点击通知的兜底语义就是聚焦应用+展开 dock。 */
  openDock: boolean;
  /** sms 且号码非空 → 预填回复收件号；否则 null（不谎称按号预填）。 */
  prefillSmsNumber: string | null;
  /** call → true：聚焦 dock 内来电横幅（接听/拒接仍是用户点击，绝不自动接听）。 */
  focusCallBanner: boolean;
}

/**
 * Windows 通知点击 → 应用内目的地投影（唯一出处）：
 *  - sms：开 dock + 预填短信收件号（内联回复不支持时的 fallback 路径，绝不假发送）；
 *  - call：开 dock + 聚焦来电横幅（不自动接听）；
 *  - 未知 kind → 只开 dock。
 */
export function ec20NotificationTarget(
  payload: Pick<Ec20NotificationClickPayloadLike, 'kind'> & { number?: string },
): Ec20NotificationTarget {
  const number = (payload.number ?? '').trim();
  if (payload.kind === 'sms') {
    return { openDock: true, prefillSmsNumber: number || null, focusCallBanner: false };
  }
  if (payload.kind === 'call') {
    return { openDock: true, prefillSmsNumber: null, focusCallBanner: true };
  }
  return { openDock: true, prefillSmsNumber: null, focusCallBanner: false };
}

/* ============================== ⑧ 信号格条图标投影（唯一出处） ============================== */

export interface Ec20SignalView {
  /** 信号强度等级：1（弱）/ 2（中）/ 3（强）/ 4（很强）；未知 = 'unknown'。 */
  level: 1 | 2 | 3 | 4 | 'unknown';
  /** 格条填充数（0..4）；未知 = 0。 */
  filled: number;
  /** 中文强度标签；未知 = 「未知」。 */
  label: string;
  /** tooltip 文案：原始数值 + 标签 + 格数。 */
  tooltip: string;
  /** el-tag/颜色语义：success/primary/warning/info。 */
  tone: 'success' | 'primary' | 'warning' | 'info';
}

/**
 * CSQ rssi → 4 格信号视图投影（唯一出处）。
 * 有效区间 0..31；null/越界/非整数 → unknown 灰（绝不谎报 0 格）。
 * dbm 缺失时 tooltip 只给格数不编造 dBm。
 */
export function ec20SignalView(
  signal: number | null | undefined,
  signalDbm: number | null | undefined,
): Ec20SignalView {
  if (
    signal === null ||
    signal === undefined ||
    !Number.isInteger(signal) ||
    signal < 0 ||
    signal > 31
  ) {
    return {
      level: 'unknown',
      filled: 0,
      label: '未知',
      tooltip: '信号未知（未读取/越界）',
      tone: 'info',
    };
  }
  const dbm = signalDbm !== null && signalDbm !== undefined && Number.isFinite(signalDbm)
    ? signalDbm
    : null;
  let level: 1 | 2 | 3 | 4;
  let label: string;
  let tone: 'success' | 'primary' | 'warning' | 'info';
  if (signal <= 9) {
    level = 1;
    label = '弱';
    tone = 'warning';
  } else if (signal <= 19) {
    level = 2;
    label = '中';
    tone = 'primary';
  } else if (signal <= 25) {
    level = 3;
    label = '强';
    tone = 'success';
  } else {
    level = 4;
    label = '很强';
    tone = 'success';
  }
  const dbmPart = dbm !== null ? ` · ${dbm} dBm` : '';
  return {
    level,
    filled: level,
    label,
    tooltip: `信号 ${signal}/31${dbmPart} · ${label}`,
    tone,
  };
}

/* ============================== ⑨ 运营商徽标投影（唯一出处） ============================== */

export interface Ec20OperatorBadge {
  /** 中性图标键（非商标）：ct / cu / cm / cbtn / generic。 */
  iconKey: 'ct' | 'cu' | 'cm' | 'cbtn' | 'generic';
  /** 中文短标签：电信/联通/移动/广电/未知。 */
  label: string;
  /** tooltip：中文名 + 原始值（未识别时原样透出）。 */
  tooltip: string;
}

const OPERATOR_MAP: ReadonlyArray<[RegExp, Ec20OperatorBadge['iconKey'], string]> = [
  [/^(CHN[-_]?CT|CT|中国电信)$/, 'ct', '电信'],
  [/^(CHN[-_]?CU|CU|中国联通)$/, 'cu', '联通'],
  [/^(CHN[-_]?CM|CM|CMCC|中国移动)$/, 'cm', '移动'],
  [/^(CBTN|中国广电)$/, 'cbtn', '广电'],
];

/**
 * 运营商名 → 中性徽标投影（唯一出处）。
 * 已知名称/别名映射到 电信/联通/移动/广电；未知/null → generic 图标 + 原值。
 * 不用官方商标，只用几何形状/首字母缩写。
 */
export function ec20OperatorBadge(operator: string | null | undefined): Ec20OperatorBadge {
  const raw = (operator ?? '').trim();
  if (!raw) {
    return { iconKey: 'generic', label: '未知', tooltip: '运营商未读取' };
  }
  for (const [re, iconKey, label] of OPERATOR_MAP) {
    if (re.test(raw)) {
      return { iconKey, label, tooltip: `${label}（${raw}）` };
    }
  }
  return { iconKey: 'generic', label: '未知', tooltip: `运营商：${raw}` };
}

/* ============================== ⑩ 注册态指示点投影（唯一出处） ============================== */

export interface Ec20RegistrationDot {
  /** 实心/空心指示点；registered/roaming = 实心（已注册可视）。 */
  filled: boolean;
  /** 颜色语义（与 el-tag type 同口径）。 */
  tone: 'success' | 'warning' | 'danger' | 'info';
  /** 中文标签（与 ec20RegistrationLabel 同口径）。 */
  label: string;
}

/**
 * +CEREG 注册态 → 视觉指示点（唯一出处）。
 * registered/roaming = 实心绿点；searching = 空心黄；denied/not-registered = 空心红；
 * unknown/null = 空心灰（未读 ≠ 未注册）。
 */
export function ec20RegistrationDot(reg: Ec20Status['registration']): Ec20RegistrationDot {
  switch (reg) {
    case 'registered':
    case 'roaming':
      return { filled: true, tone: 'success', label: ec20RegistrationLabel(reg) };
    case 'searching':
      return { filled: false, tone: 'warning', label: ec20RegistrationLabel(reg) };
    case 'denied':
    case 'not-registered':
      return { filled: false, tone: 'danger', label: ec20RegistrationLabel(reg) };
    default:
      return { filled: false, tone: 'info', label: ec20RegistrationLabel(reg ?? null) };
  }
}

/* ============================== ⑪ SIM 手工号编辑器投影（唯一出处） ============================== */

export interface Ec20SimPhoneEditorState {
  /** 可否编辑（有 SIM 身份才可写，否则绑定无处安放）。 */
  enabled: boolean;
  /** 禁用原因（enabled=true 时为空串）。 */
  disableReason: string;
  /** 当前 SIM 身份脱敏串（`ICCID ••••1234` / `IMSI ••••7890`）；未读到 = null。 */
  maskedIdentity: string | null;
  /** 有效号码来源（cnum 权威 / sim-manual 兜底 / null 无号）。 */
  phoneSource: 'cnum' | 'sim-manual' | null;
  /** 当前有效号码（完整，不脱敏）；无 = null。 */
  effectivePhone: string | null;
}

/**
 * SIM 手工号编辑器可编辑性投影（唯一出处）：
 *  - status.simIdentity 非空 → enabled（可绑定当前 SIM）；
 *  - simIdentity=null（QCCID/CIMI 都不可读）→ disabled + 如实原因；
 *  - status=null → disabled + 「检测中」；
 *  - phoneSource/effectivePhone 原样透出（cnum 权威标注在 UI 层）。
 */
export function ec20SimPhoneEditorState(
  status: Pick<Ec20Status, 'simIdentity' | 'phoneSource' | 'phone'> | null | undefined,
): Ec20SimPhoneEditorState {
  if (status === null || status === undefined) {
    return {
      enabled: false,
      disableReason: '正在检测模块状态',
      maskedIdentity: null,
      phoneSource: null,
      effectivePhone: null,
    };
  }
  const identity = status.simIdentity ?? null;
  const masked = identity?.masked ?? null;
  if (!masked) {
    return {
      enabled: false,
      disableReason: '无法识别当前 SIM 身份（ICCID/IMSI 均未读到），号码无处绑定',
      maskedIdentity: null,
      phoneSource: status.phoneSource ?? null,
      effectivePhone: status.phone ?? null,
    };
  }
  return {
    enabled: true,
    disableReason: '',
    maskedIdentity: masked,
    phoneSource: status.phoneSource ?? null,
    effectivePhone: status.phone ?? null,
  };
}

/* ============================== ⑫ 全局新短信横幅投影（P1-S2c 载荷消费面） ============================== */

/**
 * `ec20:sms-arrived` 载荷的最小消费面（形状唯一事实源 = src/ec20/smsInbound.ts
 * 的 Ec20SmsArrivedPayload，经 types.d.ts 全局别名；本地接口钉住消费字段，
 * 防渲染层反向依赖 src/ec20/*——同 ec20CallDisplay 先例）。
 * 载荷安全边界已由主进程保证：deviceIdMasked 只有尾 4 位、preview ≤100 字。
 */
export interface Ec20SmsArrivedPayloadLike {
  smsId: number;
  number: string;
  preview: string;
  time: string;
  displayName: string;
  deviceIdMasked: string;
}

export interface Ec20SmsBannerView {
  visible: boolean;
  /** 标题：「<displayName> 新短信 <号码>」；号码缺失如实「未知号码」 */
  title: string;
  /** 预览（主进程已截断，渲染层不再二截） */
  preview: string;
  /** 短信时间（SCTS ISO，原样透出，格式化留给组件） */
  time: string;
  /** 已持久化 sms 行 id */
  smsId: number;
  /** 发件号码（横幅点击 → 短信页认领深链的号码） */
  number: string;
}

/**
 * 应用内新短信横幅投影（唯一出处）：displayName/号码/预览原样透出；
 * 号码缺失如实「未知号码」（绝不编造）；不自称 Windows 通知可交互。
 */
export function ec20SmsBannerView(payload: Ec20SmsArrivedPayloadLike): Ec20SmsBannerView {
  const number = (payload.number ?? '').trim() || '未知号码';
  const name = (payload.displayName ?? '').trim();
  return {
    visible: true,
    title: `${name ? `${name} ` : ''}新短信 ${number}`,
    preview: payload.preview ?? '',
    time: payload.time ?? '',
    smsId: payload.smsId,
    number: (payload.number ?? '').trim(),
  };
}

/**
 * 横幅点击目的地（⑩c-1 认领深链同口径）：号码非空 → claim 预填；
 * 号码为空 → 只切短信 tab（不谎称按号预填）。
 */
export function ec20SmsBannerTarget(
  payload: Pick<Ec20SmsArrivedPayloadLike, 'number'>,
): { tab: 'sms'; claim?: { number: string; hint: string } } {
  const number = (payload.number ?? '').trim();
  if (!number) return { tab: 'sms' };
  return { tab: 'sms', claim: { number, hint: 'EC20 新短信' } };
}

/* ============================== ⑬ 采集状态卡 EC20 行投影（2026-11-25） ============================== */

/**
 * 采集状态卡 EC20 行投影（唯一出处；与 ADB 行 .wb-dev 同构）。
 *
 * 诚实口径：
 *  - 在线 = 本行是活动模块（imeiMasked 命中 status）且 status.state ∈
 *    {ready, connecting, needs-reinit}（这三态前提=链上真见过模块）；
 *    其余一律离线，绝不拿「已启用」冒充在线；
 *  - 状态文案：活动行用 ec20StateLabel（缺席/连接中/错误如实说）；
 *    非活动已启用行「离线（非活动模块）」——EC20 服务同时只服务一台模块，
 *    非活动行在线是伪命题；停用行「已停用」；
 *  - summary：活动行用 status.operator/atPort（实时值），非活动行用
 *    lastAtPort（last-known，不谎称当前）；
 *  - 完整 IMEI/ICCID/IMSI 绝不出任何字段（key 也只含 imeiMasked）。
 */
export interface Ec20WorkbenchRowView {
  /** v-for key：`ec20:<imeiMasked>`（脱敏串，非完整 IMEI）。 */
  key: string;
  /** 展示名（displayName 优先 / 尾号兜底）。 */
  label: string;
  /** 有效本机号码（完整号码，手机号线非敏感）；无 = ''（不编造）。 */
  phone: string;
  /** 在线判定（活动模块 + 活跃态）。 */
  online: boolean;
  /** 状态文案（活动行 status 态 / 非活动「离线（非活动模块）」/「已停用」）。 */
  stateText: string;
  /** 端口/运营商摘要（「中国电信 · COM5」/「COM9」/空）。 */
  summary: string;
  /** 连接开关当前值（ec20_devices.enabled）。 */
  enabled: boolean;
  /** 录音开关当前值（ec20_devices.record_enabled）。 */
  recordingEnabled: boolean;
  /** 脱敏 IMEI（连接/录音开关的目标键；绝不完整）。 */
  imeiMasked: string;
}

/** 活跃态闭集（与 ec20FloatVerdict 同口径：链上真见过模块才进得去）。 */
const WB_ACTIVE_STATES: ReadonlySet<Ec20Status['state']> = new Set([
  'ready',
  'connecting',
  'needs-reinit',
]);

/** 「当前没有任何模块在被服务」的快照闭集（空 imeiMasked 时行文案如实透传）。 */
const NO_MODULE_STATES: ReadonlySet<Ec20Status['state']> = new Set([
  'absent',
  'discovering',
  'stopped',
]);

function isActiveEc20Row(
  device: Ec20DeviceView,
  status: Pick<Ec20Status, 'state' | 'imeiMasked'> | null | undefined,
): boolean {
  if (!device.enabled) return false; // 停用行永不在线（停用是确定信号）
  const masked = (status?.imeiMasked ?? '').trim();
  if (!masked || masked !== (device.imeiMasked ?? '').trim()) return false;
  return status !== null && status !== undefined && WB_ACTIVE_STATES.has(status.state);
}

/**
 * 单台 EC20 设备行 → 采集状态卡行投影。
 * status 为活动快照（null = 首拉未达——非活动行处理，不谎报 absent）。
 */
export function ec20WorkbenchRowView(
  device: Ec20DeviceView,
  status: Pick<Ec20Status, 'state' | 'imeiMasked' | 'operator' | 'atPort'> | null | undefined,
): Ec20WorkbenchRowView {
  const active = isActiveEc20Row(device, status);
  const isStatusRow =
    status != null &&
    (status.imeiMasked ?? '').trim() !== '' &&
    (status.imeiMasked ?? '').trim() === (device.imeiMasked ?? '').trim();

  let stateText: string;
  if (!device.enabled) {
    stateText = '已停用';
  } else if (isStatusRow && status) {
    stateText = ec20StateLabel(status.state); // 活动行：缺席/连接中/就绪/错误如实说
  } else if (status && !(status.imeiMasked ?? '').trim() && NO_MODULE_STATES.has(status.state)) {
    // 评审修复（2026-11-25 A2）：真实形状缺席快照（runAttempt not-found 走
    // resetIdentity ⇒ state='absent' 且 imeiMasked=null）——此时**没有任何模块
    // 在被服务**，登记行标「离线（非活动模块）」是误述（暗示另有模块在线）。
    // absent/discovering/stopped 三态如实透传状态标签（未检测到模块/正在查找
    // 模块/已停止）；error/connecting/ready/needs-reinit 配空 imei 属竞态/
    // 旧身份残留，保守回退「离线（非活动模块）」，不谎称任一具体状态。
    stateText = ec20StateLabel(status.state);
  } else {
    stateText = '离线（非活动模块）';
  }

  // summary：活动行用实时运营商/AT 口；非活动行只用 lastAtPort（last-known，不谎称当前）
  const parts: string[] = [];
  if (isStatusRow && status) {
    const op = (status.operator ?? '').trim();
    const port = (status.atPort ?? '').trim();
    if (op) parts.push(op);
    if (port) parts.push(port);
  } else {
    const port = (device.lastAtPort ?? '').trim();
    if (port) parts.push(port);
  }

  return {
    key: `ec20:${(device.imeiMasked ?? '').trim()}`,
    label: ec20DeviceLabel(device),
    phone: (device.phoneNumber ?? '').trim(),
    online: active,
    stateText,
    summary: parts.join(' · '),
    enabled: device.enabled === true,
    recordingEnabled: device.recordingEnabled === true,
    imeiMasked: (device.imeiMasked ?? '').trim(),
  };
}

/**
 * 采集状态卡空态文案（唯一出处）：
 * ADB 与 EC20 皆无 → 「未连接任何设备」；有任一 → null（有行可渲染）。
 * EC20 存在时绝不回 ADB-only 文案「未连接任何设备（USB 或 adb 无线）」（误述）。
 */
export function ec20CollectEmptyText(adbCount: number, ec20Count: number): string | null {
  if (adbCount <= 0 && ec20Count <= 0) return '未连接任何设备';
  return null;
}

/**
 * 「采集设备在线」EC20 在线数：只数活动模块（服务同时只服务一台），
 * 停用行/非活动行不计（诚实口径，不拿「已启用」冒充在线）。
 */
export function ec20OnlineCount(
  devices: readonly Ec20DeviceView[],
  status: Pick<Ec20Status, 'state' | 'imeiMasked'> | null | undefined,
): number {
  return devices.filter((d) => isActiveEc20Row(d, status)).length;
}

/** 「共 N 台」总数 = ADB 行数 + EC20 行数（两域命名空间不交，不互吞）。 */
export function ec20CollectTotalCount(adbCount: number, ec20Count: number): number {
  return Math.max(0, adbCount) + Math.max(0, ec20Count);
}
