/**
 * T9a 设备别名单出处——后端收敛测试（零真实设备/网络，临时真实库；
 * 模式照搬 deviceLabels.test.ts：vi.mock('electron') + setTestDbPath +
 * 动态 import database.js 走 initDb 的种子迁移口径）：
 *  ① resolveAllDeviceLabels：四类键（有 display_name / 仅型号指纹 / 仅旧表键 /
 *     解析为 null 的键剔除）+ 三种键形态（serial / canonical / udid）并存；
 *  ② setDeviceAlias 收敛写：mapped（写新表 + 清旧行，停双写）/
 *     unmapped-udid（仅写旧表）/ 空白键与空白名（保持现状语义）；
 *  ③ applyDisplayNameCanonical：非法/不存在 canonical 拒绝且不清旧表 +
 *     D1（评审）mapped 竞态（devices 行缺失）→ setDeviceAlias 退旧表写不丢名；
 *  ④ 回灌回归（T9 风险行）：旧表行 → 种子回填 → 收敛写改别名 → 旧行被清 →
 *     再跑 initDb 种子迁移不回灌旧名。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-t9a-alias-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import {
  setDeviceAlias,
  applyDisplayNameCanonical,
  upsertDevice,
  upsertTransport,
  updateFingerprint,
  setDisplayName,
  getDevice,
} from '../../src/deviceIdentity/deviceRepository';
import { resolveAllDeviceLabels, resolveDeviceLabel } from '../../src/deviceIdentity/deviceLabels';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

function displayNameOfRow(canonicalId: string): string | null {
  return getDevice(canonicalId)?.display_name ?? null;
}

function legacyRowOf(serial: string): string | null | undefined {
  const db = openDb();
  try {
    const row = db
      .prepare('SELECT display_name FROM device_names WHERE serial = ?')
      .get(serial) as { display_name: string | null } | undefined;
    return row ? row.display_name : undefined; // undefined = 无行
  } finally {
    db.close();
  }
}

function setLegacyName(serial: string, name: string | null): void {
  const db = openDb();
  try {
    db.prepare('INSERT OR REPLACE INTO device_names (serial, display_name) VALUES (?, ?)').run(serial, name);
  } finally {
    db.close();
  }
}

function wipeAll(): void {
  const db = openDb();
  try {
    db.exec('DELETE FROM devices; DELETE FROM device_transports; DELETE FROM device_names;');
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb(); // 建表（首轮种子迁移对空表零命中）
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// ① resolveAllDeviceLabels
// ---------------------------------------------------------------------------

describe('T9a resolveAllDeviceLabels（getAllDeviceNames IPC 唯一实现）', () => {
  const C1 = 'android:t9alabel01'; // 有 display_name（经 serial 映射）
  const S1 = 't9aserial01';
  const C2 = 'android:t9alabel02'; // 仅型号指纹（无 display_name、无旧表行）
  const S2 = 't9aserial02';
  const UDID = '00008110-T9A-UDID0001'; // 仅旧表键（未映射，iOS 兜底）
  const C3 = 'android:t9alabel03'; // devices 键但三级全空 → 剔除
  const S4 = 't9aserial04'; // 旧表有陈旧行 + display_name 在 → 值取新源
  const C4 = 'android:t9alabel04';
  const NULLROW = 't9a-legacy-nullrow'; // 旧表键但值为 NULL → 剔除

  beforeAll(() => {
    wipeAll();
    upsertDevice(C1);
    upsertTransport(S1, C1, 'usb', null, 'online');
    setDisplayName(C1, '张律师的 Pixel');
    upsertDevice(C2);
    upsertTransport(S2, C2, 'usb', null, 'online');
    updateFingerprint(C2, { manufacturer: 'GOOGLE', model: 'Pixel 7' });
    setLegacyName(UDID, 'iPhone 备份机');
    upsertDevice(C3);
    upsertDevice(C4);
    upsertTransport(S4, C4, 'usb', null, 'online');
    setDisplayName(C4, '现行别名');
    setLegacyName(S4, '陈旧旧名'); // 回灌防御之外：读值也不许取自旧表
    setLegacyName(NULLROW, null);
  });

  it.each([
    ['有 display_name（serial 键）', S1, '张律师的 Pixel'],
    ['有 display_name（canonical 键）', C1, '张律师的 Pixel'],
    ['仅型号指纹（serial 键）', S2, 'GOOGLE Pixel 7'],
    ['仅型号指纹（canonical 键）', C2, 'GOOGLE Pixel 7'],
    ['仅旧表键（udid，未映射）', UDID, 'iPhone 备份机'],
    ['旧表陈旧行让位于 display_name', S4, '现行别名'],
  ])('%s：键在结果集中且值 = resolveDeviceLabel(键)', (_label, key, expected) => {
    expect(resolveAllDeviceLabels()[key]).toBe(expected);
  });

  it('解析为 null 的键剔除；值全为 string（Record<string,string> 契约）', () => {
    const out = resolveAllDeviceLabels();
    expect(out[C3]).toBeUndefined(); // 无名无型号的 devices 键
    expect(out[NULLROW]).toBeUndefined(); // 旧表 NULL 值行（旧 getAllDeviceNames 会原样带出）
    for (const [k, v] of Object.entries(out)) {
      expect(typeof k).toBe('string');
      expect(typeof v).toBe('string');
      expect(v.length).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// ② setDeviceAlias 收敛写
// ---------------------------------------------------------------------------

describe('T9a setDeviceAlias（写侧唯一出口，双写已删）', () => {
  const CA = 'android:t9awrite01';
  const SA = 't9wserial01';
  const WIFI = '192.168.1.9:5555';
  const UDID_B = '00008110-T9A-UDID0002';

  beforeAll(() => {
    wipeAll();
    upsertDevice(CA);
    upsertTransport(SA, CA, 'usb', null, 'online');
    upsertTransport(WIFI, CA, 'wifi-ip', WIFI, 'online');
  });

  it('mapped（usb serial）：写 display_name + 清旧行，不写旧表', () => {
    setLegacyName(SA, '旧系统的名');
    expect(setDeviceAlias(SA, '办公机')).toEqual({ success: true });
    expect(displayNameOfRow(CA)).toBe('办公机');
    expect(legacyRowOf(SA)).toBeUndefined(); // 旧行被清（非双写保留）
  });

  it('mapped（ip:port serial）：同样只写新表；trim 后的名字入库', () => {
    expect(setDeviceAlias(WIFI, '  无线口  ')).toEqual({ success: true });
    expect(displayNameOfRow(CA)).toBe('无线口');
    expect(resolveDeviceLabel(SA)).toBe('无线口'); // 同 canonical 的所有 serial 键同名
  });

  it('mapped + 空白名 → 归 null 清空别名（旧双写同口径），并清旧行', () => {
    setLegacyName(SA, '又一条旧名');
    expect(setDeviceAlias(SA, '   ')).toEqual({ success: true });
    expect(displayNameOfRow(CA)).toBe(null);
    expect(legacyRowOf(SA)).toBeUndefined();
  });

  it('unmapped（iOS udid）：仅写旧 device_names 表，devices 不受影响', () => {
    const before = getDevice(CA);
    expect(setDeviceAlias(UDID_B, 'iPhone-李四')).toEqual({ success: true });
    expect(legacyRowOf(UDID_B)).toBe('iPhone-李四');
    expect(resolveDeviceLabel(UDID_B)).toBe('iPhone-李四'); // 读侧第三级兜底仍生效
    expect(getDevice(CA)?.display_name).toBe(before?.display_name ?? null);
  });

  it('空键：不炸、照旧原样写旧表（与旧 database.js setDeviceName 现状语义一致，不顺手优化）', () => {
    expect(setDeviceAlias('', '空键名')).toEqual({ success: true });
    expect(legacyRowOf('')).toBe('空键名');
  });

  it('非字符串名（mapped 键）：归 null = 清空，与旧双写归一口径一致', () => {
    setDisplayName(CA, '锚定别名');
    expect(setDeviceAlias(SA, null)).toEqual({ success: true });
    expect(displayNameOfRow(CA)).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// ③ applyDisplayNameCanonical（canonical 写路径共享函数）
// ---------------------------------------------------------------------------

describe('T9a applyDisplayNameCanonical（setDisplayName IPC 与 mapped 分支同一出处）', () => {
  const CC = 'android:t9acanar01';
  const SC = 't9cserial01';

  beforeAll(() => {
    wipeAll();
    upsertDevice(CC);
    upsertTransport(SC, CC, 'usb', null, 'online');
  });

  it('命中：写 display_name 并清该 canonical 名下全部 transport 旧行', () => {
    setLegacyName(SC, '旧名A');
    expect(applyDisplayNameCanonical(CC, '共享路径改名', undefined)).toBe(true);
    expect(displayNameOfRow(CC)).toBe('共享路径改名');
    expect(legacyRowOf(SC)).toBeUndefined();
  });

  it('非法 / 不存在的 canonical：false，且不清旧表', () => {
    setLegacyName(SC, '不许被清的旧名');
    setDisplayName(CC, '有名字'); // display_name 非空也算正常
    expect(applyDisplayNameCanonical('not-canonical', '注入', undefined)).toBe(false);
    expect(applyDisplayNameCanonical('android:ghost0000000', '注入', undefined)).toBe(false);
    expect(legacyRowOf(SC)).toBe('不许被清的旧名');
  });

  it('D1 回归：mapped 键但 devices 行已删（窄竞态）→ 退旧表写，名字不静默丢失', () => {
    const CE = 'android:t9arace0001';
    const SE = 't9eserial01';
    upsertDevice(CE);
    upsertTransport(SE, CE, 'usb', null, 'online');
    // 模拟竞态：transport 映射还在，devices 行已被（合并等路径）删除
    const db = openDb();
    try {
      db.prepare('DELETE FROM devices WHERE canonical_id = ?').run(CE);
    } finally {
      db.close();
    }
    expect(setDeviceAlias(SE, '竞态名')).toEqual({ success: true });
    expect(legacyRowOf(SE)).toBe('竞态名'); // 旧表落笔（与降级 catch 同口径）
    expect(resolveDeviceLabel(SE)).toBe('竞态名'); // 读侧第三级兜底接住
  });
});

// ---------------------------------------------------------------------------
// ④ 回灌回归（T9 风险行点名）
// ---------------------------------------------------------------------------

describe('T9a 回灌回归：收敛写后 initDb 种子迁移不回灌旧名', () => {
  const CD = 'android:t9dseed001';
  const SD = 't9dserial001';

  it('旧表行 → 种子回填 → setDeviceAlias 改别名 → 旧行清 → 再跑 initDb 不回灌', () => {
    wipeAll();
    upsertDevice(CD);
    upsertTransport(SD, CD, 'usb', null, 'online');
    setLegacyName(SD, '旧系统的名');
    dbMod.initDb(); // 启动①：T11-B1 种子迁移回灌（display_name 为 NULL 才灌）
    expect(displayNameOfRow(CD)).toBe('旧系统的名');
    // 收敛写：只写 display_name + 清旧行
    expect(setDeviceAlias(SD, '收敛后别名')).toEqual({ success: true });
    expect(displayNameOfRow(CD)).toBe('收敛后别名');
    expect(legacyRowOf(SD)).toBeUndefined(); // 回灌源已不存在
    dbMod.initDb(); // 启动②：种子迁移无旧名可灌，也不许覆盖用户改的名
    expect(displayNameOfRow(CD)).toBe('收敛后别名');
    expect(resolveDeviceLabel(SD)).toBe('收敛后别名');
  });

  it('反面对照：绕开组合函数只清列不清旧表 → 下次启动必回灌（缺陷仍在，证明②的清行是有效防御）', () => {
    setDisplayName(CD, null); // 只清 display_name，旧行已被上一用例删除 → 手动补一条
    setLegacyName(SD, '会复活的别名');
    dbMod.initDb();
    expect(displayNameOfRow(CD)).toBe('会复活的别名');
    // 走收敛写则不复活
    expect(setDeviceAlias(SD, '稳的别名')).toEqual({ success: true });
    dbMod.initDb();
    expect(displayNameOfRow(CD)).toBe('稳的别名');
  });

  it('udid 兜底旧行不关联任何 transport → 永不参与种子迁移（无回灌风险，读侧走第三级兜底）', () => {
    const UDID_E = '00008110-T9A-UDID0009';
    setDeviceAlias(UDID_E, 'iPhone-兜底');
    dbMod.initDb();
    expect(legacyRowOf(UDID_E)).toBe('iPhone-兜底'); // 行仍在（兜底写的就是它）
    expect(resolveDeviceLabel(UDID_E)).toBe('iPhone-兜底');
    expect(resolveAllDeviceLabels()[UDID_E]).toBe('iPhone-兜底');
  });
});
