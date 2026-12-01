/**
 * 设备折叠 UI 的文案/徽标口径（T4）。
 *
 * 唯一事实源（CLAUDE.md 第 4 节）：DeviceListPanel / store 只转发，
 * 任何“类型 → 中文文案/标签类型”的判定都必须放这里，配表驱动测试。
 * 零依赖：不 import electron / vue / adb，可在纯 Node 单测中运行。
 */
import type {
  DevicePendingReason,
  PhysicalDeviceView,
  TransportSummary,
} from './transportRegistry';
import type { IdentityConfidence, TransportKind } from './identity';
import type { RoutePreference } from './deviceRepository';

/** 通道类型 → 中文短标签（徽标文字） */
export function transportKindLabel(kind: TransportKind | 'unknown'): string {
  switch (kind) {
    case 'usb':
      return 'USB';
    case 'wifi-mdns':
      return '无线 mDNS';
    case 'wifi-ip':
      return '无线 IP';
    default:
      return '未知通道';
  }
}

/**
 * 通道状态 → Element Plus tag type（active 高亮由组件按 serial 比较，
 * 这里只管通道自身的 state 底色）。
 */
export function transportStateTagType(
  state: TransportSummary['state'],
): 'success' | 'info' | 'warning' | 'danger' {
  switch (state) {
    case 'online':
      return 'success';
    case 'pending':
      return 'warning';
    default:
      return 'info';
  }
}

export function transportStateLabel(state: TransportSummary['state']): string {
  switch (state) {
    case 'online':
      return '在线';
    case 'pending':
      return '待授权';
    default:
      return '离线';
  }
}

/** 身份置信度 → 中文徽标文案；null（指纹尚未落定的已知设备）返回 null，UI 不显示徽标 */
export function confidenceLabel(confidence: IdentityConfidence | null): string | null {
  switch (confidence) {
    case 'high':
      return '身份明确';
    case 'medium':
      return '身份推定';
    case 'conflict':
      return '身份冲突';
    default:
      return null;
  }
}

export function confidenceTagType(
  confidence: IdentityConfidence | null,
): 'success' | 'warning' | 'danger' | 'info' {
  switch (confidence) {
    case 'high':
      return 'success';
    case 'medium':
      return 'warning';
    case 'conflict':
      return 'danger';
    default:
      return 'info';
  }
}

/** pending 原因 → 灰显区提示文案 */
export function pendingReasonLabel(reason: DevicePendingReason): string {
  switch (reason) {
    case 'unauthorized':
      return '请在手机上允许 USB/无线调试';
    case 'identity-conflict':
      return '设备指纹自相冲突（序列号不一致），暂不归属，请核对';
    case 'resolving':
      return '正在识别设备…';
    default:
      return '设备待处理';
  }
}

/** pending 原因 → 仪表盘紧凑灰态行短文案（不展开提示细节） */
export function pendingReasonShortLabel(reason: DevicePendingReason): string {
  switch (reason) {
    case 'identity-conflict':
      return '身份冲突';
    case 'resolving':
      return '识别中';
    case 'unauthorized':
    default:
      return '待授权';
  }
}

/**
 * 物理设备当前可达通道类型 → 去重保序的中文短标签（仪表盘副行用）。
 * 只看 online/pending 的 transport；无可达通道返回 []，由调用方显示“未连接”。
 */
export function onlineChannelLabels(row: PhysicalDeviceView): string[] {
  const labels: string[] = [];
  for (const t of row.transports) {
    if (t.state !== 'online' && t.state !== 'pending') continue;
    const label = transportKindLabel(t.kind);
    if (!labels.includes(label)) labels.push(label);
  }
  return labels;
}

/** 仪表盘副行：通道摘要（“USB / 无线 mDNS”，无可达通道为“未连接”） */
export function physicalChannelSummary(row: PhysicalDeviceView): string {
  const labels = onlineChannelLabels(row);
  return labels.length ? labels.join(' / ') : '未连接';
}

/** 监控记账态 → 中文短文案（active serial 在 monitoredSerials 中由调用方判定） */
export function monitoredLabel(monitored: boolean): string {
  return monitored ? '监控中' : '未监控';
}

/** 选路偏好 → 中文标签 + 提交值（route_preference 列） */
export interface RoutePreferenceOption {
  value: RoutePreference;
  label: string;
}

export const ROUTE_PREFERENCE_OPTIONS: readonly RoutePreferenceOption[] = [
  { value: 'usb-first', label: 'USB 优先' },
  { value: 'usb-only', label: '仅 USB' },
  { value: 'wireless-only', label: '仅无线' },
];

export function routePreferenceLabel(preference: RoutePreference): string {
  return ROUTE_PREFERENCE_OPTIONS.find((o) => o.value === preference)?.label ?? preference;
}

/**
 * T6：选路控件旁的一行说明文案（health 判死自动换路的用户口径）。
 * 事实基线：探活 1s 预算、连续 3 次失败判死（registry tick 5s ⇒ 约 15s）、
 * 无热备不切（不违反选路偏好）、冻结期（通话中）不切。文案只讲用户
 * 需要知道的结论，阈值细节不进 UI。
 */
export function routeAutoSwitchHint(): string {
  return '通道无响应时约十几秒自动换到可用通道（无可用热备或通话冻结期不切换），以「通道」列的“当前”为准';
}

/** 选路列内联短标签（完整口径见 routeAutoSwitchHint 的 tooltip） */
export function routeAutoSwitchHintShort(): string {
  return '无响应自动换路';
}

/**
 * 没有 display_name 时的 canonical 短显（任务书 T4）：
 *  - android:<serial> → serial（硬件序列号本身已可读，不再带前缀噪声）；
 *  - anon:<hash>     → 未识别设备 <hash 前 8 位>；
 *  - 其余原样返回。
 * 空串/异常输入兜底为“未命名设备”。
 */
export function shortCanonicalLabel(canonicalId: string | null | undefined): string {
  const id = (canonicalId || '').trim();
  if (!id) return '未命名设备';
  if (id.startsWith('android:')) return id.slice('android:'.length) || '未命名设备';
  if (id.startsWith('anon:')) {
    const hash = id.slice('anon:'.length);
    return hash ? `未识别设备 ${hash.slice(0, 8)}` : '未识别设备';
  }
  return id;
}

/**
 * canonical id 形态判定。**镜像** identity.ts 的 CANONICAL_ID_RE（:430）——
 * identity.ts 运行时 import node:crypto，渲染层（本模块经 store/组件消费）
 * 不能引它，故此处只复刻纯形态检查；改 canonical id 形态时两处同改。
 */
export const CANONICAL_ID_SHAPE_RE = /^(?:android:[A-Za-z0-9_-]+|anon:[0-9a-f]{16})$/;

/**
 * T11-B2：渲染层 serial/别名 → 展示名 的映射构建（纯函数，单一出处）。
 * 主进程 deviceLabels.resolveDeviceLabel 不在渲染层可用范围（静态依赖主进程 DB），
 * 这里从 device:list 已带回的视图（displayName 已含主进程型号兜底）自建反查表。
 *
 * 登记键（全部 → 同一 label）：canonicalId、每个 transports[].serial、
 * 每个 transports[].aliases[] 条目。displayName 为 null/空白时用
 * shortCanonicalLabel(canonicalId) 兜底。
 * 同键冲突**先到先得**（正常数据一台 transport 只归属一台设备，
 * 冲突只可能来自脏视图；不覆盖可保证同一列表刷新周期内口径稳定）。
 */
export function buildDeviceLabelMap(devices: PhysicalDeviceView[]): Map<string, string> {
  const map = new Map<string, string>();
  const register = (key: string | null | undefined, label: string): void => {
    const k = (key ?? '').trim();
    if (!k || map.has(k)) return;
    map.set(k, label);
  };
  for (const d of devices) {
    const label = (d.displayName ?? '').trim() || shortCanonicalLabel(d.canonicalId);
    register(d.canonicalId, label);
    for (const tr of d.transports) {
      register(tr.serial, label);
      for (const alias of tr.aliases) register(alias, label);
    }
  }
  return map;
}

/**
 * 反查展示名：命中映射直接返回；未命中时 canonical 形态给 shortCanonicalLabel
 * 兜底，其余（裸序列号/号码等未知键）**原样返回入参**，不编造名字。
 *
 * T9b 起渲染层 `labelFor(x) !== x` 判命中的写法已全部删除；调用方确需判
 * 「是否命中」时直接 `map.has(key)`——未命中的 canonical 形态串会走
 * shortCanonicalLabel 分支返回不等值，`!== x` 判定恒真，不可用。
 */
export function labelForDevice(map: Map<string, string>, serialOrCanonicalId: string): string {
  const key = (serialOrCanonicalId ?? '').trim();
  if (!key) return '';
  const hit = map.get(key);
  if (hit) return hit;
  return CANONICAL_ID_SHAPE_RE.test(key) ? shortCanonicalLabel(key) : key;
}

// ---------------------------------------------------------------------------
// T2-adb-rescan：ADB server 诊断文案（唯一事实源，组件/store 只转发）
// ---------------------------------------------------------------------------

/**
 * 诊断原因联合 = 发现层 DiscoveryFailureReason ∪ 控制层新增
 * （version-mismatch 版本失配接管、empty 空表）。
 * 结构镜像 adbServerControl.AdbServerFailureReason；本模块零值依赖，
 * type import 会被打包器擦除，渲染层不引入 adb/node IO。
 */
export type AdbDiagnosticReason =
  | 'not-ready'
  | 'timeout'
  | 'no-adb'
  | 'unsupported'
  | 'exec-failed'
  | 'version-mismatch'
  | 'empty';

/**
 * 诊断原因 → 中文短文案（提示条「ADB 服务异常: <原因>」的 <原因> 部分）。
 * 每条都带下一步动作线索；未知原因兜底原文展示，不吞诊断。
 */
export function adbFailureReasonLabel(reason: AdbDiagnosticReason | string): string {
  switch (reason) {
    case 'no-adb':
      return '未找到 adb 命令（已尝试自带 ADB，请确认 resources/platform-tools/ 完整或手动安装 Android platform-tools）';
    case 'timeout':
      return 'ADB 服务响应超时';
    case 'exec-failed':
      return 'ADB 命令执行失败';
    case 'not-ready':
      return 'ADB 服务尚未就绪';
    case 'unsupported':
      return '当前 adb 版本不支持 mDNS 发现（建议升级 platform-tools）';
    case 'version-mismatch':
      return 'ADB 客户端与服务端版本不一致';
    case 'empty':
      return '设备列表为空（可能错过了 USB 枚举，可尝试重启 ADB 服务）';
    default:
      return String(reason);
  }
}

/** 提示条标题：「ADB 服务异常: <原因>」（任务书 T2-4 原句式） */
export function adbDiagnosticTitle(reason: AdbDiagnosticReason | string): string {
  return `ADB 服务异常: ${adbFailureReasonLabel(reason)}`;
}

/**
 * rescan 结果 → 用户提示文案（成功/守卫阻止/失败三分支；
 * blockedBy 取 manualRescanAdb 的 'recording' | 'sync' | 'both' | null）。
 */
export function adbRescanResultLabel(
  outcome: { ok: boolean; blocked: boolean; blockedBy: string | null; error?: string },
): string {
  if (outcome.ok) return 'ADB 服务已重启，正在重新识别设备';
  if (outcome.blocked) {
    if (outcome.blockedBy === 'recording') return '通话录音进行中，暂不能重启 ADB 服务';
    if (outcome.blockedBy === 'sync') return '历史同步进行中，暂不能重启 ADB 服务';
    return '通话录音与历史同步进行中，暂不能重启 ADB 服务';
  }
  return `ADB 服务重启失败：${outcome.error ?? '未知原因'}`;
}

/**
 * ISO 时间串 → 中文相对时间（last_seen 展示用，纯函数、可注入 now 测试）。
 * 无法解析/空值返回 ''（组件显示 “-”）。
 */
export function formatRelativeSeenAt(iso: string | null, nowMs: number = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const diffMs = nowMs - t;
  if (diffMs < 0) return '刚刚';
  const sec = Math.floor(diffMs / 1000);
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  // 超出相对口径，退回日期，避免“300 天前”这类不直观输出
  return iso.slice(0, 10);
}

// ---------------------------------------------------------------------------
// 2026-12-01 法院签收回执 v2 / A1：双卡本机号码列显示与自动读取失败文案
// ---------------------------------------------------------------------------

/**
 * 「本机号码」列双号显示（ownNumber=卡1 / ownNumber2=卡2，缺省兜底「未设置」）。
 * 全角/半角空白按未设置处理（trim 判空）；只显示卡位前缀，不做脱敏
 * （本机号码是本机持有者的合法数据，旧单号版同样明文展示）。
 */
export function ownNumbersLabel(row: {
  ownNumber?: string | null;
  ownNumber2?: string | null;
}): string {
  const primary = (row.ownNumber ?? '').trim();
  const secondary = (row.ownNumber2 ?? '').trim();
  const parts: string[] = [];
  if (primary) parts.push(`卡1 ${primary}`);
  if (secondary) parts.push(`卡2 ${secondary}`);
  return parts.length ? parts.join(' / ') : '未设置';
}

/**
 * 「自动读取」失败/空结果提示文案（唯一出口）。
 * err 为空（设备在线但未读到号码）时引导手填；err 为具体错误原样带出。
 */
export function autoReadFailLabel(err: string | null | undefined): string {
  const e = (err ?? '').trim();
  return e ? `自动读取失败：${e}` : '自动读取未获得号码，请手动填写';
}
