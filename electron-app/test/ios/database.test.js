import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

// Point the real database at a temp dir before importing it.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-db-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbMod = await import('../../src/database.js');

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('ios_devices registration', () => {
  beforeAll(() => dbMod.initDb());

  const UDID = '4a8c0f1e2d3b4a5968778695a4b3c2d1e0f9a8b7';

  it('creates the ios_devices table', () => {
    const rows = dbMod.getIosDevices();
    expect(Array.isArray(rows)).toBe(true);
  });

  it('upserts a new device with first_import_at set', () => {
    const row = dbMod.upsertIosDevice(UDID, {
      ios_version: '17.4',
      device_name: 'iPhone',
      backup_dir: 'C:\\backups\\' + UDID,
      last_sms_count: 10,
      last_call_count: 5,
    });
    expect(row.udid).toBe(UDID);
    expect(row.ios_version).toBe('17.4');
    expect(row.first_import_at).toBeTruthy();
    expect(row.last_sms_count).toBe(10);
  });

  it('preserves first_import_at and untouched fields on update', () => {
    const before = dbMod.getIosDevice(UDID);
    const row = dbMod.upsertIosDevice(UDID, { last_sms_count: 12 });
    expect(row.first_import_at).toBe(before.first_import_at);
    expect(row.ios_version).toBe('17.4'); // untouched field kept
    expect(row.last_sms_count).toBe(12);
    expect(row.last_call_count).toBe(5); // untouched field kept
    expect(row.last_import_at >= before.last_import_at).toBe(true);
  });

  it('rejects invalid udid', () => {
    expect(() => dbMod.upsertIosDevice('')).toThrow();
    expect(() => dbMod.upsertIosDevice(123)).toThrow();
    expect(() => dbMod.upsertIosDevice(null)).toThrow();
  });

  it('getIosDevice returns null for unknown udid', () => {
    expect(dbMod.getIosDevice('nope')).toBeNull();
    expect(dbMod.getIosDevice('')).toBeNull();
  });

  it('lists devices newest-first', () => {
    const other = '1111111111111111111111111111111111111111';
    dbMod.upsertIosDevice(other, { device_name: 'Old' });
    const list = dbMod.getIosDevices();
    expect(list[0].udid).toBe(other);
    expect(list.find(r => r.udid === UDID)).toBeTruthy();
  });

  it('deleteIosDevice removes registration only', () => {
    expect(dbMod.deleteIosDevice(UDID)).toBe(true);
    expect(dbMod.getIosDevice(UDID)).toBeNull();
    expect(dbMod.deleteIosDevice(UDID)).toBe(false);
    // display name mapping (device_names) is independent and untouched
    dbMod.setDeviceName(UDID, 'iPhone-张三');
    expect(dbMod.getDeviceName(UDID)).toBe('iPhone-张三');
  });
});
