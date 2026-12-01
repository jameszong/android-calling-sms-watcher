/**
 * T2 deviceRepository 仓储测试。
 *
 * 库的来源（严禁打开 %APPDATA% 生产库）：
 *  - vi.mock('electron') 把 app.getPath('userData') 指到本次专属临时目录，
 *    src/database.js 顶层 import electron 时即拿到 mock（模式同 test/ios/database.test.js）；
 *  - setTestDbPath 把 src/db/connection.ts（仓储使用的连接助手）也指到同一临时文件，
 *    保证 initDb() 建的表与仓储连接落在同一个库。
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 模式同 test/ios/database.test.js：mock 工厂在 database.js 被（动态）import 时
// 才惰性执行，届时本常量已初始化；database.js 顶层即 import electron，故它不能
// 出现在本文件顶部的静态 import 链里。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-db-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import {
  upsertDevice,
  getDevice,
  listDevices,
  updateFingerprint,
  bumpEpoch,
  setRoutePreference,
  touchSeen,
  upsertTransport,
  markTransportsOfflineExcept,
  listTransports,
  getCanonicalByTransport,
  getSyncState,
  upsertSyncState,
  mergeDevices,
  splitDevice,
  setOwnNumbers,
  findDeviceWithOwnNumbers,
  backfillOwnNumbersFromDisplayNames,
} from '../../src/deviceIdentity/deviceRepository.js';

// database.js 顶层 import electron，必须在 vi.mock 注册后动态引入。
// src/*.js 不在 tsconfig.include 内、无独立 .d.ts（CLAUDE.md 已述事实），
// 用 @ts-expect-error 压过 TS7016，值侧自行声明最小结构。
// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const DEV_A = 'android:R5CN90784DH';
const DEV_B = 'android:SMISOL12345';

/** 每个用例前清空三张新表（表结构保留，顺带反复验证幂等建表） */
function resetTables() {
  const db = openDb();
  db.exec('DELETE FROM device_sync_state; DELETE FROM device_transports; DELETE FROM devices;');
  db.close();
}

beforeEach(() => {
  resetTables();
});

// ---------------------------------------------------------------------------
// 建表幂等
// ---------------------------------------------------------------------------

describe('initDb 幂等（方案 §4.1）', () => {
  it('重复执行不报错且数据不丢（表/索引 IF NOT EXISTS）', () => {
    upsertDevice(DEV_A, { displayName: '主力机' });
    expect(() => dbMod.initDb()).not.toThrow();
    expect(() => dbMod.initDb()).not.toThrow();
    expect(getDevice(DEV_A)?.display_name).toBe('主力机');

    // 索引/表确实存在
    const db = openDb();
    const idx = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_device_transports_canonical'")
      .all() as Array<{ name: string }>;
    expect(idx).toHaveLength(1);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('devices','device_transports','device_sync_state')")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name).sort()).toEqual(['device_sync_state', 'device_transports', 'devices']);
    db.close();
  });

  it('devices 默认值：identity_epoch=0、route_preference=usb-first、时间戳落 ISO 串', () => {
    const d = upsertDevice(DEV_A);
    expect(d.identity_epoch).toBe(0);
    expect(d.route_preference).toBe('usb-first');
    expect(d.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(d.last_seen_at).toBe(d.created_at);
  });
});

// ---------------------------------------------------------------------------
// devices
// ---------------------------------------------------------------------------

describe('upsertDevice / getDevice / listDevices', () => {
  it('幂等：第二次 upsert 不新增行，未提供的字段不清空存量', () => {
    const d1 = upsertDevice(DEV_A, {
      displayName: '旧名',
      ownNumber: '13800000000',
      identitySource: 'serialno',
      confidence: 'high',
    });
    const d2 = upsertDevice(DEV_A, { confidence: 'high' });
    expect(d2.canonical_id).toBe(DEV_A);
    expect(d2.display_name).toBe('旧名');
    expect(d2.own_number).toBe('13800000000');
    expect(d2.identity_source).toBe('serialno');
    expect(listDevices()).toHaveLength(1);
    expect(d2.created_at).toBe(d1.created_at);
    // ISO 串字典序即时间序：updated_at 不得倒退
    expect(d2.updated_at! >= d1.updated_at!).toBe(true);
  });

  it('空 canonicalId 抛错；getDevice 不存在返回 null', () => {
    expect(() => upsertDevice('  ')).toThrow();
    expect(getDevice('android:nope')).toBeNull();
    expect(getDevice('unknown')).toBeNull();
  });

  it("sentinel（'unknown'）入参被归一为 null，不会污染展示字段", () => {
    const d = upsertDevice(DEV_A, { displayName: 'unknown', ownNumber: 'null' });
    expect(d.display_name).toBeNull();
    expect(d.own_number).toBeNull();
  });

  it('listDevices 按 last_seen_at 倒序', async () => {
    upsertDevice(DEV_A);
    await new Promise((r) => setTimeout(r, 12));
    upsertDevice(DEV_B);
    touchSeen(DEV_A);
    const list = listDevices();
    expect(list[0].canonical_id).toBe(DEV_A);
    expect(list).toHaveLength(2);
  });
});

describe('updateFingerprint 历史并集', () => {
  const sample1 = { serialno: 'R5CN90784DH', androidId: 'aaa1', manufacturer: 'samsung', model: 'SM-G9880' };
  const sample2 = { serialno: 'R5CN90784DH', androidId: 'bbb2', manufacturer: 'Samsung', model: ' sm-g9880 ' };

  it('两次不同指纹 → 序列号 1 个、androidId 2 个；同指纹再写两次集合不膨胀（幂等）', () => {
    upsertDevice(DEV_A);
    const d1 = updateFingerprint(DEV_A, sample1)!;
    const d2 = updateFingerprint(DEV_A, sample2)!;
    const fp2 = JSON.parse(d2.fingerprint_json!) as { serialnos: string[]; androidIds: string[] };
    expect(fp2.serialnos).toEqual(['R5CN90784DH']);
    expect(fp2.androidIds).toEqual(['aaa1', 'bbb2']);
    // 幂等：重复连写，JSON 字节级不变
    const jsonBefore = d2.fingerprint_json;
    const d3 = updateFingerprint(DEV_A, sample2)!;
    const d4 = updateFingerprint(DEV_A, sample2)!;
    expect(d3.fingerprint_json).toBe(jsonBefore);
    expect(d4.fingerprint_json).toBe(jsonBefore);
    expect(d1.canonical_id).toBe(DEV_A);
  });

  it("'unknown' 哨兵 serialno/androidId 不进集合", () => {
    upsertDevice(DEV_A);
    const d = updateFingerprint(DEV_A, { serialno: 'unknown', androidId: 'null', model: 'x' })!;
    const fp = JSON.parse(d.fingerprint_json!) as { serialnos: string[]; androidIds: string[] };
    expect(fp.serialnos).toEqual([]);
    expect(fp.androidIds).toEqual([]);
  });

  it('设备不存在返回 null（不隐式建设备）', () => {
    expect(updateFingerprint(DEV_B, sample1)).toBeNull();
    expect(getDevice(DEV_B)).toBeNull();
  });
});

describe('bumpEpoch / setRoutePreference / touchSeen', () => {
  it('bumpEpoch 单调：回退值被忽略，返回生效纪元；设备不存在抛错', () => {
    upsertDevice(DEV_A);
    expect(bumpEpoch(DEV_A, 1)).toBe(1);
    expect(bumpEpoch(DEV_A, 0)).toBe(1); // 不回退
    expect(bumpEpoch(DEV_A, 3)).toBe(3);
    expect(() => bumpEpoch('android:ghost', 1)).toThrow();
    expect(getDevice(DEV_A)?.identity_epoch).toBe(3);
  });

  it('setRoutePreference 白名单生效，非法值抛错', () => {
    upsertDevice(DEV_A);
    const d = setRoutePreference(DEV_A, 'usb-only');
    expect(d.route_preference).toBe('usb-only');
    // upsert 不回改偏好
    expect(upsertDevice(DEV_A, { routePreference: 'wireless-only' }).route_preference).toBe('usb-only');
    expect(() => setRoutePreference(DEV_A, 'bad' as never)).toThrow();
  });

  it('touchSeen 命中返回 true、未登记返回 false', () => {
    expect(touchSeen(DEV_A)).toBe(false);
    upsertDevice(DEV_A);
    expect(touchSeen(DEV_A)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// device_transports
// ---------------------------------------------------------------------------

describe('upsertTransport', () => {
  it('同 serial 重复不新增行，state/endpoint/last_seen 更新，first_seen 与 canonical 不变', async () => {
    upsertDevice(DEV_A);
    const t1 = upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    await new Promise((r) => setTimeout(r, 12));
    const t2 = upsertTransport('R5CN90784DH', 'android:OTHER', 'usb', null, 'offline');
    expect(t2.canonical_id).toBe(DEV_A); // 不允许经 upsert 改指
    expect(t2.first_seen_at).toBe(t1.first_seen_at);
    expect(t2.state).toBe('offline');
    expect(t2.last_seen_at).not.toBe(t1.last_seen_at);
    expect(listTransports()).toHaveLength(1);
  });

  it('缺 serial/canonical 或非法 state 抛错', () => {
    upsertDevice(DEV_A);
    expect(() => upsertTransport('', DEV_A, 'usb', null, 'online')).toThrow();
    expect(() => upsertTransport('s1', '', 'usb', null, 'online')).toThrow();
    expect(() => upsertTransport('s1', DEV_A, 'usb', null, 'bad' as never)).toThrow();
  });
});

describe('markTransportsOfflineExcept', () => {
  beforeEach(() => {
    upsertDevice(DEV_A);
    upsertDevice(DEV_B);
    // DEV_A：USB 在线 + mDNS 挂起 + IP 离线
    upsertTransport('usbA', DEV_A, 'usb', null, 'online');
    upsertTransport('mdnsA', DEV_A, 'wifi-mdns', null, 'pending');
    upsertTransport('ipA', DEV_A, 'wifi-ip', '10.0.0.1:1', 'offline');
    // DEV_B：在线
    upsertTransport('usbB', DEV_B, 'usb', null, 'online');
  });

  it('只标记该 canonical 下不在白名单的在线/挂起通道，不碰别的设备、不碰已离线', () => {
    const n = markTransportsOfflineExcept(DEV_A, ['usbA']);
    expect(n).toBe(1); // 仅 pending 的 mdnsA 被改
    const map = new Map(listTransports().map((t) => [t.transport_serial, t.state]));
    expect(map.get('usbA')).toBe('online');
    expect(map.get('mdnsA')).toBe('offline');
    expect(map.get('ipA')).toBe('offline');
    expect(map.get('usbB')).toBe('online'); // 别的设备不受影响
  });

  it('空白名单：该设备全部在线/挂起转离线，返回改标数', () => {
    const n = markTransportsOfflineExcept(DEV_A, []);
    expect(n).toBe(2);
    expect(listTransports(DEV_A).filter((t) => t.state !== 'offline')).toHaveLength(0);
    expect(listTransports(DEV_B)[0].state).toBe('online');
  });
});

describe('listTransports / getCanonicalByTransport', () => {
  it('可按 canonical 过滤；反查映射命中/未登记返回 null', () => {
    upsertDevice(DEV_A);
    upsertDevice(DEV_B);
    upsertTransport('usbA', DEV_A, 'usb', null, 'offline');
    upsertTransport('ipA', DEV_A, 'wifi-ip', '10.0.0.1:1', 'online');
    upsertTransport('usbB', DEV_B, 'usb', null, 'online');
    // 在线排前
    expect(listTransports(DEV_A).map((t) => t.transport_serial)).toEqual(['ipA', 'usbA']);
    expect(listTransports(DEV_A)).toHaveLength(2);
    expect(getCanonicalByTransport('ipA')?.canonicalId).toBe(DEV_A);
    expect(getCanonicalByTransport('usbB')?.transport.kind).toBe('usb');
    expect(getCanonicalByTransport('ghost')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// device_sync_state
// ---------------------------------------------------------------------------

describe('getSyncState / upsertSyncState', () => {
  it('upsert 幂等；last_android_id 取 max 只进不退；tick/completed 时间独立', async () => {
    upsertDevice(DEV_A);
    expect(getSyncState(DEV_A, 'sms')).toBeNull();
    const s1 = upsertSyncState(DEV_A, 'sms', { lastAndroidId: 100, tick: true });
    expect(s1.last_android_id).toBe(100);
    expect(s1.last_tick_at).toBeTruthy();
    expect(s1.completed_at).toBeNull();

    await new Promise((r) => setTimeout(r, 12));
    const s2 = upsertSyncState(DEV_A, 'sms', { lastAndroidId: 80, completed: true });
    expect(s2.last_android_id).toBe(100); // max，不回退
    expect(s2.completed_at).toBeTruthy();
    expect(s2.last_tick_at).toBe(s1.last_tick_at); // 本次不 tick，保持原值

    const s3 = upsertSyncState(DEV_A, 'sms', { lastAndroidId: 120, tick: true });
    expect(s3.last_android_id).toBe(120);
    expect(s3.completed_at).toBe(s2.completed_at); // 不传 completed 保持
    // 主键 (canonical,data_type)：同 sms 只有一行，calls 另一行
    upsertSyncState(DEV_A, 'calls', { lastAndroidId: 1 });
    expect(listDevices()).toHaveLength(1);
  });

  it('非法入参抛错', () => {
    upsertDevice(DEV_A);
    expect(() => upsertSyncState(' ', 'sms')).toThrow();
    expect(() => upsertSyncState(DEV_A, ' ')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// mergeDevices / splitDevice（T2 只做持久化原语）
// ---------------------------------------------------------------------------

describe('mergeDevices', () => {
  beforeEach(() => {
    upsertDevice(DEV_A, { displayName: '主力机', ownNumber: '13800000000', identitySource: 'serialno', confidence: 'high' });
    upsertDevice(DEV_B, { displayName: null, identitySource: 'fingerprint', confidence: 'medium' });
    // A 2 条、B 1 条 transport
    upsertTransport('usbA', DEV_A, 'usb', null, 'online');
    upsertTransport('mdnsA', DEV_A, 'wifi-mdns', null, 'offline');
    upsertTransport('ipB', DEV_B, 'wifi-ip', '10.0.0.9:9', 'online');
    updateFingerprint(DEV_A, { serialno: 'R5CN90784DH', androidId: 'aaa1' });
    updateFingerprint(DEV_B, { serialno: 'R5CN90784DH', androidId: 'bbb2', model: 'SM-G9880' });
    upsertSyncState(DEV_A, 'sms', { lastAndroidId: 5 });
  });

  it('B→A：3 条 transport 全挂 A、B 消失、指纹并集、字段目标优先、epoch 取 max', () => {
    bumpEpoch(DEV_A, 1);
    const r = mergeDevices(DEV_B, DEV_A);
    expect(r.repointedTransports).toBe(1);
    expect(r.merged).toBe(true);
    expect(getDevice(DEV_B)).toBeNull();
    const transports = listTransports(DEV_A);
    expect(transports).toHaveLength(3);
    expect(new Set(transports.map((t) => t.canonical_id))).toEqual(new Set([DEV_A]));
    expect(getCanonicalByTransport('ipB')?.canonicalId).toBe(DEV_A);
    const fp = JSON.parse(getDevice(DEV_A)!.fingerprint_json!) as { serialnos: string[]; androidIds: string[] };
    expect(fp.serialnos).toEqual(['R5CN90784DH']);
    expect(fp.androidIds.sort()).toEqual(['aaa1', 'bbb2']);
    const a = getDevice(DEV_A)!;
    expect(a.display_name).toBe('主力机'); // 目标优先
    expect(a.own_number).toBe('13800000000');
    expect(a.identity_source).toBe('serialno');
    expect(a.confidence).toBe('high');
    expect(a.identity_epoch).toBe(1);
  });

  it('目标字段为空时取 source 的非空字段；source 已不存在时空转返回 0（可重复执行）', () => {
    // A 无 display_name，换成 A→B 方向验证补字段
    const r1 = mergeDevices(DEV_A, DEV_B);
    expect(r1.repointedTransports).toBe(2);
    const b = getDevice(DEV_B)!;
    expect(b.display_name).toBe('主力机');
    expect(b.own_number).toBe('13800000000');
    // 再执行一次（A 已删）：不报错、0 改指
    const r2 = mergeDevices(DEV_A, DEV_B);
    expect(r2).toEqual({ repointedTransports: 0, merged: false });
    expect(listTransports(DEV_B)).toHaveLength(3);
  });

  it('目标不存在抛错；source===target 抛错', () => {
    expect(() => mergeDevices(DEV_B, 'android:ghost')).toThrow();
    expect(() => mergeDevices(DEV_A, DEV_A)).toThrow();
  });

  it('合并在单事务内：指纹为并集且重复执行幂等（再 merge 一个不存在源后指纹不变）', () => {
    mergeDevices(DEV_B, DEV_A);
    const jsonOnce = getDevice(DEV_A)!.fingerprint_json;
    mergeDevices('android:ghost2', DEV_A);
    expect(getDevice(DEV_A)!.fingerprint_json).toBe(jsonOnce);
  });
});

describe('splitDevice', () => {
  beforeEach(() => {
    upsertDevice(DEV_A, { identitySource: 'serialno', confidence: 'high' });
    upsertTransport('ipA', DEV_A, 'wifi-ip', '10.0.0.1:1', 'online');
    upsertTransport('usbA', DEV_A, 'usb', null, 'online');
  });

  it('把一条 transport 拆到新建 canonical：建设备 + 重指，反查返回新值', () => {
    const r = splitDevice('ipA', DEV_B, {
      displayName: '拆分机',
      identitySource: 'manual-merge',
      confidence: 'medium',
    });
    expect(r.created).toBe(true);
    expect(r.repointedTransport).toBe('ipA');
    expect(getCanonicalByTransport('ipA')?.canonicalId).toBe(DEV_B);
    expect(getCanonicalByTransport('usbA')?.canonicalId).toBe(DEV_A);
    const b = getDevice(DEV_B)!;
    expect(b.display_name).toBe('拆分机');
    expect(b.identity_source).toBe('manual-merge');
    expect(listTransports(DEV_A).map((t) => t.transport_serial)).toEqual(['usbA']);
    expect(listTransports(DEV_B).map((t) => t.transport_serial)).toEqual(['ipA']);
  });

  it('目标设备已存在：只重指不新建；transport 已在目标名下幂等空转', () => {
    upsertDevice(DEV_B);
    const r1 = splitDevice('ipA', DEV_B);
    expect(r1.created).toBe(false);
    const r2 = splitDevice('ipA', DEV_B);
    expect(r2.created).toBe(false);
    expect(getCanonicalByTransport('ipA')?.canonicalId).toBe(DEV_B);
  });

  it('未登记 transport 抛错', () => {
    expect(() => splitDevice('ghost', DEV_B)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2026-12-01 法院签收回执卡：devices.own_number（setOwnNumbers / 回填 / 手动兜底）
// ---------------------------------------------------------------------------

describe('本机号码 own_number（法院签收回执用）', () => {
  function clearOwnNumberFixtures() {
    const db = openDb();
    try {
      db.exec('DELETE FROM device_names; DELETE FROM device_transports; DELETE FROM devices;');
    } finally {
      db.close();
    }
  }

  function writeLegacyName(serial: string, displayName: string) {
    const db = openDb();
    try {
      db.prepare('INSERT OR REPLACE INTO device_names (serial, display_name) VALUES (?, ?)').run(
        serial,
        displayName,
      );
    } finally {
      db.close();
    }
  }

  beforeEach(() => {
    clearOwnNumberFixtures();
  });

  it('canonical 写入：归一后落 devices.own_number', () => {
    upsertDevice(DEV_A);
    const res = setOwnNumbers(DEV_A, '+86 155-8008-2668', undefined);
    expect(res).toEqual({
      ok: true,
      canonicalId: DEV_A,
      primary: '15580082668',
      secondary: null,
    });
    expect(getDevice(DEV_A)?.own_number).toBe('15580082668');
  });

  it('transport serial（sms.device_id 形态）→ 映射到 canonical 写入', () => {
    upsertDevice(DEV_A);
    upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    const res = setOwnNumbers('R5CN90784DH', '15580082668', undefined);
    expect(res.ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBe('15580082668');
  });

  it('非法号码（serial/字母）→ 结构化拒绝，不写入', () => {
    upsertDevice(DEV_A);
    const res = setOwnNumbers(DEV_A, 'R5CN90784DH', undefined);
    expect(res.ok).toBe(false);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
  });

  it('空串/null → 清空', () => {
    upsertDevice(DEV_A, { ownNumber: '15580082668' });
    expect(setOwnNumbers(DEV_A, '', undefined).ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
    upsertDevice(DEV_A, { ownNumber: '15580082668' });
    expect(setOwnNumbers(DEV_A, null, undefined).ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
  });

  it('未知设备 → {ok:false,error}', () => {
    const res = setOwnNumbers('android:NOT_EXIST', '15580082668', undefined);
    expect(res.ok).toBe(false);
  });

  it('启动回填：display_name 为手机号形态且 own_number 空 → 回填；二跑幂等', () => {
    upsertDevice(DEV_A);
    upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    writeLegacyName('R5CN90784DH', '15580082668');

    expect(backfillOwnNumbersFromDisplayNames()).toBe(1);
    expect(getDevice(DEV_A)?.own_number).toBe('15580082668');
    expect(backfillOwnNumbersFromDisplayNames()).toBe(0);
  });

  it('启动回填：非手机号形态（serial/设备名/座机）一律忽略', () => {
    upsertDevice(DEV_A);
    upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    writeLegacyName('R5CN90784DH', 'R5CN90784DH');
    expect(backfillOwnNumbersFromDisplayNames()).toBe(0);
    expect(getDevice(DEV_A)?.own_number).toBeNull();

    writeLegacyName('R5CN90784DH', '办公手机');
    expect(backfillOwnNumbersFromDisplayNames()).toBe(0);
    expect(getDevice(DEV_A)?.own_number).toBeNull();

    writeLegacyName('R5CN90784DH', '01012345678');
    expect(backfillOwnNumbersFromDisplayNames()).toBe(0);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
  });

  it('启动回填：已有 own_number 绝不覆盖（用户配置优先）', () => {
    upsertDevice(DEV_A, { ownNumber: '13900001111' });
    upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    writeLegacyName('R5CN90784DH', '15580082668');
    expect(backfillOwnNumbersFromDisplayNames()).toBe(0);
    expect(getDevice(DEV_A)?.own_number).toBe('13900001111');
  });
});

// ---------------------------------------------------------------------------
// 2026-12-01 v2/A1：devices.own_number2（双卡）与 setOwnNumbers 双号写口
// ---------------------------------------------------------------------------

describe('双卡本机号码 own_number2（法院签收回执 v2 / A1）', () => {
  function clearOwnNumberFixtures() {
    const db = openDb();
    try {
      db.exec('DELETE FROM device_names; DELETE FROM device_transports; DELETE FROM devices;');
    } finally {
      db.close();
    }
  }

  beforeEach(() => {
    clearOwnNumberFixtures();
  });

  it('initDb 建出 own_number2 列（幂等 CREATE + ALTER 后形状）', () => {
    const db = openDb();
    try {
      const cols = (db.prepare('PRAGMA table_info(devices)').all() as Array<{ name: string }>).map(
        (c) => c.name,
      );
      expect(cols).toContain('own_number');
      expect(cols).toContain('own_number2');
    } finally {
      db.close();
    }
  });

  it('canonical 写入两号：分别归一后落 own_number / own_number2', () => {
    upsertDevice(DEV_A);
    const res = setOwnNumbers(DEV_A, '+86 155-8008-2668', '138-0013-8000');
    expect(res).toEqual({
      ok: true,
      canonicalId: DEV_A,
      primary: '15580082668',
      secondary: '13800138000',
    });
    const d = getDevice(DEV_A)!;
    expect(d.own_number).toBe('15580082668');
    expect(d.own_number2).toBe('13800138000');
  });

  it('transport serial（sms.device_id 形态）→ 映射到 canonical 双号写入', () => {
    upsertDevice(DEV_A);
    upsertTransport('R5CN90784DH', DEV_A, 'usb', null, 'online');
    const res = setOwnNumbers('R5CN90784DH', '15580082668', '13800138000');
    expect(res.ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');
  });

  it('undefined = 不改该号：只写主号保留副号，只写副号保留主号', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13800138000');

    expect(setOwnNumbers(DEV_A, '13900139000', undefined).ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBe('13900139000');
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');

    expect(setOwnNumbers(DEV_A, undefined, '13700137000').ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBe('13900139000');
    expect(getDevice(DEV_A)?.own_number2).toBe('13700137000');
  });

  it('空串/null = 清空对应号（两号都可清空）', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13800138000');

    expect(setOwnNumbers(DEV_A, '', null).ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
    expect(getDevice(DEV_A)?.own_number2).toBeNull();
  });

  it('任一号码非法 → 结构化拒绝且两号都不写（先校验后落库）', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13800138000');

    const badPrimary = setOwnNumbers(DEV_A, 'R5CN90784DH', '13900139000');
    expect(badPrimary.ok).toBe(false);
    expect(getDevice(DEV_A)?.own_number).toBe('15580082668');
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');

    const badSecondary = setOwnNumbers(DEV_A, '13900139000', '****');
    expect(badSecondary.ok).toBe(false);
    expect(getDevice(DEV_A)?.own_number).toBe('15580082668');
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');
  });

  it('未知设备 / 空 key → {ok:false,error}', () => {
    expect(setOwnNumbers('android:NOT_EXIST', '15580082668', null).ok).toBe(false);
    expect(setOwnNumbers('', '15580082668', null).ok).toBe(false);
  });

  it('只写主号（secondary=undefined）保留副号', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13800138000');

    expect(setOwnNumbers(DEV_A, '13900139000', undefined)).toEqual({
      ok: true,
      canonicalId: DEV_A,
      primary: '13900139000',
      secondary: '13800138000',
    });
    expect(getDevice(DEV_A)?.own_number).toBe('13900139000');
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');

    expect(setOwnNumbers(DEV_A, '', undefined).ok).toBe(true);
    expect(getDevice(DEV_A)?.own_number).toBeNull();
    expect(getDevice(DEV_A)?.own_number2).toBe('13800138000');
  });

  it('findDeviceWithOwnNumbers：主号脏时返回副号（首个合法号）', () => {
    upsertDevice(DEV_A, { ownNumber: 'R5CN90784DH' }); // 主号脏（历史/异常）
    setOwnNumbers(DEV_A, undefined, '13800138000');

    const found = findDeviceWithOwnNumbers();
    expect(found).not.toBeNull();
    expect(found!.device.canonical_id).toBe(DEV_A);
    expect(found!.numbers).toEqual(['13800138000']);
  });

  it('findDeviceWithOwnNumbers：两号齐全时按主→副返回', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13900139000');

    const found = findDeviceWithOwnNumbers();
    expect(found!.device.canonical_id).toBe(DEV_A);
    expect(found!.numbers).toEqual(['15580082668', '13900139000']);
  });

  it('findDeviceWithOwnNumbers：无任何合法号 → null', () => {
    upsertDevice(DEV_A, { ownNumber: 'R5CN90784DH' });
    expect(findDeviceWithOwnNumbers()).toBeNull();
  });

  it('mergeDevices 保留副号（COALESCE 不覆盖目标已有值）', () => {
    upsertDevice(DEV_A);
    setOwnNumbers(DEV_A, '15580082668', '13800138000');
    upsertDevice(DEV_B);
    setOwnNumbers(DEV_B, '13900139000', '13700137000');

    mergeDevices(DEV_B, DEV_A);
    const d = getDevice(DEV_A)!;
    expect(d.own_number).toBe('15580082668');
    expect(d.own_number2).toBe('13800138000');

    // 目标副号为空时承接源副号
    const DEV_C = 'android:SMISOL99999';
    upsertDevice(DEV_C);
    upsertDevice(DEV_B);
    setOwnNumbers(DEV_B, '13900139000', '13700137000');
    mergeDevices(DEV_B, DEV_C);
    expect(getDevice(DEV_C)?.own_number2).toBe('13700137000');
  });
});
