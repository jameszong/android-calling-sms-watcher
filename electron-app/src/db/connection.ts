/**
 * 数据层连接助手。
 *
 * 与 src/database.js 保持一致的访问约定：WAL + 短连接（每次操作新开、用完即关）。
 * 生产环境的数据库路径惰性取 Electron userData（不在模块顶层 import electron，
 * 以便本模块在纯 Node/Vitest 下可被引用）；测试通过 setTestDbPath 注入临时库。
 */
import path from 'node:path';
import { createRequire } from 'node:module';
import type DatabaseCtorType from 'better-sqlite3-multiple-ciphers';

const nodeRequire = createRequire(import.meta.url);

/** 由构造函数推导其实例类型（本地 .d.ts 以 export= 导出构造器） */
type SqliteDatabase = InstanceType<typeof DatabaseCtorType>;

const DatabaseCtor = nodeRequire('better-sqlite3-multiple-ciphers') as new (
  filename: string,
  options?: Record<string, unknown>,
) => SqliteDatabase;

export type DB = SqliteDatabase;

/** 生产库文件名，与 database.js 一致 */
const DB_FILENAME = 'android_monitor.db';

let testDbPath: string | null = null;

/** 仅供测试：切换到指定临时库；传 null 恢复 userData 默认库 */
export function setTestDbPath(p: string | null): void {
  testDbPath = p;
}

function defaultDbPath(): string {
  // 仅在真正需要且未注入测试路径时才加载 electron
  const { app } = nodeRequire('electron') as typeof import('electron');
  return path.join(app.getPath('userData'), DB_FILENAME);
}

/** 打开一个启用 WAL 的短连接；调用方负责 close() */
export function openDb(dbPath?: string): DB {
  const file = dbPath ?? testDbPath ?? defaultDbPath();
  const db = new DatabaseCtor(file);
  db.pragma('journal_mode = WAL');
  // 与 database.js getDb 一致：默认 busy timeout 为 0，迁移大事务与
  // 设备轮询并发写时会直接 SQLITE_BUSY 抛错。
  db.pragma('busy_timeout = 5000');
  return db;
}

/** 当前生效的库路径（测试/诊断用） */
export function resolveDbPath(dbPath?: string): string {
  return dbPath ?? testDbPath ?? defaultDbPath();
}
