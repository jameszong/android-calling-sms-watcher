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

function makeHarness(opts: { health?: HealthChecker | null } = {}): Harness {
  const fake = makeDiscovery();
  const clock = { t: 1_000_000 };
  const events: RegistryEvent[] = [];
  const registry = new TransportRegistry({
    discovery: fake.discovery,
    repository,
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

  afterEach(() => {
    vi.restoreAllMocks();
  });
});
