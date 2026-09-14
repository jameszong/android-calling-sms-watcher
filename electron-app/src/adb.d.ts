/**
 * src/adb.js 的最小类型声明（T3a）。
 *
 * adb.js 是历史 .js 模块（不在 tsconfig.include 内，不被 tsc 直接检查），
 * deviceIdentity/adbDiscovery.ts 需要复用它的 runAdbCommand 执行封装
 * （spawn + 超时 kill，adb 走系统 PATH 解析，禁止再硬编码 adb 路径/新写 spawn）。
 * 这里只声明 deviceIdentity 实际用到的函数形状；其余导出自 adb.js
 * 维持无类型的 JS 使用面，等未来该模块收编为 TS 时删除本文件。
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
 * 以 spawn('adb', ...) 执行 adb 子命令（windowsHide，超时 kill，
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
