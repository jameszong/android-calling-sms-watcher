/**
 * H1（2026-11-19）· rendererUtil/helperPrompt.ts 表驱动钉 + 文案禁词。
 *
 * 任务书 §2.1 契约：连接低版本（sdk<31）且短信/话单历史确有系统 unsupported 且
 * helper 四态为 absent/pending 时产出提示计划；absent→install、pending→pending；
 * ready/unknown/无 caps/现代机/sdk null ⇒ null（无证据不弹，不伪造）。
 *
 * 文案单源：标题/正文/动作词全部出自 helperPrompt 模块（组件零字面量），
 * 四事实复用 deviceCompatDisplay.helperInstallConfirmMessage（同一出处不重写），
 * 授权路径复用 helperGrantPath/helperPendingGrantNote。
 */
import { describe, it, expect } from 'vitest';
import { computed, ref } from 'vue';
import {
  helperPromptPlan,
  nextHelperPromptSlot,
  HELPER_PROMPT_TITLE,
  HELPER_PROMPT_ACTION_INSTALL,
  HELPER_PROMPT_ACTION_OPEN_SETTINGS,
  HELPER_PROMPT_ACTION_LATER,
  type HelperPromptInput,
  type HelperPromptCaps,
  type HelperPromptDeviceLike,
} from '../src/rendererUtil/helperPrompt';
import {
  helperInstallConfirmMessage,
  helperGrantPath,
  helperPendingGrantNote,
} from '../src/rendererUtil/deviceCompatDisplay';

/** 最小构造器：缺省=A9 未装 helper、短信话单双 unsupported */
function capsOf(patch: Record<string, unknown> = {}): NonNullable<HelperPromptInput['caps']> {
  const base = {
    sdk: 28,
    release: '9',
    model: 'Mi Note 3',
    smsHistory: { state: 'unsupported' },
    callLogHistory: { state: 'unsupported' },
    helper: { available: true, installed: false, providerOk: false, state: 'unsupported' },
  };
  return { ...base, ...patch } as NonNullable<HelperPromptInput['caps']>;
}

const inputOf = (caps: HelperPromptInput['caps'], deviceLabel = '小米 Note 3'): HelperPromptInput => ({
  deviceLabel,
  caps,
});

describe('helperPromptPlan · 触发门（无证据不弹）', () => {
  it('A9 + 双 unsupported + helper absent ⇒ install 计划', () => {
    const plan = helperPromptPlan(inputOf(capsOf()));
    expect(plan).not.toBeNull();
    expect(plan?.kind).toBe('install');
  });
  it('A9 + 双 unsupported + helper pending（装而未授权）⇒ pending 计划', () => {
    const plan = helperPromptPlan(
      inputOf(capsOf({ helper: { available: true, installed: true, providerOk: false, state: 'unknown' } })),
    );
    expect(plan).not.toBeNull();
    expect(plan?.kind).toBe('pending');
  });
  it('A10（sdk 29）+ 仅话单 unsupported + helper absent ⇒ install 计划（话单 A10 起 helper 可救）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          sdk: 29,
          release: '10',
          smsHistory: { state: 'supported' },
          callLogHistory: { state: 'unsupported' },
        }),
      ),
    );
    expect(plan).not.toBeNull();
    expect(plan?.kind).toBe('install');
  });
  it('A9 + 仅短信 unsupported（话单 supported）⇒ 仍出计划', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          smsHistory: { state: 'unsupported' },
          callLogHistory: { state: 'supported' },
        }),
      ),
    );
    expect(plan?.kind).toBe('install');
  });
  it('A13（sdk 33）系统通道全 supported，helper absent ⇒ null（现代机不弹）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          sdk: 33,
          release: '13',
          smsHistory: { state: 'supported' },
          callLogHistory: { state: 'supported' },
          helper: { available: true, installed: false, providerOk: false, state: 'unsupported' },
        }),
      ),
    );
    expect(plan).toBeNull();
  });
  it('sdk<31 但双历史项均 supported（helper 已 overlay 或本就可读）⇒ null（无 unsupported 不打扰）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          smsHistory: { state: 'supported' },
          callLogHistory: { state: 'supported' },
        }),
      ),
    );
    expect(plan).toBeNull();
  });
  it('helper ready（已授权）⇒ null（状态已解决，重复弹＝谎）', () => {
    const plan = helperPromptPlan(
      inputOf(capsOf({ helper: { available: true, installed: true, providerOk: true, state: 'supported' } })),
    );
    expect(plan).toBeNull();
  });
  it('helper unknown（够不着设备/本轮未探）⇒ null（无证据不伪造）', () => {
    const plan = helperPromptPlan(
      inputOf(capsOf({ helper: { available: false, installed: false, providerOk: false, state: 'unknown' } })),
    );
    expect(plan).toBeNull();
  });
  it('helper 键缺失（旧快照/B2 之前缓存）⇒ null', () => {
    const plan = helperPromptPlan(inputOf(capsOf({ helper: null })));
    expect(plan).toBeNull();
    const plan2 = helperPromptPlan(
      inputOf(
        (() => {
          const c = capsOf() as Record<string, unknown>;
          delete c.helper;
          return c as NonNullable<HelperPromptInput['caps']>;
        })(),
      ),
    );
    expect(plan2).toBeNull();
  });
  it('sdk null（读不到版本）⇒ null（不知是否低版本，不弹）', () => {
    const plan = helperPromptPlan(inputOf(capsOf({ sdk: null })));
    expect(plan).toBeNull();
  });
  it('sdk≥31 但历史项仍 unsupported（脏组合）⇒ null（helper 对现代机无增量价值）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          sdk: 32,
          smsHistory: { state: 'unsupported' },
          callLogHistory: { state: 'unsupported' },
        }),
      ),
    );
    expect(plan).toBeNull();
  });
  it('sdk 边界 30（Android 11）+ 话单 unsupported + absent ⇒ install（话单要 A12，helper 仍有价值）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          sdk: 30,
          smsHistory: { state: 'supported' },
          callLogHistory: { state: 'unsupported' },
        }),
      ),
    );
    expect(plan?.kind).toBe('install');
  });
  it('sdk=31 边界 ⇒ null（A12 起两通道均可读，helper 无增量）', () => {
    const plan = helperPromptPlan(
      inputOf(
        capsOf({
          sdk: 31,
          smsHistory: { state: 'unsupported' },
          callLogHistory: { state: 'unsupported' },
        }),
      ),
    );
    expect(plan).toBeNull();
  });
  it('caps 整个 null（未装载/未探测）⇒ null', () => {
    expect(helperPromptPlan(inputOf(null))).toBeNull();
    expect(helperPromptPlan({ deviceLabel: 'X', caps: undefined as unknown as null })).toBeNull();
  });
  it('sms/call 历史项缺键（形状残缺）⇒ null（不臆断 unsupported）', () => {
    const c = capsOf() as Record<string, unknown>;
    delete c.smsHistory;
    delete c.callLogHistory;
    expect(helperPromptPlan(inputOf(c as NonNullable<HelperPromptInput['caps']>))).toBeNull();
  });
});

describe('helperPromptPlan · 计划形状与文案单源', () => {
  it('install 计划：标题/正文/动作词结构 + 正文含四事实（复用 helperInstallConfirmMessage 同串）', () => {
    const plan = helperPromptPlan(inputOf(capsOf(), '小米 Note 3'));
    expect(plan).not.toBeNull();
    expect(plan?.kind).toBe('install');
    expect(plan?.title).toBe(HELPER_PROMPT_TITLE);
    expect(plan?.body).toContain('小米 Note 3'); // 设备名进正文
    expect(plan?.body).toContain('Android'); // Android 版本进正文
    expect(plan?.body).toContain('9');
    // 四事实句整段复用（同一出处不重写——改一处必红另一处）
    expect(plan?.body).toContain(helperInstallConfirmMessage());
    // 动作词固定
    expect(plan?.confirmText).toBe(HELPER_PROMPT_ACTION_INSTALL);
    expect(plan?.laterText).toBe(HELPER_PROMPT_ACTION_LATER);
  });
  it('pending 计划：正文含授权路径（helperGrantPath 同串）+ 待授权指引', () => {
    const plan = helperPromptPlan(
      inputOf(capsOf({ helper: { available: true, installed: true, providerOk: false, state: 'unknown' } })),
    );
    expect(plan?.kind).toBe('pending');
    expect(plan?.body).toContain(helperGrantPath());
    expect(plan?.body).toContain(helperPendingGrantNote());
    expect(plan?.confirmText).toBe(HELPER_PROMPT_ACTION_OPEN_SETTINGS);
    expect(plan?.laterText).toBe(HELPER_PROMPT_ACTION_LATER);
  });
  it('动作词常量字面量固定（任务书拍板词）', () => {
    expect(HELPER_PROMPT_ACTION_INSTALL).toBe('安装辅助 APK');
    expect(HELPER_PROMPT_ACTION_OPEN_SETTINGS).toBe('打开手机授权页面');
    expect(HELPER_PROMPT_ACTION_LATER).toBe('稍后');
  });
  it('正文禁词：不承诺「自动授权」「自动安装」「已授权」（工具侧无代授权通路）', () => {
    for (const plan of [
      helperPromptPlan(inputOf(capsOf())),
      helperPromptPlan(
        inputOf(capsOf({ helper: { available: true, installed: true, providerOk: false, state: 'unknown' } })),
      ),
    ]) {
      expect(plan).not.toBeNull();
      for (const s of ['自动授权', '自动安装', '一键授权', '已授权']) {
        expect(plan?.body).not.toContain(s);
        expect(plan?.title ?? '').not.toContain(s);
      }
    }
  });
  it('Android 版本缺失（release null）⇒ 正文仍成立（不拼出「Android null」）', () => {
    const plan = helperPromptPlan(inputOf(capsOf({ release: null })));
    expect(plan).not.toBeNull();
    expect(plan?.body).not.toContain('null');
    expect(plan?.body).not.toContain('undefined');
  });
});

/* ==================== H1 修复：nextHelperPromptSlot 抑制必须被 computed 感知 ====================
 * 回归钉（2026-11-19）：suppressed 用普通 Set 时 .add 不触发 Vue 响应式——「稍后」/关闭后
 * current 仍指向旧槽、弹窗不消失、多设备轮不到下一台。修复=纯函数抽 nextHelperPromptSlot +
 * 组件用 ref<Set>（替换引用）传入。本组在 node 环境跑（vue reactivity 无 DOM 依赖）。
 */
describe('nextHelperPromptSlot · 队列选择与抑制响应性（H1 修复）', () => {
  /** 在线低版本设备行：canonicalId='dev-<id>'，其余字段够用 */
  const devOf = (id: string, patch: Partial<HelperPromptDeviceLike> = {}): HelperPromptDeviceLike => ({
    online: true,
    canonicalId: `dev-${id}`,
    activeTransportSerial: null,
    displayName: `设备${id}`,
    ...patch,
  });

  /** A9 双 unsupported + helper absent 的能力快照（install 计划原料） */
  const capsInstall = (): HelperPromptCaps => ({
    sdk: 28,
    release: '9',
    model: 'Mi Note 3',
    smsHistory: { state: 'unsupported' },
    callLogHistory: { state: 'unsupported' },
    helper: { available: true, installed: false, providerOk: false, state: 'unsupported' },
  });
  /** helper 已装未授权（pending 计划原料） */
  const capsPending = (): HelperPromptCaps => ({
    ...capsInstall(),
    helper: { available: true, installed: true, providerOk: false, state: 'unknown' },
  });

  it('响应式 suppressed（ref<Set> 替换引用）：suppress 后 current 归 null', () => {
    const suppressed = ref<Set<string>>(new Set());
    const current = computed(() =>
      nextHelperPromptSlot([devOf('a')], () => capsInstall(), suppressed.value),
    );
    expect(current.value).not.toBeNull();
    expect(current.value?.target).toBe('dev-a');
    // 模拟 onLater：替换引用触发响应式（原地 .add 不通知依赖）
    suppressed.value = new Set([...suppressed.value, 'dev-a:install']);
    expect(current.value).toBeNull();
  });

  it('普通 Set 原地 .add ⇒ computed 不重算（钉死缺陷形态：修前 current 不消失）', () => {
    // 本例证明 bug 本质：plain Set 不是响应式依赖，.add 后 computed 缓存不失效。
    // 修复后的代码路径不走这种形态（组件用 ref<Set>），此钉防回退。
    const plain = new Set<string>();
    const current = computed(() =>
      nextHelperPromptSlot([devOf('a')], () => capsInstall(), plain),
    );
    expect(current.value).not.toBeNull();
    plain.add('dev-a:install'); // 原地变异：Vue 无感知
    expect(current.value).not.toBeNull(); // 缺陷形态钉：仍非空
  });

  it('多设备：抑制第一台后轮到第二台（先到先得单槽）', () => {
    const suppressed = ref<Set<string>>(new Set());
    const devices = [devOf('a'), devOf('b')];
    const current = computed(() =>
      nextHelperPromptSlot(devices, () => capsInstall(), suppressed.value),
    );
    expect(current.value?.target).toBe('dev-a');
    suppressed.value = new Set([...suppressed.value, 'dev-a:install']);
    expect(current.value?.target).toBe('dev-b'); // 轮到下一台
    suppressed.value = new Set([...suppressed.value, 'dev-b:install']);
    expect(current.value).toBeNull();
  });

  it('同 target 另一 kind 不被误抑制（dev-a:install 不挡 dev-a:pending）', () => {
    const suppressed = ref<Set<string>>(new Set(['dev-a:install']));
    // 设备装完 helper 转 pending：同 target、kind 变 ⇒ 仍应出授权提示
    const current = computed(() =>
      nextHelperPromptSlot([devOf('a')], () => capsPending(), suppressed.value),
    );
    expect(current.value).not.toBeNull();
    expect(current.value?.kind).toBe('pending');
    // 再按「稍后」才停
    suppressed.value = new Set([...suppressed.value, 'dev-a:pending']);
    expect(current.value).toBeNull();
  });

  it('离线设备/无 target/caps 未装载 ⇒ 跳过不弹（不伪造可达）', () => {
    const suppressed = ref<Set<string>>(new Set());
    const devices = [
      devOf('off', { online: false }),                    // 离线
      devOf('nokey', { canonicalId: null, activeTransportSerial: null }), // 无 target
      devOf('nocaps'),                                     // caps 未装载
    ];
    const capsOfFn = (t: string) => (t === 'dev-nocaps' ? null : capsInstall());
    const current = computed(() => nextHelperPromptSlot(devices, capsOfFn, suppressed.value));
    expect(current.value).toBeNull();
  });
});
