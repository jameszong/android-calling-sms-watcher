import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mockBackupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-fx-root-'));
const mockUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-udata-'));

vi.mock('electron', () => ({
  app: { getPath: () => mockUserData },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('enc-' + s, 'utf8'),
    decryptString: (b) => String(b).slice(4),
  },
}));

// ④ parity 收口（2026-09-19）：getCallsCount / getMmsCount 随旧通道整链删除；落库计数口径
// 换源为 T13 新读通道 queryCalls/queryMms 信封的 total（COUNT(*) 全量，计数语义等价，James 终裁 D-2）。
// getSms / getSmsCount 为 ④a 拆层裁决留存的「仅测试消费」函数（边界：不动）。
const { initDb, getSmsCount, getSms, getIosDevice, queryCalls, queryMms } = await import('../../src/database.js');
const {
  IosImporter, scanBackupDevices, verifyBackup, encryptPassword, decryptPassword,
} = await import('../../src/iosImporter.js');
const { createFixtureBackup, UDID } = await import('./fixture.mjs');

let fx;
beforeAll(() => {
  fx = createFixtureBackup(mockBackupRoot);
  initDb();
});
afterAll(async () => {
  // best-effort cleanup; on Windows SQLCipher handles can linger briefly
  const strip = (p) => (p.startsWith('\\\\?\\') ? p.slice(4) : p);
  for (const dir of [mockBackupRoot, mockUserData]) {
    for (let i = 0; i < 5; i++) {
      try {
        fs.rmSync(strip(dir), { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
});

describe('scan + verify', () => {
  it('scans the backup root and finds the fixture device', () => {
    const list = scanBackupDevices(mockBackupRoot);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ udid: UDID, hasManifest: true, hasSms: true, hasCallHistory: true, hasMedia: true });
  });

  it('returns an empty list for a missing root', () => {
    expect(scanBackupDevices(path.join(mockBackupRoot, 'nope'))).toEqual([]);
  });

  it('verifies the backup with the right password', () => {
    const r = verifyBackup(fx.backupDir, fx.password);
    expect(r.ok).toBe(true);
    expect(r.smsCount).toBe(5);
    expect(r.callCount).toBe(3);
    expect(r.iosVersion).toBe('17.4');
    expect(r.deviceName).toBe('iPhone');
  });

  it('rejects the wrong password', () => {
    const r = verifyBackup(fx.backupDir, 'wrong');
    expect(r.ok).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it('round-trips password encryption', () => {
    const stored = encryptPassword('secret123');
    expect(stored.startsWith('enc:')).toBe(true);
    expect(decryptPassword(stored)).toBe('secret123');
    expect(decryptPassword('')).toBe('');
  });
});

describe('import run', () => {
  it('imports calls, merged SMS and MMS attachment into the app DB', async () => {
    const importer = new IosImporter();
    const progress = [];
    importer.on('progress', (p) => progress.push(p.phase));
    const report = await importer.import({
      backupDir: fx.backupDir,
      udid: UDID,
      password: fx.password,
      options: { processCourtLinks: false },
    });
    expect(report.errors).toEqual([]);
    expect(report.cancelled).toBe(false);
    expect(report.calls).toEqual({ inserted: 3, skipped: 0 });
    expect(report.sms).toEqual({ inserted: 3, skipped: 0 });
    expect(report.mms.inserted).toBe(1);
    expect(report.mms.attachments).toBe(1);
    expect(progress).toEqual(expect.arrayContaining(['sms', 'mms', 'calls']));

    // ④ parity 口径换源：旧 getCallsCount/getMmsCount → queryCalls/queryMms 信封 total（等价计数）
    expect(queryCalls({ limit: 1 }).total).toBe(3);
    expect(getSmsCount()).toBe(3);
    expect(queryMms({ limit: 1 }).total).toBe(1);

    const smsRows = getSms(100);
    expect(new Set(smsRows.map((r) => r.number)))
      .toEqual(new Set(['+8613800138000', 'apple.com', '+8613900139000']));
    expect(smsRows.every((r) => r.device_id === UDID)).toBe(true);
    const merged = smsRows.find((r) => r.number === '+8613900139000');
    expect(merged.content).toBe('Part one. Part two.');
    expect(smsRows.find((r) => r.number === 'apple.com').direction).toBe('发送');
    expect(smsRows.find((r) => r.number === '+8613800138000').direction).toBe('接收');
  }, 20000);

  it('saves the MMS attachment under userData/ios_attachments and registers the device', async () => {
    const attDir = path.join(mockUserData, 'ios_attachments', UDID);
    const attDirs = fs.readdirSync(attDir);
    expect(attDirs).toHaveLength(1);
    const files = fs.readdirSync(path.join(attDir, attDirs[0]));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^0-.*img-001\.jpg$/);
    const buf = fs.readFileSync(path.join(attDir, attDirs[0], files[0]));
    expect(buf.slice(0, 3).toString('hex')).toBe('ffd8ff');

    const dev = getIosDevice(UDID);
    expect(dev.ios_version).toBe('17.4');
    expect(dev.device_name).toBe('iPhone');
    expect(dev.backup_dir).toBe(fx.backupDir);
  }, 20000);

  it('re-importing the same backup inserts nothing (dedup by GUID + UDID)', async () => {
    const importer = new IosImporter();
    const report = await importer.import({
      backupDir: fx.backupDir,
      udid: UDID,
      password: fx.password,
      options: { processCourtLinks: false },
    });
    expect(report.calls).toEqual({ inserted: 0, skipped: 3 });
    expect(report.sms).toEqual({ inserted: 0, skipped: 3 });
    expect(report.mms).toMatchObject({ inserted: 0, skipped: 1, attachments: 0 });
    // ④ parity 口径换源（同上）：重导去重后落库计数仍 3/1/3
    expect(queryCalls({ limit: 1 }).total).toBe(3);
    expect(getSmsCount()).toBe(3);
    expect(queryMms({ limit: 1 }).total).toBe(1);
  }, 20000);

  it('reports a clear error for a wrong password', async () => {
    const importer = new IosImporter();
    const report = await importer.import({
      backupDir: fx.backupDir,
      udid: UDID,
      password: 'wrong',
      options: { processCourtLinks: false },
    });
    expect(report.errors.length).toBeGreaterThan(0);
    expect(getSmsCount()).toBe(3);
  }, 20000);
});
