/**
 * EC20 每设备录音开关（2026-11-25）：设备管理/采集状态卡「录音」开关的 IPC 形状与
 * 脱敏目标解析编排。
 *
 * 语义（与连接开关独立）：
 *  - 只写 ec20_devices.record_enabled；不改 enabled；
 *  - 连接已停用（enabled=0）也能切换（服务可能为 null，仍可离线预置）；
 *  - 关闭后 EC20 通话/音频/短信照常，但不起 WAV、不建 call_recordings、不入 ASR；
 *  - 通话中切换只影响下一通（控制器在每通开始时读取一次）。
 *
 * 单一出处纪律：
 *  - 完整 IMEI/ICCID/IMSI 绝不跨 IPC：入参只允许 imeiMasked；
 *  - 掩码 → D1 设备行的解析复用 enableControl.resolveEc20EnableTarget（一处判定）；
 *  - 零 SQL：行读写经注入端口（生产 = store.ts 适配器）；零 IO、零第三方依赖。
 */
import { resolveEc20EnableTarget } from './enableControl';
import type { Ec20DeviceRow } from './store';

/* ============================== IPC 形状 ============================== */

/**
 * `ec20:setRecordingEnabled` 入参：`imeiMasked` 省略/空白 = 按当前活动设备或
 * 唯一已登记设备解析；多台且无法唯一确定时 fail loud。
 */
export interface Ec20SetRecordingEnabledInput {
  imeiMasked?: string | null;
  enabled: boolean;
}

/** `ec20:setRecordingEnabled` 信封：成功回显 enabled；失败带原因，永不 reject。 */
export type Ec20SetRecordingEnabledResult =
  | { ok: true; enabled: boolean }
  | { ok: false; error: string };

/* ============================== 编排 ============================== */

/** 行读写最小端口（生产 = createEc20StoreAdapter；测试 = 临时库适配器）。 */
export interface Ec20RecordingControlStore {
  list(): Ec20DeviceRow[];
  setRecordingEnabled(imei: string, enabled: boolean): Ec20DeviceRow;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 解析脱敏目标 → 持久化录音开关。
 *  - 入参非法 / 目标歧义 / 未知掩码 / store 读写失败全部收敛为 {ok:false,error}；
 *  - 不检查 enabled（连接开关）——录音开关允许在停用态预置。
 */
export function setEc20RecordingEnabledWithStore(
  input: unknown,
  store: Ec20RecordingControlStore,
  activeImeiMasked?: string | null,
): Ec20SetRecordingEnabledResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: '参数无效：需要 {imeiMasked?, enabled}' };
  }
  const enabled = (input as { enabled?: unknown }).enabled;
  if (typeof enabled !== 'boolean') {
    return { ok: false, error: '参数无效：enabled 必须是布尔值' };
  }
  try {
    const target = resolveEc20EnableTarget({
      rows: store.list(),
      imeiMasked: (input as { imeiMasked?: string | null }).imeiMasked,
      activeImeiMasked: activeImeiMasked ?? null,
    });
    if (!target.ok) return { ok: false, error: target.error };
    store.setRecordingEnabled(target.row.imei, enabled);
    return { ok: true, enabled };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}