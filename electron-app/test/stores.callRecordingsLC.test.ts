/**
 * L-C：stores/callRecordings.ts —— 'unsupported' 事件台账 + MIUI 导入三面（状态回显/手动扫描/开关）。
 * 钉死：
 *  ① unsupported 事件：后端 reason 原文入库（前端零改写＝判定零双出处）、notice
 *     `${serial}：${reason}`、同 serial 覆盖；台账常驻不随 notice 消散；
 *  ② loadMiuiImportState：成功=state+enabled 回显；读回失败/信封缺 enabled ⇒ 按后端
 *     默认「开启」显示 + miuiEnabledDefaultNote() 提示（不静默停掉开着的能力、不谎称已验证）；
 *  ③ scanMiuiNow：在途守卫；ok:false 也照带回显 summary（信封口径）；扫后回读持久状态
 *     并 refresh 列表；失败落 warn notice 原文；
 *  ④ setMiuiImportEnabled：生效值以写后**回显**为准；失败保持原值（UI 自动回弹）+ saving 复位；
 *  ⑤ M2（2026-11-13）翻案：ASR 列对导入件**不再按来源出特例标签**（skipped 只剩门禁/
 *     无语音两类通用口径，其余一律真实状态）；批量转写**不再滤掉** MIUI 导入件
 *     （后端 MP3 帧切片照常转写，过滤反而悄悄藏掉可转的行）；notice 前缀用
 *     devices store labelFor 的设备展示名（未知 serial 原样返回，不编名）。
 * mock window.electronAPI（environment=node），零真实 IPC。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { useCallRecordingsStore } from '../src/stores/callRecordings';
import { useDevicesStore } from '../src/stores/devices';
import { miuiEnabledDefaultNote } from '../src/rendererUtil/deviceCompatDisplay';

let prevWindow: unknown;

function mockElectronAPI(handlers: Record<string, unknown>) {
  (globalThis as Record<string, unknown>).window = { electronAPI: handlers };
}

/** attach/refresh 的最小安静底座（列表/运行态/统计三路默认成功空载） */
function quietBase(extra: Record<string, unknown> = {}) {
  return {
    callAudioGetState: async () => ({ ok: true }),
    callAudioList: async () => ({ ok: true, rows: [] }),
    callAudioStats: async () => ({ ok: true }),
    onCallRecordingEvent: (_cb: unknown) => () => {},
    ...extra,
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const SUMMARY = { scanned: 6, imported: 2, skipped: 4, errors: [], errorCount: 0 };
const STATE = { lastScanAt: 1731400000000, importedCount: 2, lastError: null };

describe('callRecordings store · L-C unsupported 台账', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it("'unsupported' 事件：reason 原文入台账（常驻）+ warn notice；同 serial 覆盖不重复堆行", () => {
    let emit!: (ev: unknown) => void;
    mockElectronAPI(
      quietBase({
        onCallRecordingEvent: (cb: (ev: unknown) => void) => {
          emit = cb;
          return () => {};
        },
      }),
    );
    const store = useCallRecordingsStore();
    store.attach();
    const reason = 'SDK 28 < 31，scrcpy 通话音频直采不可用（Android 11 起才支持）；已切换 MIUI 系统录音导入';
    emit({ type: 'unsupported', serial: 'S9', reason });
    expect(store.unsupportedSerials.get('S9')).toBe(reason); // 逐字原文，零改写
    expect(store.notice?.level).toBe('warn');
    expect(store.notice?.text).toBe(`S9：${reason}`);
    emit({ type: 'unsupported', serial: 'S9', reason: '更新后的原因' });
    expect(store.unsupportedSerials.get('S9')).toBe('更新后的原因');
    expect(store.unsupportedSerials.size).toBe(1);
  });
});

describe('callRecordings store · L-C MIUI 导入面', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('loadMiuiImportState 成功：state/enabled 回显、错误清除、loaded 置位', async () => {
    mockElectronAPI(
      quietBase({
        callAudioMiuiImportState: async () => ({ ok: true, enabled: true, state: STATE }),
      }),
    );
    const store = useCallRecordingsStore();
    await store.loadMiuiImportState('S9');
    const e = store.miuiImportBySerial.get('S9')!;
    expect(e.state).toEqual(STATE);
    expect(e.loaded).toBe(true);
    expect(e.loading).toBe(false);
    expect(e.error).toBeNull();
    expect(store.miuiImportEnabled).toBe(true);
    expect(store.miuiEnabledHint).toBeNull();
  });

  it("读回失败：entry.error 落信封原文；开关按后端默认「开启」显示 + 提示句（fail-open 不谎称已验证）", async () => {
    mockElectronAPI(
      quietBase({
        callAudioMiuiImportState: async () => ({ ok: false, error: '设备不可达' }),
      }),
    );
    const store = useCallRecordingsStore();
    await store.loadMiuiImportState('S9');
    expect(store.miuiImportBySerial.get('S9')!.error).toBe('设备不可达');
    expect(store.miuiImportEnabled).toBe(true);
    expect(store.miuiEnabledHint).toBe(miuiEnabledDefaultNote());
  });

  it('信封 ok:true 但缺 enabled 键 ⇒ 同默认开策略；之后真值回读成功 ⇒ 生效值与提示都被纠正', async () => {
    let mode = 'missing';
    mockElectronAPI(
      quietBase({
        callAudioMiuiImportState: async () =>
          mode === 'missing'
            ? { ok: true, state: STATE }
            : { ok: true, enabled: false, state: STATE },
      }),
    );
    const store = useCallRecordingsStore();
    await store.loadMiuiImportState('S9');
    expect(store.miuiImportEnabled).toBe(true);
    expect(store.miuiEnabledHint).toBe(miuiEnabledDefaultNote());
    mode = 'real';
    await store.loadMiuiImportState('S9');
    expect(store.miuiImportEnabled).toBe(false);
    expect(store.miuiEnabledHint).toBeNull();
  });

  it('scanMiuiNow 成功：summary 回显 + 错误清空 + 扫后自动回读持久状态并 refresh 列表', async () => {
    let listCalls = 0;
    let stateCalls = 0;
    mockElectronAPI(
      quietBase({
        callAudioList: async () => {
          listCalls += 1;
          return { ok: true, rows: [] };
        },
        callAudioMiuiScanNow: async () => ({ ok: true, summary: SUMMARY }),
        callAudioMiuiImportState: async () => {
          stateCalls += 1;
          return { ok: true, enabled: true, state: { ...STATE, lastScanAt: 111 } };
        },
      }),
    );
    const store = useCallRecordingsStore();
    const r = await store.scanMiuiNow('S9');
    expect(r).toEqual({ ok: true });
    const e = store.miuiImportBySerial.get('S9')!;
    expect(e.lastSummary).toEqual(SUMMARY);
    expect(e.scanError).toBeNull();
    expect(e.scanning).toBe(false);
    expect(stateCalls).toBe(1); // 扫后回读「上次扫描时间/累计导入数」
    // refresh() 的 load() 是并行的 fire-and-forget（不等列表），排一次宏任务再断言
    await flush();
    expect(listCalls).toBeGreaterThanOrEqual(1);
  });

  it('scanMiuiNow 失败（开关关/不可达等后端已归并文案）：ok:false 也带 summary 照回显；notice 原文', async () => {
    const disabledSummary = { ...SUMMARY, scanned: 0, imported: 0, skipped: 0, disabled: true };
    mockElectronAPI(
      quietBase({
        callAudioMiuiScanNow: async () => ({ ok: false, summary: disabledSummary, error: '导入开关未开启' }),
        callAudioMiuiImportState: async () => ({ ok: true, enabled: false, state: STATE }),
      }),
    );
    const store = useCallRecordingsStore();
    const r = await store.scanMiuiNow('S9');
    expect(r.ok).toBe(false);
    expect(r.error).toBe('导入开关未开启');
    const e = store.miuiImportBySerial.get('S9')!;
    expect(e.lastSummary).toEqual(disabledSummary); // 信封口径：disabled 零触设备仍回结构，照带回显
    expect(e.scanError).toBe('导入开关未开启');
    expect(store.notice).toEqual({ level: 'warn', text: 'S9：导入开关未开启' });
    expect(store.miuiImportEnabled).toBe(false);
  });

  it('scanMiuiNow 在途守卫：第二路不发第二支扫描 IPC', async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    let scanCalls = 0;
    mockElectronAPI(
      quietBase({
        callAudioMiuiScanNow: async () => {
          scanCalls += 1;
          await gate;
          return { ok: true, summary: SUMMARY };
        },
        callAudioMiuiImportState: async () => ({ ok: true, enabled: true, state: STATE }),
      }),
    );
    const store = useCallRecordingsStore();
    const p1 = store.scanMiuiNow('S9');
    const p2 = await store.scanMiuiNow('S9');
    expect(p2).toEqual({ ok: false, error: '该设备已有扫描在途' });
    expect(scanCalls).toBe(1);
    release();
    await p1;
  });

  it('setMiuiImportEnabled：生效值以写后回显为准（echo 与入参不一致时信 echo）；失败保持原值', async () => {
    let mode = 'echo';
    mockElectronAPI(
      quietBase({
        callAudioMiuiSetEnabled: async () =>
          mode === 'echo' ? { ok: true, enabled: false } : { ok: false, error: '写库失败' },
      }),
    );
    const store = useCallRecordingsStore();
    store.miuiImportEnabled = true;
    const r = await store.setMiuiImportEnabled(true);
    expect(r).toEqual({ ok: true });
    expect(store.miuiImportEnabled).toBe(false); // 后端回显赢：写面真相以读面为准
    expect(store.miuiEnabledHint).toBeNull();
    mode = 'fail';
    const r2 = await store.setMiuiImportEnabled(true);
    expect(r2).toEqual({ ok: false, error: '写库失败' });
    expect(store.miuiImportEnabled).toBe(false); // 失败不臆改，UI 依值自动回弹
    expect(store.miuiEnabledSaving).toBe(false);
  });
});

/* ==================== M2 翻案：导入件转写口径与 notice 设备名 ==================== */

describe('callRecordings store · M2 导入件转写口径（原 L-C 评审 P2-7 特例退役）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
    setActivePinia(createPinia());
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('ASR 列按真实状态呈现导入件（M2：来源特例「不支持」退役；skipped 只剩两类通用口径）', () => {
    mockElectronAPI(quietBase());
    const store = useCallRecordingsStore();
    // 生命周期各态与直采件同表（导入件走 MP3 帧切片照常成败）
    expect(store.asrStateText({ asr_status: 'none', audio_source: 'miui-builtin' } as never)).toBe('未转写');
    expect(store.asrStateText({ asr_status: 'queued', audio_source: 'miui-builtin' } as never)).toBe('排队中');
    expect(store.asrStateText({ asr_status: 'running', audio_source: 'miui-builtin' } as never)).toBe('转写中');
    expect(store.asrStateText({ asr_status: 'done', audio_source: 'miui-builtin' } as never)).toBe('已完成');
    expect(store.asrStateText({ asr_status: 'failed', audio_source: 'miui-builtin', asr_error: '音频不可解析或长度为 0' } as never)).toBe('失败');
    // skipped：不再按 audio_source 分叉；两类成因口径对任何来源一致
    expect(store.asrStateText({ asr_status: 'skipped', audio_source: 'miui-builtin', asr_error: '门禁未通过：未配置 API Key' } as never)).toBe('未开启');
    expect(store.asrStateText({ asr_status: 'skipped', audio_source: 'miui-builtin', asr_error: '有效语音不足' } as never)).toBe('无语音（未送转写）');
    expect(store.asrStateText({ asr_status: 'skipped', audio_source: 'scrcpy', asr_error: '有效语音不足' } as never)).toBe('无语音（未送转写）');
    expect(store.asrStateText({ asr_status: 'skipped', audio_source: 'scrcpy', asr_error: '' } as never)).toBe('未开启');
  });

  it('批量转写混选：导入件照送（M2 翻案：真实转写，不再发出前滤除）；列表查不到的 id 保守放行', async () => {
    const sent: number[] = [];
    const SEED_ROWS = [
      { id: 1, audio_source: 'miui-builtin', asr_status: 'none' },
      { id: 2, audio_source: 'scrcpy', asr_status: 'none' },
    ];
    mockElectronAPI(
      quietBase({
        // runBatch 末尾 refresh 会重载列表：让列表源保持种子，两个入口共用同一发出集
        callAudioList: async () => ({ ok: true, rows: SEED_ROWS }),
        callAudioTranscribe: async (id: number) => {
          sent.push(id);
          return { ok: true };
        },
      }),
    );
    const store = useCallRecordingsStore();
    store.rows = SEED_ROWS as unknown as typeof store.rows;
    store.selectedIds = [1, 2, 99];
    const r = await store.batchTranscribe();
    expect(sent).toEqual([1, 2, 99]); // 全部发出；99 列表查无=保守放行交后端裁决
    expect(r).toEqual({ done: 3, failed: [] });
    sent.length = 0;
    const r2 = await store.batchTranscribe([1]); // 显式 ids 走同一发出集（两个入口零双口径）
    expect(sent).toEqual([1]);
    expect(r2).toEqual({ done: 1, failed: [] });
  });

  it('notice 前缀=设备展示名（devices store labelFor 单源）；未登记 serial 原样返回不编名', async () => {
    mockElectronAPI(
      quietBase({
        callAudioMiuiScanNow: async () => ({ ok: false, summary: SUMMARY, error: '设备不可达' }),
        callAudioMiuiImportState: async () => ({ ok: true, enabled: true, state: STATE }),
      }),
    );
    const devices = useDevicesStore();
    devices.devices = [
      {
        canonicalId: 'android:CID9',
        displayName: '办公手机',
        activeTransportSerial: 'S9',
        online: true,
        transports: [{ serial: 'S9', aliases: [] }],
      },
    ] as unknown as typeof devices.devices;
    const store = useCallRecordingsStore();
    await store.scanMiuiNow('S9');
    expect(store.notice?.text).toBe('办公手机：设备不可达');
    await store.scanMiuiNow('Z9'); // 未登记设备：labelFor 原样返回裸 serial（不静默吞、不编名）
    expect(store.notice?.text).toBe('Z9：设备不可达');
  });
});
