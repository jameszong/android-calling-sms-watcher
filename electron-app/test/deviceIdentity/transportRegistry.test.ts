/**
 * T3b TransportRegistry 测试（依据任务书 T3 / 方案 §5/§6/§7/§12）。
 *
 * 零真机：
 *  - discovery（listRawTransports/listMdnsServices/readFingerprint）全部 vi.fn 可控；
 *  - health 为可选假函数；now() 注入固定时钟（每 tick 手动推进）；
 *  - repository 用 T2 同款 setTestDbPath 临时真实库（见文件头 mock electron），
 *    绝不开 %APPDATA% 生产库。
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-registry-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import * as repository from '../../src/deviceIdentity/deviceRepository.js';
import { TransportRegistry } from '../../src/deviceIdentity/transportRegistry.js';
import type {
  AdbDiscovery,
  FingerprintResult,
  ListMdnsResult,
  ListTransportsResult,
} from '../../src/deviceIdentity/adbDiscovery.js';
import type { DeviceFingerprint } from '../../src/deviceIdentity/identity.js';
import type {
  RawMdnsService,
  RawTransport,
  RawTransportState,
} from '../../src/deviceIdentity/adbParsers.js';
import type {
  HealthChecker,
  RegistryEvent,
  RegistryRepository,
  TickObservation,
  TickResult,
} from '../../src/deviceIdentity/transportRegistry.js';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function resetTables() {
  const db = openDb();
  db.exec('DELETE FROM device_sync_state; DELETE FROM device_transports; DELETE FROM devices;');
  db.close();
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const USB_A = 'R5CN90784DH';
const IP_A1 = '192.168.100.175:43013';
const MDNS_A = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp';
const PAIRING_A = 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp';

const USB_B = 'SMISOL12345';
const IP_B = '192.168.100.55:40001';
const MDNS_B = 'adb-SMISOL12345-Xy7Qw2._adb-tls-connect._tcp';

const FP_A: DeviceFingerprint = {
  serialno: USB_A,
  bootSerialno: USB_A,
  manufacturer: 'samsung',
  model: 'SM-G9880',
  androidId: 'c2b1b4a5f3407f29',
};
const FP_B: DeviceFingerprint = {
  serialno: USB_B,
  bootSerialno: USB_B,
  manufacturer: 'samsung',
  model: 'SM-G9880', // 同型号不同序列号
  androidId: 'aaaaaaaaaaaaaaaa',
};

function raw(serial: string, state: RawTransportState = 'device'): RawTransport {
  return { serial, state };
}
function mdns(name: string, endpoint: string | null): RawMdnsService {
  return { name, endpoint, state: endpoint === null ? 'pending' : 'resolved' };
}
const OK_LIST: ListTransportsResult = { ok: true, transports: [], reason: null };
const OK_MDNS: ListMdnsResult = { ok: true, services: [], reason: null };
function fpOk(fp: DeviceFingerprint): FingerprintResult {
  return { ok: true, fingerprint: fp, reason: null };
}

interface FakeDiscovery {
  discovery: AdbDiscovery;
  setTransports(t: RawTransport[]): void;
  setServices(s: RawMdnsService[]): void;
  setFingerprints(map: Record<string, DeviceFingerprint>): void;
  setFingerprintThrow(serial: string | null): void;
  fingerprintCalls: string[];
  listThrow: boolean;
}

function makeDiscovery(): FakeDiscovery {
  let transports: RawTransport[] = [];
  let services: RawMdnsService[] = [];
  let fps: Record<string, DeviceFingerprint> = {};
  let throwSerial: string | null = null;
  const self: FakeDiscovery = {
    fingerprintCalls: [],
    listThrow: false,
    setTransports(t) {
      transports = t;
    },
    setServices(s) {
      services = s;
    },
    setFingerprints(map) {
      fps = map;
    },
    setFingerprintThrow(serial) {
      throwSerial = serial;
    },
    discovery: {
      listRawTransports: vi.fn(async (): Promise<ListTransportsResult> => {
        if (self.listThrow) throw new Error('adb boom');
        return { ...OK_LIST, transports };
      }),
      listMdnsServices: vi.fn(async (): Promise<ListMdnsResult> => ({ ...OK_MDNS, services })),
      readFingerprint: vi.fn(async (serial: string): Promise<FingerprintResult> => {
        self.fingerprintCalls.push(serial);
        if (throwSerial !== null && serial === throwSerial) throw new Error('fingerprint boom');
        const fp = fps[serial];
        return fp ? fpOk(fp) : { ok: false, fingerprint: null, reason: 'timeout' };
      }),
    },
  };
  return self;
}

interface Harness {
  fake: FakeDiscovery;
  registry: TransportRegistry;
  events: RegistryEvent[];
  clock: { t: number };
  tick(): Promise<TickResult>;
}

function makeHarness(
  opts: { health?: HealthChecker | null; repository?: RegistryRepository } = {},
): Harness {
  const fake = makeDiscovery();
  const clock = { t: 1_000_000 };
  const events: RegistryEvent[] = [];
  const registry = new TransportRegistry({
    discovery: fake.discovery,
    repository: opts.repository ?? repository,
    now: () => clock.t,
    health: opts.health ?? null,
  });
  registry.on((e) => events.push(e));
  return {
    fake,
    registry,
    events,
    clock,
    async tick() {
      const r = await registry.tick();
      clock.t += 10_000; // 每 tick 推进 10s
      return r;
    },
  };
}

function typesOf(events: RegistryEvent[]): string[] {
  return events.map((e) => e.type);
}

beforeEach(() => {
  resetTables();
});

// ---------------------------------------------------------------------------
// a. USB+IP+mDNS 同指纹三行 → 折叠 1 台、active 是 USB
// ---------------------------------------------------------------------------

describe('T3b TransportRegistry', () => {
  it('a. USB+IP+mDNS 同指纹折叠成 1 台，active=USB', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A), raw(IP_A1), raw(MDNS_A)]);
    h.fake.setServices([mdns(MDNS_A, IP_A1)]);
    h.fake.setFingerprints({
      [USB_A]: FP_A,
      [IP_A1]: FP_A,
      [MDNS_A]: FP_A,
    });

    await h.tick();

    const devices = h.registry.listPhysicalDevices();
    expect(devices).toHaveLength(1);
    const d = devices[0];
    expect(d.canonicalId).toBe('android:R5CN90784DH');
    expect(d.online).toBe(true);
    expect(d.activeTransportSerial).toBe(USB_A);
    expect(d.confidence).toBe('high');

    // mdns 与 ip 同址 → 库里只有 2 条 transport（USB 一条 + 无线合并一条），
    // 无线规范 serial 偏好 mDNS 名，ip:port 在其 aliases 里。
    const wireless = d.transports.filter((t) => t.kind !== 'usb');
    expect(wireless).toHaveLength(1);
    expect(wireless[0].serial).toBe(MDNS_A);
    expect(wireless[0].aliases).toContain(IP_A1);
    expect(wireless[0].aliases).not.toContain(MDNS_A);

    expect(typesOf(h.events)).toEqual(['device-online']);
  });

  // -----------------------------------------------------------------------
  // b. connect ip:port 与 mdns 服务同 endpoint → 1 条 transport + aliases 两名
  // -----------------------------------------------------------------------

  it('b. ip:port 行与 mdns 服务同址 → 1 条 transport，aliases 含 mDNS 名', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(IP_A1)]);
    h.fake.setServices([mdns(MDNS_A, IP_A1)]);
    h.fake.setFingerprints({ [IP_A1]: FP_A });

    await h.tick();

    const d = h.registry.listPhysicalDevices()[0];
    expect(d.transports).toHaveLength(1);
    expect(d.transports[0].serial).toBe(IP_A1);
    expect(d.transports[0].aliases).toEqual([MDNS_A]);
    // mdns 名内嵌序列号预绑定了同一 canonical
    expect(d.canonicalId).toBe('android:R5CN90784DH');
  });

  // -----------------------------------------------------------------------
  // c. pairing 服务（不同端口）→ 不产生别名/不预绑定
  // -----------------------------------------------------------------------

  it('c. pairing 服务被忽略：无别名、无预绑定 transport', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(IP_A1)]);
    h.fake.setServices([
      mdns(MDNS_A, IP_A1),
      mdns(PAIRING_A, '192.168.100.175:39075'),
    ]);
    h.fake.setFingerprints({ [IP_A1]: FP_A });

    await h.tick();

    const d = h.registry.listPhysicalDevices()[0];
    const aliases = d.transports.flatMap((t) => t.aliases);
    expect(aliases).not.toContain(PAIRING_A);
    expect(repository.listTransports()).toHaveLength(1);
    // pairing 端口绝不入库
    expect(
      repository.listTransports().every((t) => t.endpoint !== '192.168.100.175:39075'),
    ).toBe(true);
  });

  // -----------------------------------------------------------------------
  // d. 端口轮换：旧 ip:port offline、新 ip:port 同指纹 → canonical 不变 +
  //    transport-changed（active 从旧端口切到新端口）
  // -----------------------------------------------------------------------

  it('d. 无线端口轮换：canonical 不变，发 transport-changed，旧端口标 offline', async () => {
    const PORT_A = '192.168.100.175:43013';
    const PORT_B = '192.168.100.175:51111';
    const h = makeHarness();
    h.fake.setTransports([raw(PORT_A)]);
    h.fake.setFingerprints({ [PORT_A]: FP_A, [PORT_B]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(PORT_A);

    h.events.length = 0;
    h.fake.setTransports([raw(PORT_B)]);
    const r2 = await h.tick();

    const devices = h.registry.listPhysicalDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].canonicalId).toBe('android:R5CN90784DH');
    expect(devices[0].online).toBe(true);
    expect(devices[0].activeTransportSerial).toBe(PORT_B);

    const changed = h.events.filter((e) => e.type === 'transport-changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      type: 'transport-changed',
      activeTransportSerial: PORT_B,
      previousTransportSerial: PORT_A,
    });
    // 端口轮换不是离线/上线抖动
    expect(typesOf(h.events)).not.toContain('device-offline');
    expect(typesOf(h.events)).not.toContain('device-online');
    // 旧端口行保留为 offline（不删除），新端口在线
    const rows = repository.listTransports('android:R5CN90784DH');
    const oldRow = rows.find((t) => t.transport_serial === PORT_A);
    const newRow = rows.find((t) => t.transport_serial === PORT_B);
    expect(oldRow?.state).toBe('offline');
    expect(newRow?.state).toBe('online');
    expect(r2.ok).toBe(true);
  });

  // -----------------------------------------------------------------------
  // e. unauthorized → pending，readFingerprint 不被调用
  // -----------------------------------------------------------------------

  it('e. unauthorized 卡 pending，不取指纹不入库不归属', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(IP_A1, 'unauthorized')]);
    // pairing 名也在：未授权时即便有名也不预绑定
    h.fake.setServices([mdns(MDNS_A, IP_A1)]);

    const r = await h.tick();

    expect(h.fake.discovery.readFingerprint).not.toHaveBeenCalled();
    expect(h.registry.listPhysicalDevices()).toHaveLength(0);
    const pending = h.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ transportSerial: IP_A1, reason: 'unauthorized' });
    expect(repository.listTransports()).toHaveLength(0);
    expect(r.pending.map((p) => p.reason)).toContain('unauthorized');
    expect(typesOf(h.events)).toEqual(['device-pending']);

    // 下 tick 仍 unauthorized：状态未变不重复发事件
    h.events.length = 0;
    await h.tick();
    expect(typesOf(h.events)).toEqual([]);

    // 授权后变 online
    h.events.length = 0;
    h.fake.setTransports([raw(IP_A1, 'device')]);
    h.fake.setFingerprints({ [IP_A1]: FP_A });
    await h.tick();
    expect(typesOf(h.events)).toEqual(['device-online']);
  });

  // -----------------------------------------------------------------------
  // f. serialno≠boot conflict → identity-conflict pending，不归属
  // -----------------------------------------------------------------------

  it('f. ro.serialno 与 ro.boot.serialno 冲突 → identity-conflict，不落 canonical', async () => {
    const h = makeHarness();
    const conflictFp: DeviceFingerprint = {
      serialno: USB_A,
      bootSerialno: 'OTHERBOOT999',
      manufacturer: 'samsung',
      model: 'SM-G9880',
      androidId: 'deadbeefdeadbeef',
    };
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: conflictFp });

    await h.tick();

    expect(h.registry.listPhysicalDevices()).toHaveLength(0);
    const pending = h.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0].reason).toBe('identity-conflict');
    // 冲突指纹不建设备行、不落 transport
    expect(repository.listDevices()).toHaveLength(0);
    expect(repository.listTransports()).toHaveLength(0);
  });

  // -----------------------------------------------------------------------
  // g. 两机同型号不同 serialno → 2 台
  // -----------------------------------------------------------------------

  it('g. 两台同型号不同序列号 → 2 台物理机，active 各自独立', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A), raw(USB_B), raw(IP_B)]);
    h.fake.setServices([mdns(MDNS_B, IP_B)]);
    h.fake.setFingerprints({ [USB_A]: FP_A, [USB_B]: FP_B, [IP_B]: FP_B });

    await h.tick();

    const devices = h.registry.listPhysicalDevices();
    expect(devices).toHaveLength(2);
    const ids = devices.map((d) => d.canonicalId).sort();
    expect(ids).toEqual(['android:R5CN90784DH', 'android:SMISOL12345']);
    const byId = new Map(devices.map((d) => [d.canonicalId, d]));
    expect(byId.get('android:R5CN90784DH')?.activeTransportSerial).toBe(USB_A);
    expect(byId.get('android:SMISOL12345')?.activeTransportSerial).toBe(USB_B);
  });

  // -----------------------------------------------------------------------
  // h. health false×2 不切、第 3 次切热备；无热备不切
  // ---------------------------------------------------------------------------

  it('h. health 连续 3 次 false 才切热备；无热备不切', async () => {
    // 场景 1：USB + IP 热备
    const h = makeHarness({
      health: vi.fn(async (serial: string) => serial !== USB_A),
    });
    h.fake.setTransports([raw(USB_A), raw(IP_A1)]);
    h.fake.setFingerprints({ [USB_A]: FP_A, [IP_A1]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);

    h.events.length = 0;
    await h.tick(); // 第 1 次 false
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);
    await h.tick(); // 第 2 次 false
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);
    expect(typesOf(h.events)).not.toContain('transport-changed');

    h.events.length = 0;
    await h.tick(); // 第 3 次 false → 切
    const dev = h.registry.listPhysicalDevices()[0];
    expect(dev.activeTransportSerial).toBe(IP_A1);
    const changed = h.events.filter((e) => e.type === 'transport-changed');
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({
      activeTransportSerial: IP_A1,
      previousTransportSerial: USB_A,
    });

    // 场景 2：只有 USB，无热备——3 次 false 也不切
    const h2 = makeHarness({
      health: vi.fn(async () => false),
    });
    h2.fake.setTransports([raw(USB_A)]);
    h2.fake.setFingerprints({ [USB_A]: FP_A });
    for (let i = 0; i < 4; i += 1) {
      await h2.tick();
    }
    const only = h2.registry.listPhysicalDevices()[0];
    expect(only.activeTransportSerial).toBe(USB_A);
    expect(typesOf(h2.events)).toEqual(['device-online']);
  });

  // -----------------------------------------------------------------------
  // i. 冻结中失败不切，解冻后切
  // -----------------------------------------------------------------------

  it('i. setFrozen 期间不切换只记 pending，解冻后下次 tick 补切', async () => {
    const h = makeHarness({
      health: vi.fn(async (serial: string) => serial !== USB_A),
    });
    h.fake.setTransports([raw(USB_A), raw(IP_A1)]);
    h.fake.setFingerprints({ [USB_A]: FP_A, [IP_A1]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);

    // 冻结期间 health 连续失败 1/2/3 次：到阈值也不切，只记 pending
    h.registry.setFrozen('android:R5CN90784DH', true);
    expect(h.registry.isFrozen('android:R5CN90784DH')).toBe(true);
    h.events.length = 0;
    await h.tick(); // 失败 1
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);
    await h.tick(); // 失败 2
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);
    expect(typesOf(h.events)).not.toContain('transport-changed');

    await h.tick(); // 失败 3：仍不切；解冻时应能拿到 pending 标志
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);
    const hadPending = h.registry.setFrozen('android:R5CN90784DH', false);
    expect(hadPending).toBe(true);

    h.events.length = 0;
    await h.tick(); // 解冻后立即补切
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(IP_A1);
    expect(typesOf(h.events)).toContain('transport-changed');
  });

  // -----------------------------------------------------------------------
  // j. 全 offline → device-offline；新端口回连同 canonical → device-online
  // -----------------------------------------------------------------------

  it('j. 全离线发 device-offline；新端口回连同 canonical 复用不新建', async () => {
    const PORT_A = '192.168.100.175:43013';
    const PORT_B = '192.168.100.175:52222';
    const h = makeHarness();
    h.fake.setTransports([raw(PORT_A)]);
    h.fake.setFingerprints({ [PORT_A]: FP_A, [PORT_B]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].canonicalId).toBe('android:R5CN90784DH');

    h.events.length = 0;
    h.fake.setTransports([raw(PORT_A, 'offline')]);
    await h.tick();
    expect(typesOf(h.events)).toEqual(['device-offline']);
    expect(h.registry.listPhysicalDevices()[0].online).toBe(false);
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBeNull();

    // 新端口回连：指纹相同 → 同一 canonical，只发 online（复用，不新建设备）
    h.events.length = 0;
    h.fake.setTransports([raw(PORT_B, 'device')]);
    await h.tick();
    const devices = h.registry.listPhysicalDevices();
    expect(devices).toHaveLength(1);
    expect(devices[0].canonicalId).toBe('android:R5CN90784DH');
    expect(devices[0].online).toBe(true);
    expect(devices[0].activeTransportSerial).toBe(PORT_B);
    expect(typesOf(h.events)).toEqual(['device-online']);
    expect(repository.listDevices()).toHaveLength(1);
  });

  // -----------------------------------------------------------------------
  // k. route_preference 改变 active；同级 last_seen 新者胜
  // -----------------------------------------------------------------------

  it('k. usb-only / wireless-only 改变 active；同级新出现者胜', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A), raw(IP_A1)]);
    h.fake.setFingerprints({ [USB_A]: FP_A, [IP_A1]: FP_A });
    await h.tick();
    const id = 'android:R5CN90784DH';
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);

    // wireless-only → 选无线
    repository.setRoutePreference(id, 'wireless-only');
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(IP_A1);

    // usb-only → 选回 USB
    repository.setRoutePreference(id, 'usb-only');
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);

    // 恢复默认，两条无线同级：后出现（connectedAt 更新）者胜
    repository.setRoutePreference(id, 'usb-first');
    const PORT_NEW = '192.168.100.175:53333';
    h.fake.setTransports([raw(USB_A), raw(IP_A1), raw(PORT_NEW)]);
    h.fake.setFingerprints({ [PORT_NEW]: FP_A });
    await h.tick(); // 先让新端口入库（此时同级 3 路无线里它最新，但 USB 仍 active）
    // 拔掉 USB → 同级无线按 connectedAt 新者胜
    h.fake.setTransports([raw(IP_A1), raw(PORT_NEW)]);
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(PORT_NEW);
  });

  // -----------------------------------------------------------------------
  // l. 连续两次相同 tick 不重复发 device-online
  // -----------------------------------------------------------------------

  it('l. 状态未变不重复发事件', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });

    await h.tick();
    h.events.length = 0;
    await h.tick();
    await h.tick();
    expect(typesOf(h.events)).toEqual([]);
    // 指纹缓存：重连形态不变不重复取
    expect(h.fake.fingerprintCalls).toEqual([USB_A]);
  });

  // -----------------------------------------------------------------------
  // m. discovery 抛错 tick 不炸
  // -----------------------------------------------------------------------

  it('m. listRawTransports reject/throw 时 tick 不抛、不误判全离线', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);

    h.events.length = 0;
    h.fake.listThrow = true;
    const r = await h.tick();
    expect(r.ok).toBe(false);
    expect(r.devicesOk).toBe(false);
    // 发现失败：不标离线、不发 device-offline、tick 不抛
    expect(typesOf(h.events)).toEqual([]);
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);

    // mdns 抛错同样不致命（直接 reject 分支）
    h.fake.listThrow = false;
    (h.fake.discovery.listMdnsServices as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async () => {
        throw new Error('mdns boom');
      },
    );
    const r2 = await h.tick();
    expect(r2.ok).toBe(true);
    expect(r2.mdnsOk).toBe(false);

    // readFingerprint 抛错也不炸 tick（按指纹缺失走 mdns 预绑定/pending）
    const h2 = makeHarness();
    h2.fake.setTransports([raw(IP_A1)]);
    h2.fake.setServices([mdns(MDNS_A, IP_A1)]);
    h2.fake.setFingerprintThrow(IP_A1);
    const r3 = await h2.tick();
    expect(r3.ok).toBe(true);
    expect(h2.registry.listPhysicalDevices()[0]?.canonicalId).toBe('android:R5CN90784DH');
  });

  // -----------------------------------------------------------------------
  // 附：on() 返回 unsubscribe；start/stop 定时器薄封装（假 timers）
  // -----------------------------------------------------------------------

  it('on() 返回 unsubscribe；start/stop 用注入 timers', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });

    const seen: RegistryEvent[] = [];
    const unsub = h.registry.on((e) => seen.push(e));
    await h.tick();
    expect(seen).toHaveLength(1);
    unsub();
    await h.tick();
    expect(seen).toHaveLength(1);

    const handles: Array<() => void> = [];
    const registry2 = new TransportRegistry({
      discovery: h.fake.discovery,
      repository,
      timers: {
        setInterval: (fn) => {
          handles.push(fn);
          return 1 as unknown as ReturnType<typeof setInterval>;
        },
        clearInterval: vi.fn(),
      },
    });
    registry2.start();
    registry2.start(); // 幂等
    expect(registry2.isRunning()).toBe(true);
    expect(handles).toHaveLength(1);
    registry2.stop();
    expect(registry2.isRunning()).toBe(false);
  });

  // -----------------------------------------------------------------------
  // n1. P1-1 仓储抛错不炸 tick（事件阶段读库失败 / 离线扫描写库失败）
  // -----------------------------------------------------------------------

  it('n1a. 事件阶段 listTransports 抛 BUSY：tick 不抛、不发离线、恢复后正常', async () => {
    // 包装真实仓储：只让“全量 listTransports()”（事件阶段那一路）在故障窗口抛错；
    // 带 canonicalId 的选路读取与其余函数全部透传真实临时库。
    let failEventList = false;
    const wrappedRepo: RegistryRepository = {
      ...repository,
      listTransports: vi.fn((canonicalId?: string | null) => {
        if (failEventList && canonicalId == null) throw new Error('BUSY');
        return repository.listTransports(canonicalId ?? undefined);
      }),
    };
    const h = makeHarness({ repository: wrappedRepo });
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);

    // tick2：事件阶段读库抛错（selectActive 带参读库不受影响）
    h.events.length = 0;
    failEventList = true;
    const r2 = await h.tick(); // 不 throw 即通过第一层
    expect(r2.ok).toBe(false);
    expect(r2.errors.join('\n')).toContain('事件阶段 listTransports 失败');
    expect(r2.errors.join('\n')).toContain('BUSY');
    // 故障 tick：事件整段跳过，既不发离线也不补发上线
    expect(typesOf(h.events)).not.toContain('device-offline');
    expect(typesOf(h.events)).not.toContain('device-online');
    // 库里 transport 没被翻成 offline（持久化在事件阶段之前，仍是 online）
    const rowDuring = repository
      .listTransports('android:R5CN90784DH')
      .find((t) => t.transport_serial === USB_A);
    expect(rowDuring?.state).toBe('online');

    // 第 3 tick 恢复：功能正常，状态仍是 online，不补发任何抖动事件
    failEventList = false;
    h.events.length = 0;
    const r3 = await h.tick();
    expect(r3.ok).toBe(true);
    expect(r3.errors).toHaveLength(0);
    expect(typesOf(h.events)).toEqual([]);
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);
  });

  it('n1b. 离线扫描 markTransportsOfflineExcept 抛错：tick resolve、不误发离线事件', async () => {
    let failOfflineScan = false;
    const wrappedRepo: RegistryRepository = {
      ...repository,
      markTransportsOfflineExcept: vi.fn((canonicalId: string, onlineSerials: readonly string[]) => {
        if (failOfflineScan) throw new Error('LOCKED');
        return repository.markTransportsOfflineExcept(canonicalId, onlineSerials);
      }),
    };
    const h = makeHarness({ repository: wrappedRepo });
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });
    await h.tick();
    expect(typesOf(h.events)).toEqual(['device-online']);

    // tick2：发现成功但设备从列表消失，离线扫描写库抛错
    h.events.length = 0;
    h.fake.setTransports([]);
    failOfflineScan = true;
    const r2 = await h.tick();
    expect(r2.ok).toBe(false);
    expect(r2.errors.join('\n')).toContain('离线扫描失败');
    expect(r2.errors.join('\n')).toContain('LOCKED');
    // 扫描失败不可信：绝不发 device-offline
    expect(typesOf(h.events)).not.toContain('device-offline');
    // 写库在抛错前未生效，transport 仍 online
    const row = repository
      .listTransports('android:R5CN90784DH')
      .find((t) => t.transport_serial === USB_A);
    expect(row?.state).toBe('online');

    // tick3 恢复出现：无离线/上线抖动，设备持续 online
    failOfflineScan = false;
    h.fake.setTransports([raw(USB_A)]);
    h.events.length = 0;
    const r3 = await h.tick();
    expect(r3.ok).toBe(true);
    expect(r3.errors).toHaveLength(0);
    expect(typesOf(h.events)).toEqual([]);
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);
  });

  // -----------------------------------------------------------------------
  // n2. P1-2 owner 冲突安全闸：先于 upsertDevice，不造空壳 canonical
  // -----------------------------------------------------------------------

  it('n2. 指纹指向 B 但 transport 已归属 A：identity-conflict，不建 B 空壳、归属不翻转', async () => {
    const A = 'android:AAAA1111';
    const B = 'android:BBBB2222';
    repository.upsertDevice(A, { confidence: 'high', identitySource: 'serialno' });
    repository.upsertTransport(IP_A1, A, 'wifi-ip', IP_A1, 'online');

    const h = makeHarness();
    // 无 mDNS 服务（无 serialHint 干扰）；同址读回的指纹属于另一台机 B
    h.fake.setTransports([raw(IP_A1)]);
    const fpB: DeviceFingerprint = {
      serialno: 'BBBB2222',
      bootSerialno: 'BBBB2222',
      manufacturer: 'google',
      model: 'Pixel-X',
      androidId: 'bbbbbbbbbbbbbbbb',
    };
    h.fake.setFingerprints({ [IP_A1]: fpB });

    const r = await h.tick();

    // 只发 identity-conflict 的 device-pending
    expect(typesOf(h.events)).toEqual(['device-pending']);
    const pendingEvt = h.events[0];
    expect(pendingEvt.type).toBe('device-pending');
    if (pendingEvt.type === 'device-pending') {
      expect(pendingEvt.reason).toBe('identity-conflict');
      expect(pendingEvt.transportSerial).toBe(IP_A1);
      expect(pendingEvt.canonicalId).toBeNull();
    }
    expect(r.pending.map((p) => p.reason)).toContain('identity-conflict');
    // 安全闸先于 upsertDevice：B 没有空壳行
    expect(repository.getDevice(B)).toBeNull();
    // 绝不为 B 发 device-online
    expect(typesOf(h.events)).not.toContain('device-online');
    // IP_A1 归属仍是 A（主键不被指纹翻转）
    expect(repository.getCanonicalByTransport(IP_A1)?.canonicalId).toBe(A);
    // B 不在本 tick 在线集
    expect(r.onlineCanonicalIds).not.toContain(B);
  });

  // -----------------------------------------------------------------------
  // n3. P2-1 pending offline 口径：离线清去重键，再 unauthorized 重新发
  // -----------------------------------------------------------------------

  it('n3. unauthorized→offline→unauthorized：离线不出现在 pending，回未授权重新发 pending', async () => {
    const IP_C = '192.168.77.7:40111';
    const h = makeHarness();

    h.fake.setTransports([raw(IP_C, 'unauthorized')]);
    await h.tick();
    expect(typesOf(h.events)).toEqual(['device-pending']);
    expect(h.registry.listPendingTransports()).toHaveLength(1);
    expect(h.registry.listPendingTransports()[0]).toMatchObject({
      transportSerial: IP_C,
      reason: 'unauthorized',
    });
    // 未授权期间不入库
    expect(repository.listTransports()).toHaveLength(0);

    // tick2 变 offline：pending 视图清空、不发事件
    h.events.length = 0;
    h.fake.setTransports([raw(IP_C, 'offline')]);
    await h.tick();
    expect(typesOf(h.events)).toEqual([]);
    expect(h.registry.listPendingTransports()).toHaveLength(0);

    // tick3 再 unauthorized：pendingByTransport 已清，必须重新发
    h.events.length = 0;
    h.fake.setTransports([raw(IP_C, 'unauthorized')]);
    await h.tick();
    expect(typesOf(h.events)).toEqual(['device-pending']);
    const pending = h.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0].reason).toBe('unauthorized');
  });

  // -----------------------------------------------------------------------
  // n4. P2-4 endpoint-only 同址换机（成员不连续）：必须重取指纹，不沿用旧 canonical
  // -----------------------------------------------------------------------

  it('n4. endpoint-only 同址换机（成员不连续）：下一 tick 重取指纹，owner 闸拦成 identity-conflict', async () => {
    // 同一 endpoint 的两种合法 serial 形态：裸 IPv4 与方括号 IPv4-mapped IPv6
    // （sameEndpoint 归一后判同址，但两者无任何共同成员名 → 成员不连续）。
    const EP_V4 = '192.168.50.99:37123';
    const EP_V6 = '[::ffff:192.168.50.99]:37123';
    const S1 = 'SERIALX001';
    const S2 = 'SERIALY002';
    const fp1: DeviceFingerprint = {
      serialno: S1,
      bootSerialno: S1,
      manufacturer: 'oneplus',
      model: 'OP1',
      androidId: '1111111111111111',
    };
    const fp2: DeviceFingerprint = {
      serialno: S2,
      bootSerialno: S2,
      manufacturer: 'oneplus',
      model: 'OP1',
      androidId: '2222222222222222',
    };

    const h = makeHarness();

    // tick1：v4 形态落定 S1
    h.fake.setTransports([raw(EP_V4)]); // 全程无 mDNS 服务：纯 endpoint-only
    h.fake.setFingerprints({ [EP_V4]: fp1 });
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].canonicalId).toBe(`android:${S1}`);
    expect(repository.getCanonicalByTransport(EP_V4)?.canonicalId).toBe(`android:${S1}`);
    expect(h.fake.fingerprintCalls).toEqual([EP_V4]);

    // 同址的 v4-mapped-v6 形态此前已作为 S1 的另一条 transport 落过库（同一实体
    // 曾以两种地址形态出现）：owner 闸对 V6 的归属是 android:S1。
    repository.upsertTransport(EP_V6, `android:${S1}`, 'wifi-ip', EP_V6, 'offline');

    // tick2：同址换成 v4-mapped-v6 形态（实体换机），指纹 S2
    h.events.length = 0;
    h.fake.setTransports([raw(EP_V6)]);
    h.fake.setFingerprints({ [EP_V6]: fp2 });
    await h.tick();

    // 关键断言：成员不连续（仅同址）→ 指纹被重新取了一次，没有沿用 tick1 缓存
    expect(h.fake.fingerprintCalls).toEqual([EP_V4, EP_V6]);
    // 新指纹指向 S2，但同址主键已属 S1 → owner 闸拦为 identity-conflict pending
    const pending = h.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ transportSerial: EP_V6, reason: 'identity-conflict' });
    expect(typesOf(h.events)).toContain('device-pending');
    // 绝不默默把归属翻成 S2，也不造 S2 空壳
    expect(repository.getDevice(`android:${S2}`)).toBeNull();
    expect(repository.getCanonicalByTransport(EP_V4)?.canonicalId).toBe(`android:${S1}`);
  });

  // -----------------------------------------------------------------------
  // n7. P2 r2 endpoint-only 成员连续：同一 ip:port 连续多 tick 只取一次指纹，
  //     不走每 tick 重取，online 不抖动
  // -----------------------------------------------------------------------

  it('n7. endpoint-only 成员连续：连续 3 tick 只取 1 次指纹，始终 online 无抖动', async () => {
    const EP = '192.168.50.77:37123';
    const S1 = 'SERIALX001';
    const fp1: DeviceFingerprint = {
      serialno: S1,
      bootSerialno: S1,
      manufacturer: 'oneplus',
      model: 'OP1',
      androidId: '1111111111111111',
    };

    const h = makeHarness();
    h.fake.setTransports([raw(EP)]); // 全程无 mDNS：纯手动 connect IP 的真实场景
    h.fake.setFingerprints({ [EP]: fp1 });

    await h.tick();
    expect(h.fake.fingerprintCalls).toEqual([EP]);
    expect(h.registry.listPhysicalDevices()[0].canonicalId).toBe(`android:${S1}`);

    h.events.length = 0;
    await h.tick(); // tick2：同一 ip:port 成员连续
    await h.tick(); // tick3：仍连续

    // 指纹只在首个 tick 取过 1 次（r2 前是每 tick 一次）
    expect(h.fake.fingerprintCalls).toEqual([EP]);
    // 设备始终 online：无 offline/online 抖动
    expect(typesOf(h.events)).toEqual([]);
    const view = h.registry.listPhysicalDevices();
    expect(view).toHaveLength(1);
    expect(view[0].online).toBe(true);
    expect(view[0].canonicalId).toBe(`android:${S1}`);
    expect(view[0].activeTransportSerial).toBe(EP);
  });

  // -----------------------------------------------------------------------
  // n8. P2 r2 成员连续时指纹读取瞬时失败：已确认身份的设备不掉线
  //     （连续路径不再重取；另验证首次无缓存失败 → pending 而非误判离线）
  // -----------------------------------------------------------------------

  it('n8. endpoint-only 连续设备指纹读取瞬时失败不掉线；首次无缓存失败走 pending', async () => {
    const EP = '192.168.50.88:37123';
    const S1 = 'SERIALX001';
    const fp1: DeviceFingerprint = {
      serialno: S1,
      bootSerialno: S1,
      manufacturer: 'oneplus',
      model: 'OP1',
      androidId: '1111111111111111',
    };

    // 场景 1：成员连续 → 根本不重取，readFingerprint 之后“坏”了也不影响
    const h = makeHarness();
    h.fake.setTransports([raw(EP)]);
    h.fake.setFingerprints({ [EP]: fp1 });
    await h.tick();
    expect(h.fake.fingerprintCalls).toEqual([EP]);

    h.events.length = 0;
    h.fake.setFingerprints({}); // 后续任何读取都会返回 !ok（模拟 shell 超时）
    const r2 = await h.tick();
    const r3 = await h.tick();
    // 成员连续：连续 tick 不再发起指纹读取，调用次数不增长
    expect(h.fake.fingerprintCalls).toEqual([EP]);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);
    // 已确认身份的设备保持 online，绝不发 device-offline
    expect(typesOf(h.events)).toEqual([]);
    const view = h.registry.listPhysicalDevices();
    expect(view).toHaveLength(1);
    expect(view[0].online).toBe(true);
    expect(view[0].canonicalId).toBe(`android:${S1}`);
    expect(repository.listTransports(`android:${S1}`)[0]?.state).toBe('online');

    // 场景 2：首次（无任何历史缓存）读取就失败 → pending/resolving，同样不发离线。
    // 用独立 endpoint，避免与场景 1 同 it 内已落库的设备行互相干扰。
    const EP_FIRST = '192.168.50.89:37123';
    const h2 = makeHarness();
    h2.fake.setTransports([raw(EP_FIRST)]);
    h2.fake.setFingerprints({}); // 始终 !ok
    const r4 = await h2.tick();
    // 场景 1 的设备仍在库里（本 it 不 reset）；新 endpoint 首次失败不应落任何身份
    expect(
      h2.registry
        .listPhysicalDevices()
        .some((d) => d.transports.some((t) => t.serial === EP_FIRST)),
    ).toBe(false);
    const pending = h2.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ transportSerial: EP_FIRST, reason: 'resolving' });
    expect(r4.pending.map((p) => p.reason)).toContain('resolving');
    expect(typesOf(h2.events)).not.toContain('device-offline');
  });

  // -----------------------------------------------------------------------
  // n9. P2 r2 成员不连续重取失败：不沿用上一同址实体的身份，安全保守 pending
  // -----------------------------------------------------------------------

  it('n9. endpoint-only 同址成员不连续且重取失败：不沿用旧身份，维持 pending 并离线旧实体', async () => {
    const EP_V4 = '192.168.50.101:37123';
    const EP_V6 = '[::ffff:192.168.50.101]:37123';
    const S1 = 'SERIALX001';
    const fp1: DeviceFingerprint = {
      serialno: S1,
      bootSerialno: S1,
      manufacturer: 'oneplus',
      model: 'OP1',
      androidId: '1111111111111111',
    };

    const h = makeHarness();
    h.fake.setTransports([raw(EP_V4)]);
    h.fake.setFingerprints({ [EP_V4]: fp1 });
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);

    // tick2：同址成员不连续（换形态=疑似换实体），重取指纹返回 !ok（超时），
    // raw state 仍是 device。
    h.events.length = 0;
    h.fake.setTransports([raw(EP_V6)]);
    h.fake.setFingerprints({});
    const r2 = await h.tick();

    // 确实发起了重取
    expect(h.fake.fingerprintCalls).toEqual([EP_V4, EP_V6]);
    // 新形态没有可沿用身份（inheritPrev 对成员不连续不给缓存）→ pending
    const pending = h.registry.listPendingTransports();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ transportSerial: EP_V6, reason: 'resolving' });
    expect(r2.pending.map((p) => p.reason)).toContain('resolving');
    // 绝不沿用旧实体 S1 的身份（新指纹未证实前不能把 V6 归给 S1）
    expect(typesOf(h.events)).not.toContain('device-online');
    const v6Owner = repository.getCanonicalByTransport(EP_V6);
    expect(v6Owner?.canonicalId ?? null).not.toBe(`android:${S1}`);
  });

  // -----------------------------------------------------------------------
  // n5. P2-7① 多 tick 零 churn：mDNS 随机组变化不换主键、不发无谓事件
  // -----------------------------------------------------------------------

  it('n5. USB→仅无线且 mDNS 随机组逐 tick 变化：持久主键零 churn、事件无抖动', async () => {
    const MDNS_A2 = 'adb-R5CN90784DH-aaaaaa._adb-tls-connect._tcp';
    const MDNS_A3 = 'adb-R5CN90784DH-bbbbbb._adb-tls-connect._tcp';
    const id = 'android:R5CN90784DH';
    const h = makeHarness();
    h.fake.setFingerprints({ [USB_A]: FP_A, [IP_A1]: FP_A });

    // tick1：USB + 无线（mDNS 组 9vHkWu）
    h.fake.setTransports([raw(USB_A), raw(IP_A1)]);
    h.fake.setServices([mdns(MDNS_A, IP_A1)]);
    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].activeTransportSerial).toBe(USB_A);

    // tick2：只剩无线，mDNS 换随机组 aaaaaa（同 serial 同 endpoint）
    h.events.length = 0;
    h.fake.setTransports([raw(IP_A1)]);
    h.fake.setServices([mdns(MDNS_A2, IP_A1)]);
    await h.tick();

    // 允许且仅允许一次 USB→无线的合理 active 切换
    const changed1 = h.events.filter((e) => e.type === 'transport-changed');
    expect(changed1).toHaveLength(1);
    expect(changed1[0]).toMatchObject({
      type: 'transport-changed',
      activeTransportSerial: IP_A1,
      previousTransportSerial: USB_A,
    });
    expect(typesOf(h.events)).not.toContain('device-offline');
    expect(typesOf(h.events)).not.toContain('device-online');

    // tick3：随机组再变 bbbbbb——不得产生任何额外事件
    h.events.length = 0;
    h.fake.setServices([mdns(MDNS_A3, IP_A1)]);
    await h.tick();
    expect(typesOf(h.events)).toEqual([]);

    // 零 churn 汇总核验：主键集合恒定，只有 USB 与 ip:port 两行，随机组名从不入库
    const rows = repository.listTransports(id);
    expect(rows.map((r) => r.transport_serial).sort()).toEqual([IP_A1, USB_A]);
    expect(rows.find((r) => r.transport_serial === IP_A1)?.state).toBe('online');
    expect(rows.find((r) => r.transport_serial === USB_A)?.state).toBe('offline');
    expect(repository.getCanonicalByTransport(IP_A1)?.canonicalId).toBe(id);
    expect(repository.getCanonicalByTransport(MDNS_A2)).toBeNull();
    expect(repository.getCanonicalByTransport(MDNS_A3)).toBeNull();

    const view = h.registry.listPhysicalDevices();
    expect(view).toHaveLength(1);
    expect(view[0].online).toBe(true);
    expect(view[0].activeTransportSerial).toBe(IP_A1);
    // 带硬件锚点的形态变化不重取指纹（tick1 取过两次后不再取）
    expect(h.fake.fingerprintCalls).toEqual([USB_A, IP_A1]);
  });

  // -----------------------------------------------------------------------
  // n6. P2-7④ mDNS 暂时消失但 wifi-ip raw 仍在：不误判离线
  // -----------------------------------------------------------------------

  it('n6. mdns 列表暂时清空而 wifi-ip raw 行仍 device：设备保持 online、归属不变', async () => {
    const id = 'android:R5CN90784DH';
    const h = makeHarness();
    h.fake.setTransports([raw(IP_A1)]);
    h.fake.setServices([mdns(MDNS_A, IP_A1)]);
    h.fake.setFingerprints({ [IP_A1]: FP_A });

    await h.tick();
    expect(h.registry.listPhysicalDevices()[0].canonicalId).toBe(id);
    expect(h.registry.listPhysicalDevices()[0].online).toBe(true);

    // tick2：mDNS 服务消失，wifi-ip raw 行仍 state=device、指纹不变
    h.events.length = 0;
    h.fake.setServices([]);
    const r2 = await h.tick();

    expect(r2.ok).toBe(true);
    expect(typesOf(h.events)).toEqual([]); // 无离线、无重发上线
    expect(typesOf(h.events)).not.toContain('device-offline');
    const view = h.registry.listPhysicalDevices();
    expect(view).toHaveLength(1);
    expect(view[0].online).toBe(true);
    expect(view[0].canonicalId).toBe(id);
    expect(repository.getCanonicalByTransport(IP_A1)?.canonicalId).toBe(id);
    const row = repository.listTransports(id).find((t) => t.transport_serial === IP_A1);
    expect(row?.state).toBe('online');
    // r2：mDNS 消失后本 tick 虽无 mDNS 锚点，但 IP_A1 成员连续出现 → 吃缓存，
    // 不再每 tick 重取指纹（旧实现会多取一次）。
    expect(h.fake.fingerprintCalls).toEqual([IP_A1]);
  });

  // -----------------------------------------------------------------------
  // T4 r1. tick 在途重入合流闩：5s 定时器与手动 refresh 在慢 tick 交叠时，
  // 后来的 tick() 必须复用同一个在途 Promise，不重复打发现/指纹 shell。
  // -----------------------------------------------------------------------

  it('T4r1. tick 在途时连续两次 tick() 合流：发现只跑一轮、await 到同一 TickResult，落定后再 tick 开新一轮', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });

    // 第一次 listRawTransports 用手动 deferred 卡住，模拟慢 tick
    // （无线指纹 8s 超时未到，发现本身就被卡住的极端情形）。
    let resolveFirst!: (r: ListTransportsResult) => void;
    const firstList = new Promise<ListTransportsResult>((resolve) => {
      resolveFirst = resolve;
    });
    const listRaw = h.fake.discovery.listRawTransports as unknown as ReturnType<typeof vi.fn>;
    listRaw.mockImplementationOnce(() => firstList);

    // 连续两次 tick，不 await 第一次：第二次必须直接返回同一个在途 Promise，
    // 而不是重跑一轮 tick 或返回上一次结果快照。
    const p1 = h.registry.tick();
    const p2 = h.registry.tick();
    expect(p2).toBe(p1);
    expect(listRaw).toHaveBeenCalledTimes(1);

    // 放行在途 tick：两个调用方 await 到同一次 TickResult（引用相等）
    resolveFirst({ ...OK_LIST, transports: [raw(USB_A)] });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r2).toBe(r1);
    expect(r1.ok).toBe(true);
    // 合流期间没有多打任何发现 shell
    expect(listRaw).toHaveBeenCalledTimes(1);

    // 在途落定（finally 清位）后再 tick：必须发起新一轮发现
    const r3 = await h.registry.tick();
    expect(listRaw).toHaveBeenCalledTimes(2);
    expect(r3).not.toBe(r1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// T2-adb-rescan：start() 立即首帧 tick / 首发发现预算 10s 后续 5s / tick 观测回灌
// ---------------------------------------------------------------------------

describe('T2 start 首帧与发现预算、tick 观测', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeTimerStub() {
    const handlers: Array<() => void> = [];
    return {
      handlers,
      setInterval: (handler: () => void, _ms: number) => {
        handlers.push(handler);
        return handlers.length as unknown as ReturnType<typeof setInterval>;
      },
      clearInterval: (_handle: ReturnType<typeof setInterval>) => {
        /* 假表不需真清理 */
      },
    };
  }

  /** 起一个带假计时器的 registry；返回观测记录 */
  function makeStartHarness() {
    const fake = makeDiscovery();
    const timers = makeTimerStub();
    const observations: TickObservation[] = [];
    const registry = new TransportRegistry({
      discovery: fake.discovery,
      repository,
      now: () => 1_000,
      timers,
      observeTick: (o) => observations.push(o),
    });
    return { fake, timers, observations, registry };
  }

  it('start() 同步发起首帧 tick（不等 5s 定时器），且首发发现预算=10s', async () => {
    const h = makeStartHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });
    const listRaw = h.fake.discovery.listRawTransports as unknown as ReturnType<typeof vi.fn>;
    const listMdns = h.fake.discovery.listMdnsServices as unknown as ReturnType<typeof vi.fn>;

    h.registry.start(5000, 10_000);
    // 首帧在 start() 同步路径上就已发起（setInterval 前）：桩计时器未被调用前也已发起
    expect(listRaw).toHaveBeenCalledTimes(1);
    expect(listRaw.mock.calls[0][0]).toBe(10_000);
    expect(listMdns.mock.calls[0][0]).toBe(10_000);
    // 定时器照常挂上（常态 5s）
    expect(h.timers.handlers.length).toBe(1);
    // 落定后定时器 tick：常态路径不传预算（发现层保持 5s 缺省值，未被改坏）
    await h.registry.tick(); // 等首帧落定（合流复用，不新增发现）
    expect(listRaw).toHaveBeenCalledTimes(1);
    h.timers.handlers[0]();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(listRaw).toHaveBeenCalledTimes(2);
    expect(listRaw.mock.calls[1][0]).toBeUndefined();
    expect(listMdns.mock.calls[1][0]).toBeUndefined();
  });

  it('start() 重入保护：已启动再 start() 不重复挂定时器也不立即重 tick', async () => {
    const h = makeStartHarness();
    const listRaw = h.fake.discovery.listRawTransports as unknown as ReturnType<typeof vi.fn>;
    h.registry.start(5000, 10_000);
    await h.registry.tick();
    expect(listRaw).toHaveBeenCalledTimes(1);
    h.registry.start(5000, 10_000);
    expect(h.timers.handlers.length).toBe(1);
    expect(listRaw).toHaveBeenCalledTimes(1);
  });

  it('runTick 落定回灌观测：devicesOk/mdnsCount/onlineCount 与库表口径一致；观测抛错不炸 tick', async () => {
    const fake = makeDiscovery();
    fake.setTransports([raw(USB_A)]);
    fake.setFingerprints({ [USB_A]: FP_A });
    const thrower = new TransportRegistry({
      discovery: fake.discovery,
      repository,
      now: () => 1_000,
      observeTick: () => {
        throw new Error('observer boom');
      },
    });
    // 观测抛错被 registryHost 纪律性吞掉：tick 正常返回
    const r = await thrower.tick();
    expect(r.ok).toBe(true);
    expect(r.onlineCanonicalIds).toEqual([`android:${USB_A}`]);

    const obs: TickObservation[] = [];
    const ok = new TransportRegistry({
      discovery: fake.discovery,
      repository,
      now: () => 1_000,
      observeTick: (o) => obs.push(o),
    });
    await ok.tick();
    expect(obs[0]).toEqual({
      devicesOk: true,
      devicesFailReason: null,
      deviceCount: 1,
      mdnsCount: 0,
      onlineCount: 1,
    });
    // devices 路失败：结构化原因回灌（供 UI 诊断），不是「空表」
    fake.listThrow = true;
    await ok.tick();
    expect(obs[1]).toMatchObject({ devicesOk: false, devicesFailReason: 'exec-failed', deviceCount: 0, onlineCount: 0 });
    // devices 成功但全空：空表观测（自动 rescan 计数输入）
    fake.listThrow = false;
    fake.setTransports([]);
    await ok.tick();
    expect(obs[2]).toMatchObject({ devicesOk: true, deviceCount: 0, mdnsCount: 0, onlineCount: 0 });
  });
});

// ---------------------------------------------------------------------------
// 2026-12-01 v2/A1：物理设备视图映射 devices.own_number2（设备页双号回显）
// ---------------------------------------------------------------------------

describe('T4 物理设备视图：双卡号码 ownNumber / ownNumber2', () => {
  it('listPhysicalDevices 映射两号；未配置为 null，写入后即时可见', async () => {
    const h = makeHarness();
    h.fake.setTransports([raw(USB_A)]);
    h.fake.setFingerprints({ [USB_A]: FP_A });
    await h.tick();

    const before = h.registry.listPhysicalDevices()[0];
    expect(before.ownNumber).toBeNull();
    expect(before.ownNumber2).toBeNull();

    repository.setOwnNumbers('android:R5CN90784DH', '15580082668', '13800138000');
    const after = h.registry.listPhysicalDevices()[0];
    expect(after.ownNumber).toBe('15580082668');
    expect(after.ownNumber2).toBe('13800138000');
  });
});
