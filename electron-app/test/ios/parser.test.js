import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  appleNsToIso, smsDirection, callDirection, formatDuration,
  pickExistingFile, assembleSmsMessages, parseCallRecords,
  SMS_DB_HASHES, CALL_HISTORY_HASHES, MEDIA_DIR_HASH,
} from '../../src/ios/parser.js';
import { createFixtureBackup, sqlcipherKey, UDID } from './fixture.mjs';

let root, fx;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-parser-'));
  fx = createFixtureBackup(root);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function openDb(file, password) {
  const db = new Database(file, { readonly: true });
  db.pragma("cipher = 'SQLCipher'");
  db.pragma(`key = "${sqlcipherKey(password)}"`);
  return db;
}

describe('pure helpers', () => {
  it('appleNsToIso converts iOS epoch seconds', () => {
    expect(appleNsToIso(978307200)).toBe('2032-01-02T00:00:00.000Z');
    expect(appleNsToIso(978307200.5)).toBe('2032-01-02T00:00:00.500Z');
    expect(appleNsToIso(0)).toBe('');
    expect(appleNsToIso(-5)).toBe('');
    expect(appleNsToIso(NaN)).toBe('');
    expect(appleNsToIso(undefined)).toBe('');
  });
  it('directions', () => {
    expect(smsDirection('I')).toBe('in');
    expect(smsDirection('O')).toBe('out');
    expect(smsDirection('IN')).toBe('in');
    expect(smsDirection('OUT')).toBe('out');
    expect(smsDirection('P')).toBe('out');
    expect(smsDirection(null)).toBe('in');
    expect(callDirection(0)).toBe('incoming');
    expect(callDirection(1)).toBe('outgoing');
    expect(callDirection(2)).toBe('missed');
    expect(callDirection(3)).toBe('other');
  });
  it('formatDuration', () => {
    expect(formatDuration(359)).toBe('5m59s');
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(0)).toBe('');
    expect(formatDuration(-1)).toBe('');
    expect(formatDuration('60')).toBe('');
  });
  it('pickExistingFile honors priority and .sqlite suffix', () => {
    expect(pickExistingFile(SMS_DB_HASHES, ['3d0d7e5fb2ce28881320f9eb7f5422bd99ee66cb.sqlite'])).toBe('3d0d7e5fb2ce28881320f9eb7f5422bd99ee66cb.sqlite');
    expect(pickExistingFile(CALL_HISTORY_HASHES, ['0e343a2d0a70c1579a24c7755ed061cf706c03d5'])).toBe('0e343a2d0a70c1579a24c7755ed061cf706c03d5');
    expect(pickExistingFile(SMS_DB_HASHES, ['unrelated'])).toBeNull();
  });
});

describe('fixture round-trip (SQLCipher + parse)', () => {
  it('decrypts sms.db with the derived key', () => {
    const file = path.join(fx.backupDir, '561c4678371c168e70d2bc6f96bacd7e7af65f10');
    const db = openDb(file, fx.password);
    const count = db.prepare('SELECT COUNT(*) AS n FROM sms').get().n;
    expect(count).toBe(5);
    db.close();
  });

  it('rejects the wrong password', () => {
    const file = path.join(fx.backupDir, '561c4678371c168e70d2bc6f96bacd7e7af65f10');
    const db = new Database(file, { readonly: true });
    db.pragma("cipher = 'SQLCipher'");
    db.pragma(`key = "${sqlcipherKey('wrong')}"`);
    expect(() => db.prepare('SELECT COUNT(*) AS n FROM sms').get()).toThrow();
    db.close();
  });

  it('assembles SMS rows, merging long-message splits', () => {
    const db = openDb(path.join(fx.backupDir, '561c4678371c168e70d2bc6f96bacd7e7af65f10'), fx.password);
    const rows = db.prepare('SELECT ROWID, TEXT, GUID, DATE, IS_FROM_ME, CHIS, HANDLER FROM sms').all();
    db.close();
    const msgs = assembleSmsMessages(rows);
    expect(msgs).toHaveLength(4);
    expect(msgs[0].direction).toBe('in');
    expect(msgs[0].text).toBe('I');
    expect(msgs[1].direction).toBe('out');
    expect(msgs[2].text).toBe('Part one. Part two.');
    expect(msgs[2].guid).toBe('guid-3');
    expect(msgs[3].text).toBe('MMS');
    for (const m of msgs) expect(m.dateIso).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('parses call records', () => {
    const db = openDb(path.join(fx.backupDir, '0e343a2d0a70c1579a24c7755ed061cf706c03d5'), fx.password);
    const rows = db.prepare('SELECT GUID, CALLTYPE, NUMBER, STARTED, DURATION FROM sms').all();
    db.close();
    const calls = parseCallRecords(rows);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toMatchObject({ guid: 'call-1', direction: 'incoming', number: '+8613800138000', duration: '5m59s' });
    expect(calls[1].direction).toBe('outgoing');
    expect(calls[2]).toMatchObject({ direction: 'missed', duration: '' });
  });

  it('reads the MMS attachment from the media directory', () => {
    expect(fs.existsSync(fx.mediaFile)).toBe(true);
    expect(fs.readFileSync(fx.mediaFile).slice(0, 3).toString('hex')).toBe('ffd8ff');
  });

  it('exposes the media dir hash used by the importer', () => {
    expect(fs.existsSync(path.join(fx.backupDir, MEDIA_DIR_HASH))).toBe(true);
  });
});
