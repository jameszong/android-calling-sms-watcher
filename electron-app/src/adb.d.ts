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
 * T6：transport 探活唯一口径（`shell echo ping`，1s 预算）。
 * deviceMonitor.healthCheck 与 TransportRegistry 的 health 依赖共用，
 * 保证「设备响不响应」在实时错误判定与选路判死两处完全一致。
 * 空 serial 直接 false；任何失败/超时/异常都 resolve false，绝不 reject。
 */
export function pingAdbDevice(serial: string | null | undefined): Promise<boolean>;
