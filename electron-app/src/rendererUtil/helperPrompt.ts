/**
 * H1（2026-11-19）连接低版本设备时的「辅助 APK 安装/授权」主动提示 —— 判定与文案
 * 唯一出处（零运行时依赖纯函数；组件只转发不拼装，CLAUDE.md「一件事只允许一个出处」）。
 *
 * 背景（任务书 §2.1）：HelperApkCard 的指引只在用户进设备管理页才可见；连接低版本
 * 安卓、系统通道读不到历史短信/话单、且 helper 处于 absent/pending 时，由 App 根挂载
 * 的 HelperApkPrompt 主动弹一次引导。本模块回答两件事：
 *  ① 该不该弹（helperPromptPlan 的门：sdk<31 ∧ 历史项有 unsupported ∧ 四态 absent/pending，
 *     其余一律 null——无证据不弹，不伪造）；
 *  ② 弹什么（标题/正文/动作词常量；四事实复用 helperInstallConfirmMessage、
 *     授权路径复用 helperGrantPath/helperPendingGrantNote——同一出处不重写，
 *     test/components.helperPromptWiring.test.ts 文面钉看住漂移）。
 *
 * 红线：
 *  - 不承诺「自动授权/自动安装」：工具侧无代授权通路，安装 adb 起、授权必落手机端；
 *  - ready/unknown/无 caps/现代机/sdk null ⇒ null（unknown=够不着设备，不表态）；
 *  - caps 未装载、helper 键缺失（旧快照）、历史项缺键 ⇒ null（不臆断 unsupported）。
 */
import {
  helperGrantPath,
  helperInstallConfirmMessage,
  helperPendingGrantNote,
  helperStatusView,
  type HelperLike,
} from './deviceCompatDisplay';

/** 历史读取项的最小消费形（与 CapabilityItem 的 state 字段结构相容） */
export interface HistoryLike {
  state?: string;
}

/**
 * helperPromptPlan 的能力快照最小消费形（与 DeviceCapabilities 结构相容，
 * 字段全可选＝表驱动测试可构造残缺夹具；helper 走 HelperLike 与 display 同口径）。
 */
export interface HelperPromptCaps {
  sdk?: number | null;
  release?: string | null;
  model?: string | null;
  smsHistory?: HistoryLike | null;
  callLogHistory?: HistoryLike | null;
  helper?: HelperLike | null;
}

export interface HelperPromptInput {
  /** 设备展示名（正文直呼其名；调用方=store.devices 的 displayName/短标签） */
  deviceLabel: string;
  caps: HelperPromptCaps | null;
}

/** 单槽提示的命中行（target=canonicalId||serial；kind 与 plan.kind 同值） */
export interface HelperPromptSlot {
  target: string;
  kind: HelperPromptKind;
  plan: HelperPromptPlan;
}

/** 设备行的最小消费形（与 store.devices 行结构相容，字段全可构造残缺夹具） */
export interface HelperPromptDeviceLike {
  online?: boolean;
  canonicalId?: string | null;
  activeTransportSerial?: string | null;
  displayName?: string | null;
}

export type HelperPromptKind = 'install' | 'pending';

export interface HelperPromptPlan {
  /** 'install'=未安装先装；'pending'=装而未授权去授权 */
  kind: HelperPromptKind;
  title: string;
  /** 弹窗正文（设备名/Android 版本/能解决什么/四事实或授权路径） */
  body: string;
  /** 主按钮文案（固定动作词常量） */
  confirmText: string;
  /** 次按钮文案（固定「稍后」） */
  laterText: string;
}

/* ==================== 文案常量（组件零字面量，表驱动钉逐字看住） ==================== */

export const HELPER_PROMPT_TITLE = '这台手机需要辅助 APK 才能读历史记录';

export const HELPER_PROMPT_ACTION_INSTALL = '安装辅助 APK';
export const HELPER_PROMPT_ACTION_OPEN_SETTINGS = '打开手机授权页面';
export const HELPER_PROMPT_ACTION_LATER = '稍后';

/** 低版本判定线（sdk<31 时 helper 对历史读取有增量价值：A9 短信+话单、A10/A11 话单） */
export const HELPER_PROMPT_MAX_SDK = 31;

/**
 * Android 版本展示段（release 缺失不拼「Android null」——如实省略，仍成立）。
 */
function androidVersionText(caps: HelperPromptCaps): string {
  return typeof caps.release === 'string' && caps.release ? `Android ${caps.release}` : '这台 Android';
}

/**
 * 连接低版本设备时的辅助 APK 提示计划。
 * 门（四条全真才出计划，缺一即 null）：
 *  ① caps.sdk 为有限整数且 < 31（读不到版本/现代机不弹）；
 *  ② smsHistory 或 callLogHistory 至少一侧 state==='unsupported'（系统通道确被拒）；
 *  ③ helperStatusView(caps.helper)?.key 为 'absent' 或 'pending'（判据唯一出处=display）；
 *  ④ caps/helper 键存在（未装载/旧快照一律 null）。
 */
export function helperPromptPlan(input: HelperPromptInput): HelperPromptPlan | null {
  const caps = input?.caps;
  if (!caps || typeof caps !== 'object') return null;
  const sdk = caps.sdk;
  if (typeof sdk !== 'number' || !Number.isFinite(sdk) || sdk >= HELPER_PROMPT_MAX_SDK) return null;
  const smsBlocked = caps.smsHistory?.state === 'unsupported';
  const callBlocked = caps.callLogHistory?.state === 'unsupported';
  if (!smsBlocked && !callBlocked) return null;
  const helper = helperStatusView(caps.helper ?? null);
  if (!helper || (helper.key !== 'absent' && helper.key !== 'pending')) return null;

  const label = input.deviceLabel || '这台设备';
  const ver = androidVersionText(caps);
  const what = smsBlocked && callBlocked ? '历史短信和通话记录' : smsBlocked ? '历史短信' : '历史通话记录';

  if (helper.key === 'absent') {
    return {
      kind: 'install',
      title: HELPER_PROMPT_TITLE,
      body:
        `${label}（${ver}）的系统不允许 ADB 读取${what}；安装随包辅助 APK 并授权后即可读取。` +
        helperInstallConfirmMessage(),
      confirmText: HELPER_PROMPT_ACTION_INSTALL,
      laterText: HELPER_PROMPT_ACTION_LATER,
    };
  }
  return {
    kind: 'pending',
    title: HELPER_PROMPT_TITLE,
    body:
      `${label}（${ver}）的系统不允许 ADB 读取${what}；辅助 APK 已安装但尚未授权。` +
      `${helperPendingGrantNote()}。授权路径：${helperGrantPath()}。`,
    confirmText: HELPER_PROMPT_ACTION_OPEN_SETTINGS,
    laterText: HELPER_PROMPT_ACTION_LATER,
  };
}

/**
 * 当前要弹的提示槽（先到先得单槽）：遍历在线设备，取第一个 helperPromptPlan 非 null
 * 且未被 suppressed 抑制者。离线行/无 target/caps 未装载/ready/unknown/现代机由 plan
 * 门天然滤除（不伪造）。
 *
 * 纯函数（零运行时依赖）：suppressed 是 ReadonlySet——Vue computed 要感知「稍后」
 * 抑制变化，调用方必须以 **响应式集合**（ref<Set> 替换引用，或 reactive Set）传入；
 * 普通 Set 的 .add 不触发依赖重算（H1 修复点）。本函数不持有状态，可安全挂在
 * computed 内。
 */
export function nextHelperPromptSlot(
  devices: readonly HelperPromptDeviceLike[],
  capsOf: (target: string) => HelperPromptCaps | null,
  suppressed: ReadonlySet<string>,
  labelOf?: (device: HelperPromptDeviceLike) => string,
): HelperPromptSlot | null {
  for (const d of devices) {
    if (!d?.online) continue;
    const target = d.canonicalId || d.activeTransportSerial || '';
    if (!target) continue;
    const plan = helperPromptPlan({
      deviceLabel: labelOf ? labelOf(d) : (d.displayName || target),
      caps: capsOf(target),
    });
    if (!plan) continue;
    if (suppressed.has(`${target}:${plan.kind}`)) continue;
    return { target, kind: plan.kind, plan };
  }
  return null;
}
