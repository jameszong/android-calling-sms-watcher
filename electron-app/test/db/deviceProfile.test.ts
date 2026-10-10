/**
 * P1 设备自适应 · 每设备录音档案 KV 集成测试（真 SQLite，零 electron/网络/设备）。
 *
 * 载体与 test/callAudioDb.test.ts 同一形态：临时库 + 最小 settings 表 + dbPath 显式注入。
 * 守的门禁线：
 *  1. 键形态 `callAudio.profile.<canonicalId>`（⑩-0A enabled 族同构，单键写）；
 *  2. **写侧零触库**：脏形状 writeDeviceProfile 返回 false 且不落任何行（失败不留半成品）；
 *  3. **读侧 fail-safe**：坏 JSON/未知版本/手工塞的脏行 → null（回落全局配置），list 逐条丢弃不连坐；
 *  4. **不进通用白名单**：profile 键写入后 readCallAudioSettings 的返回逐字节不变（R1 同款纪律守卫）；
 *  5. 归一闸往返：写进去的形状与读回来的形状由 normalizeDeviceProfile 两端钉死（判定零分叉）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  deviceProfileKey,
  listDeviceProfiles,
  readDeviceProfile,
  readDeviceProfileMap,
  writeDeviceProfile,
  readCallAudioSettings,
  writeCallAudioSettings,
} from '../../src/db/callRecordingService';
import { normalizeDeviceProfile, type DeviceRecordingProfile } from '../../src/callAudio/deviceProfile';

let tmpDir: string;
let dbFile: string;

/** 最小 settings KV 表（形状与 database.js:97 一致，同 test/callAudioDb.test.ts 先例） */
const CREATE_SETTINGS_MIN = `
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp-kv-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_SETTINGS_MIN);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function prof(over: Partial<DeviceRecordingProfile> = {}): DeviceRecordingProfile {
  return {
    version: 1,
    canonicalId: 'canon-1',
    audioSource: 'voice-call-downlink',
    micFallback: true,
    confidence: 'calibrated',
    ...over,
  };
}

/** 直插 KV 行（模拟「其他路径写入的脏数据」，绕开写侧闸） */
function rawSet(key: string, value: string | null): void {
  const db = new Database(dbFile);
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  db.close();
}
function rawGet(key: string): string | null | undefined {
  const db = new Database(dbFile);
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined;
  db.close();
  return r?.value;
}
function settingsRowCount(): number {
  const db = new Database(dbFile);
  const n = (db.prepare('SELECT COUNT(*) AS n FROM settings').get() as { n: number }).n;
  db.close();
  return n;
}

describe('deviceProfile KV · 键形态与往返', () => {
  it('键 = callAudio.profile.<canonicalId>（⑩-0A 同族前缀纪律）', () => {
    expect(deviceProfileKey('abc-123')).toBe('callAudio.profile.abc-123');
  });

  it('写→读往返：落库值是**归一后对象**的 JSON（读形=写形，判定同闸）', () => {
    const p = prof({ deviceModel: 'SM-S916U', calibratedAt: '2026-10-11T00:00:00' });
    expect(writeDeviceProfile(p, dbFile)).toBe(true);
    expect(rawGet(deviceProfileKey('canon-1'))).toBe(JSON.stringify(p));
    expect(readDeviceProfile('canon-1', dbFile)).toEqual(p);
  });

  it('重写幂等（INSERT OR REPLACE：同 canonicalId 恒一行，后写覆盖）', () => {
    writeDeviceProfile(prof({ audioSource: 'voice-call' }), dbFile);
    writeDeviceProfile(prof({ audioSource: 'mic', micFallback: false }), dbFile);
    const db = new Database(dbFile);
    const n = (db
      .prepare('SELECT COUNT(*) AS n FROM settings WHERE key = ?')
      .get(deviceProfileKey('canon-1')) as { n: number }).n;
    db.close();
    expect(n).toBe(1);
    expect(readDeviceProfile('canon-1', dbFile)?.audioSource).toBe('mic');
  });

  it('查无键 / 空 canonicalId → null（未校准 = 合法态，不是错误）', () => {
    expect(readDeviceProfile('not-there', dbFile)).toBeNull();
    expect(readDeviceProfile('', dbFile)).toBeNull();
  });
});

describe('deviceProfile KV · 写侧闸（失败路径零触库）', () => {
  it('脏形状写被拒：返回 false 且 settings 表一行未增', () => {
    const before = settingsRowCount();
    expect(writeDeviceProfile(prof({ audioSource: 'mic-unprocessed' as DeviceRecordingProfile['audioSource'] }), dbFile)).toBe(false);
    expect(writeDeviceProfile(prof({ version: 2 as unknown as 1 }), dbFile)).toBe(false);
    expect(writeDeviceProfile({ ...prof(), canonicalId: '' }, dbFile)).toBe(false);
    expect(settingsRowCount()).toBe(before);
  });

  it('写侧归一剥脏：入参带未知字段/坏 probe，落库值 = 归一后形状（读回与 normalize 逐字节同形）', () => {
    const dirty = {
      ...prof(),
      foo: 'bar',
      probe: { perSource: 'not-an-array', recommended: 'voice-call', score: 1 },
    } as unknown as DeviceRecordingProfile;
    expect(writeDeviceProfile(dirty, dbFile)).toBe(true);
    const back = readDeviceProfile('canon-1', dbFile)!;
    expect(back).toEqual(normalizeDeviceProfile(dirty));
    expect(back.probe).toBeUndefined();
    expect(JSON.stringify(back)).not.toContain('foo');
  });
});

describe('deviceProfile KV · 读侧 fail-safe（脏行不连坐）', () => {
  it('坏 JSON / 未知版本 / 空值 → 单读 null、list 丢弃、map 缺席', () => {
    writeDeviceProfile(prof({ canonicalId: 'good' }), dbFile);
    rawSet(deviceProfileKey('broken-json'), '{not json');
    rawSet(deviceProfileKey('future-v2'), JSON.stringify({ ...prof({ canonicalId: 'future-v2' }), version: 2 }));
    rawSet(deviceProfileKey('null-val'), null);
    rawSet(deviceProfileKey('empty-str'), '');

    expect(readDeviceProfile('broken-json', dbFile)).toBeNull();
    expect(readDeviceProfile('future-v2', dbFile)).toBeNull();
    expect(readDeviceProfile('null-val', dbFile)).toBeNull();

    const list = listDeviceProfiles(dbFile);
    expect(list.map((p) => p.canonicalId)).toEqual(['good']);
    expect(Object.keys(readDeviceProfileMap(dbFile))).toEqual(['good']);
  });

  it('通用设置读不受污染（R1 同款纪律：readCallAudioSettings 对 profile 后缀键一律丢弃）', () => {
    writeCallAudioSettings({ source: 'voice-call-uplink', uplinkMode: 'off' }, dbFile);
    const before = JSON.stringify(readCallAudioSettings(dbFile));
    writeDeviceProfile(prof(), dbFile);
    rawSet(deviceProfileKey('junk'), 'garbage-not-json');
    const after = JSON.stringify(readCallAudioSettings(dbFile));
    expect(after).toBe(before);
    // 且绝不泄漏出 profile 形态的键
    const parsed = readCallAudioSettings(dbFile) as Record<string, unknown>;
    expect(Object.keys(parsed).some((k) => k.includes('profile'))).toBe(false);
  });

  it('空库/无键：list=[]、map={}（不连库失败也不炸）', () => {
    expect(listDeviceProfiles(dbFile)).toEqual([]);
    expect(readDeviceProfileMap(dbFile)).toEqual({});
  });
});
