/**
 * EC20 P1-S1 串口传输适配契约（严格 TDD：本文件先于 src/ec20/serialTransport.ts 跑红）。
 *
 * 钉死任务书 P1-S1 的传输面：
 *  - 打开参数 115200 8N1（EC20 真机要求），autoOpen=false（先挂监听再开）；
 *  - 模块加载期不静态 import serialport（测试/纯 Node 引用不碰原生依赖）；
 *  - 打开失败 = typed open-failed，且必须尝试 close 释放句柄；
 *  - onData 注册前收到的数据要按序缓冲、注册时补发（modem 可能先于引擎吐字节）；
 *  - port 'error' 事件 → onError；意外 'close' 事件 → onError（服务据此走 needs-reinit）；
 *  - close 单次真实关闭（重复 close 不重复关），close 后 write 抛 typed 错误；
 *  - write 回调错误走 onError；同步 write 异常原样抛给调用方（引擎 safeWrite 接住）。
 *
 * 零真实串口：factory 全部注入假件，测试绝不打开 COM 口。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EC20_SERIAL_BAUD_RATE,
  Ec20TransportError,
  openSerialTransport,
} from '../../src/ec20/serialTransport';
import type {
  SerialPortFactory,
  SerialPortHandle,
  SerialPortOpenOptions,
} from '../../src/ec20/serialTransport';

const SRC_DIR = fileURLToPath(new URL('../../src/ec20', import.meta.url));

/** 可控假串口：记录打开参数/写字节/关闭次数，允许注入打开失败与写失败。 */
class FakePort {
  options: SerialPortOpenOptions;
  openCalls = 0;
  closeCalls = 0;
  writes: Uint8Array[] = [];
  failOpen: Error | null = null;
  throwOnWrite: Error | null = null;
  writeCbError: Error | null = null;

  private dataCb: ((chunk: Uint8Array) => void) | null = null;
  private errCb: ((err: Error) => void) | null = null;
  private closeCb: ((err?: Error | null) => void) | null = null;

  constructor(options: SerialPortOpenOptions) {
    this.options = options;
  }

  open(cb?: (err?: Error | null) => void): void {
    this.openCalls++;
    if (this.failOpen) cb?.(this.failOpen);
    else cb?.(null);
  }

  write(data: Uint8Array, cb?: (err?: Error | null) => void): boolean {
    if (this.throwOnWrite) throw this.throwOnWrite;
    this.writes.push(data);
    cb?.(this.writeCbError);
    return true;
  }

  close(cb?: (err?: Error | null) => void): void {
    this.closeCalls++;
    cb?.(null);
  }

  on(event: 'data' | 'error' | 'close', cb: (arg: never) => void): void {
    if (event === 'data') this.dataCb = cb as (chunk: Uint8Array) => void;
    else if (event === 'error') this.errCb = cb as (err: Error) => void;
    else this.closeCb = cb as (err?: Error | null) => void;
  }

  removeAllListeners(): void {
    this.dataCb = null;
    this.errCb = null;
    this.closeCb = null;
  }

  emitData(text: string | Uint8Array): void {
    this.dataCb?.(typeof text === 'string' ? new TextEncoder().encode(text) : text);
  }

  emitError(err: Error): void {
    this.errCb?.(err);
  }

  emitClose(err?: Error | null): void {
    this.closeCb?.(err ?? null);
  }
}

function makeHarness(): {
  factory: SerialPortFactory;
  ports: FakePort[];
  opened(): FakePort;
} {
  const ports: FakePort[] = [];
  const factory: SerialPortFactory = (options) => {
    const p = new FakePort(options);
    ports.push(p);
    return p as unknown as SerialPortHandle;
  };
  return {
    factory,
    ports,
    opened: () => {
      const p = ports[ports.length - 1];
      if (!p) throw new Error('no fake port created');
      return p;
    },
  };
}

describe('打开参数与模块加载纪律', () => {
  it('115200 8N1、DTR/RTS=true、autoOpen=false、path 原样传给工厂', async () => {
    const h = makeHarness();
    await openSerialTransport({ path: 'COM17', factory: h.factory });
    expect(h.opened().options).toEqual({
      path: 'COM17',
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      autoOpen: false,
      dtr: true,
      rts: true,
    });
    expect(EC20_SERIAL_BAUD_RATE).toBe(115200);
  });

  it('模块源码没有静态 import serialport（只许惰性动态 import）', () => {
    const src = fs.readFileSync(path.join(SRC_DIR, 'serialTransport.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*import\s[^;\n]*from\s+['"]serialport['"]/m);
    expect(src).toContain("import('serialport')");
  });

  it('打开失败 → typed open-failed，且尝试 close 一次释放句柄', async () => {
    const h = makeHarness();
    h.factory = ((options) => {
      const p = new FakePort(options);
      p.failOpen = new Error('Access denied');
      h.ports.push(p);
      return p as unknown as SerialPortHandle;
    }) as SerialPortFactory;

    const err = (await openSerialTransport({ path: 'COM17', factory: h.factory }).catch(
      (e) => e as Ec20TransportError,
    )) as Ec20TransportError;
    expect(err).toBeInstanceOf(Ec20TransportError);
    expect(err.code).toBe('open-failed');
    expect(err.message).toContain('Access denied');
    expect(h.opened().closeCalls).toBe(1);
  });
});

describe('数据与错误通道', () => {
  it('onData 注册前的字节按序缓冲，注册时补发', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    h.opened().emitData('RING\r');
    h.opened().emitData(new Uint8Array([0x41, 0x42]));

    const chunks: Uint8Array[] = [];
    t.onData((c) => chunks.push(c));
    expect(chunks).toHaveLength(2);
    expect(new TextDecoder().decode(chunks[0])).toBe('RING\r');
    expect(Array.from(chunks[1])).toEqual([0x41, 0x42]);
  });

  it('注册后的数据实时转发；注销前不丢字节', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    const seen: string[] = [];
    t.onData((c) => seen.push(new TextDecoder().decode(c)));
    h.opened().emitData('OK\r\n');
    expect(seen).toEqual(['OK\r\n']);
  });

  it('port error 事件 → onError（含打开前缓冲的错误）', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    h.opened().emitError(new Error('device unplugged'));

    const errors: string[] = [];
    t.onError((e) => errors.push(e.message));
    expect(errors).toEqual(['device unplugged']);
  });

  it('意外 close 事件 → onError（服务据此 close/reopen/replay）', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    const errors: string[] = [];
    t.onError((e) => errors.push(e.message));
    h.opened().emitClose(null);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/closed/i);
  });

  it('主动 close 触发的 close 事件不再报错', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    const errors: string[] = [];
    t.onError((e) => errors.push(e.message));
    t.close();
    h.opened().emitClose(null);
    expect(errors).toEqual([]);
  });

  it('write 回调错误 → onError；同步 write 异常原样抛给调用方', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    const errors: string[] = [];
    t.onError((e) => errors.push(e.message));

    h.opened().writeCbError = new Error('write failed');
    t.write(new Uint8Array([0x41]));
    expect(errors).toEqual(['write failed']);

    h.opened().throwOnWrite = new Error('sync write failure');
    expect(() => t.write(new Uint8Array([0x42]))).toThrow('sync write failure');
  });
});

describe('close 单次与 close 后写入', () => {
  it('close 幂等：重复调用只真实关闭一次', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    expect(t.isOpen()).toBe(true);
    t.close();
    t.close();
    expect(h.opened().closeCalls).toBe(1);
    expect(t.isOpen()).toBe(false);
  });

  it('close 后 write 抛 typed write-after-close（不静默丢命令）', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM17', factory: h.factory });
    t.close();
    let err: Ec20TransportError | null = null;
    try {
      t.write(new Uint8Array([0x41]));
    } catch (e) {
      err = e as Ec20TransportError;
    }
    expect(err).toBeInstanceOf(Ec20TransportError);
    expect(err!.code).toBe('write-after-close');
    expect(h.opened().writes).toHaveLength(0);
  });

  it('transport 暴露 path（诊断/状态投影用）', async () => {
    const h = makeHarness();
    const t = await openSerialTransport({ path: 'COM42', factory: h.factory });
    expect(t.path).toBe('COM42');
  });
});