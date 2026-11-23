/**
 * EC20 串口传输适配（P1-S1）。
 *
 * 把 serialport 的 SerialPort 适配成 P0 `AtEngine` 的 AtTransport 契约：
 *  - 打开参数固定 115200 8N1、autoOpen=false（先挂监听再 open）；
 *  - **模块加载期不 import 'serialport'**：工厂惰性 `await import('serialport')`，
 *    单测/纯 Node 引用本模块不会加载原生绑定；测试一律注入假 factory；
 *  - 打开失败 = typed open-failed，并尽力 close 释放句柄；
 *  - onData/onError 注册前的数据/错误按序缓冲，注册时补发（modem 可能先吐字节）；
 *  - 意外 'close' 事件 → onError（上层据此走 P0 needs-reinit）；
 *  - close 幂等且只真实关闭一次；close 后 write 抛 typed write-after-close；
 *  - write 回调错误 → onError；同步 write 异常原样抛给调用方（引擎 safeWrite 接住）。
 */
import type { AtTransport } from './atEngine.js';

/** EC20 AT 口固定波特率（技术方案 §2：115200 8N1）。 */
export const EC20_SERIAL_BAUD_RATE = 115200;

/** serialport.list() 行的最小形状（只取发现需要的字段）。 */
export interface SerialPortInfoLike {
  path: string;
  manufacturer?: string;
  serialNumber?: string;
  pnpId?: string;
  locationId?: string;
  vendorId?: string;
  productId?: string;
}

export interface SerialPortOpenOptions {
  path: string;
  baudRate: number;
  dataBits: 8;
  stopBits: 1;
  parity: 'none';
  autoOpen: false;
  /**
   * 技术方案 §2：EC20 AT 口要求 DTR/RTS=true（USB CDC 部分固件在 DTR 未置位时
   * 不处理 AT 命令，表现为全部命令超时）。
   */
  dtr: true;
  rts: true;
}

/**
 * serialport SerialPort 的最小子集（测试假件按此实现）。
 * open/close 用 Node 风格 callback；serialport 的 open(cb) 不返回 Promise，
 * 这里兼容返回 Promise 的假件（settled 闩防双结算）。
 */
export interface SerialPortHandle {
  open(cb?: (err?: Error | null) => void): void;
  write(data: Uint8Array, cb?: (err?: Error | null) => void): boolean | void;
  close(cb?: (err?: Error | null) => void): void;
  on(event: 'data', cb: (chunk: Uint8Array) => void): void;
  on(event: 'error', cb: (err: Error) => void): void;
  on(event: 'close', cb: (err?: Error | null) => void): void;
  removeAllListeners?(event?: string): void;
}

/** 注入的端口工厂（生产 = serialport，测试 = 内存假件）。 */
export type SerialPortFactory = (options: SerialPortOpenOptions) => SerialPortHandle;

/** 传输层句柄：除 AtTransport 外暴露 path/isOpen 供状态与诊断使用。 */
export interface SerialTransport extends AtTransport {
  /** 本次连接实际使用的 COM 口（每次 open 时由发现层给出，绝不缓存） */
  readonly path: string;
  isOpen(): boolean;
}

export type Ec20TransportErrorCode = 'open-failed' | 'write-after-close';

export class Ec20TransportError extends Error {
  code: Ec20TransportErrorCode;
  constructor(code: Ec20TransportErrorCode, message: string) {
    super(message);
    this.name = 'Ec20TransportError';
    this.code = code;
  }
}

export interface OpenSerialTransportOptions {
  path: string;
  /** 不传则惰性加载 serialport（生产路径；测试永不走这里） */
  factory?: SerialPortFactory;
  baudRate?: number;
}

function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}

/** 惰性加载 serialport 的真实工厂（模块顶层不碰原生依赖）。 */
export async function loadSerialPortFactory(): Promise<SerialPortFactory> {
  const mod = await import('serialport');
  const SerialPortCtor = mod.SerialPort as unknown as new (
    options: SerialPortOpenOptions,
  ) => SerialPortHandle;
  return (options) => new SerialPortCtor(options);
}

/** serialport.list() → 发现层需要的形状（每次调用重新枚举，不缓存）。 */
export async function listSerialPorts(): Promise<SerialPortInfoLike[]> {
  const mod = await import('serialport');
  const ports = await mod.SerialPort.list();
  return ports.map((p) => ({
    path: p.path,
    manufacturer: p.manufacturer,
    serialNumber: p.serialNumber,
    pnpId: p.pnpId,
    locationId: p.locationId,
    vendorId: p.vendorId,
    productId: p.productId,
  }));
}

/**
 * 打开串口并返回 AtTransport 适配。失败抛 Ec20TransportError('open-failed')。
 */
export async function openSerialTransport(
  options: OpenSerialTransportOptions,
): Promise<SerialTransport> {
  const path = options.path;
  const factory = options.factory ?? (await loadSerialPortFactory());
  const port = factory({
    path,
    baudRate: options.baudRate ?? EC20_SERIAL_BAUD_RATE,
    dataBits: 8,
    stopBits: 1,
    parity: 'none',
    autoOpen: false,
    dtr: true,
    rts: true,
  });

  let dataCb: ((chunk: Uint8Array) => void) | null = null;
  let errCb: ((err: Error) => void) | null = null;
  const pendingData: Uint8Array[] = [];
  const pendingErrors: Error[] = [];
  let closed = false;
  let intentionalClose = false;
  let closePerformed = false;

  const emitError = (err: Error) => {
    if (errCb) errCb(err);
    else pendingErrors.push(err);
  };

  port.on('data', (chunk) => {
    if (closed) return;
    if (dataCb) dataCb(chunk);
    else pendingData.push(chunk);
  });
  port.on('error', (err) => {
    if (closed) return;
    emitError(toError(err));
  });
  port.on('close', (err) => {
    if (intentionalClose || closed) return;
    closed = true;
    emitError(
      err
        ? toError(err)
        : new Error(`serial port ${path} closed unexpectedly（串口意外关闭：设备拔出或驱动失效）`),
    );
  });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error | null) => {
        if (settled) return;
        settled = true;
        if (err) reject(toError(err));
        else resolve();
      };
      try {
        port.open(finish);
      } catch (e) {
        finish(toError(e));
      }
    });
  } catch (e) {
    // 打开失败：尽力释放句柄，避免端口被悬挂占用
    try {
      port.close();
    } catch {
      /* 打不开的端口关不掉属正常；真实错误以 open-failed 报出 */
    }
    throw new Ec20TransportError(
      'open-failed',
      `打开串口 ${path} 失败：${toError(e).message}`,
    );
  }

  return {
    path,
    isOpen: () => !closed,
    write(buf: Uint8Array): void {
      if (closed) {
        throw new Ec20TransportError(
          'write-after-close',
          `串口 ${path} 已关闭，拒绝写入 ${buf.length} 字节`,
        );
      }
      // 同步异常原样抛给调用方（AtEngine.safeWrite 会把它转成 io-error）；
      // 异步回调错误走 onError（引擎据此进入 needs-reinit）。
      port.write(buf, (err) => {
        if (err) emitError(toError(err));
      });
    },
    close(): void {
      if (closePerformed) return;
      closePerformed = true;
      intentionalClose = true;
      if (closed) return; // 已因意外 close 事件失效：不再重复关闭句柄
      closed = true;
      try {
        port.close();
      } catch {
        /* 关闭失败不阻塞上层收尾；句柄已标记失效 */
      }
    },
    onData(cb: (chunk: Uint8Array) => void): void {
      dataCb = cb;
      for (const chunk of pendingData.splice(0)) cb(chunk);
    },
    onError(cb: (err: Error) => void): void {
      errCb = cb;
      for (const err of pendingErrors.splice(0)) cb(err);
    },
  };
}