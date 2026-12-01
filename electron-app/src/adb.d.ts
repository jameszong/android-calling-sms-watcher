/**
 * src/adb.js 已核对的导出子集类型声明（T3a；T3b 评审 P2 修订）。
 *
 * adb.js 是历史 .js 模块（不在 tsconfig.include 内，不被 tsc 直接检查）。
 * 本文件声明以下**已核对存在的导出**形状（见 adb.js 模块导出对象）：
 *  - runAdbCommand：deviceIdentity/adbDiscovery.ts 复用（spawn + 超时 kill，
 *    adb 可执行文件路径由 src/adbPath.ts 唯一解析——系统优先、随包
 *    resources/platform-tools 兜底；禁止再硬编码 'adb' 字面量/新写裸 spawn）；
 *  - runAdbExecOut：deviceMonitor.js / syncManager.js 两个历史 .js 调用方
 *    仍在使用（返回 Buffer 的 exec 通道）。TS 侧当前无调用方，但声明保留，
 *    避免收编这两个 .js 模块时再回头补形状。
 *
 * adb.js 其余导出维持无类型的 JS 使用面；等该模块整体收编为 TS 时删除本文件。
 */

export interface RunAdbCommandOptions {
  /** adb -s 目标 transport serial（USB / ip:port / mDNS 名均可） */
  serial?: string;
  /** 超时，**秒**（runAdbCommand 内部 ×1000 后 setTimeout） */
  timeout?: number;
  /** 写入子进程 stdin 的内容 */
  input?: string;
}

export interface RunAdbCommandResult {
  /** 退出码 0 为 true；超时/非零退出/进程 error 一律 false（绝不 reject） */
  success: boolean;
  /** 成功时为 stdout（无 stdout 时退回 stderr）；失败时为 stderr 或错误消息 */
  output: string;
}

/**
 * 以 spawn(adbPath.getAdbPathSync(), ...) 执行 adb 子命令（windowsHide，超时 kill，
 * 进程不存在/失败均 resolve 而非 throw）。cmdArgs 不含 `adb` 前缀与 -s。
 */
export function runAdbCommand(
  cmdArgs: string[],
  options?: RunAdbCommandOptions,
): Promise<RunAdbCommandResult>;

export function runAdbExecOut(
  serial: string | undefined,
  cmdArgs: string[],
  options?: { timeout?: number },
): Promise<{ success: boolean; data: Buffer | null }>;

/**
 * serial 是否无线 transport 形态（纯函数零 IO）。方案 A（探活超时预算）与方案 D
 * （deviceMonitor 连续失败判死阈值，2026-10-19 无线稳定性评审）共用的形态判定
 * 单一出处：mDNS（含 `._adb-tls-connect._tcp`，兼容 DNS 根点 FQDN 形态）或严格
 * IP:port（`^\d+\.\d+\.\d+\.\d+:\d+$`）⇒ true；其余（USB 形态/空/非字符串）⇒ false。
 * 与 `scrcpyRunner.isWirelessSerial`（方案 C）同规则，跨 JS/TS 语言层不互相 import，
 * 一致性由测试对齐表钉住（test/callAudioStopWindow.test.ts），改一处必同步另一处。
 */
export function isWirelessSerial(serial: string | null | undefined): boolean;

/**
 * 方案 A（2026-10-19 无线稳定性评审）：探活超时预算的单一出处，按 serial 形态
 * 差异化（**毫秒**；runAdbCommand 的 timeout 单位是秒，调用方换算）——
 * 无线形态 → 3000；其余（USB 形态/空/非字符串）→ 1000（旧固定预算逐字保留，
 * 向后兼容）。形态判定消费 `isWirelessSerial` 谓词（方案 D 的 maxFailures 走
 * 同一谓词，预算档与阈值档必然同源）。
 */
export function getHealthCheckTimeoutMs(serial: string | null | undefined): number;

/**
 * T6：transport 探活唯一口径（`shell echo ping`，超时预算差异化——方案 A：
 * 无线 IP:port/mDNS 3s，USB 1s，见 getHealthCheckTimeoutMs）。
 * deviceMonitor.healthCheck 与 TransportRegistry 的 health 依赖共用，
 * 保证「设备响不响应」在实时错误判定与选路判死两处完全一致。
 * 空 serial 直接 false；任何失败/超时/异常都 resolve false，绝不 reject。
 */
export function pingAdbDevice(serial: string | null | undefined): Promise<boolean>;

/* ---------------------------------------------------------------------------
 * 2026-12-01 法院签收回执 v2（A1）：双卡本机号码自动读取。
 * 纯解析/解码在 src/devicePhoneNumbers.ts；此处只声明 adb 执行面。
 * ------------------------------------------------------------------------- */

/** 可注入的 adb 执行器（单测传假件；与 runAdbCommand 同签名） */
export type RunAdbCommandLike = (
  cmdArgs: string[],
  options?: RunAdbCommandOptions,
) => Promise<RunAdbCommandResult>;

/** 一张 SIM 的号码读取结果（subId/slotIndex 来自 dumpsys isub） */
export interface DevicePhoneNumberEntry {
  subId: number;
  slotIndex: number;
  /** 已 normalizeOwnPhone 清洗；绝不为 serial */
  number: string;
}

/**
 * 读取设备当前 SIM 号码（A1）：`dumpsys isub` → 逐 subId
 * `service call iphonesubinfo 16 i32 <subId> s16 com.android.shell` →
 * code 1 → settings line1_number。全失败 / 无 ActiveSubInfoList → []，
 * **绝不回退 serial**；同号去重留首条。日志只记来源，不含完整号码。
 */
export function getDevicePhoneNumbers(
  serial: string,
  runAdb?: RunAdbCommandLike,
): Promise<DevicePhoneNumberEntry[]>;

/**
 * 旧单号 API（保留 serial 回退语义，调用方仍须校验）：telephony.registry →
 * iphonesubinfo 16（首个合法号）→ code 1 → settings line1_number → serial。
 */
export function getDevicePhoneNumber(
  serial: string,
  runAdb?: RunAdbCommandLike,
): Promise<string>;
