/**
 * EC20 渲染层 store（P1-U1，2026-11-23；P1-S3b 2026-11-24 扩通话轮询/动作）。
 *
 * 纪律（CLAUDE.md §4）：
 *  - store 只转发 IPC 与持有状态/列表；文案/判定全在
 *    `rendererUtil/ec20Display.ts` / `rendererUtil/ec20CallDisplay.ts`（纯函数，唯一出处）；
 *  - 轮询模型：U1 无事件流，start() 首拉 status+list 并起 5s 状态轮询；
 *    S3b 加 `startCallPoll/stopCallPoll`——面板/横幅挂载期才跑 1s 通话态轮询
 *    （比状态轮询高频：来电→接听必须秒级响应）；stop() 清两路定时器；
 *  - 信封直用：ec20:status/list/reconnect/smsSend/callState/callDial/callAnswer/
 *    callReject/callHangup 全部 envelope.ok 判定，零字符串嗅探；
 *    rejection 归并 {ok:false,error} 不冒出；
 *  - 诚实口径：sendSms 原样转发结果——submitted 绝不在渲染层升格为 delivered；
 *    通话视图原样转发——audio/recording/lastError 绝不本地伪造；
 *  - 不自动接听：answer/reject 只是 IPC 意图转发，裁决在主进程控制器；
 *  - 标签：labelFor 只走本 store 的 ec20 标签表（`ec20:` 键命中；miss 按
 *    键尾 4 位回退「EC20 尾号<tail>」，完整 IMEI 绝不穿透）；ADB 键原样返回
 *    （行为零变化）。
 */

import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import {
  buildEc20LabelMap,
  ec20LabelForDeviceId,
  type Ec20DeviceView,
  type Ec20HostAudioDevice,
  type Ec20NotificationClickPayloadLike,
  type Ec20SmsArrivedPayloadLike,
  type Ec20Status,
  type Ec20SmsSendResult,
} from '../rendererUtil/ec20Display';
import type { Ec20CallStateViewLike } from '../rendererUtil/ec20CallDisplay';

/** 状态轮询间隔（ms）：U1 无事件流，5s 足够反映模块在线/注册态。 */
export const EC20_STATUS_POLL_MS = 5000;
/**
 * 通话态轮询间隔（ms）：S3b 面板/横幅期 1s——来电→接听必须秒级响应，
 * 又不过度 IPC（envelope 恒 <1KB）。
 */
export const EC20_CALL_POLL_MS = 1000;

type Ec20StatusEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20Status>>;
type Ec20DeviceListEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20List>>;
type Ec20ReconnectEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20Reconnect>>;
type Ec20CallStateEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20CallState>>;
type Ec20CallActionEnvelope = Awaited<ReturnType<typeof window.electronAPI.ec20CallDial>>;

function api(): typeof window.electronAPI | undefined {
  return typeof window !== 'undefined' ? window.electronAPI : undefined;
}

/* ==================== EC20-U2：宿主音频端点 + Windows 通知点击（Nick 卡 IPC 已落地） ====================
 * types.d.ts 已登记（2026-11-25 同卡）：
 *  - ec20AudioDevices(): Promise<Ec20AudioDevicesEnvelope> =
 *    {ok:true,inputs,outputs} | {ok:false,inputs:[],outputs:[],error}（永不 reject；
 *    端点形状 Ec20AudioDeviceView = {id,guid,name,isDefault,kind}——信封不带 isEc20
 *    标记，EC20 UAC 端点如实出现在候选中，选中后由主进程 resolveHostDevice 的
 *    host-mic-ec20/host-speaker-ec20 门禁兜底 fail-closed）；
 *  - onEc20NotificationClick(cb): 订阅 ec20:notification-click（载荷
 *    Ec20NotificationClickPayload {kind:'sms'|'call', number, displayName}），
 *    返回反订阅函数（T15a 同口径）。
 */

export const useEc20Store = defineStore('ec20', () => {
  /** 最近一次 ec20:status 快照（服务缺席也返回合法 status，无需判空兜底） */
  const status = ref<Ec20Status | null>(null);
  /** 全部已登记 EC20 设备（含缺席/离线；只带脱敏 IMEI） */
  const devices = ref<Ec20DeviceView[]>([]);
  /** 最近一次读/写错误（null=正常）；rejection 归并不冒出 */
  const lastError = ref<string | null>(null);
  /**
   * 设备列表通道错误（2026-11-25 评审修复）：ec20:list 的失败与状态/操作错误
   * 分离记账——status 成功不该把列表错误清掉、列表失败也不冒充状态错误。
   * 列表刷新失败时 devices 保 last-good，本字段单独承载错误信号。
   */
  const devicesError = ref<string | null>(null);
  /**
   * 最近一次 ec20:callState 快照（服务未启动/控制器缺席也返回合法 idle 快照）。
   * 只在面板/横幅挂载期轮询；未挂载时保持最后一次已知态。
   */
  const callState = ref<Ec20CallStateViewLike | null>(null);
  /**
   * 终态「本地关闭」标记（S3b）：用户点「知道了」后按 endMs 记下该条终态——
   * 后端终态跨 idle 保留（下通电话才清），轮询回来不能把已关闭的结果复活；
   * 新终态（endMs 变化）或后端清空（terminalStatus 为 null）时标记自动失效/复位。
   * 纯渲染层标记，不改后端状态（无 IPC/DB 变更）。
   */
  let dismissedTerminalEndMs: number | null = null;
  /** dismiss 前最后一次看到的 endMs——区分「无终态」与「终态刚被点掉」。 */
  let lastSeenTerminalEndMs: number | null = null;

  /**
   * 最近一条 EC20 新短信事件载荷（ec20:sms-arrived，P1-S2c）。
   * App 横幅消费；主进程已过滤历史补收（historical=true 不广播）。
   * null = 无新短信/已关闭。点击横幅消费后由 App 复位（原始值载荷，组件零归一）。
   */
  const smsArrived = ref<Ec20SmsArrivedPayloadLike | null>(null);

  /* ---- 全局新短信事件订阅（T15a：attach/detach 配对，组合根 App 挂载） ---- */
  const smsEventOffs: Array<() => void> = [];

  /**
   * 订阅 ec20:sms-arrived（应用存续期一次，App 挂载）。
   * 幂等：重复 attach 先 detach 再装；载荷原样落 smsArrived（不加工、不持久）。
   */
  function attachSmsArrived(): void {
    detachSmsArrived();
    const bridge = api();
    if (!bridge || typeof bridge.onEc20SmsArrived !== 'function') return;
    const off = bridge.onEc20SmsArrived((data) => {
      smsArrived.value = data;
    });
    if (typeof off === 'function') smsEventOffs.push(off);
  }

  /** 反订阅（幂等）。 */
  function detachSmsArrived(): void {
    for (const off of smsEventOffs.splice(0)) {
      try {
        off();
      } catch {
        /* 反订阅异常可忽略（与各 store detach 同口径） */
      }
    }
  }

  /** 横幅关闭/消费后复位（幂等）。 */
  function clearSmsArrived(): void {
    smsArrived.value = null;
  }

  /* ==================== EC20-U2：宿主音频端点 + 手动本机号码 + 通知点击 ==================== */

  /**
   * 宿主音频端点表（ec20:audioDevices，Nick 卡 IPC；本卡消费侧）。
   * 未加载/桥缺席 = 空数组——下拉如实「未选择/无可用端点」，绝不编造设备列表。
   */
  const audioInputs = ref<Ec20HostAudioDevice[]>([]);
  const audioOutputs = ref<Ec20HostAudioDevice[]>([]);
  /**
   * A2（2026-11-25）：后端自动推荐（与通话链 resolveEc20CallAudioPlan 同源）。
   * null = 无推荐（注册表不可用/无可用候选/枚举失败）——UI 必须如实警告，
   * 绝不本地另算一套「推荐」。
   */
  const audioRecommendedMic = ref<globalThis.Ec20AudioRecommendation | null>(null);
  const audioRecommendedSpeaker = ref<globalThis.Ec20AudioRecommendation | null>(null);
  /** 信封元数据：registryAvailable=false ⇒ 推荐停用（无法排除 EC20），UI 显警告。 */
  const audioMeta = ref<{
    registryAvailable: boolean;
    warnings: string[];
    /** 枚举本身失败（ok:false 的 error 原文或 rejection 消息；null=枚举成功） */
    enumerateError: string | null;
  }>({ registryAvailable: true, warnings: [], enumerateError: null });
  /** 最近一次试麦电平/结束事件（原样转发，零加工；null=无事件）。 */
  const audioTestLevel = ref<globalThis.Ec20AudioTestLevelEvent | null>(null);
  /** 当前测试会话 id（startMicTest 成功回填；done/stop/重开时复位——UI 据此过滤陈旧事件）。 */
  const audioTestTestId = ref<string | null>(null);
  /** 麦克风测试进行中（唯一真相源=start 信封 ok 与 done 事件；绝不假「测试中」）。 */
  const micTesting = ref(false);
  /** 最近一次测试失败原因（start 失败信封 / done 事件 code-error；成功 start 清空）。 */
  const audioTestError = ref<string | null>(null);
  /**
   * 已保存的宿主端点选择（settings 键 ec20_host_mic / ec20_host_speaker，原值=稳定 id
   * 或 {GUID}）。'' = 未选择（写 '' 持久化空态，同 notification_type C-2 先例）。
   */
  const hostMicId = ref('');
  const hostSpkId = ref('');
  /** 拉取宿主音频端点表（dock 诊断面板挂载/刷新时调用；桥缺席=静默空候选）。 */
  async function refreshAudioDevices(): Promise<void> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20AudioDevices !== 'function') {
      audioInputs.value = [];
      audioOutputs.value = [];
      audioRecommendedMic.value = null;
      audioRecommendedSpeaker.value = null;
      audioMeta.value = { registryAvailable: true, warnings: [], enumerateError: null };
      return;
    }
    try {
      const r = await bridge.ec20AudioDevices();
      audioInputs.value = Array.isArray(r?.inputs) ? r.inputs : [];
      audioOutputs.value = Array.isArray(r?.outputs) ? r.outputs : [];
      audioRecommendedMic.value = r?.recommendedMic ?? null;
      audioRecommendedSpeaker.value = r?.recommendedSpeaker ?? null;
      audioMeta.value = {
        registryAvailable: r?.registryAvailable !== false,
        warnings: Array.isArray(r?.warnings) ? r.warnings : [],
        enumerateError: r && r.ok === false ? r.error ?? '端点枚举失败' : null,
      };
      if (r && r.ok === false) lastError.value = r.error ?? lastError.value;
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      lastError.value = msg;
      audioMeta.value = { ...audioMeta.value, enumerateError: msg };
    }
  }

  /**
   * 读 EC20-U2 宿主端点两键（settings:get masked 快照——非敏感配置，
   * 已登记 SETTINGS_PLAIN_WHITELIST 原值透传）。缺失键 → ''（未设定/未填写）。
   * 本机号码不走 settings（已迁 SIM 档案；唯一有效源 = ec20:status.phone）。
   */
  async function loadEc20Prefs(): Promise<void> {
    const bridge = api();
    if (!bridge || typeof bridge.settingsGet !== 'function') return;
    try {
      const r = await bridge.settingsGet();
      const s = r && r.ok ? r.settings || {} : {};
      hostMicId.value = s.ec20_host_mic ?? '';
      hostSpkId.value = s.ec20_host_speaker ?? '';
      // 本机号码唯一有效源 = ec20:status.phone（后端 resolveEffectivePhone
      // 已合并 CNUM+SIM 手工档案），渲染层不持任何本地副本/草稿字段。
    } catch {
      /* 读失败保持当前值（表单语义同 settingsForms.init 空表兜底） */
    }
  }

  /**
   * A2（2026-11-25）：恢复自动——清两键并立即持久化（saveEc20Prefs 唯一出口，
   * 写 '' = 自动，后端 resolveEc20CallAudioPlan 空 selector 走同源推荐）。
   *
   * 持久化失败必须回滚本地 ref：若只清内存不写库，UI 会显示「自动」但通话链
   * resolveEc20CallAudioPlan 仍读到旧的手动 id——UI 与实际行为脱节。
   */
  async function resetHostAudioToAuto(): Promise<{ ok: boolean; error?: string }> {
    const prevMic = hostMicId.value;
    const prevSpk = hostSpkId.value;
    hostMicId.value = '';
    hostSpkId.value = '';
    const r = await saveEc20Prefs();
    if (!r.ok) {
      hostMicId.value = prevMic;
      hostSpkId.value = prevSpk;
    }
    return r;
  }

  /* ==================== A2：音频测试（试麦/试听，ec20:audioTest* 薄转发） ====================
   * 纪律：信封直用、零字符串嗅探；rejection 归并不冒出；micTesting 只在后端
   * 确认（start ok / done 事件）时翻转——绝不本地假「测试中」、绝不吃假电平。
   */

  const audioTestLevelOffs: Array<() => void> = [];

  /** 订阅试麦电平事件（attach/detach 配对，T15a 同口径；幂等）。 */
  function attachAudioTestLevel(): void {
    detachAudioTestLevel();
    const bridge = api();
    if (!bridge || typeof bridge.onEc20AudioTestLevel !== 'function') return;
    const off = bridge.onEc20AudioTestLevel((data) => {
      // 会话守卫：本窗口有进行中的测试时，只消费当前 testId 的事件
      // （陈旧测试尾巴不得翻 running/画电平）；无会话时事件原样落，
      // UI 面由 micTesting=false ⇒ ec20MicLevelView 出空视图兜底。
      if (audioTestTestId.value !== null && data?.testId !== audioTestTestId.value) return;
      audioTestLevel.value = data;
      if (data?.done === true) {
        micTesting.value = false;
        audioTestError.value = data.error ?? null;
        audioTestTestId.value = null;
      }
    });
    if (typeof off === 'function') audioTestLevelOffs.push(off);
  }

  /** 反订阅（幂等）。 */
  function detachAudioTestLevel(): void {
    for (const off of audioTestLevelOffs.splice(0)) {
      try {
        off();
      } catch {
        /* 反订阅异常可忽略 */
      }
    }
  }

  /** 试麦开始：deviceId=推荐 id（自动）或手动 id；成功清残影。信封永不 reject。 */
  async function startMicTest(
    deviceId: string,
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20AudioTestMicStart !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20AudioTestMicStart({ deviceId });
      if (r && r.ok === true) {
        micTesting.value = true;
        audioTestLevel.value = null;
        audioTestError.value = null;
        audioTestTestId.value = typeof r.testId === 'string' ? r.testId : null;
        return { ok: true };
      }
      micTesting.value = false;
      const failure = r && r.ok === false ? r : null;
      audioTestError.value = failure?.error ?? '试麦启动失败';
      return { ok: false, error: failure?.error ?? '试麦启动失败', code: failure?.code };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      micTesting.value = false;
      audioTestError.value = msg;
      return { ok: false, error: msg };
    }
  }

  /** 试麦停止（后端幂等）；done 事件兜底清 running。 */
  async function stopMicTest(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20AudioTestMicStop !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20AudioTestMicStop();
      if (r && r.ok === true) {
        micTesting.value = false;
        audioTestTestId.value = null;
        return { ok: true };
      }
      const msg = (r && r.ok === false ? r.error : null) ?? '停止失败';
      audioTestError.value = msg;
      return { ok: false, error: msg };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      audioTestError.value = msg;
      return { ok: false, error: msg };
    }
  }

  /** 试听测试音（低音量 ding/sine；通话中后端拒绝，原样回错）。 */
  async function playSpeakerTest(
    deviceId: string,
    tone?: 'ding' | 'sine',
  ): Promise<{ ok: boolean; error?: string; code?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20AudioTestSpeaker !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20AudioTestSpeaker({ deviceId, tone });
      if (r && r.ok === true) return { ok: true };
      const failure = r && r.ok === false ? r : null;
      return { ok: false, error: failure?.error ?? '播放测试音失败', code: failure?.code };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 整批保存宿主端点两键（settings:save 唯一出口；只提交本域字段，envelope 失败不抛）。
   * 空态显式写 ''——「未选择」可持久（C-2 先例，条件式残留旧值=腐蚀回路）。
   * 本机号码绝不写 settings:save（唯一出口 ec20:simPhoneSet → SIM 档案）。
   */
  async function saveEc20Prefs(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.settingsSave !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.settingsSave({
        kv: {
          ec20_host_mic: hostMicId.value,
          ec20_host_speaker: hostSpkId.value,
        },
      });
      return r && r.ok ? { ok: true } : { ok: false, error: (r && r.error) || '保存失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * SIM 手工本机号码写入（ec20:simPhoneSet）：绑定当前 SIM（ICCID 优先/IMSI 兜底）。
   * 成功信封带回新 status → 立即落到 status ref（phone/phoneSource/simIdentity
   * 即时反映，不等到下个 5s 轮询）。失败/ rejection 归并 {ok:false,error}。
   */
  async function setSimPhone(phone: string): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20SimPhoneSet !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20SimPhoneSet({ phone });
      if (r && r.ok === true && r.status) {
        status.value = r.status;
        lastError.value = null;
        return { ok: true };
      }
      return { ok: false, error: (r && r.ok === false ? r.error : null) || '保存失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * Windows 通知点击事件载荷（onEc20NotificationClick，Nick 卡 IPC；本卡消费侧）。
   * App watch 展开 dock；dock watch 预填短信/聚焦来电横幅。null = 无待消费点击。
   */
  const notificationClick = ref<Ec20NotificationClickPayloadLike | null>(null);
  const notificationClickOffs: Array<() => void> = [];

  /** 订阅 onEc20NotificationClick（幂等 attach/detach 配对，App 挂载）。 */
  function attachNotificationClick(): void {
    detachNotificationClick();
    const bridge = api();
    if (!bridge || typeof bridge.onEc20NotificationClick !== 'function') return;
    const off = bridge.onEc20NotificationClick((data) => {
      notificationClick.value = data;
    });
    if (typeof off === 'function') notificationClickOffs.push(off);
  }

  /** 反订阅（幂等）。 */
  function detachNotificationClick(): void {
    for (const off of notificationClickOffs.splice(0)) {
      try {
        off();
      } catch {
        /* 反订阅异常可忽略 */
      }
    }
  }

  /** 消费后复位（幂等）。 */
  function clearNotificationClick(): void {
    notificationClick.value = null;
  }

  /* ==================== 轮询生命周期 ==================== */

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let callPollTimer: ReturnType<typeof setInterval> | null = null;
  /** 引用计数：面板与全局横幅可同时订阅通话轮询，互不干扰。 */
  let callPollRefs = 0;

  /**
   * 首拉 status+list，并起轮询：每个 tick 同刷 status+list。
   * （2026-11-25 评审修复：原实现每轮只刷 status——首次插入/重连后 status 已
   * ready 但 devices 恒空，设备管理「连接开关」空挂数秒。列表信封恒 <1KB，
   * 5s 一刷代价可忽略；跨窗口停用同步也靠这一路。）
   * 幂等：重复 start 不叠定时器。
   */
  function start(): void {
    if (pollTimer !== null) return;
    void refreshStatus();
    void refreshDevices();
    pollTimer = setInterval(() => {
      void refreshStatus();
      void refreshDevices();
    }, EC20_STATUS_POLL_MS);
  }

  /** 停止全部轮询（幂等）；卸载后不再发任何 IPC。 */
  function stop(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    callPollRefs = 0;
    if (callPollTimer !== null) {
      clearInterval(callPollTimer);
      callPollTimer = null;
    }
  }

  /**
   * 通话态轮询（S3b）：首拉一次 callState 并起 1s 轮询。
   * 引用计数——面板与全局横幅可同时 startCallPoll；归零才停。
   * 幂等：同周期重复调用只加计数不叠定时器。
   */
  function startCallPoll(): void {
    callPollRefs += 1;
    void refreshCallState();
    if (callPollTimer !== null) return;
    callPollTimer = setInterval(() => {
      void refreshCallState();
    }, EC20_CALL_POLL_MS);
  }

  /** 通话态轮询退订（计数归零才真停）。 */
  function stopCallPoll(): void {
    callPollRefs = Math.max(0, callPollRefs - 1);
    if (callPollRefs === 0 && callPollTimer !== null) {
      clearInterval(callPollTimer);
      callPollTimer = null;
    }
  }

  /* ==================== IPC 转发（信封直用） ==================== */

  async function refreshStatus(): Promise<void> {
    const bridge = api();
    if (!bridge) {
      lastError.value = 'Electron 桥不可用';
      return;
    }
    try {
      const r: Ec20StatusEnvelope = await bridge.ec20Status();
      status.value = r.status;
      lastError.value = r.ok ? null : r.error;
    } catch (err) {
      lastError.value = String((err as Error)?.message ?? err);
    }
  }

  /**
   * EC20-U2/A3：设备改名。成功立即落 status 并刷新 list（标签表/选择器/横幅
   * 下一次渲染即用新名）；失败原样回错，不本地改状态（不伪造改名成功）。
   */
  async function renameDevice(displayName: string): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20Rename !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20Rename(displayName);
      if (!r || r.ok !== true) {
        return { ok: false, error: (r && r.error) || '改名失败' };
      }
      status.value = r.status;
      lastError.value = null;
      await refreshDevices();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 设备列表刷新（2026-11-25 评审修复：last-good 保活）。
   * 信封失败（ok:false）或载荷畸形时**不得**把 devices 覆成 []——热插拔/启用
   * 判定都依赖这张表，清空会让图标/连接开关假丢设备。失败只记 devicesError，
   * 与 lastError（状态/操作通道）分离。
   */
  async function refreshDevices(): Promise<void> {
    const bridge = api();
    if (!bridge) {
      devicesError.value = 'Electron 桥不可用';
      return;
    }
    try {
      const r: Ec20DeviceListEnvelope = await bridge.ec20List();
      if (r && r.ok === true && Array.isArray(r.devices)) {
        devices.value = r.devices;
        devicesError.value = null;
      } else {
        // 信封失败：保 last-good，错误单独记账（不污染 status 通道 lastError）
        devicesError.value = (r && r.ok === false ? r.error : null) ?? '设备列表响应畸形';
      }
    } catch (err) {
      devicesError.value = String((err as Error)?.message ?? err);
    }
  }

  /* ==================== 浮层化改版（2026-11-25）：独立窗口 + 连接开关 ==================== */

  /**
   * 打开独立 EC20 窗口（ec20:openWindow）：单例——已开则 restore/show/focus。
   * 信封永不 reject；rejection 归并 {ok:false,error}。
   */
  async function openWindow(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20OpenWindow !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20OpenWindow();
      return r && r.ok === true ? { ok: true } : { ok: false, error: (r && r.error) || '打开窗口失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 关闭独立 EC20 窗口（ec20:closeWindow；幂等）。信封永不 reject。
   */
  async function closeWindow(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20CloseWindow !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20CloseWindow();
      return r && r.ok === true ? { ok: true } : { ok: false, error: (r && r.error) || '关闭窗口失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 设备管理「连接开关」（ec20:setEnabled）：入参 {imeiMasked?, enabled}——
   * 只传脱敏 IMEI（status/list 的 imeiMasked），完整 IMEI 绝不跨 IPC。
   * 成功后立即刷新 devices+status（图标/卡片回显真实态，不等到下轮 5s）。
   * 失败（含通话中拒绝停用）原样回错，不伪造关态。
   */
  async function setEnabled(input: { imeiMasked?: string | null; enabled: boolean }): Promise<{ ok: boolean; enabled?: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20SetEnabled !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20SetEnabled(input);
      if (r && r.ok === true) {
        await refreshDevices();
        await refreshStatus();
        return { ok: true, enabled: r.enabled };
      }
      return { ok: false, error: (r && r.error) || '操作失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 采集状态卡「录音」开关（ec20:setRecordingEnabled，2026-11-25 后端已落地）：
   * 入参 {imeiMasked?, enabled}——只传脱敏 IMEI，完整 IMEI 绝不跨 IPC。
   * 与连接开关独立：设备停用也可预置；通话中切换只影响下一通。
   * 成功后立即刷新 devices+status（行回显真实态）；失败原样回错不伪造关态。
   */
  async function setRecordingEnabled(input: { imeiMasked?: string | null; enabled: boolean }): Promise<{ ok: boolean; enabled?: boolean; error?: string }> {
    const bridge = api();
    if (!bridge || typeof bridge.ec20SetRecordingEnabled !== 'function') {
      return { ok: false, error: 'Electron 桥不可用' };
    }
    try {
      const r = await bridge.ec20SetRecordingEnabled(input);
      if (r && r.ok === true) {
        await refreshDevices();
        await refreshStatus();
        return { ok: true, enabled: r.enabled };
      }
      return { ok: false, error: (r && r.error) || '操作失败' };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message ?? err) };
    }
  }

  /**
   * 手动重连：{ok,status,error} 直用；成功/失败都回落当前快照到 status。
   * 返回 {ok,error} 供组件弹提示（文案走 display 层）。
   */
  async function reconnect(): Promise<{ ok: boolean; error?: string }> {
    const bridge = api();
    if (!bridge) return { ok: false, error: 'Electron 桥不可用' };
    try {
      const r: Ec20ReconnectEnvelope = await bridge.ec20Reconnect();
      status.value = r.status;
      if (r.ok) {
        lastError.value = null;
        return { ok: true };
      }
      lastError.value = r.error;
      return { ok: false, error: r.error ?? '重连失败' };
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      lastError.value = msg;
      return { ok: false, error: msg };
    }
  }

  /**
   * 终态快照入库前的统一过滤：应用「本地关闭」标记。
   * 命中已关闭的同一条终态（同 endMs）→ 返回剥掉终态字段的新对象（不变异入参）；
   * 新终态/无终态 → 原样返回并维护标记生命周期（无终态时若已记过 dismissed 则复位，
   * 只复位一次：用 lastSeenTerminalEndMs 区分「从未有终态」与「终态刚消失」）。
   */
  function applyTerminalDismiss(state: Ec20CallStateViewLike): Ec20CallStateViewLike {
    const status = state.terminalStatus ?? null;
    const endMs = typeof state.endMs === 'number' ? state.endMs : null;

    if (status === null) {
      // 后端无终态：若此前记过 dismissed（说明那条终态已消失），复位标记。
      if (dismissedTerminalEndMs !== null && lastSeenTerminalEndMs !== null) {
        dismissedTerminalEndMs = null;
      }
      lastSeenTerminalEndMs = null;
      return state;
    }

    lastSeenTerminalEndMs = endMs;
    if (endMs !== null && endMs === dismissedTerminalEndMs) {
      // 同一条已关闭终态被轮询带回 → 剥掉（不复活）；不变异入参。
      return { ...state, terminalStatus: null, terminalReason: null, endMs: null };
    }
    // 不同的终态到达：旧标记对这条新终态无意义，随手复位防串扰。
    if (dismissedTerminalEndMs !== null) dismissedTerminalEndMs = null;
    return state;
  }

  /**
   * 本地关闭当前终态结果条（S3b）：不发 IPC、不写库——后端终态投影照旧
   * （下通电话才真正清），这里只让渲染层不再展示这一条。幂等：
   * 无终态时调用是 no-op；重复关闭同一条无副作用。
   */
  function dismissCallTerminal(): void {
    const endMs = callState.value?.endMs ?? null;
    if (callState.value?.terminalStatus == null) return; // 无终态：no-op
    dismissedTerminalEndMs = endMs;
    if (callState.value) {
      callState.value = {
        ...callState.value,
        terminalStatus: null,
        terminalReason: null,
        endMs: null,
      };
    }
  }

  async function refreshCallState(): Promise<void> {
    const bridge = api();
    if (!bridge) {
      callState.value = null;
      return;
    }
    try {
      const r: Ec20CallStateEnvelope = await bridge.ec20CallState();
      callState.value = r.state ? applyTerminalDismiss(r.state) : r.state;
    } catch {
      callState.value = null;
    }
  }

  /**
   * 发送短信（ec20:smsSend）：信封永不 reject；渲染层原样转发，
   * **不伪造 delivered**——submitted 即 submitted，组件文案走
   * ec20SmsSendResultText（唯一出处）。
   */
  async function sendSms(input: globalThis.Ec20SmsSendInput): Promise<Ec20SmsSendResult> {
    const bridge = api();
    if (!bridge) {
      return { ok: false, outboxId: '', status: 'failed', error: 'Electron 桥不可用' };
    }
    try {
      return await bridge.ec20SmsSend(input);
    } catch (err) {
      return {
        ok: false,
        outboxId: typeof input.outboxId === 'string' ? input.outboxId : '',
        status: 'failed',
        error: String((err as Error)?.message ?? err),
      };
    }
  }

  /* ==================== 通话动作（P1-S3b） ==================== */

  const IDLE_CALL_STATE: Ec20CallStateViewLike = {
    phase: 'idle',
    callId: null,
    callStatus: null,
    direction: null,
    number: null,
    startedAtMs: null,
    audio: 'off',
    recording: false,
    lastError: null,
  };

  /**
   * 通话动作统一转发：信封永不 reject——IPC rejection 归并
   * {ok:false,state,error}（state 回落当前快照，无快照给 idle，不冒 null）。
   * 成功后立刻把信封里的最新 state 落到 callState（不等到下个轮询周期——
   * 按钮反馈秒级）。不自动接听：answer/reject 只是 IPC 意图转发。
   */
  async function callAction(
    fn: (bridge: NonNullable<ReturnType<typeof api>>) => Promise<Ec20CallActionEnvelope>,
    unavailableError: string,
  ): Promise<Ec20CallActionEnvelope> {
    const bridge = api();
    const fallbackState = callState.value ?? IDLE_CALL_STATE;
    if (!bridge) {
      return { ok: false, state: fallbackState, error: 'Electron 桥不可用' };
    }
    try {
      const r = await fn(bridge);
      // 动作信封的 state 同样过 dismissed 过滤（与轮询同口径，
      // 但动作本身会清后端终态——dial/answer 后 terminalStatus 应为 null）。
      callState.value = r.state ? applyTerminalDismiss(r.state) : r.state;
      return r;
    } catch (err) {
      return {
        ok: false,
        state: fallbackState,
        error: String((err as Error)?.message ?? unavailableError),
      };
    }
  }

  /** 拨号（ec20:callDial）：号码校验在主进程，本层只转发原串。 */
  function dial(input: globalThis.Ec20CallDialInput): Promise<Ec20CallActionEnvelope> {
    return callAction((b) => b.ec20CallDial(input), '拨号未执行');
  }
  /** 接听（ec20:callAnswer）：用户显式意图，主进程裁决；不自动接听。 */
  function answer(): Promise<Ec20CallActionEnvelope> {
    return callAction((b) => b.ec20CallAnswer(), '接听未执行');
  }
  /** 拒接（ec20:callReject）。 */
  function reject(): Promise<Ec20CallActionEnvelope> {
    return callAction((b) => b.ec20CallReject(), '拒接未执行');
  }
  /** 挂断（ec20:callHangup）。 */
  function hangup(): Promise<Ec20CallActionEnvelope> {
    return callAction((b) => b.ec20CallHangup(), '挂断未执行');
  }

  /* ==================== 标签 ==================== */

  /** ec20:list 派生的 `ec20:` 标签表（唯一出处 buildEc20LabelMap） */
  const ec20LabelMap = computed(() => buildEc20LabelMap(devices.value));

  /**
   * device_id/键 → 展示名。`ec20:` 键命中 ec20 标签表；
   * miss 按键尾 4 位再查/回退「EC20 尾号<tail>」（P0：绝不穿透完整 IMEI）；
   * 非 ec20 键原样返回（ADB serial/canonical 行为零变化）。
   * 调用方合并 ADB 标签的职责在 devices store labelFor（本函数只管 ec20 域）。
   */
  function labelFor(deviceId: string): string {
    return ec20LabelForDeviceId(ec20LabelMap.value, deviceId);
  }

  return {
    status,
    devices,
    lastError,
    devicesError,
    callState,
    smsArrived,
    attachSmsArrived,
    detachSmsArrived,
    clearSmsArrived,
    start,
    stop,
    startCallPoll,
    stopCallPoll,
    refreshStatus,
    refreshDevices,
    openWindow,
    closeWindow,
    setEnabled,
    setRecordingEnabled,
    renameDevice,
    refreshCallState,
    reconnect,
    sendSms,
    dial,
    answer,
    reject,
    hangup,
    dismissCallTerminal,
    ec20LabelMap,
    labelFor,
    // EC20-U2：宿主音频端点选择 / SIM 手工本机号码 / Windows 通知点击
    audioInputs,
    audioOutputs,
    hostMicId,
    hostSpkId,
    refreshAudioDevices,
    loadEc20Prefs,
    saveEc20Prefs,
    setSimPhone,
    // EC20-A2（2026-11-25）：自动推荐 + 恢复自动 + 音频测试
    audioRecommendedMic,
    audioRecommendedSpeaker,
    audioMeta,
    audioTestLevel,
    micTesting,
    audioTestError,
    audioTestTestId,
    resetHostAudioToAuto,
    startMicTest,
    stopMicTest,
    playSpeakerTest,
    attachAudioTestLevel,
    detachAudioTestLevel,
    notificationClick,
    attachNotificationClick,
    detachNotificationClick,
    clearNotificationClick,
  };
});
