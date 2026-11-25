/**
 * EC20 P1-S1 服务状态机 / 发现 / 传输 / 持久化 / 生命周期契约
 * （严格 TDD：本文件先于 src/ec20/service.ts 编写并跑红）。
 *
 * 钉死任务书 P1-S1 的硬面：
 *  - 状态机 absent → discovering → connecting → ready；needs-reinit / error / stopped；
 *  - 初始化序列只许 ATE0 / CMEE=2 / ATI / AT+GSN / CPIN? / CSQ / CEREG? / COPS? /
 *    QURCCFG 读取；绝不 CFUN/usbcfg/QURCCFG 写、不拨号、不发短信；
 *  - IMEI 必须 15 位才 upsert；QURCCFG 非 usbat 必须 fail-loud；
 *  - 10s 刷新单飞；超时/io-error 走 P0 needs-reinit：close → 重新枚举 → 重开 →
 *    重放初始化（有界退避，绝不盲发原命令）；
 *  - COM 号变化后重新发现；启停随宿主进程（无独立进程）；失败不抛穿 app；
 *  - 设备 upsert/seen 经注入 store（D1 单口），测试用假 store 或临时库。
 *
 * 零真实串口 / 零生产库 / 零网络：transport/timer/store/list 全部注入。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3-multiple-ciphers';
import type { AtTimer } from '../../src/ec20/atEngine.js';
import type { SerialTransport } from '../../src/ec20/serialTransport';
import type { SerialPortInfoLike } from '../../src/ec20/discovery';
import { createEc20Service, createEc20StoreAdapter } from '../../src/ec20/service';
import type {
  Ec20DeviceStorePort,
  Ec20InboundSmsContext,
  Ec20InboundSmsController,
  Ec20OutboundSmsContext,
  Ec20OutboundSmsController,
} from '../../src/ec20/service';
import type { Ec20SmsSendInput, Ec20SmsSendResult } from '../../src/ec20/smsOutbound';
import type { UrcEvent } from '../../src/ec20/atEngine.js';
import {
  type Ec20CallActionResult,
  type Ec20CallContext,
  type Ec20CallController,
  type Ec20CallDialInput,
  type Ec20CallShutdownOptions,
  type Ec20CallStateView,
} from '../../src/ec20/callTypes';
import { CREATE_EC20_DEVICES_TABLE } from '../../src/ec20/schema';
import {
  ec20DisplayName,
  getEc20Device,
  maskImei,
  type Ec20DeviceRow,
  type Ec20SeenPatch,
  type Ec20SimProfileRow,
  type MigrateEc20SimProfileInput,
  type SetEc20SimPhoneInput,
  type UpsertEc20DeviceInput,
} from '../../src/ec20/store';

const IMEI = '861234567890123';
/** 模块互换场景用的第二个 IMEI（尾号 9999，与 IMEI 的 0123 不同） */
const IMEI_B = '861234567899999';
const AT_PNP = 'USB\\VID_2C7C&PID_0125&MI_02\\6&2A3B4C5D&0&2';
const START_MS = 1_700_000_000_000;

/* ============================== 假定时器 ============================== */

function fakeTimer(start = START_MS) {
  let now = start;
  const pending: Array<{ at: number; fn: () => void; id: number }> = [];
  let seq = 1;
  const timer: AtTimer = {
    now: () => now,
    setTimeout(fn, ms) {
      const id = seq++;
      pending.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimeout(id) {
      const i = pending.findIndex((p) => p.id === id);
      if (i >= 0) pending.splice(i, 1);
    },
  };
  return {
    timer,
    now: () => now,
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        const due = pending.filter((p) => p.at <= target).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const p = due[0];
        pending.splice(pending.indexOf(p), 1);
        now = p.at;
        p.fn();
      }
      now = target;
    },
    pendingCount: () => pending.length,
  };
}

/** 让所有微任务/一次宏任务排空（AT 应答用 queueMicrotask 注入）。 */
async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/* ============================== 假 modem ============================== */

type Resp = string[] | 'silent' | undefined;

class FakeModemTransport implements SerialTransport {
  readonly path: string;
  commands: string[] = [];
  closeCalls = 0;
  private open = true;
  private dataCb: ((chunk: Uint8Array) => void) | null = null;
  private errCb: ((err: Error) => void) | null = null;

  constructor(path: string, private respond: (cmd: string) => Resp) {
    this.path = path;
  }

  write(buf: Uint8Array): void {
    if (!this.open) throw new Error(`fake port ${this.path} is closed`);
    const cmd = Buffer.from(buf).toString('latin1').replace(/\r$/, '');
    this.commands.push(cmd);
    const lines = this.respond(cmd);
    if (!lines || lines === 'silent') return;
    queueMicrotask(() => {
      if (!this.open) return;
      this.dataCb?.(new TextEncoder().encode(lines.join('\r\n') + '\r\n'));
    });
  }

  close(): void {
    this.closeCalls++;
    this.open = false;
  }

  isOpen(): boolean {
    return this.open;
  }

  onData(cb: (chunk: Uint8Array) => void): void {
    this.dataCb = cb;
  }

  onError(cb: (err: Error) => void): void {
    this.errCb = cb;
  }

  emitError(err: Error): void {
    this.errCb?.(err);
  }

  /** 注入 modem 主动上报的 URC 文本（+CMTI 等），走与真实串口相同的读回调。 */
  emit(text: string): void {
    this.dataCb?.(new TextEncoder().encode(text));
  }
}

/* ============================== 假入站控制器 ============================== */

class FakeInboundController implements Ec20InboundSmsController {
  starts = 0;
  disposed = 0;
  events: UrcEvent[] = [];
  constructor(
    readonly ctx: Ec20InboundSmsContext,
    private readonly startResult: () => Promise<void> = () => Promise.resolve(),
  ) {}
  start(): Promise<void> {
    this.starts += 1;
    return this.startResult();
  }
  handleUrc(e: UrcEvent): void {
    this.events.push(e);
  }
  dispose(): void {
    this.disposed += 1;
  }
}

/* ============================== 假 store ============================== */

function deviceRow(over: Partial<Ec20DeviceRow> & { imei: string }): Ec20DeviceRow {
  return {
    imei: over.imei,
    display_name: over.display_name ?? ec20DisplayName(over.imei),
    phone_number: over.phone_number ?? null,
    iccid: over.iccid ?? null,
    firmware: over.firmware ?? null,
    last_at_port: over.last_at_port ?? null,
    last_seen_ms: over.last_seen_ms ?? 0,
    created_ms: over.created_ms ?? 1,
    updated_ms: over.updated_ms ?? 1,
    enabled: over.enabled ?? 1,
    record_enabled: over.record_enabled ?? 1,
  };
}

class FakeStore implements Ec20DeviceStorePort {
  upserts: UpsertEc20DeviceInput[] = [];
  seen: Array<{ imei: string; patch: Ec20SeenPatch }> = [];
  /** 注入落库失败（磁盘只读/库锁）：upsert 抛错，服务不得把旧设备身份顶上去 */
  failUpsert: Error | null = null;
  /** 注入列表读取失败（ec20:list 的 {ok:false,devices:[],error} 路径） */
  failList: Error | null = null;
  /** 注入 SIM 档案读写失败（信息类：服务仍 ready，仅无手工号码兜底） */
  failSimProfile: Error | null = null;
  /** 注入 getDevice 读取失败（录音开关在内存行为 null 时必须 fail closed） */
  failGetDevice: Error | null = null;
  /** SIM key → 档案行（与生产 store 同形；服务层不得触碰 SQL） */
  profiles = new Map<string, Ec20SimProfileRow>();
  private rows = new Map<string, Ec20DeviceRow>();

  constructor(seed?: Partial<Ec20DeviceRow>) {
    if (seed) this.rows.set(IMEI, deviceRow({ imei: IMEI, ...seed }));
  }

  /** 直接登记一条设备行（多设备/离线设备列表断言用）。 */
  addDevice(over: Partial<Ec20DeviceRow> & { imei: string }): Ec20DeviceRow {
    const row = deviceRow(over);
    this.rows.set(row.imei, row);
    return row;
  }

  getDevice(imei: string): Ec20DeviceRow | null {
    if (this.failGetDevice) throw this.failGetDevice;
    return this.rows.get(imei) ?? null;
  }

  list(): Ec20DeviceRow[] {
    if (this.failList) throw this.failList;
    return [...this.rows.values()].sort(
      (a, b) => a.created_ms - b.created_ms || a.imei.localeCompare(b.imei),
    );
  }

  upsertDevice(input: UpsertEc20DeviceInput): Ec20DeviceRow {
    if (this.failUpsert) throw this.failUpsert;
    this.upserts.push(input);
    const base = this.rows.get(input.imei) ?? null;
    const row = deviceRow({
      imei: input.imei,
      display_name: input.displayName ?? base?.display_name ?? ec20DisplayName(input.imei),
      phone_number:
        input.phoneNumber === undefined ? (base?.phone_number ?? null) : input.phoneNumber,
      iccid: input.iccid === undefined ? (base?.iccid ?? null) : input.iccid,
      firmware: input.firmware === undefined ? (base?.firmware ?? null) : input.firmware,
      last_at_port: input.lastAtPort ?? base?.last_at_port ?? null,
      last_seen_ms: input.lastSeenMs ?? base?.last_seen_ms ?? 0,
      created_ms: base?.created_ms ?? 1,
      record_enabled: base?.record_enabled ?? 1,
    });
    this.rows.set(row.imei, row);
    return row;
  }

  /** 2026-11-25：每设备录音开关（连接开关独立；未知设备 fail loud）。 */
  setRecordingEnabled(imei: string, enabled: boolean): Ec20DeviceRow {
    const row = this.rows.get(imei);
    if (!row) throw new Error(`unknown EC20 device: ${imei}`);
    const next: Ec20DeviceRow = {
      ...row,
      record_enabled: enabled ? 1 : 0,
      updated_ms: 2,
    };
    this.rows.set(imei, next);
    return next;
  }

  markSeen(imei: string, patch: Ec20SeenPatch = {}): Ec20DeviceRow {
    this.seen.push({ imei, patch });
    const row = this.rows.get(imei);
    if (!row) throw new Error(`unknown EC20 device: ${imei}`);
    const next: Ec20DeviceRow = {
      ...row,
      last_seen_ms: patch.lastSeenMs ?? row.last_seen_ms,
      last_at_port: patch.lastAtPort ?? row.last_at_port,
      updated_ms: 2,
    };
    this.rows.set(imei, next);
    return next;
  }

  getSimProfile(simKey: string): Ec20SimProfileRow | null {
    if (this.failSimProfile) throw this.failSimProfile;
    return this.profiles.get(simKey) ?? null;
  }

  getSimProfileByIccid(iccid: string): Ec20SimProfileRow | null {
    if (this.failSimProfile) throw this.failSimProfile;
    for (const row of this.profiles.values()) {
      if (row.iccid === iccid) return row;
    }
    return null;
  }

  setSimPhone(input: SetEc20SimPhoneInput): Ec20SimProfileRow {
    if (this.failSimProfile) throw this.failSimProfile;
    const now = 1_700_000_000_500;
    const base = this.profiles.get(input.simKey);
    const row: Ec20SimProfileRow = {
      sim_key: input.simKey,
      sim_kind: input.kind,
      iccid: input.iccid ?? base?.iccid ?? null,
      imsi: input.imsi ?? base?.imsi ?? null,
      phone_number: input.phoneNumber,
      created_ms: base?.created_ms ?? now,
      updated_ms: now + 1,
    };
    this.profiles.set(input.simKey, row);
    return row;
  }

  migrateSimProfile(input: MigrateEc20SimProfileInput): Ec20SimProfileRow | null {
    if (this.failSimProfile) throw this.failSimProfile;
    if (input.fromSimKey === input.simKey) return this.profiles.get(input.simKey) ?? null;
    const from = this.profiles.get(input.fromSimKey);
    if (!from) return this.profiles.get(input.simKey) ?? null;
    const base = this.profiles.get(input.simKey);
    const now = 1_700_000_000_600;
    const row: Ec20SimProfileRow = {
      sim_key: input.simKey,
      sim_kind: input.kind,
      iccid: input.iccid ?? base?.iccid ?? null,
      imsi: input.imsi ?? base?.imsi ?? null,
      // 目标（ICCID key）优先；目标无号才继承源（IMSI 兜底）号码。
      phone_number: base?.phone_number ?? from.phone_number,
      created_ms: base?.created_ms ?? from.created_ms,
      updated_ms: now,
    };
    this.profiles.set(input.simKey, row);
    this.profiles.delete(input.fromSimKey);
    return row;
  }
}

/* ============================== 装配 ============================== */

const INIT_COMMANDS = [
  'ATE0',
  'AT+CMEE=2',
  'ATI',
  'AT+GSN',
  'AT+CPIN?',
  // 2026-11-25 SIM 身份：CPIN 之后读 QCCID（ICCID 优先）/CIMI（IMSI 兜底），
  // 都是信息类查询——ERROR/空值只落 null，绝不让服务失败。
  'AT+QCCID',
  'AT+CIMI',
  'AT+CNUM',
  'AT+CSQ',
  'AT+CEREG?',
  'AT+COPS?',
  'AT+QURCCFG="urcport"',
];

const SIM_ICCID_A = '89860012345678901234';
const SIM_ICCID_B = '89860012345678909999';
const SIM_IMSI_A = '460001234567890';
const SIM_IMSI_B = '460009876543210';

interface HarnessOverrides {
  imei?: string;
  cpin?: string;
  /** AT+QCCID 应答（缺省有效 ICCID；ERROR 表示模组不提供） */
  qccid?: Resp;
  /** AT+CIMI 应答（缺省有效 IMSI；ERROR 表示 SIM 不提供） */
  cimi?: Resp;
  /** AT+CNUM 应答（缺省 ERROR：模组/SIM 不提供本机号码，初始化必须照常 ready） */
  cnum?: Resp;
  csq?: string;
  cereg?: string;
  cops?: string;
  qurccfg?: string;
  lists?: SerialPortInfoLike[][];
  seed?: Partial<Ec20DeviceRow>;
  failOpens?: number;
  maxReinitAttempts?: number;
  listError?: Error;
  listErrorTimes?: number;
  /** 前 N 次串口枚举永不返回（模拟驱动挂起） */
  hangListTimes?: number;
  /** 前 N 次打开串口永不返回（模拟驱动挂起；可用 releaseHangingOpens 放行以测迟到句柄） */
  hangOpenTimes?: number;
  absentPollMs?: number;
  ioTimeoutMs?: number;
  /** P1-S2a：入站短信控制器工厂（缺省不装配；测试注入假件） */
  createInboundSms?: (ctx: Ec20InboundSmsContext) => Ec20InboundSmsController | null;
  /** P1-S2a：入站控制器构造/start 异常出口 */
  onInboundError?: (e: Error) => void;
  /** P1-S2b：出站短信控制器工厂（缺省不装配；测试注入假件） */
  createOutboundSms?: (ctx: Ec20OutboundSmsContext) => Ec20OutboundSmsController | null;
  /** P1-S2b：出站控制器构造/start 异常出口 */
  onOutboundError?: (e: Error) => void;
  /** P1-S3a：通话控制器工厂（缺省不装配；测试注入假件） */
  createCall?: (ctx: Ec20CallContext) => Ec20CallController | null;
  /** P1-S3a：通话控制器构造/start/动作异常出口 */
  onCallError?: (e: Error) => void;
}

function createHarness(over: HarnessOverrides = {}) {
  const timer = fakeTimer();
  const transports: FakeModemTransport[] = [];
  const listCalls: SerialPortInfoLike[][] = [];
  const states: string[] = [];
  const store = new FakeStore(over.seed);

  const responses = new Map<string, Resp>([
    ['ATE0', ['OK']],
    ['AT+CMEE=2', ['OK']],
    ['ATI', ['Quectel', 'EC20F', 'Revision: EC20CEFAGR08A03M4G', 'OK']],
    ['AT+GSN', [over.imei ?? IMEI, 'OK']],
    ['AT+CPIN?', [`+CPIN: ${over.cpin ?? 'READY'}`, 'OK']],
    ['AT+QCCID', over.qccid ?? [`+QCCID: ${SIM_ICCID_A}`, 'OK']],
    ['AT+CIMI', over.cimi ?? [SIM_IMSI_A, 'OK']],
    ['AT+CNUM', over.cnum ?? ['ERROR']],
    ['AT+CSQ', [over.csq ?? '+CSQ: 28,99', 'OK']],
    ['AT+CEREG?', [over.cereg ?? '+CEREG: 0,1', 'OK']],
    ['AT+COPS?', [over.cops ?? '+COPS: 0,0,"CHN-CT",7', 'OK']],
    ['AT+QURCCFG="urcport"', [over.qurccfg ?? '+QURCCFG: "urcport",usbat', 'OK']],
  ]);

  const lists = (over.lists ?? []).map((l) => [...l]);
  const fallbackList: SerialPortInfoLike[] = [{ path: 'COM17', pnpId: AT_PNP }];
  let failOpens = over.failOpens ?? 0;
  let listErrors = over.listErrorTimes ?? (over.listError ? 999 : 0);
  let listHangs = over.hangListTimes ?? 0;
  let openHangs = over.hangOpenTimes ?? 0;
  let openCalls = 0;
  let deferNextOpenFlag = false;
  let deferredOpenRelease: (() => void) | null = null;
  const hangingOpenReleases: Array<() => void> = [];

  const service = createEc20Service({
    timer: timer.timer,
    refreshIntervalMs: 10_000,
    backoffBaseMs: 1_000,
    backoffMaxMs: 8_000,
    maxReinitAttempts: over.maxReinitAttempts ?? 3,
    absentPollMs: over.absentPollMs ?? 5_000,
    ioTimeoutMs: over.ioTimeoutMs ?? 10_000,
    createInboundSms: over.createInboundSms,
    onInboundError: over.onInboundError,
    createOutboundSms: over.createOutboundSms,
    onOutboundError: over.onOutboundError,
    createCall: over.createCall,
    onCallError: over.onCallError,
    listPorts: async () => {
      if (listErrors > 0) {
        listErrors--;
        throw over.listError ?? new Error('serial list failed');
      }
      if (listHangs > 0) {
        listHangs--;
        await new Promise<readonly SerialPortInfoLike[]>(() => {});
      }
      const next = lists.length ? lists.shift()! : fallbackList;
      listCalls.push(next);
      return next;
    },
    openTransport: async (p) => {
      openCalls++;
      if (failOpens > 0) {
        failOpens--;
        throw new Error('Access denied (fake)');
      }
      const t = new FakeModemTransport(p, (cmd) => responses.get(cmd));
      transports.push(t);
      if (openHangs > 0) {
        openHangs--;
        await new Promise<void>((resolve) => hangingOpenReleases.push(resolve));
      } else if (deferNextOpenFlag) {
        deferNextOpenFlag = false;
        await new Promise<void>((resolve) => {
          deferredOpenRelease = resolve;
        });
      }
      return t;
    },
    store,
    onStatus: (s) => states.push(s.state),
  });

  return {
    service,
    timer,
    transports,
    store,
    states,
    responses,
    listCalls,
    get openCalls() {
      return openCalls;
    },
    setFailOpens(n: number) {
      failOpens = n;
    },
    setListError(n: number) {
      listErrors = n;
    },
    /** 让下一次 openTransport 挂住，直到 releaseDeferredOpen()（观察 connecting 中间态） */
    deferNextOpen() {
      deferNextOpenFlag = true;
    },
    releaseDeferredOpen() {
      const release = deferredOpenRelease;
      deferredOpenRelease = null;
      release?.();
    },
    /** 放行 hangOpenTimes 造成的挂起 open（模拟驱动很慢但最终成功） */
    releaseHangingOpens() {
      for (const release of hangingOpenReleases.splice(0)) release();
    },
    lastTransport: () => transports[transports.length - 1],
  };
}

/* ============================== 用例 ============================== */

describe('启动与初始化序列（happy path）', () => {
  it('absent→discovering→connecting→ready；命令序列严格且只读', async () => {
    const h = createHarness();
    const status = await h.service.start();
    await flush();

    expect(status.state).toBe('ready');
    const transitions = h.states.filter((s, i) => i === 0 || s !== h.states[i - 1]);
    expect(transitions).toEqual(['discovering', 'connecting', 'ready']);

    expect(h.transports).toHaveLength(1);
    expect(h.transports[0].path).toBe('COM17');
    expect(h.transports[0].commands).toEqual(INIT_COMMANDS);

    // 红线：初始化绝不写 CFUN/usbcfg/QURCCFG 配置，也不拨号/发短信
    const wire = h.transports[0].commands.join('|');
    expect(wire).not.toMatch(/AT\+CFUN=/);
    expect(wire).not.toMatch(/AT\+QCFG="usbcfg"/i);
    expect(wire).not.toMatch(/AT\+QURCCFG="urcport",/i);
    expect(wire).not.toMatch(/AT\+CMGS/);
    // 拨号守卫（P2-f）：旧写法 `/^ATD/m` 作用在 join('|') 的单行串上恒不命中=假守卫。
    // 改为逐条命令判定，并用一个 ATD 样本证明检测器本身有效（守卫的守卫）。
    const dialCommand = /^ATD[0-9+*#]/;
    expect(h.transports[0].commands.filter((c) => dialCommand.test(c))).toEqual([]);
    expect(['ATE0', 'ATD10086;'].filter((c) => dialCommand.test(c))).toEqual(['ATD10086;']);
  });

  it('状态投影：脱敏 IMEI / 显示名 / 固件 / 端口 / 信号 / 注册 / 运营商', async () => {
    const h = createHarness();
    const status = await h.service.start();

    expect(status.state).toBe('ready');
    expect(status.imeiMasked).toBe('***********0123');
    expect(status.displayName).toBe('EC20 尾号0123');
    expect(status.firmware).toBe('EC20CEFAGR08A03M4G');
    expect(status.atPort).toBe('COM17');
    expect(status.signal).toBe(28);
    expect(status.signalDbm).toBe(-57);
    expect(status.registration).toBe('registered');
    expect(status.registrationStat).toBe(1);
    expect(status.operator).toBe('CHN-CT');
    expect(status.sim).toBe('READY');
    expect(status.lastSeenMs).toBe(START_MS);
    expect(status.lastError).toBeNull();
    expect(JSON.stringify(status)).not.toContain(IMEI);
  });

  it('renameDevice：写 display_name 唯一源并刷新 status/list；空名/完整 IMEI 拒绝', async () => {
    const h = createHarness();
    await h.service.start();

    const renamed = await h.service.renameDevice('公司前台');
    expect(renamed.ok).toBe(true);
    if (renamed.ok) expect(renamed.status.displayName).toBe('公司前台');
    expect(h.service.getStatus().displayName).toBe('公司前台');
    expect(h.service.listDevices().find((d) => d.imeiMasked.endsWith('0123'))?.displayName).toBe('公司前台');
    expect(h.store.upserts.at(-1)).toMatchObject({ imei: IMEI, displayName: '公司前台' });

    const empty = await h.service.renameDevice('   ');
    expect(empty).toEqual({ ok: false, error: '设备名称不能为空' });
    const leak = await h.service.renameDevice(`模块 ${IMEI}`);
    expect(leak).toEqual({ ok: false, error: '设备名称不得包含完整 IMEI' });
    // 拒绝不得回写/改名
    expect(h.service.getStatus().displayName).toBe('公司前台');
  });

  it('renameDevice：未连接时 fail loud，不伪造成功', async () => {
    const h = createHarness();
    const r = await h.service.renameDevice('未连接');
    expect(r).toEqual({ ok: false, error: 'EC20 未连接，无法改名' });
  });

  it('upsert 走 D1 store 单口：15 位 IMEI / 固件 / 端口 / seen；显示名不含完整 IMEI', async () => {
    const h = createHarness();
    await h.service.start();
    expect(h.store.upserts).toHaveLength(1);
    expect(h.store.upserts[0].imei).toBe(IMEI);
    expect(h.store.upserts[0].firmware).toBe('EC20CEFAGR08A03M4G');
    expect(h.store.upserts[0].lastAtPort).toBe('COM17');
    expect(h.store.upserts[0].lastSeenMs).toBe(START_MS);
    expect(h.store.seen.length).toBeGreaterThanOrEqual(1);
    expect(h.store.seen[0].patch.lastAtPort).toBe('COM17');
    expect(h.service.getStatus().displayName).not.toContain(IMEI);
  });

  it('已有设备行的号码/用户命名被原样带出（不覆盖用户命名）', async () => {
    const h = createHarness({
      seed: { display_name: '办公室 EC20', phone_number: '13800138000' },
    });
    const status = await h.service.start();
    expect(status.displayName).toBe('办公室 EC20');
    expect(status.phone).toBe('13800138000');
    expect(h.store.upserts[0].displayName).toBeUndefined();
  });

  it('CPIN 非 READY 不算启动失败（如实记 sim，不编造注册态）', async () => {
    const h = createHarness({ cpin: 'SIM PIN', cereg: '+CEREG: 0,0' });
    const status = await h.service.start();
    expect(status.state).toBe('ready');
    expect(status.sim).toBe('SIM PIN');
    expect(status.registration).toBe('not-registered');
    expect(status.registrationStat).toBe(0);
  });
});

describe('发现失败与 fail-loud 初始化', () => {
  it('无 EC20 → state=absent，不建 transport、不 upsert、不抛错；并排一次低成本缺席轮询', async () => {
    const h = createHarness({ lists: [[]] });
    const status = await h.service.start();
    await flush();
    expect(status.state).toBe('absent');
    expect(h.transports).toHaveLength(0);
    expect(h.store.upserts).toHaveLength(0);
    // P1-2：缺席不是终点——每 absentPollMs(默认 5s) 重新枚举一次（模块随时可能插入）
    expect(h.timer.pendingCount()).toBe(1);
  });

  it('多个 AT 口 → error + discovery 诊断（不猜一个）', async () => {
    const h = createHarness({
      lists: [
        [
          { path: 'COM17', pnpId: AT_PNP },
          { path: 'COM18', pnpId: AT_PNP },
        ],
      ],
    });
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('discovery');
    expect(status.lastError).toContain('COM18');
    expect(h.transports).toHaveLength(0);
    expect(h.store.upserts).toHaveLength(0);
  });

  it('枚举抛错 → error + lastErrorCode=discovery（不抛穿 start）', async () => {
    const h = createHarness({ listError: new Error('Access denied to serial enumeration') });
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('discovery');
    expect(status.lastError).toContain('Access denied');
  });

  it('IMEI 非 15 位 → typed imei-invalid，绝不 upsert', async () => {
    const h = createHarness({ imei: '86123456789012' });
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('imei-invalid');
    expect(h.store.upserts).toHaveLength(0);
    expect(h.transports[0].closeCalls).toBe(1);
  });

  it('QURCCFG 非 usbat → fail-loud urc-port-mismatch（消息含实际值），绝不 upsert', async () => {
    const h = createHarness({ qurccfg: '+QURCCFG: "urcport",uart1' });
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('urc-port-mismatch');
    expect(status.lastError).toContain('uart1');
    expect(status.lastError).toContain('usbat');
    expect(h.store.upserts).toHaveLength(0);
  });

  it('初始化命令 ERROR（ATE0）→ init-command-error，不盲重试', async () => {
    const h = createHarness();
    h.responses.set('ATE0', ['ERROR']);
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('init-command-error');
    expect(status.lastError).toContain('ATE0');
    expect(h.timer.pendingCount()).toBe(0);
  });
});

describe('10s 状态刷新（单飞）', () => {
  it('到时重查 CSQ/CEREG?/COPS? 并更新投影 + 心跳', async () => {
    const h = createHarness();
    await h.service.start();
    const before = h.lastTransport().commands.length;

    h.responses.set('AT+CSQ', ['+CSQ: 18,99', 'OK']);
    h.responses.set('AT+CEREG?', ['+CEREG: 0,5', 'OK']);
    h.responses.set('AT+COPS?', ['+COPS: 0,0,"CHN UNICOM",7', 'OK']);

    h.timer.advance(10_000);
    await flush();

    expect(h.lastTransport().commands.slice(before)).toEqual([
      'AT+CPIN?',
      'AT+QCCID',
      'AT+CIMI',
      'AT+CNUM',
      'AT+CSQ',
      'AT+CEREG?',
      'AT+COPS?',
    ]);
    const status = h.service.getStatus();
    expect(status.signal).toBe(18);
    expect(status.signalDbm).toBe(-77);
    expect(status.registration).toBe('roaming');
    expect(status.operator).toBe('CHN UNICOM');
    expect(h.store.seen.length).toBeGreaterThanOrEqual(2);
  });

  it('单飞：并发 refreshNow 只跑一轮查询', async () => {
    const h = createHarness();
    await h.service.start();
    const csqBefore = h.lastTransport().commands.filter((c) => c === 'AT+CSQ').length;

    const p1 = h.service.refreshNow();
    const p2 = h.service.refreshNow();
    await Promise.all([p1, p2]);
    await flush();

    const csqAfter = h.lastTransport().commands.filter((c) => c === 'AT+CSQ').length;
    expect(csqAfter - csqBefore).toBe(1);
  });
});

/* ============================== AT+CNUM（本机号码） ============================== */

describe('AT+CNUM：初始化/刷新读本机号码（信息类，ERROR 不致命）', () => {
  it('初始化读到号码：status.phone 为完整号码（不掩码），D1 upsert 带归一号码', async () => {
    const h = createHarness({ cnum: ['+CNUM: "中国移动","+8613800138000",145', 'OK'] });
    const status = await h.service.start();

    expect(status.state).toBe('ready');
    expect(status.phone).toBe('13800138000');
    expect(h.store.upserts).toHaveLength(1);
    expect(h.store.upserts[0].phoneNumber).toBe('13800138000');
    // 号码不是敏感脱敏对象：完整出现在状态里（与 IMEI 脱敏不同）
    expect(JSON.stringify(status)).toContain('13800138000');
  });

  it('CNUM ERROR：初始化照常 ready，phone 如实 null，不记错误', async () => {
    const h = createHarness(); // 缺省 AT+CNUM → ERROR
    const status = await h.service.start();

    expect(status.state).toBe('ready');
    expect(status.phone).toBeNull();
    expect(status.lastError).toBeNull();
    expect(status.lastErrorCode).toBeNull();
    // 未读到号码时不写 phoneNumber（不编造、不清空既有行）
    expect(h.store.upserts[0].phoneNumber).toBeUndefined();
  });

  it('CNUM 空号码（SIM 未写号）：phone 如实 null', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","",145', 'OK'] });
    const status = await h.service.start();
    expect(status.state).toBe('ready');
    expect(status.phone).toBeNull();
  });

  it('刷新读到新号码：仅号码变化时 upsert，并更新 status.phone', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    await h.service.start();
    expect(h.store.upserts).toHaveLength(1);

    h.responses.set('AT+CNUM', ['+CNUM: "","+8613900139000",145', 'OK']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.phone).toBe('13900139000');
    expect(h.store.upserts).toHaveLength(2);
    expect(h.store.upserts[1]).toMatchObject({ imei: IMEI, phoneNumber: '13900139000' });
  });

  it('刷新读到同一号码：不重复 upsert（when changed）', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    await h.service.start();
    expect(h.store.upserts).toHaveLength(1);

    h.timer.advance(10_000);
    await flush();

    expect(h.service.getStatus().phone).toBe('13800138000');
    expect(h.store.upserts).toHaveLength(1);
  });

  it('刷新 CNUM ERROR：保持既有号码与 ready（命令级错误不是串口故障）', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    await h.service.start();
    expect(h.service.getStatus().phone).toBe('13800138000');

    h.responses.set('AT+CNUM', ['ERROR']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.lastErrorCode).toBeNull();
    expect(status.phone).toBe('13800138000');
    expect(h.store.upserts).toHaveLength(1);
  });
});

describe('超时/io-error → needs-reinit：close → 重新枚举 → 重开 → 重放', () => {
  it('刷新命令超时：关闭旧口、重新发现（COM 变化）、重放初始化，不盲发原命令', async () => {
    const h = createHarness({
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM23', pnpId: AT_PNP }],
      ],
    });
    await h.service.start();
    expect(h.transports).toHaveLength(1);

    h.responses.set('AT+CSQ', 'silent');
    h.timer.advance(10_000); // 触发刷新 → CSQ 挂起
    await flush();
    expect(h.lastTransport().commands.filter((c) => c === 'AT+CSQ')).toHaveLength(2); // init + refresh

    h.timer.advance(5_000); // 命令超时（AT_DEFAULT_TIMEOUT_MS）
    await flush();
    expect(h.service.getStatus().state).toBe('needs-reinit');
    expect(h.transports[0].closeCalls).toBe(1);
    // 超时后旧口上不许再出现任何命令（无盲发）
    expect(h.transports[0].commands.filter((c) => c === 'AT+CSQ')).toHaveLength(2);

    h.responses.set('AT+CSQ', ['+CSQ: 28,99', 'OK']);
    h.timer.advance(1_000); // 第一次退避到期 → 重新发现 + 重开
    await flush();

    expect(h.transports).toHaveLength(2);
    expect(h.transports[1].path).toBe('COM23');
    expect(h.transports[1].commands).toEqual(INIT_COMMANDS);
    const status = h.service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.atPort).toBe('COM23');
    expect(status.lastError).toBeNull();
  });

  it('打开失败也触发重新发现（新 COM 号）并恢复到 ready', async () => {
    const h = createHarness({
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM24', pnpId: AT_PNP }],
      ],
      failOpens: 1,
    });
    const first = await h.service.start();
    await flush();
    expect(first.state).toBe('needs-reinit');
    expect(first.lastErrorCode).toBe('open-failed');

    h.timer.advance(1_000);
    await flush();
    expect(h.listCalls).toHaveLength(2);
    expect(h.transports).toHaveLength(1);
    expect(h.transports[0].path).toBe('COM24');
    expect(h.service.getStatus().state).toBe('ready');
  });

  it('有界退避：连续失败 3 次后 state=error（reinit-exhausted），但保留低成本恢复轮询', async () => {
    const h = createHarness({ maxReinitAttempts: 3 });
    await h.service.start();
    expect(h.transports).toHaveLength(1);

    h.responses.set('AT+CSQ', 'silent');
    h.setFailOpens(99);
    h.timer.advance(10_000);
    h.timer.advance(5_000);
    await flush();
    expect(h.service.getStatus().state).toBe('needs-reinit');

    h.timer.advance(1_000); // 尝试 1
    await flush();
    h.timer.advance(2_000); // 尝试 2
    await flush();
    h.timer.advance(4_000); // 尝试 3
    await flush();

    const status = h.service.getStatus();
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('reinit-exhausted');
    expect(h.transports).toHaveLength(1); // 三次 open 全部失败，没有新 transport

    // 耗尽不是终点：仍排一颗 5s 恢复轮询（只枚举，不快速重试/不盲开串口）
    expect(h.timer.pendingCount()).toBe(1);
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(5);
    expect(h.transports).toHaveLength(1);
    expect(h.service.getStatus().state).toBe('needs-reinit');
  });

  it('手动 reconnect 从 error 恢复（重新枚举 + 重放）并清零退避计数', async () => {
    const h = createHarness({ maxReinitAttempts: 1 });
    await h.service.start();
    h.responses.set('AT+CSQ', 'silent');
    h.setFailOpens(99);
    h.timer.advance(10_000);
    h.timer.advance(5_000);
    await flush();
    h.timer.advance(1_000);
    await flush();
    expect(h.service.getStatus().state).toBe('error');

    h.setFailOpens(0);
    h.responses.set('AT+CSQ', ['+CSQ: 20,99', 'OK']);
    h.responses.set('AT+CEREG?', ['+CEREG: 0,1', 'OK']);
    h.responses.set('AT+COPS?', ['+COPS: 0,0,"CHN-CT",7', 'OK']);
    const status = await h.service.reconnect();
    await flush();

    expect(status.state).toBe('ready');
    expect(h.service.getStatus().signal).toBe(20);
    expect(h.transports).toHaveLength(2);
    expect(h.transports[1].commands).toEqual(INIT_COMMANDS);
  });
});

describe('生命周期：stop 幂等、无独立进程', () => {
  it('stop 关闭串口、清定时器、状态 stopped；重复 stop 无副作用', async () => {
    const h = createHarness();
    await h.service.start();
    const t = h.lastTransport();
    await h.service.stop();
    expect(h.service.getStatus().state).toBe('stopped');
    expect(t.closeCalls).toBe(1);
    expect(h.timer.pendingCount()).toBe(0);

    const before = t.commands.length;
    h.timer.advance(60_000);
    await flush();
    expect(t.commands.length).toBe(before);

    expect(() => h.service.stop()).not.toThrow();
    expect(t.closeCalls).toBe(1);
  });

  it('start 幂等：重复调用不建第二条连接', async () => {
    const h = createHarness();
    await h.service.start();
    const status = await h.service.start();
    expect(status.state).toBe('ready');
    expect(h.transports).toHaveLength(1);
  });
});

/* ============================== P1-S2a：入站短信控制器生命周期 ============================== */

describe('入站短信控制器：ready 装配 / URC 派发 / stop 卸下', () => {
  it('ready 后按 D1 身份装配并 start（扫存量）；+CMTI 经 AtEngine.onUrc 派发；stop 卸下', async () => {
    const created: FakeInboundController[] = [];
    const h = createHarness({
      createInboundSms: (ctx) => {
        const c = new FakeInboundController(ctx);
        created.push(c);
        return c;
      },
    });
    const status = await h.service.start();
    await flush();

    expect(status.state).toBe('ready');
    expect(created).toHaveLength(1);
    const c = created[0];
    expect(c.ctx.imei).toBe(IMEI);
    expect(c.ctx.displayName).toBe('EC20 尾号0123');
    expect(c.ctx.isAlive()).toBe(true);
    expect(c.starts).toBe(1);

    // URC 走串口读回调 → atLines 分类 → atEngine.onUrc → 服务转发给控制器
    h.lastTransport().emit('+CMTI: "ME",4\r\n');
    await flush();
    expect(c.events).toHaveLength(1);
    expect(c.events[0].urc).toBe('CMTI');
    expect(c.events[0].text).toBe('+CMTI: "ME",4');

    await h.service.stop();
    expect(c.disposed).toBe(1);
    expect(c.ctx.isAlive()).toBe(false);
    expect(() => h.service.stop()).not.toThrow();
    expect(c.disposed).toBe(1);
  });

  it('停止后控制器命令不再下发串口（in-flight 窗口安全）', async () => {
    const created: FakeInboundController[] = [];
    const h = createHarness({
      createInboundSms: (ctx) => {
        const c = new FakeInboundController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    const ctx = created[0].ctx;
    await h.service.stop();
    const before = h.transports[0].commands.length;
    const res = await ctx.command('AT+CMGR=1');
    expect(res.status).toBe('rejected');
    expect(h.transports[0].commands.length).toBe(before);
  });

  it('needs-reinit 重连：旧控制器 dispose，新连接装配新控制器', async () => {
    const created: FakeInboundController[] = [];
    const h = createHarness({
      createInboundSms: (ctx) => {
        const c = new FakeInboundController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);

    h.transports[0].emitError(new Error('usb unplugged'));
    await flush();
    expect(created[0].disposed).toBe(1);
    h.timer.advance(1_000);
    await flush();

    expect(h.service.getStatus().state).toBe('ready');
    expect(created).toHaveLength(2);
    expect(created[1].starts).toBe(1);
  });

  it('旧连接（reinit 前）的迟到 URC 不派发给新控制器', async () => {
    const created: FakeInboundController[] = [];
    const h = createHarness({
      createInboundSms: (ctx) => {
        const c = new FakeInboundController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    const oldTransport = h.transports[0];
    oldTransport.emitError(new Error('usb unplugged'));
    await flush();
    h.timer.advance(1_000);
    await flush();
    expect(created).toHaveLength(2);

    // 旧引擎回调即便还能收到迟到字节，也不得交给新控制器
    oldTransport.emit('+CMTI: "ME",9\r\n');
    await flush();
    expect(created[0].events).toHaveLength(0);
    expect(created[1].events).toHaveLength(0);

    // 新连接自己的 URC 正常派发
    h.lastTransport().emit('+CMTI: "ME",10\r\n');
    await flush();
    expect(created[1].events).toHaveLength(1);
    expect(created[1].events[0].text).toBe('+CMTI: "ME",10');
  });

  it('工厂抛错 / start 失败不影响 ready，错误经 onInboundError 可见', async () => {
    const errors: string[] = [];
    const h = createHarness({
      createInboundSms: () => {
        throw new Error('wire boom');
      },
      onInboundError: (e) => errors.push(e.message),
    });
    const status = await h.service.start();
    await flush();
    expect(status.state).toBe('ready');
    expect(errors).toContain('wire boom');
    await h.service.stop();
  });

  it('控制器 start reject 同样被隔离（ready 不被拖垮）', async () => {
    const errors: string[] = [];
    const h = createHarness({
      createInboundSms: (ctx) =>
        new FakeInboundController(ctx, () => Promise.reject(new Error('start boom'))),
      onInboundError: (e) => errors.push(e.message),
    });
    const status = await h.service.start();
    await flush();
    expect(status.state).toBe('ready');
    expect(errors).toContain('start boom');
    await h.service.stop();
  });

  it('初始化失败（QURCCFG 非 usbat）不装配控制器', async () => {
    let calls = 0;
    const h = createHarness({
      qurccfg: '+QURCCFG: "urcport",usbmodem',
      createInboundSms: (ctx) => {
        calls++;
        return new FakeInboundController(ctx);
      },
    });
    const status = await h.service.start();
    expect(status.state).toBe('error');
    expect(calls).toBe(0);
  });
});

describe('持久化接线：默认 D1 store adapter（临时库）', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-service-'));
  const dbFile = path.join(tmpDir, 'test.db');

  beforeAll(() => {
    const db = new Database(dbFile);
    try {
      db.exec(CREATE_EC20_DEVICES_TABLE);
    } finally {
      db.close();
    }
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ready 后设备行落库：固件/端口/seen/显示名，完整 IMEI 不进显示名', async () => {
    const timer = fakeTimer();
    const transport = new FakeModemTransport('COM17', (cmd) => {
      const map: Record<string, string[]> = {
        ATE0: ['OK'],
        'AT+CMEE=2': ['OK'],
        ATI: ['Quectel', 'EC20F', 'Revision: EC20CEFAGR08A03M4G', 'OK'],
        'AT+GSN': [IMEI, 'OK'],
        'AT+CPIN?': ['+CPIN: READY', 'OK'],
        'AT+QCCID': [`+QCCID: ${SIM_ICCID_A}`, 'OK'],
        'AT+CIMI': [SIM_IMSI_A, 'OK'],
        'AT+CNUM': ['+CNUM: "","+8613800138000",145', 'OK'],
        'AT+CSQ': ['+CSQ: 28,99', 'OK'],
        'AT+CEREG?': ['+CEREG: 0,1', 'OK'],
        'AT+COPS?': ['+COPS: 0,0,"CHN-CT",7', 'OK'],
        'AT+QURCCFG="urcport"': ['+QURCCFG: "urcport",usbat', 'OK'],
      };
      return map[cmd];
    });

    const service = createEc20Service({
      timer: timer.timer,
      listPorts: async () => [{ path: 'COM17', pnpId: AT_PNP }],
      openTransport: async () => transport,
      store: createEc20StoreAdapter(dbFile),
      refreshIntervalMs: 10_000,
    });

    const status = await service.start();
    await flush();
    expect(status.state).toBe('ready');

    const row = getEc20Device(IMEI, dbFile);
    expect(row).not.toBeNull();
    expect(row!.display_name).toBe('EC20 尾号0123');
    expect(row!.display_name).not.toContain(IMEI);
    expect(row!.firmware).toBe('EC20CEFAGR08A03M4G');
    expect(row!.last_at_port).toBe('COM17');
    expect(row!.last_seen_ms).toBe(START_MS);
    // AT+CNUM 读到的本机号码经 D1 upsert 落库（归一形态，完整不掩码）
    expect(row!.phone_number).toBe('13800138000');
    service.stop();
  });
});

/* ============================== P1-1 设备列表（ec20:list） ============================== */

describe('设备列表：缺席/离线设备可列，视图只带脱敏 IMEI', () => {
  it('未启动服务也能列出全部已登记设备（无活动 COM 口），字段脱敏且布尔化 enabled', () => {
    const h = createHarness();
    h.store.addDevice({
      imei: IMEI,
      display_name: '办公室 EC20',
      phone_number: '13800138000',
      firmware: 'EC20CEFAGR08A03M4G',
      last_at_port: 'COM17',
      last_seen_ms: 111,
      created_ms: 1,
    });
    h.store.addDevice({
      imei: IMEI_B,
      display_name: 'EC20 尾号9999',
      phone_number: null,
      firmware: null,
      last_at_port: null,
      last_seen_ms: 0,
      created_ms: 2,
      enabled: 0,
    });

    // 服务从未 start：列表只读 D1 store，绝不依赖活动串口
    const views = h.service.listDevices();
    expect(h.transports).toHaveLength(0);
    expect(views).toEqual([
      {
        imeiMasked: '***********0123',
        displayName: '办公室 EC20',
        phoneNumber: '13800138000',
        phoneSource: 'cnum',
        simIdentity: null,
        firmware: 'EC20CEFAGR08A03M4G',
        lastAtPort: 'COM17',
        lastSeenMs: 111,
        enabled: true,
        recordingEnabled: true,
      },
      {
        imeiMasked: maskImei(IMEI_B),
        displayName: 'EC20 尾号9999',
        phoneNumber: null,
        phoneSource: null,
        simIdentity: null,
        firmware: null,
        lastAtPort: null,
        lastSeenMs: 0,
        enabled: false,
        recordingEnabled: true,
      },
    ]);
    // 红线：完整 IMEI 绝不跨 IPC（JSON 化后也不许出现）
    const wire = JSON.stringify(views);
    expect(wire).not.toContain(IMEI);
    expect(wire).not.toContain(IMEI_B);
  });

  it('空库 → 空数组（不编造设备）', () => {
    const h = createHarness();
    expect(h.service.listDevices()).toEqual([]);
  });

  it('运行/停止后列表保持可读（stop 不影响已登记设备）', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.stop();
    expect(h.service.listDevices().map((v) => v.imeiMasked)).toEqual(['***********0123']);
  });

  it('store 读取失败 → 抛出由 IPC 层收敛为 {ok:false,devices:[],error}', () => {
    const h = createHarness();
    h.store.failList = new Error('database is locked');
    expect(() => h.service.listDevices()).toThrow('database is locked');
  });
});

/* ============================== P1-2 缺席轮询 / 系统恢复 ============================== */

describe('absent 低成本重新发现（模块后插入可自动连上）', () => {
  it('每 absentPollMs 重新枚举一次且不消耗重连预算；插入后自动 ready', async () => {
    const h = createHarness({
      lists: [[], [], [{ path: 'COM31', pnpId: AT_PNP }]],
      maxReinitAttempts: 1,
    });
    const first = await h.service.start();
    await flush();
    expect(first.state).toBe('absent');
    expect(h.listCalls).toHaveLength(1);
    expect(h.openCalls).toBe(0);
    expect(h.timer.pendingCount()).toBe(1);

    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(2);
    expect(h.service.getStatus().state).toBe('absent');
    expect(h.openCalls).toBe(0); // 缺席轮询只枚举，不开串口（低成本）
    expect(h.timer.pendingCount()).toBe(1); // 继续排下一次

    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(3);
    const status = h.service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.atPort).toBe('COM31');
    expect(h.transports).toHaveLength(1);
    expect(h.transports[0].commands).toEqual(INIT_COMMANDS);

    // 三次缺席轮询没有吃掉自动重连预算：maxReinitAttempts=1 时仍能进 needs-reinit 重试窗口
    h.lastTransport().emitError(new Error('device unplugged'));
    await flush();
    expect(h.service.getStatus().state).toBe('needs-reinit');
  });

  it('stop() 取消在途缺席轮询：不再枚举、无残留定时器', async () => {
    const h = createHarness({ lists: [[]] });
    const status = await h.service.start();
    await flush();
    expect(status.state).toBe('absent');
    expect(h.timer.pendingCount()).toBe(1);

    await h.service.stop();
    expect(h.timer.pendingCount()).toBe(0);
    const listed = h.listCalls.length;
    h.timer.advance(60_000);
    await flush();
    expect(h.listCalls.length).toBe(listed);
    expect(h.transports).toHaveLength(0);
    expect(h.service.getStatus().state).toBe('stopped');
  });

  it('手动 reconnect 取消在途缺席轮询（不重复枚举）', async () => {
    const h = createHarness({ lists: [[], [{ path: 'COM25', pnpId: AT_PNP }]] });
    await h.service.start();
    await flush();
    expect(h.service.getStatus().state).toBe('absent');

    const status = await h.service.reconnect();
    expect(status.state).toBe('ready');
    const listed = h.listCalls.length;
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls.length).toBe(listed);
  });

  it('absent 轮询去抖：每轮只枚举一次，已 absent 时不再 emit discovering/absent；stop 取消', async () => {
    const h = createHarness({
      lists: [[], [], [], [{ path: 'COM31', pnpId: AT_PNP }]],
    });
    const first = await h.service.start();
    await flush();
    expect(first.state).toBe('absent');
    // 首轮是 stopped→discovering→absent（结果确实变化，必须 emit）
    expect(h.states).toEqual(['discovering', 'absent']);

    // 第 1 轮缺席轮询：只枚举一次，状态保持 absent，零 emit
    h.states.length = 0;
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(2);
    expect(h.service.getStatus().state).toBe('absent');
    expect(h.states).toEqual([]);

    // 第 2 轮缺席轮询：同样零 emit
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(3);
    expect(h.states).toEqual([]);

    // 第 3 轮发现模块插入：结果变化才 emit（absent→connecting→ready，无 discovering）
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(4);
    expect(h.service.getStatus().state).toBe('ready');
    expect(h.states).toEqual(['connecting', 'ready']);

    // stop 取消：不再枚举、无残留定时器
    await h.service.stop();
    const listed = h.listCalls.length;
    h.timer.advance(60_000);
    await flush();
    expect(h.listCalls).toHaveLength(listed);
    expect(h.timer.pendingCount()).toBe(0);
  });
});

/* ============================== 错误态自动重新发现（重连耗尽后重插自愈） ============================== */

describe('error 态低成本重新发现（reinit 耗尽不是终点）', () => {
  /**
   * 把服务推到 reinit 耗尽：ready → 串口错误 → 每次自动重连打开都失败。
   * 返回时 state=error / lastErrorCode=reinit-exhausted，且恢复轮询已排定。
   */
  async function exhaustReinit(h: ReturnType<typeof createHarness>, attempts: number): Promise<void> {
    h.lastTransport().emitError(new Error('EC20 unplugged'));
    await flush();
    expect(h.service.getStatus().state).toBe('needs-reinit');
    h.setFailOpens(99);
    for (let i = 0; i < attempts; i += 1) {
      h.timer.advance(1_000 * 2 ** i);
      await flush();
    }
    expect(h.service.getStatus().state).toBe('error');
    expect(h.service.getStatus().lastErrorCode).toBe('reinit-exhausted');
    // 只留一颗恢复轮询：不是 reinit + absent 双定时器叠加
    expect(h.timer.pendingCount()).toBe(1);
  }

  it('断开→重试耗尽→error→重新插入→自动 ready；缺席期间保持 error 且不开串口', async () => {
    const h = createHarness({
      maxReinitAttempts: 2,
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }], // 初始连接
        [{ path: 'COM17', pnpId: AT_PNP }], // 重试 1（打开失败）
        [{ path: 'COM17', pnpId: AT_PNP }], // 重试 2（打开失败）
        [], // 恢复轮询 1：模块仍不在
        [], // 恢复轮询 2：模块仍不在
        [{ path: 'COM31', pnpId: AT_PNP }], // 重新插入
      ],
    });
    await h.service.start();
    await flush();
    expect(h.service.getStatus().state).toBe('ready');

    await exhaustReinit(h, 2);
    const errored = h.service.getStatus();
    expect(errored.lastError).toContain('自动重试上限');
    const openCallsAtError = h.openCalls; // 初始 1 次 + 两次失败重试
    const statesAtError = h.states.length;

    // 第 1 轮恢复：枚举到 0 端口 → 保持 error/reinit-exhausted，不 emit、不开串口
    h.setFailOpens(0);
    const listedAtError = h.listCalls.length;
    h.timer.advance(5_000);
    await flush();
    expect(h.listCalls).toHaveLength(listedAtError + 1);
    expect(h.service.getStatus().state).toBe('error');
    expect(h.service.getStatus().lastErrorCode).toBe('reinit-exhausted');
    expect(h.openCalls).toBe(openCallsAtError); // 未发现端口前绝不 open
    expect(h.states).toHaveLength(statesAtError); // 状态不变不抖动
    expect(h.timer.pendingCount()).toBe(1);

    // 第 2 轮恢复：仍缺席，继续诚实的 error
    h.timer.advance(5_000);
    await flush();
    expect(h.service.getStatus().state).toBe('error');
    expect(h.service.getStatus().lastErrorCode).toBe('reinit-exhausted');
    expect(h.states).toHaveLength(statesAtError);
    expect(h.timer.pendingCount()).toBe(1);

    // 重新插入：恢复轮询发现新端口 → 自动重连 → ready（错误清空）
    h.timer.advance(5_000);
    await flush();
    const ready = h.service.getStatus();
    expect(ready.state).toBe('ready');
    expect(ready.atPort).toBe('COM31');
    expect(ready.lastError).toBeNull();
    expect(ready.lastErrorCode).toBeNull();
    expect(h.transports).toHaveLength(2);
    expect(h.transports[1].path).toBe('COM31');
    expect(h.transports[1].commands).toEqual(INIT_COMMANDS);
    // 只有 10s 刷新定时器，没有恢复轮询残留
    expect(h.timer.pendingCount()).toBe(1);
    await h.service.stop();
  });

  it('恢复轮询不叠加定时器；stop 取消恢复轮询且不再枚举', async () => {
    const h = createHarness({
      maxReinitAttempts: 1,
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM17', pnpId: AT_PNP }],
        [],
        [],
        [],
        [],
      ],
    });
    await h.service.start();
    await flush();
    await exhaustReinit(h, 1);

    // 连续缺席周期：每轮恰好一颗定时器（不叠加），状态保持 error
    for (let i = 0; i < 3; i += 1) {
      const listed = h.listCalls.length;
      h.timer.advance(5_000);
      await flush();
      expect(h.listCalls).toHaveLength(listed + 1);
      expect(h.service.getStatus().state).toBe('error');
      expect(h.timer.pendingCount()).toBe(1);
    }

    const listedBeforeStop = h.listCalls.length;
    await h.service.stop();
    expect(h.timer.pendingCount()).toBe(0);
    h.timer.advance(60_000);
    await flush();
    expect(h.listCalls).toHaveLength(listedBeforeStop);
    expect(h.service.getStatus().state).toBe('stopped');
  });

  it('手动 reconnect 取消恢复轮询（不重复枚举），成功后只剩刷新定时器', async () => {
    const h = createHarness({
      maxReinitAttempts: 1,
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM41', pnpId: AT_PNP }], // 手动 reconnect 的枚举
      ],
    });
    await h.service.start();
    await flush();
    await exhaustReinit(h, 1);

    h.setFailOpens(0);
    const status = await h.service.reconnect();
    await flush();
    expect(status.state).toBe('ready');
    expect(status.atPort).toBe('COM41');
    expect(h.timer.pendingCount()).toBe(1); // 只剩 refresh

    const listed = h.listCalls.length;
    h.timer.advance(5_000); // 原恢复轮询周期已过，不得再枚举
    await flush();
    expect(h.listCalls).toHaveLength(listed);
    expect(h.service.getStatus().state).toBe('ready');
  });

  it('恢复轮询期间枚举故障不取消恢复：如实更新错误并继续轮询', async () => {
    const h = createHarness({
      maxReinitAttempts: 1,
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM17', pnpId: AT_PNP }],
      ],
    });
    await h.service.start();
    await flush();
    await exhaustReinit(h, 1);
    h.setFailOpens(0);

    h.setListError(1);
    h.timer.advance(5_000);
    await flush();
    // 枚举本身故障也要如实报，但仍留在 error 态继续恢复（不是死状态）
    expect(h.service.getStatus().state).toBe('error');
    expect(h.service.getStatus().lastErrorCode).toBe('discovery');
    expect(h.service.getStatus().lastError).toContain('串口枚举失败');
    expect(h.transports).toHaveLength(1);
    expect(h.timer.pendingCount()).toBe(1);

    // 下一轮枚举恢复正常：自动连上
    h.timer.advance(5_000);
    await flush();
    expect(h.service.getStatus().state).toBe('ready');
    expect(h.transports).toHaveLength(2);
    expect(h.timer.pendingCount()).toBe(1);
    await h.service.stop();
  });
});

describe('系统恢复唤醒（powerMonitor resume 的服务面）', () => {
  it('wake() 在停止态是安全 no-op：不 throw、不枚举、不建连接', async () => {
    const h = createHarness();
    await expect(h.service.wake()).resolves.toMatchObject({ state: 'stopped' });
    expect(h.listCalls).toHaveLength(0);
    expect(h.transports).toHaveLength(0);
  });

  it('wake() 在运行中重新枚举/重连（睡眠后 COM 号可能变化）', async () => {
    const h = createHarness({
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM26', pnpId: AT_PNP }],
      ],
    });
    await h.service.start();
    const status = await h.service.wake();
    expect(status.state).toBe('ready');
    expect(h.transports).toHaveLength(2);
    expect(h.transports[1].path).toBe('COM26');
  });
});

/* ============================== P2 修复面 ============================== */

describe('P2-a：状态刷新包含 AT+CPIN?（拔 SIM 可见）', () => {
  it('SIM 拔出后 sim 变 null，且命令级错误不改写 ready（不是串口故障）', async () => {
    const h = createHarness();
    await h.service.start();
    expect(h.service.getStatus().sim).toBe('READY');

    h.responses.set('AT+CPIN?', ['+CME ERROR: 10']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.sim).toBeNull();
    expect(status.state).toBe('ready');
    expect(status.lastErrorCode).toBeNull();
  });
});

describe('P2-b：模块互换不得把旧设备身份配到新 IMEI 上', () => {
  it('重连开始即清空旧身份（connecting 中间态不暴露旧设备名/号码）', async () => {
    const h = createHarness({
      seed: { display_name: '办公室 EC20', phone_number: '13800138000' },
    });
    await h.service.start();
    expect(h.service.getStatus().displayName).toBe('办公室 EC20');

    h.deferNextOpen();
    h.responses.set('AT+GSN', [IMEI_B, 'OK']);
    h.lastTransport().emitError(new Error('device unplugged'));
    await flush();
    expect(h.service.getStatus().state).toBe('needs-reinit');

    h.timer.advance(1_000); // 退避到期 → 重新枚举 → connecting（open 被挂住）
    await flush();
    const mid = h.service.getStatus();
    expect(mid.state).toBe('connecting');
    expect(mid.imeiMasked).toBeNull();
    expect(mid.displayName).toBeNull();
    expect(mid.phone).toBeNull();

    h.releaseDeferredOpen();
    await flush();
    const status = h.service.getStatus();
    expect(status.state).toBe('ready');
    expect(status.imeiMasked).toBe(maskImei(IMEI_B));
    expect(status.displayName).toBe('EC20 尾号9999');
    expect(status.phone).toBeNull();
  });

  it('落库失败时不保留旧设备行（旧显示名/号码绝不串到新 IMEI）', async () => {
    const h = createHarness({
      seed: { display_name: '办公室 EC20', phone_number: '13800138000' },
    });
    await h.service.start();
    expect(h.service.getStatus().displayName).toBe('办公室 EC20');

    h.responses.set('AT+GSN', [IMEI_B, 'OK']);
    h.store.failUpsert = new Error('database is locked');
    h.lastTransport().emitError(new Error('device unplugged'));
    await flush();
    h.timer.advance(1_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.state).toBe('ready'); // 设备可用不因落库失败谎报故障
    expect(status.imeiMasked).toBe(maskImei(IMEI_B));
    expect(status.displayName).toBe('EC20 尾号9999'); // 新 IMEI 的尾号，不是旧设备名
    expect(status.displayName).not.toContain('办公室');
    expect(status.phone).toBeNull(); // 旧设备的号码不跟过来
    expect(status.lastErrorCode).toBe('persist');
    expect(status.lastError).toContain('落库失败');

    // 心跳落库同样失败也不会把旧行重新贴回来
    h.timer.advance(10_000);
    await flush();
    expect(h.service.getStatus().displayName).toBe('EC20 尾号9999');
    expect(h.service.getStatus().phone).toBeNull();
  });
});

describe('P2-c：stop() 后状态快照不暴露已停止设备', () => {
  it('停止即清空身份（IMEI/显示名/号码/端口/固件/SIM/信号/注册/lastSeen）', async () => {
    const h = createHarness();
    await h.service.start();
    expect(h.service.getStatus().displayName).toBe('EC20 尾号0123');

    await h.service.stop();
    const status = h.service.getStatus();
    expect(status.state).toBe('stopped');
    for (const key of [
      'imeiMasked',
      'displayName',
      'phone',
      'operator',
      'signal',
      'signalDbm',
      'registration',
      'registrationStat',
      'atPort',
      'firmware',
      'sim',
      'lastSeenMs',
    ] as const) {
      expect(status[key], `stop 后 ${key} 必须为 null`).toBeNull();
    }
  });
});

describe('P2-d：有界 IO 超时（驱动挂起不得让 connecting 永挂）', () => {
  it('串口枚举挂起：到时收敛为 error（io-timeout），不抛穿 start', async () => {
    const h = createHarness({ hangListTimes: 1, ioTimeoutMs: 3_000 });
    const pending = h.service.start();
    await flush();
    expect(h.service.getStatus().state).toBe('discovering');

    h.timer.advance(3_000);
    await flush();
    const status = await pending;
    expect(status.state).toBe('error');
    expect(status.lastErrorCode).toBe('io-timeout');
    expect(status.lastError).toContain('超时');
    expect(h.transports).toHaveLength(0);
    expect(h.timer.pendingCount()).toBe(0);
  });

  it('打开串口挂起：超时后按 needs-reinit 有界重来，最终 ready', async () => {
    const h = createHarness({ hangOpenTimes: 1, ioTimeoutMs: 3_000 });
    const pending = h.service.start();
    await flush();
    expect(h.service.getStatus().state).toBe('connecting');

    h.timer.advance(3_000);
    await flush();
    const first = await pending;
    expect(first.state).toBe('needs-reinit');
    expect(first.lastErrorCode).toBe('io-timeout');
    expect(first.lastError).toContain('超时');

    h.timer.advance(1_000);
    await flush();
    expect(h.service.getStatus().state).toBe('ready');
    expect(h.transports).toHaveLength(2);
  });

  it('超时后才成功的串口被立刻关闭（不把 COM 口永久占在手里）', async () => {
    const h = createHarness({ hangOpenTimes: 1, ioTimeoutMs: 3_000 });
    const pending = h.service.start();
    await flush();
    h.timer.advance(3_000);
    await flush();
    await pending;
    expect(h.transports[0].closeCalls).toBe(0); // 服务从未拿到句柄

    h.releaseHangingOpens(); // 迟到的 open 完成
    await flush();
    expect(h.transports[0].closeCalls).toBe(1);
  });
});

describe('P2-e：运行中串口意外关闭/错误 → needs-reinit → 重新枚举/重开/重放', () => {
  it('传输错误后换 COM 号重开并重放初始化；旧口不再收到任何命令', async () => {
    const h = createHarness({
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM29', pnpId: AT_PNP }],
      ],
    });
    await h.service.start();
    expect(h.service.getStatus().state).toBe('ready');

    h.lastTransport().emitError(new Error('serial port COM17 closed unexpectedly'));
    await flush();
    const broken = h.service.getStatus();
    expect(broken.state).toBe('needs-reinit');
    expect(broken.lastError).toContain('closed unexpectedly');
    expect(h.transports[0].closeCalls).toBe(1);

    h.timer.advance(1_000);
    await flush();
    expect(h.transports).toHaveLength(2);
    expect(h.transports[1].path).toBe('COM29');
    expect(h.transports[1].commands).toEqual(INIT_COMMANDS);
    expect(h.service.getStatus().state).toBe('ready');

    const staleCommands = h.transports[0].commands.length;
    h.timer.advance(10_000); // 刷新只许落在新口
    await flush();
    expect(h.transports[0].commands.length).toBe(staleCommands);
    expect(h.transports[1].commands).toContain('AT+CPIN?');
  });
});

describe('P2-g：ec20:reconnect 单飞（双击不并发跑两次尝试）', () => {
  it('并发 reconnect 共用一次枚举/打开；完成后闩释放', async () => {
    const h = createHarness({
      lists: [
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM17', pnpId: AT_PNP }],
        [{ path: 'COM17', pnpId: AT_PNP }],
      ],
    });
    await h.service.start();
    const listed = h.listCalls.length;
    const opened = h.openCalls;

    const [s1, s2] = await Promise.all([h.service.reconnect(), h.service.reconnect()]);
    await flush();

    expect(s1.state).toBe('ready');
    expect(s2.state).toBe('ready');
    expect(h.listCalls.length - listed).toBe(1);
    expect(h.openCalls - opened).toBe(1);
    expect(h.transports).toHaveLength(2);

    // 闩在完成时释放：下一次 reconnect 仍然生效
    const s3 = await h.service.reconnect();
    expect(s3.state).toBe('ready');
    expect(h.transports).toHaveLength(3);
  });
});

/* ============================== 边界守卫 ============================== */

describe('EC20 硬边界守卫（源码扫描）', () => {
  const SRC_ROOT = fileURLToPath(new URL('../../src/ec20', import.meta.url));

  function ec20Sources(): Array<{ rel: string; text: string }> {
    return fs
      .readdirSync(SRC_ROOT)
      .filter((f) => /\.(ts|js)$/.test(f))
      .map((f) => ({
        rel: f,
        text: stripComments(fs.readFileSync(path.join(SRC_ROOT, f), 'utf8')),
      }));
  }

  /** 注释里的「绝不硬编码 COM17」不是硬编码：与 store SQL 守卫同口径先剥注释。 */
  function stripComments(text: string): string {
    return text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
  }

  /**
   * AT 命令字面守卫只针对「会发命令」的模块（P0 引擎合法解析 +CMGS:）。
   * P1-S2b 起 smsOutbound.ts 是**唯一**允许发 AT+CMGS 的模块（见下方专项守卫）。
   */
  const COMMAND_MODULES = new Set([
    'discovery.ts',
    'serialTransport.ts',
    'status.ts',
    'service.ts',
    'smsInbound.ts',
    'smsOutbound.ts',
  ]);

  function importsOf(text: string): string[] {
    const out: string[] = [];
    const re = /^\s*import\s+(?:type\s+)?[^;\n]*?from\s+['"]([^'"]+)['"]/gm;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) out.push(m[1]);
    return out;
  }

  it('不 import adb/deviceIdentity/deviceMonitor/syncManager/callAudioService/scrcpyRunner/bootstrap/child_process', () => {
    const forbidden = /(^|\/)(adb|deviceIdentity|deviceMonitor|syncManager|callAudioService|scrcpyRunner|bootstrap|child_process)(\.js|\.ts|\/|$)/;
    const offenders: string[] = [];
    for (const { rel, text } of ec20Sources()) {
      for (const mod of importsOf(text)) {
        if (forbidden.test(mod)) offenders.push(`${rel} -> ${mod}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('源码里没有硬编码 COM 号 / adb 命令 / 第三方转发代理', () => {
    const offenders: string[] = [];
    for (const { rel, text } of ec20Sources()) {
      if (/COM\d{1,3}/.test(text)) offenders.push(`${rel}: COM 号硬编码`);
      if (/\badb\s+(devices|shell|start-server|kill-server)\b/.test(text)) {
        offenders.push(`${rel}: adb 调用`);
      }
      if (/lcm\.npaicu\.cn/.test(text)) offenders.push(`${rel}: 违规代理`);
    }
    expect(offenders).toEqual([]);
  });

  it('源码里没有 CFUN/usbcfg/QURCCFG 写、拨号或发短信命令字面', () => {
    const offenders: string[] = [];
    const forbidden: Array<{ name: string; re: RegExp }> = [
      { name: 'CFUN 写', re: /AT\+CFUN\s*=/i },
      { name: 'usbcfg 写', re: /AT\+QCFG\s*=\s*"usbcfg"/i },
      { name: 'QURCCFG 写', re: /AT\+QURCCFG\s*=\s*"urcport"\s*,/i },
      { name: '拨号 ATD', re: /\bATD[0-9+*#]/ },
    ];
    for (const { rel, text } of ec20Sources()) {
      if (!COMMAND_MODULES.has(rel)) continue;
      for (const f of forbidden) {
        if (f.re.test(text)) offenders.push(`${rel}: ${f.name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('P1-S2b：AT+CMGS 只允许出现在 smsOutbound.ts（且只拼数字长度，不拼号码/正文）', () => {
    const offenders: string[] = [];
    let outbound = '';
    for (const { rel, text } of ec20Sources()) {
      if (rel === 'smsOutbound.ts') {
        outbound = text;
        continue;
      }
      if (/AT\+CMGS/i.test(text)) offenders.push(`${rel}: 非出站模块出现 AT+CMGS`);
    }
    expect(offenders).toEqual([]);
    expect(outbound).toContain('AT+CMGS=');
    // 命令只允许 `AT+CMGS=${<数字长度>}` 形态：不得出现 AT+CMGS="号码" 之类注入面
    expect(outbound).not.toMatch(/AT\+CMGS\s*=\s*["'`]/);
    expect(outbound).toMatch(/AT\+CMGS=\$\{\s*[^}]*length[^}]*\}/i);
  });

  it('禁止写 devices/device_transports/device_names（既有 D1 SQL 守卫之外的文字面）', () => {
    const offenders: string[] = [];
    for (const { rel, text } of ec20Sources()) {
      if (/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(devices|device_transports|device_names)\b/i.test(text)) {
        offenders.push(`${rel}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
/* ============================== P1-S2b：出站短信控制器生命周期 ============================== */

class FakeOutboundController implements Ec20OutboundSmsController {
  starts = 0;
  disposed = 0;
  calls: Ec20SmsSendInput[] = [];
  result: Ec20SmsSendResult = { ok: true, outboxId: 'ctx-outbox', status: 'submitted', smsId: 1 };
  constructor(
    readonly ctx: Ec20OutboundSmsContext,
    private readonly startResult: () => Promise<void> = () => Promise.resolve(),
    private readonly onSend?: (input: Ec20SmsSendInput) => Promise<Ec20SmsSendResult>,
  ) {}
  start(): Promise<void> {
    this.starts += 1;
    return this.startResult();
  }
  sendSms(input: Ec20SmsSendInput): Promise<Ec20SmsSendResult> {
    this.calls.push(input);
    if (this.onSend) return this.onSend(input);
    return Promise.resolve(this.result);
  }
  dispose(): void {
    this.disposed += 1;
  }
}

describe('出站短信控制器：ready 装配 / sendSms 委派 / 未就绪信封 / stop 卸下', () => {
  it('ready 后按 D1 身份装配并 start（补发 pending）；sendSms 委派；stop dispose', async () => {
    const created: FakeOutboundController[] = [];
    const h = createHarness({
      createOutboundSms: (ctx) => {
        const c = new FakeOutboundController(ctx);
        created.push(c);
        return c;
      },
    });
    const status = await h.service.start();
    await flush();

    expect(status.state).toBe('ready');
    expect(created).toHaveLength(1);
    const c = created[0];
    expect(c.ctx.imei).toBe(IMEI);
    expect(c.ctx.displayName).toBe('EC20 尾号0123');
    expect(c.ctx.isAlive()).toBe(true);
    expect(c.starts).toBe(1);

    const input = { destination: '+8613900000000', text: 'Hello', outboxId: 'svc-1' };
    await expect(h.service.sendSms(input)).resolves.toEqual(c.result);
    expect(c.calls).toEqual([input]);

    await h.service.stop();
    expect(c.disposed).toBe(1);
    expect(c.ctx.isAlive()).toBe(false);
  });

  it('服务未 ready / 已停止：返回 failed 信封且保留 outboxId，绝不 reject', async () => {
    const h = createHarness();
    const before = await h.service.sendSms({ destination: '+8613900000000', text: 'Hi', outboxId: 'svc-2' });
    expect(before.ok).toBe(false);
    expect(before.outboxId).toBe('svc-2');
    expect(before.status).toBe('failed');
    expect(before.error).toMatch(/未就绪/);

    await h.service.start();
    await h.service.stop();
    const after = await h.service.sendSms({ destination: '+8613900000000', text: 'Hi', outboxId: 'svc-3' });
    expect(after.ok).toBe(false);
    expect(after.outboxId).toBe('svc-3');
  });

  it('控制器 sendSms 抛错：服务收敛成 {ok:false}，绝不抛进 IPC', async () => {
    const h = createHarness({
      createOutboundSms: (ctx) =>
        new FakeOutboundController(ctx, () => Promise.resolve(), () => Promise.reject(new Error('send boom'))),
    });
    await h.service.start();
    await flush();
    const res = await h.service.sendSms({ destination: '+8613900000000', text: 'Hi', outboxId: 'svc-4' });
    expect(res.ok).toBe(false);
    expect(res.outboxId).toBe('svc-4');
    expect(res.error).toContain('send boom');
    await h.service.stop();
  });

  it('工厂抛错 / start reject：ready 不被拖垮，错误经 onOutboundError 可见', async () => {
    const errors: string[] = [];
    const h = createHarness({
      createOutboundSms: () => {
        throw new Error('outbound wire boom');
      },
      onOutboundError: (e) => errors.push(e.message),
    });
    expect((await h.service.start()).state).toBe('ready');
    await flush();
    expect(errors).toContain('outbound wire boom');
    await h.service.stop();

    const errors2: string[] = [];
    const h2 = createHarness({
      createOutboundSms: (ctx) =>
        new FakeOutboundController(ctx, () => Promise.reject(new Error('outbound start boom'))),
      onOutboundError: (e) => errors2.push(e.message),
    });
    expect((await h2.service.start()).state).toBe('ready');
    await flush();
    expect(errors2).toContain('outbound start boom');
    await h2.service.stop();
  });

  it('初始化失败（QURCCFG 非 usbat）不装配出站控制器', async () => {
    let calls = 0;
    const h = createHarness({
      qurccfg: '+QURCCFG: "urcport",usbmodem',
      createOutboundSms: (ctx) => {
        calls++;
        return new FakeOutboundController(ctx);
      },
    });
    expect((await h.service.start()).state).toBe('error');
    expect(calls).toBe(0);
  });

  it('needs-reinit：旧出站控制器 dispose，新连接装配新控制器', async () => {
    const created: FakeOutboundController[] = [];
    const h = createHarness({
      createOutboundSms: (ctx) => {
        const c = new FakeOutboundController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);

    h.transports[0].emitError(new Error('usb unplugged'));
    await flush();
    expect(created[0].disposed).toBe(1);
    h.timer.advance(1_000);
    await flush();
    expect(created).toHaveLength(2);
    expect(created[1].starts).toBe(1);
    await h.service.stop();
  });
});

/* ============================== P1-S3a：通话控制器生命周期 ============================== */

function fakeCallState(): Ec20CallStateView {
  return {
    phase: 'idle',
    callId: null,
    callStatus: null,
    direction: null,
    number: null,
    startedAtMs: null,
    audio: 'off',
    recording: false,
    lastError: null,
    // S3b：终态投影（idle 仍保留；无终态为 null）
    terminalStatus: null,
    terminalReason: null,
    endMs: null,
  };
}

class FakeCallController implements Ec20CallController {
  starts = 0;
  disposed = 0;
  shutdownCalls = 0;
  shutdownLog: Array<{ reason?: string; timeoutMs?: number }> = [];
  events: UrcEvent[] = [];
  dials: Ec20CallDialInput[] = [];
  actions: string[] = [];
  state: Ec20CallStateView = fakeCallState();
  constructor(
    readonly ctx: Ec20CallContext,
    private readonly startResult: () => Promise<void> = () => Promise.resolve(),
    private readonly shutdownHook: {
      onShutdown?: () => Promise<void> | void;
    } = {},
  ) {}
  start(): Promise<void> {
    this.starts += 1;
    return this.startResult();
  }
  handleUrc(e: UrcEvent): Promise<void> {
    this.events.push(e);
    return Promise.resolve();
  }
  dial(input: Ec20CallDialInput): Promise<Ec20CallActionResult> {
    this.dials.push(input);
    this.actions.push('dial');
    return Promise.resolve({ ok: true, state: this.state });
  }
  answer(): Promise<Ec20CallActionResult> {
    this.actions.push('answer');
    return Promise.resolve({ ok: true, state: this.state });
  }
  reject(): Promise<Ec20CallActionResult> {
    this.actions.push('reject');
    return Promise.resolve({ ok: true, state: this.state });
  }
  hangup(): Promise<Ec20CallActionResult> {
    this.actions.push('hangup');
    return Promise.resolve({ ok: true, state: this.state });
  }
  getState(): Ec20CallStateView {
    return this.state;
  }
  async shutdown(options?: Ec20CallShutdownOptions): Promise<void> {
    this.disposed += 1;
    this.shutdownCalls += 1;
    this.shutdownLog.push({ reason: options?.reason, timeoutMs: options?.timeoutMs });
    await this.shutdownHook.onShutdown?.();
  }
  dispose(): Promise<void> {
    return this.shutdown({ reason: 'reinit' });
  }
}

describe('通话控制器：ready 装配 / URC 派发 / 动作委派 / stop 卸下', () => {
  it('ready 后按 D1 身份 + AT 口 pnpId 装配并 start；URC 派发；stop dispose 且不再派发', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    const status = await h.service.start();
    await flush();

    expect(status.state).toBe('ready');
    expect(created).toHaveLength(1);
    const c = created[0];
    expect(c.ctx.imei).toBe(IMEI);
    expect(c.ctx.displayName).toBe('EC20 尾号0123');
    expect(c.ctx.atPnpId).toBe(AT_PNP);
    expect(c.ctx.isAlive()).toBe(true);
    expect(c.starts).toBe(1);

    h.transports[0].emit('RING\r\n');
    await flush();
    expect(c.events.some((e) => e.urc === 'RING')).toBe(true);

    expect(h.service.getCallState()).toEqual(fakeCallState());
    await expect(h.service.dialCall({ number: '+8613900000000' })).resolves.toEqual({
      ok: true,
      state: fakeCallState(),
    });
    expect(c.dials).toEqual([{ number: '+8613900000000' }]);
    await h.service.answerCall();
    await h.service.rejectCall();
    await h.service.hangupCall();
    expect(c.actions).toEqual(['dial', 'answer', 'reject', 'hangup']);

    await h.service.stop();
    await flush();
    expect(c.disposed).toBe(1);
    expect(c.ctx.isAlive()).toBe(false);

    h.transports[0].emit('RING\r\n');
    await flush();
    expect(c.events.filter((e) => e.urc === 'RING')).toHaveLength(1);
  });

  it('getCallState / 动作信封原样转发终态投影（terminalStatus/reason/endMs）', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();

    const c = created[0];
    c.state = {
      ...fakeCallState(),
      terminalStatus: 'busy',
      terminalReason: 'remote-busy',
      endMs: 1_700_000_123_000,
    };

    const view = h.service.getCallState();
    expect(view.phase).toBe('idle');
    expect(view.callStatus).toBeNull();
    expect(view.terminalStatus).toBe('busy');
    expect(view.terminalReason).toBe('remote-busy');
    expect(view.endMs).toBe(1_700_000_123_000);

    // 动作信封同构：终态字段随 state 一起回给渲染层，不丢字段
    const res = await h.service.answerCall();
    expect(res.ok).toBe(true);
    expect(res.state.terminalStatus).toBe('busy');
    expect(res.state.terminalReason).toBe('remote-busy');
    expect(res.state.endMs).toBe(1_700_000_123_000);

    await h.service.stop();
  });

  it('未 ready / 已停止：通话动作返回失败信封，绝不 reject', async () => {
    const h = createHarness();
    const before = await h.service.answerCall();
    if (before.ok) throw new Error('期望失败信封，实际 ok:true');
    expect(before.error).toMatch(/未就绪|未启动|不可用/);
    expect(h.service.getCallState().phase).toBe('idle');

    await h.service.start();
    await h.service.stop();
    const after = await h.service.dialCall({ number: '+8613900000000' });
    expect(after.ok).toBe(false);
  });

  it('工厂抛错 / start reject：ready 不被拖垮，错误经 onCallError 可见', async () => {
    const errors: string[] = [];
    const h = createHarness({
      createCall: () => {
        throw new Error('call wire boom');
      },
      onCallError: (e) => errors.push(e.message),
    });
    expect((await h.service.start()).state).toBe('ready');
    await flush();
    expect(errors).toContain('call wire boom');
    const res = await h.service.answerCall();
    expect(res.ok).toBe(false);
    await h.service.stop();

    const errors2: string[] = [];
    const h2 = createHarness({
      createCall: (ctx) =>
        new FakeCallController(ctx, () => Promise.reject(new Error('call start boom'))),
      onCallError: (e) => errors2.push(e.message),
    });
    expect((await h2.service.start()).state).toBe('ready');
    await flush();
    expect(errors2).toContain('call start boom');
    await h2.service.stop();
  });

  it('初始化失败（非 usbat）不装配通话控制器', async () => {
    let calls = 0;
    const h = createHarness({
      qurccfg: '+QURCCFG: "urcport",usbmodem',
      createCall: (ctx) => {
        calls++;
        return new FakeCallController(ctx);
      },
    });
    expect((await h.service.start()).state).toBe('error');
    expect(calls).toBe(0);
  });

  it('needs-reinit：旧通话控制器 dispose，新连接装配新控制器', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);

    h.transports[0].emitError(new Error('usb unplugged'));
    await flush();
    expect(created[0].disposed).toBe(1);
    h.timer.advance(1_000);
    await flush();
    expect(created).toHaveLength(2);
    expect(created[1].starts).toBe(1);
    await h.service.stop();
  });

  it('service.stop 先 await 通话控制器 shutdown（quit 预算），再关串口', async () => {
    let closeAtShutdown = -1;
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx, undefined, {
          onShutdown: () => {
            closeAtShutdown = h.transports[0].closeCalls;
          },
        });
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);
    expect(h.transports[0].closeCalls).toBe(0);

    await h.service.stop();

    expect(closeAtShutdown).toBe(0); // shutdown 时串口仍开着（CHUP/QPCMV 才发得出去）
    expect(h.transports[0].closeCalls).toBe(1);
    expect(created[0].shutdownCalls).toBe(1);
    expect(created[0].shutdownLog[0].reason).toBe('quit');
    expect(h.service.getStatus().state).toBe('stopped');
  });

  it('service.stop 在控制器 shutdown 永不返回时仍有界返回并关串口', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx, undefined, {
          onShutdown: () => new Promise<void>(() => {}),
        });
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);

    const p = h.service.stop();
    await flush();
    expect(h.transports[0].closeCalls).toBe(0);
    h.timer.advance(5_000);
    await p;

    expect(h.transports[0].closeCalls).toBe(1);
    expect(h.service.getStatus().state).toBe('stopped');
  });

  it('needs-reinit 断线：先有界收尾通话控制器，再关串口', async () => {
    let closeAtShutdown = -1;
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx, undefined, {
          onShutdown: () => {
            closeAtShutdown = h.transports[0].closeCalls;
          },
        });
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);

    h.transports[0].emitError(new Error('usb gone'));
    await flush(20);

    expect(created[0].shutdownCalls).toBe(1);
    expect(created[0].shutdownLog[0].reason).toBe('reinit');
    expect(closeAtShutdown).toBe(0);
    expect(h.transports[0].closeCalls).toBe(1);
    await h.service.stop();
  });
});

/* ============================== 2026-11-25 SIM 身份 / 本机号码 ============================== */

describe('SIM 身份读取（QCCID/CIMI）与手工本机号码绑定', () => {
  it('初始化在 CPIN 后读 QCCID/CIMI；status 只暴露 kind+尾 4 位，完整值不跨 IPC', async () => {
    const h = createHarness();
    const status = await h.service.start();

    expect(status.state).toBe('ready');
    expect(h.transports[0].commands).toEqual(INIT_COMMANDS);
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phoneSource).toBeNull();
    expect(status.lastErrorCode).toBeNull();

    const wire = JSON.stringify(status);
    expect(wire).not.toContain(SIM_ICCID_A);
    expect(wire).not.toContain(SIM_IMSI_A);
  });

  it('QCCID 不支持时 CIMI 兜底（kind=imsi）；两者都不可读 → simIdentity=null 且 setSimPhone fail closed', async () => {
    const withImsi = createHarness({ qccid: ['ERROR'] });
    const imsiStatus = await withImsi.service.start();
    expect(imsiStatus.state).toBe('ready');
    expect(imsiStatus.simIdentity).toEqual({ kind: 'imsi', masked: 'IMSI ••••7890' });

    const none = createHarness({ qccid: ['ERROR'], cimi: ['ERROR'] });
    const status = await none.service.start();
    expect(status.state).toBe('ready');
    expect(status.simIdentity).toBeNull();
    expect(status.lastErrorCode).toBeNull(); // 信息类查询失败不是服务故障

    const res = await none.service.setSimPhone({ phone: '13800138000' });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/SIM/);
    expect(none.store.profiles.size).toBe(0);
  });

  it('设置/清空手工号码：绑定当前 SIM、归一号码、status 投影 sim-manual；不写设备号码', async () => {
    const h = createHarness();
    await h.service.start();

    const set = await h.service.setSimPhone({ phone: '+86 138-0013-8000' });
    expect(set.ok).toBe(true);
    if (set.ok) {
      expect(set.status.phone).toBe('13800138000');
      expect(set.status.phoneSource).toBe('sim-manual');
      expect(set.status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    }
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13800138000');
    // 手工号码绝不写 ec20_devices.phone_number（CNUM 缺失时 upsert 不带该字段）
    expect(h.store.upserts.every((u) => u.phoneNumber === undefined)).toBe(true);

    const clear = await h.service.setSimPhone({ phone: '   ' });
    expect(clear.ok).toBe(true);
    if (clear.ok) {
      expect(clear.status.phone).toBeNull();
      expect(clear.status.phoneSource).toBeNull();
    }
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBeNull();
    // 清空只清号码，不删 SIM 身份行（下次同卡仍认得）
    expect(h.store.profiles.get(SIM_ICCID_A)?.iccid).toBe(SIM_ICCID_A);
  });

  it('非法手工号码 fail loud 且不改动既有档案', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.setSimPhone({ phone: '13800138000' });

    for (const bad of ['abc', '13800138000;', '12', '123456789012345678901']) {
      const res = await h.service.setSimPhone({ phone: bad });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/格式/);
    }
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13800138000');
  });

  it('CNUM 后到覆盖显示（source=cnum），但不擦除已存的 SIM 档案', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });

    h.responses.set('AT+CNUM', ['+CNUM: "","+8613800138000",145', 'OK']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.phone).toBe('13800138000');
    expect(status.phoneSource).toBe('cnum');
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');
  });

  it('换卡：新 SIM 用新档案（旧档案保留）；换回后恢复旧号', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });

    h.responses.set('AT+QCCID', [`+QCCID: ${SIM_ICCID_B}`, 'OK']);
    h.responses.set('AT+CIMI', [SIM_IMSI_B, 'OK']);
    h.timer.advance(10_000);
    await flush();

    let status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••9999' });
    expect(status.phone).toBeNull();
    expect(status.phoneSource).toBeNull();
    // 旧 SIM 档案原样保留，新 SIM 不继承
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');

    await h.service.setSimPhone({ phone: '13700137000' });
    expect(h.service.getStatus().phone).toBe('13700137000');
    expect(h.service.getStatus().phoneSource).toBe('sim-manual');

    h.responses.set('AT+QCCID', [`+QCCID: ${SIM_ICCID_A}`, 'OK']);
    h.responses.set('AT+CIMI', [SIM_IMSI_A, 'OK']);
    h.timer.advance(10_000);
    await flush();
    status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13900139000');
    expect(status.phoneSource).toBe('sim-manual');
  });

  it('CNUM 可用时初始化先用 CNUM；手工档案仍可后设但显示仍归 CNUM', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    const status = await h.service.start();
    expect(status.phone).toBe('13800138000');
    expect(status.phoneSource).toBe('cnum');

    const set = await h.service.setSimPhone({ phone: '13900139000' });
    expect(set.ok).toBe(true);
    if (set.ok) {
      expect(set.status.phone).toBe('13800138000');
      expect(set.status.phoneSource).toBe('cnum');
    }
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');
  });

  it('ec20:list：在线设备投影有效号码/来源/脱敏身份；离线设备按 ICCID 档案兜底', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });

    h.store.addDevice({ imei: IMEI_B, iccid: SIM_ICCID_B, created_ms: 2 });
    h.store.setSimPhone({
      simKey: SIM_ICCID_B,
      kind: 'iccid',
      iccid: SIM_ICCID_B,
      imsi: SIM_IMSI_B,
      phoneNumber: '13700137000',
    });

    const views = h.service.listDevices();
    const online = views.find((v) => v.imeiMasked.endsWith('0123'))!;
    expect(online.phoneNumber).toBe('13900139000');
    expect(online.phoneSource).toBe('sim-manual');
    expect(online.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });

    const offline = views.find((v) => v.imeiMasked.endsWith('9999'))!;
    expect(offline.phoneNumber).toBe('13700137000');
    expect(offline.phoneSource).toBe('sim-manual');
    expect(offline.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••9999' });

    const wire = JSON.stringify(views);
    expect(wire).not.toContain(SIM_ICCID_A);
    expect(wire).not.toContain(SIM_ICCID_B);
    expect(wire).not.toContain(SIM_IMSI_A);
    expect(wire).not.toContain(SIM_IMSI_B);
  });

  it('通话控制器上下文拿到实时有效号码 getter（录音 owner 的唯一来源）', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });
    expect(created).toHaveLength(1);
    expect(created[0].ctx.getPhoneNumberOwner?.()).toBe('13900139000');
  });

  it('通话控制器上下文拿到录音开关 getter：内存设备行默认开，切换后立即生效', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      seed: { record_enabled: 1 },
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(true);
    expect(h.service.getStatus().recordingEnabled).toBe(true);

    const off = await h.service.setRecordingEnabled({ enabled: false });
    expect(off).toEqual({ ok: true, enabled: false });
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(false);
    expect(h.service.getStatus().recordingEnabled).toBe(false);

    await h.service.setRecordingEnabled({ enabled: true });
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(true);
  });

  it('内存设备行为 null（落库失败）时回读持久化 record_enabled=0 ⇒ fail closed，不默认开录', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      seed: { record_enabled: 0 },
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    h.store.failUpsert = new Error('db locked');
    const status = await h.service.start();
    await flush();
    expect(status.state).toBe('ready');
    expect(created).toHaveLength(1);
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(false);
    // 状态投影与通话链同一事实（不出现「UI 显示开、实际不录」）
    expect(h.service.getStatus().recordingEnabled).toBe(false);
  });

  it('内存设备行为 null 但持久化行 record_enabled=1 ⇒ 仍按持久化值允许录音（不是无脑 false）', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      seed: { record_enabled: 1 },
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    h.store.failUpsert = new Error('db locked');
    await h.service.start();
    await flush();
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(true);
  });

  it('内存设备行为 null 且持久化行不存在 ⇒ fail closed（不默认开录）', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    h.store.failUpsert = new Error('db locked');
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(false);
  });

  it('回读持久化录音开关失败 ⇒ fail closed（不把读取异常当成开启）', async () => {
    const created: FakeCallController[] = [];
    const h = createHarness({
      seed: { record_enabled: 1 },
      createCall: (ctx) => {
        const c = new FakeCallController(ctx);
        created.push(c);
        return c;
      },
    });
    h.store.failUpsert = new Error('db locked');
    h.store.failGetDevice = new Error('read failed');
    await h.service.start();
    await flush();
    expect(created).toHaveLength(1);
    expect(created[0].ctx.getRecordingEnabled?.()).toBe(false);
  });

  it('瞬态 QCCID ERROR（健康 SIM、IMSI 匹配）：身份不翻转，CNUM/设备号码/档案都不被清空', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });
    expect(h.store.getDevice(IMEI)?.phone_number).toBe('13800138000');

    // 下一轮 QCCID 与 CNUM 都 ERROR（健康 SIM 的瞬态读失败），CIMI 仍读到同一 IMSI。
    h.responses.set('AT+QCCID', ['ERROR']);
    h.responses.set('AT+CNUM', ['ERROR']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13800138000'); // 上次 CNUM 保留（未读取 ≠ 换号）
    expect(status.phoneSource).toBe('cnum');
    expect(h.store.getDevice(IMEI)?.phone_number).toBe('13800138000'); // 设备行不被清空
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');
    expect(h.store.profiles.has(SIM_IMSI_A)).toBe(false); // 不派生 IMSI 重复档案
  });

  it('瞬态 QCCID ERROR：ICCID 档案的手工号码仍是有效号码（录音 owner 不为 null）', async () => {
    const h = createHarness();
    await h.service.start();
    await h.service.setSimPhone({ phone: '13900139000' });

    h.responses.set('AT+QCCID', ['ERROR']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13900139000');
    expect(status.phoneSource).toBe('sim-manual');
  });

  it('初始化 QCCID 暂时 ERROR：沿用设备行上一 ICCID（不清 CNUM/设备号码），不误判换卡', async () => {
    const h = createHarness({
      qccid: ['ERROR'],
      seed: { iccid: SIM_ICCID_A, phone_number: '13800138000' },
    });
    h.store.profiles.set(SIM_ICCID_A, {
      sim_key: SIM_ICCID_A,
      sim_kind: 'iccid',
      iccid: SIM_ICCID_A,
      imsi: SIM_IMSI_A,
      phone_number: '13900139000',
      created_ms: 1,
      updated_ms: 1,
    });

    const status = await h.service.start();
    expect(status.state).toBe('ready');
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13800138000');
    expect(status.phoneSource).toBe('cnum');
    expect(h.store.getDevice(IMEI)?.phone_number).toBe('13800138000');
    expect(h.store.profiles.has(SIM_IMSI_A)).toBe(false);
  });

  it('初始化真换卡（设备行上一 ICCID ≠ 本次）：清旧 CNUM/设备号码，不借用旧档案', async () => {
    const h = createHarness({ seed: { iccid: SIM_ICCID_A, phone_number: '13800138000' } });
    h.store.profiles.set(SIM_ICCID_A, {
      sim_key: SIM_ICCID_A,
      sim_kind: 'iccid',
      iccid: SIM_ICCID_A,
      imsi: SIM_IMSI_A,
      phone_number: '13900139000',
      created_ms: 1,
      updated_ms: 1,
    });
    h.responses.set('AT+QCCID', [`+QCCID: ${SIM_ICCID_B}`, 'OK']);
    h.responses.set('AT+CIMI', [SIM_IMSI_B, 'OK']);

    const status = await h.service.start();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••9999' });
    expect(status.phone).toBeNull();
    expect(status.phoneSource).toBeNull();
    expect(h.store.getDevice(IMEI)?.phone_number).toBeNull();
    expect(h.store.getDevice(IMEI)?.iccid).toBe(SIM_ICCID_B);
    // 旧 SIM 档案原样保留，新 SIM 不继承
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');
  });

  it('刷新时 QCCID ERROR 但 CIMI 读到不同 IMSI：判为换卡并清旧 CNUM/设备号码', async () => {
    const h = createHarness({ cnum: ['+CNUM: "","+8613800138000",145', 'OK'] });
    await h.service.start();

    h.responses.set('AT+QCCID', ['ERROR']);
    h.responses.set('AT+CIMI', [SIM_IMSI_B, 'OK']);
    h.responses.set('AT+CNUM', ['ERROR']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'imsi', masked: 'IMSI ••••3210' });
    expect(status.phone).toBeNull();
    expect(h.store.getDevice(IMEI)?.phone_number).toBeNull();
  });

  it('ICCID 恢复可读：IMSI 兜底档案 alias 到 ICCID，不留重复/孤儿，号码不丢', async () => {
    const h = createHarness({ qccid: ['ERROR'] });
    await h.service.start();
    expect(h.service.getStatus().simIdentity).toEqual({ kind: 'imsi', masked: 'IMSI ••••7890' });
    await h.service.setSimPhone({ phone: '13900139000' });
    expect(h.store.profiles.has(SIM_IMSI_A)).toBe(true);

    h.responses.set('AT+QCCID', [`+QCCID: ${SIM_ICCID_A}`, 'OK']);
    h.timer.advance(10_000);
    await flush();

    const status = h.service.getStatus();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13900139000');
    expect(status.phoneSource).toBe('sim-manual');
    expect(h.store.profiles.has(SIM_IMSI_A)).toBe(false);
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13900139000');
  });

  it('启动时 ICCID 已可读：按 IMSI 找到旧 IMSI 兜底档案并 alias（跨启动不留孤儿）', async () => {
    const h = createHarness();
    h.store.profiles.set(SIM_IMSI_A, {
      sim_key: SIM_IMSI_A,
      sim_kind: 'imsi',
      iccid: null,
      imsi: SIM_IMSI_A,
      phone_number: '13600136000',
      created_ms: 1,
      updated_ms: 1,
    });

    const status = await h.service.start();
    expect(status.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    expect(status.phone).toBe('13600136000');
    expect(status.phoneSource).toBe('sim-manual');
    expect(h.store.profiles.has(SIM_IMSI_A)).toBe(false);
    expect(h.store.profiles.get(SIM_ICCID_A)?.phone_number).toBe('13600136000');
  });
});
