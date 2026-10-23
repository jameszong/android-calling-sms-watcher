/**
 * settings 读取缓存（阶段 A：getSetting 内存快照）契约测试。
 *
 * 背景：`getSetting` 原先每次调用都 `getDb()` 新开一条 SQLite 连接。settings 是
 * 读多写少的极小表，热路径（设备轮询 / 推送 / 开庭提醒）里建连开销远大于查询。
 * 阶段 A 用 module 作用域整表快照把「N 次建连」压成「1 次建连 + N 次 Map 查找」。
 *
 * 本文件钉死的契约（顺序即语义）：
 *  ① 缓存命中：同一次快照内重复读值一致；
 *  ② `setSetting` 写成功后失效缓存——同键覆盖、新增键都必须立刻可见；
 *  ③ **语义逐字等价**：键不存在 → defaultValue；键存在但 value 为 NULL → null（不回落默认值）；
 *  ④ 失效纪律的边界：绕过 `setSetting` 直写库（callRecordingService 的 callAudio.* 写点形态）
 *     在快照存活期**不可见**。这不是 bug 而是契约——所以任何将被 getSetting 读取的键，
 *     写入必须走 `setSetting`（database.js 内注释与本条测试同源）。
 *
 * 模式照搬 test/db/getAllCaseNumbers.test.ts：vi.mock('electron') + 动态 import
 * database.js + 临时库，零 electron 运行时/网络/设备。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-settings-cache-'));
vi.mock('electron', () => ({
  app: { getPath: () => tmpDir },
}));

const dbFile = path.join(tmpDir, 'android_monitor.db');

type SettingsDb = {
  initDb: () => void;
  getSetting: (key: string, defaultValue?: string) => string | null;
  setSetting: (key: string, value: unknown) => void;
};

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: SettingsDb = await import('../../src/database.js');

/** 测试侧直写（绕过 setSetting，模拟 callRecordingService 的 callAudio.* 写点） */
function rawWrite(key: string, value: string | null): void {
  const db = new Database(dbFile);
  try {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  // 用例间复位缓存：setSetting 是唯一失效点（本文件的被测契约），
  // 顺带把上一例留下的快照清掉，避免用例互相污染。
  dbMod.setSetting('__cache_reset__', String(Date.now()));
});

describe('getSetting 内存快照（阶段 A）', () => {
  it('① 缓存命中：两次读取值一致（快照内不再触库）', () => {
    dbMod.setSetting('test_key', 'test_value');
    expect(dbMod.getSetting('test_key')).toBe('test_value');
    expect(dbMod.getSetting('test_key')).toBe('test_value');
  });

  it('② setSetting 失效缓存：同键覆盖后读到新值', () => {
    dbMod.setSetting('k1', 'v1');
    expect(dbMod.getSetting('k1')).toBe('v1');
    dbMod.setSetting('k1', 'v2');
    expect(dbMod.getSetting('k1')).toBe('v2');
  });

  it('② 新增键在快照重建后可见（先读建立快照，再写新键）', () => {
    // 先读一个不存在的键 ⇒ 快照建立（此时 k_new 还不在表里）
    expect(dbMod.getSetting('k_absent', 'fallback')).toBe('fallback');
    dbMod.setSetting('k_new', 'fresh');
    expect(dbMod.getSetting('k_new')).toBe('fresh');
  });

  it('③ 键不存在 → defaultValue；value 为 NULL → null（与旧实现逐字等价）', () => {
    expect(dbMod.getSetting('no_such_key', 'def')).toBe('def');
    expect(dbMod.getSetting('no_such_key')).toBe(''); // 默认参空串，同旧签名

    dbMod.setSetting('null_value_key', null);
    expect(dbMod.getSetting('null_value_key', 'def')).toBeNull();
  });

  it('④ 直写库在快照存活期不可见；setSetting 失效后可见（失效纪律的边界）', () => {
    dbMod.setSetting('warm', '1');
    expect(dbMod.getSetting('warm')).toBe('1'); // 快照已建立

    rawWrite('raw_only_key', 'raw_value');
    expect(dbMod.getSetting('raw_only_key', 'miss')).toBe('miss'); // 快照里没有它

    dbMod.setSetting('warm', '2'); // 任一 setSetting 都会失效整张快照
    expect(dbMod.getSetting('raw_only_key')).toBe('raw_value');
  });
});
