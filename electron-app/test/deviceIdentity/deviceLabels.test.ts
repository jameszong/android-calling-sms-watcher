/**
 * T11-B1 主进程别名基础设施测试（临时真实库，模式照搬 mdnsRootDotMigration.test.ts：
 * vi.mock('electron') + 动态 import database.js，断言全部走真实 SQL）：
 *  ① deviceRepository.setDisplayName：设置/覆盖/清空/非法 id 拒绝/未命中；
 *  ② deviceLabels.resolveDeviceLabel：四层兜底链逐级（display_name → 型号 →
 *     旧 device_names → null）、serial 与 canonical 两种入参、读失败不抛；
 *  ③ database.js initDb 内的 device_names → devices.display_name 种子回填
 *     （有名回填 / 已命名不覆盖 / 连跑两遍幂等 / 无关联 transport 零改动）；
 *  ④ T11-R1 clearLegacyDeviceNames：恢复默认后重跑 initDb 不回灌（含缺陷
 *     反面对照 / 多 transport 全覆盖不误删 / 落选成员名惰性残留 / 非法入参）。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-labels-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';
import {
  setDisplayName,
  clearLegacyDeviceNames,
  upsertDevice,
  upsertTransport,
  updateFingerprint,
  getDevice,
} from '../../src/deviceIdentity/deviceRepository';
import { resolveDeviceLabel, displayNameFromRow } from '../../src/deviceIdentity/deviceLabels';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

const CANON = 'android:R5CNLABEL01';
const SERIAL = 'R5CNLABEL01';
const CANON3 = 'android:R5CNLABEL03';

function displayNameOfRow(canonicalId: string): string | null {
  return getDevice(canonicalId)?.display_name ?? null;
}

function setLegacyName(serial: string, name: string | null): void {
  const db = openDb();
  try {
    db.prepare('INSERT OR REPLACE INTO device_names (serial, display_name) VALUES (?, ?)').run(serial, name);
  } finally {
    db.close();
  }
}

function countLegacyNames(serial: string): number {
  const db = openDb();
  try {
    return (db.prepare('SELECT COUNT(*) AS n FROM device_names WHERE serial = ?').get(serial) as { n: number }).n;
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
// ① setDisplayName
// ---------------------------------------------------------------------------

describe('T11-B1 setDisplayName', () => {
  beforeAll(() => {
    wipeAll();
    upsertDevice(CANON);
    upsertTransport(SERIAL, CANON, 'usb', null, 'online');
  });

  it.each([
    ['设置', '张律师的 Pixel'],
    ['覆盖', '办公机'],
  ])('%s：显式 UPDATE 写入并返回命中', (_label, name) => {
    expect(setDisplayName(CANON, name)).toBe(true);
    expect(displayNameOfRow(CANON)).toBe(name);
  });

  it('清空（null）：display_name 回落 NULL，别名重新走型号兜底', () => {
    updateFingerprint(CANON, { manufacturer: 'SAMSUNG', model: 'SM-G9880' });
    expect(setDisplayName(CANON, null)).toBe(true);
    expect(displayNameOfRow(CANON)).toBe(null);
    expect(resolveDeviceLabel(CANON)).toBe('SAMSUNG SM-G9880');
  });

  it('纯空白名按清空处理（与 IPC 层 trim 归 null 同口径）', () => {
    setDisplayName(CANON, '有名字');
    expect(setDisplayName(CANON, '   ')).toBe(true);
    expect(displayNameOfRow(CANON)).toBe(null);
  });

  it('非法 canonical id：拒绝且不写任何行', () => {
    setDisplayName(CANON, '锚定值');
    for (const bad of ['R5CNLABEL01', '', '   ', 'anon:短', 'android:', 'android:冒号:非法']) {
      expect(setDisplayName(bad, '注入名')).toBe(false);
    }
    expect(displayNameOfRow(CANON)).toBe('锚定值');
  });

  it('合法但不存在的 canonical：返回未命中 false', () => {
    expect(setDisplayName('android:ghost0000', '没人要的名字')).toBe(false);
    expect(getDevice('android:ghost0000')).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// ② resolveDeviceLabel 四层兜底链
// ---------------------------------------------------------------------------

describe('T11-B1 resolveDeviceLabel 兜底链', () => {
  beforeAll(() => {
    wipeAll();
    upsertDevice(CANON);
    upsertTransport(SERIAL, CANON, 'usb', null, 'online');
  });

  it('第一层：display_name 有 → 优先用之（serial / canonical 两种入参同名）', () => {
    setDisplayName(CANON, '我的主力机');
    updateFingerprint(CANON, { manufacturer: 'SAMSUNG', model: 'SM-G9880' });
    expect(resolveDeviceLabel(CANON)).toBe('我的主力机');
    expect(resolveDeviceLabel(SERIAL)).toBe('我的主力机');
  });

  it('第二层：无 display_name → fingerprint 型号名（manufacturer + model）', () => {
    setDisplayName(CANON, null);
    expect(resolveDeviceLabel(CANON)).toBe('SAMSUNG SM-G9880');
    expect(resolveDeviceLabel(SERIAL)).toBe('SAMSUNG SM-G9880');
  });

  it('第三层：无型号 → 旧 device_names 表（键=原入参；与 database.js getDeviceName 同口径）', () => {
    const CANON2 = 'android:R5CNLABEL02';
    const SERIAL2 = 'R5CNLABEL02';
    upsertDevice(CANON2);
    upsertTransport(SERIAL2, CANON2, 'usb', null, 'online');
    setLegacyName(SERIAL2, '旧系统起的名字');
    expect(resolveDeviceLabel(SERIAL2)).toBe('旧系统起的名字');
    // canonical 入参时旧表兜底按规范"键=原入参"查询 → 查不到不抛，落 null
    expect(resolveDeviceLabel(CANON2)).toBe(null);
    // 尚未映射进新体系的旧键（iOS udid 形态）：原样命中旧表
    const UDID = '00008110-001A2B3C0D4E5F60';
    setLegacyName(UDID, 'iPhone 备份机');
    expect(resolveDeviceLabel(UDID)).toBe('iPhone 备份机');
  });

  it('第四层：全空 → null（调用方自己 fallback serial）', () => {
    upsertDevice(CANON3);
    expect(resolveDeviceLabel(CANON3)).toBe(null);
    expect(resolveDeviceLabel('unmapped-serial-9')).toBe(null);
    expect(resolveDeviceLabel('')).toBe(null);
    // @ts-expect-error 运行时防御：非字符串入参不抛
    expect(resolveDeviceLabel(null)).toBe(null);
  });

  it('脏 fingerprint_json 不炸链（displayNameFromRow 内部 catch）', () => {
    const db = openDb();
    try {
      db.prepare('UPDATE devices SET fingerprint_json = ? WHERE canonical_id = ?').run('{坏JSON', CANON3);
    } finally {
      db.close();
    }
    expect(resolveDeviceLabel(CANON3)).toBe(null);
  });

  it('读失败不抛：devices 表缺失时一律返回 null（推送/通知场景不许炸主流程）', () => {
    const db = openDb();
    try {
      db.exec('DROP TABLE devices;');
    } finally {
      db.close();
    }
    expect(resolveDeviceLabel(CANON)).toBe(null);
    expect(resolveDeviceLabel(SERIAL)).toBe(null);
    dbMod.initDb(); // 恢复建表，后续用例继续
  });

  it('displayNameFromRow 与 transportRegistry 口径：哨兵值 display_name 视为未命名', () => {
    // 上一用例 DROP TABLE 后重建的 devices 是空表：先重新建行，
    // 再用裸 SQL 写入 setDisplayName 会被哨兵归一吞掉的字面量 'null'。
    upsertDevice(CANON);
    const db = openDb();
    try {
      db.prepare('UPDATE devices SET display_name = ?, fingerprint_json = NULL WHERE canonical_id = ?').run('null', CANON);
    } finally {
      db.close();
    }
    const row = getDevice(CANON);
    expect(row).not.toBe(null);
    expect(displayNameFromRow(row!)).toBe(null);
    expect(resolveDeviceLabel(CANON)).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// ③ initDb 种子回填迁移
// ---------------------------------------------------------------------------

describe('T11-B1 device_names → devices.display_name 种子回填', () => {
  const C1 = 'android:seedcanon001';
  const C2 = 'android:seedcanon002';
  const C3 = 'android:seedcanon003';
  const S1 = 'seedserial001';
  const S2 = 'seedserial002';
  const S3 = 'seedserial003';
  const S_ORPHAN = 'seedserial-nobody';

  function seedMigrationData(): void {
    wipeAll();
    const db = openDb();
    try {
      const dev = db.prepare(
        `INSERT INTO devices (canonical_id, display_name, identity_epoch, route_preference)
         VALUES (?, ?, 0, 'usb-first')`,
      );
      dev.run(C1, null); // 无名 → 应回填
      dev.run(C2, '用户已改名'); // 有名 → 不许覆盖
      dev.run(C3, null); // 有无名 transport → 但 transport 无关联旧名，不回填
      const tp = db.prepare(
        `INSERT INTO device_transports (transport_serial, canonical_id, kind, state)
         VALUES (?, ?, 'usb', 'online')`,
      );
      tp.run(S1, C1);
      tp.run(S2, C2);
      tp.run(S3, C3);
      const nm = db.prepare('INSERT INTO device_names (serial, display_name) VALUES (?, ?)');
      nm.run(S1, '旧系统的名');
      nm.run(S2, '旧系统该让位的名');
      nm.run(S3, '   '); // 纯空白不算名
      nm.run(S_ORPHAN, '孤儿旧名'); // 无 transport 关联
    } finally {
      db.close();
    }
  }

  it('有名+无名→回填；已命名不覆盖；空白名/无关联 transport 零改动', () => {
    seedMigrationData();
    dbMod.initDb();
    expect(displayNameOfRow(C1)).toBe('旧系统的名');
    expect(displayNameOfRow(C2)).toBe('用户已改名');
    expect(displayNameOfRow(C3)).toBe(null);
    // 回填走 TRIM 后的名字
    expect(getDevice(C1)!.display_name).toBe('旧系统的名');
  });

  it('连跑两遍幂等（第二遍零改动，名字不回退）', () => {
    dbMod.initDb();
    expect(displayNameOfRow(C1)).toBe('旧系统的名');
    expect(displayNameOfRow(C2)).toBe('用户已改名');
    expect(displayNameOfRow(C3)).toBe(null);
    setDisplayName(C1, '回填后用户又改');
    dbMod.initDb();
    expect(displayNameOfRow(C1)).toBe('回填后用户又改');
  });
});

// ---------------------------------------------------------------------------
// T11-D：callRecordingService.getDeviceDisplayName 改为转调 resolveDeviceLabel
// （call_recordings.device_name 快照与投影标题的数据源；签名与 null 语义不变）。
// ---------------------------------------------------------------------------

const { getDeviceDisplayName } = await import('../../src/db/callRecordingService');

describe('T11-D getDeviceDisplayName 走别名链', () => {
  const CS = 'android:R5CNDISP01';
  const DS = 'R5CNDISP01';

  it('display_name 命中：返回别名（旧实现只查 device_names ⇒ 曾为 null）', () => {
    wipeAll();
    upsertDevice(CS);
    upsertTransport(DS, CS, 'usb', null, 'online');
    setDisplayName(CS, '话单快照别名');
    expect(getDeviceDisplayName(DS)).toBe('话单快照别名');
  });

  it('未映射旧键：device_names 表兜底仍生效（兼容 iOS udid 等旧命名）', () => {
    const UDID = '00008110-0000DEADBEEF0001';
    setLegacyName(UDID, '旧表里的 iPhone');
    expect(getDeviceDisplayName(UDID)).toBe('旧表里的 iPhone');
  });

  it('全空：null（null 语义不变，调用方自己退 serial）', () => {
    expect(getDeviceDisplayName('ghost-serial-nobody')).toBe(null);
  });
});

// ---------------------------------------------------------------------------
// T11-R1：恢复默认不再被种子迁移复活 —— setDisplayName IPC 成功即清
// device_names 旧行（IPC 层 = repository.setDisplayName + clearLegacyDeviceNames
// 的固定组合，本测试直接钉这两原语与 initDb 种子迁移的三方博弈）。
// ---------------------------------------------------------------------------

describe('T11-R1 clearLegacyDeviceNames 回灌防御', () => {
  const CR = 'android:rclear0001';
  const SR1 = 'rclear-usb001';
  const SR2 = 'rclear-mdns002';
  const CO = 'android:rclear0002'; // 旁观设备
  const SO = 'rclear-other003';

  it('主测：种子回填 → 清空+清旧表 → 再跑 initDb，display_name 仍为 NULL', () => {
    wipeAll();
    upsertDevice(CR);
    upsertTransport(SR1, CR, 'usb', null, 'online');
    setLegacyName(SR1, '旧系统别名');
    dbMod.initDb(); // 启动①：种子回填
    expect(displayNameOfRow(CR)).toBe('旧系统别名');
    // 用户点「恢复默认」（device:setDisplayName IPC 的两步组合）
    expect(setDisplayName(CR, null)).toBe(true);
    expect(clearLegacyDeviceNames(CR)).toBe(true);
    expect(displayNameOfRow(CR)).toBe(null);
    dbMod.initDb(); // 启动②：无旧名可回灌
    expect(displayNameOfRow(CR)).toBe(null);
  });

  it('反面对照钉死缺陷本身：只清 display_name 不清旧表 ⇒ 下次启动必复活', () => {
    wipeAll();
    upsertDevice(CR);
    upsertTransport(SR1, CR, 'usb', null, 'online');
    setLegacyName(SR1, '会复活的别名');
    dbMod.initDb();
    expect(displayNameOfRow(CR)).toBe('会复活的别名');
    expect(setDisplayName(CR, null)).toBe(true); // 缺陷现场：不清 device_names
    dbMod.initDb();
    expect(displayNameOfRow(CR)).toBe('会复活的别名'); // 证明回灌真实存在 → 上面的清表才是有效防御
  });

  it('覆盖该 canonical 的全部 transport_serial 行，不误删其它设备的 device_names 行', () => {
    wipeAll();
    upsertDevice(CR);
    upsertTransport(SR1, CR, 'usb', null, 'online');
    upsertTransport(SR2, CR, 'wifi-mdns', '192.168.1.5:5555', 'online');
    upsertDevice(CO);
    upsertTransport(SO, CO, 'usb', null, 'online');
    setLegacyName(SR1, 'USB名');
    setLegacyName(SR2, 'mDNS名');
    setLegacyName(SO, '别人家的名');
    expect(clearLegacyDeviceNames(CR)).toBe(true);
    expect(countLegacyNames(SR1)).toBe(0);
    expect(countLegacyNames(SR2)).toBe(0);
    expect(countLegacyNames(SO)).toBe(1);
  });

  it('落选成员名（aliases 不落库）不在清理范围，但其旧表行永不参与回灌', () => {
    // aliases 调查结论：同址折叠落选成员名只存在于 transportRegistry 内存
    // （RuntimeGroup.members/serviceAliases），无落库列；种子 JOIN 只认
    // transport_serial ⇒ 此类行是惰性残留，clear 不删（也无需删）。
    wipeAll();
    upsertDevice(CR);
    upsertTransport(SR1, CR, 'usb', null, 'online');
    setLegacyName(SR1, '主行名');
    setLegacyName('rclear-lostmember', '落选成员名'); // 无 transport 行关联
    expect(clearLegacyDeviceNames(CR)).toBe(true);
    expect(countLegacyNames(SR1)).toBe(0);
    expect(countLegacyNames('rclear-lostmember')).toBe(1); // 惰性残留，不清
    setDisplayName(CR, null);
    dbMod.initDb();
    expect(displayNameOfRow(CR)).toBe(null); // 残留名不复活任何东西
  });

  it('canonicalId 非法 / 设备行不存在：false 且不抛、不删任何行', () => {
    wipeAll();
    upsertDevice(CR);
    upsertTransport(SR1, CR, 'usb', null, 'online');
    setLegacyName(SR1, '锚定旧名');
    for (const bad of ['', '   ', SR1, 'android:', 'android:冒号:非法', 'anon:xyz']) {
      expect(clearLegacyDeviceNames(bad)).toBe(false);
    }
    expect(clearLegacyDeviceNames('android:rclear-ghost')).toBe(false); // 格式合法但不存在
    expect(countLegacyNames(SR1)).toBe(1); // 全部非法入参零删除
  });
});
