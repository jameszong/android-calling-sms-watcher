/**
 * T11-A：device_transports 存量 FQDN 尾点脏行的幂等迁移测试（临时真实库，
 * 模式照搬 writePath.test.ts：vi.mock('electron') + 动态 import database.js，
 * 断言全部走真实 SQL）。
 *
 * 钉住迁移语义：
 *  - 尾点行 + 剥点后同名行并存 → DELETE 尾点行（保留规范名行）；
 *  - 只有尾点行 → UPDATE 成剥点名（主键不撞），kind 由 unknown 补正 wifi-mdns；
 *  - 无尾点行 → 零改动（ip:port / 裸 serial / 任意 `主机名.` 不误伤）；
 *  - 连跑两遍幂等。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-identity-rootdot-test-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

import { setTestDbPath, openDb } from '../../src/db/connection.js';

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

setTestDbPath(path.join(tmpDir, 'android_monitor.db'));

const CONNECT = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp';
const CONNECT_DOTTED = `${CONNECT}.`;
const PAIRING_DOTTED = 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp.';
const CANON = 'android:R5CN90784DH';

interface TRow {
  transport_serial: string;
  canonical_id: string;
  kind: string | null;
}

function seed(rows: Array<{ serial: string; kind: string | null; canonical?: string }>): void {
  const db = openDb();
  try {
    db.exec('DELETE FROM device_transports;');
    const st = db.prepare(
      `INSERT INTO device_transports
         (transport_serial, canonical_id, kind, endpoint, state, first_seen_at, last_seen_at)
       VALUES (?, ?, ?, NULL, 'online', '2026-09-16T00:00:00Z', '2026-09-16T00:00:00Z')`,
    );
    for (const r of rows) {
      st.run(r.serial, r.canonical ?? CANON, r.kind);
    }
  } finally {
    db.close();
  }
}

function listAll(): TRow[] {
  const db = openDb();
  try {
    return db
      .prepare('SELECT transport_serial, canonical_id, kind FROM device_transports ORDER BY transport_serial')
      .all() as TRow[];
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb(); // 建表（首轮迁移对空表零命中）
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('T11-A 存量尾点行迁移', () => {
  it('尾点行与剥点同名行并存 → 删尾点行，保留规范名行（canonical 不动）', () => {
    seed([
      { serial: CONNECT, kind: 'wifi-mdns', canonical: 'android:KEEPME' },
      { serial: CONNECT_DOTTED, kind: 'unknown' },
    ]);
    dbMod.initDb();
    const rows = listAll();
    expect(rows.map((r) => r.transport_serial)).toEqual([CONNECT]);
    expect(rows[0].canonical_id).toBe('android:KEEPME');
    // 连跑第二遍幂等
    dbMod.initDb();
    expect(listAll().map((r) => r.transport_serial)).toEqual([CONNECT]);
  });

  it('只有尾点行（connect）→ UPDATE 剥点 + kind unknown 补正 wifi-mdns', () => {
    seed([{ serial: CONNECT_DOTTED, kind: 'unknown' }]);
    dbMod.initDb();
    expect(listAll()).toEqual([{ transport_serial: CONNECT, canonical_id: CANON, kind: 'wifi-mdns' }]);
    // 幂等：第二遍零改动
    dbMod.initDb();
    expect(listAll()).toEqual([{ transport_serial: CONNECT, canonical_id: CANON, kind: 'wifi-mdns' }]);
  });

  it('只有尾点行（pairing）→ UPDATE 剥点；kind 保持 unknown（pairing 不是数据通道，不补 wifi-mdns）', () => {
    seed([{ serial: PAIRING_DOTTED, kind: 'unknown' }]);
    dbMod.initDb();
    expect(listAll()).toEqual([
      { transport_serial: 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp', canonical_id: CANON, kind: 'unknown' },
    ]);
  });

  it('无尾点行 → 零改动：ip:port / 裸 serial / 主机名. / 规范 mDNS 名都不误伤', () => {
    const keep = [
      { serial: '192.168.100.175:43013', kind: 'wifi-ip' },
      { serial: 'R5CN90784DH', kind: 'usb' },
      { serial: 'myhost.example.', kind: 'unknown' },
      { serial: CONNECT, kind: 'wifi-mdns' },
    ];
    seed(keep);
    const before = listAll();
    dbMod.initDb();
    expect(listAll()).toEqual(before);
  });

  it('kind 已正确但历史 unknown 的规范名行也补正（与 UPDATE 剥点解耦的第三段）', () => {
    seed([{ serial: CONNECT, kind: null }]);
    dbMod.initDb();
    expect(listAll()[0].kind).toBe('wifi-mdns');
  });
});
