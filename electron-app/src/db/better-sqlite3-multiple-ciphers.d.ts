/**
 * better-sqlite3-multiple-ciphers 的本地最小类型声明。
 *
 * 该包自带 index.d.ts，但其 package.json 的 "exports" 未声明 types 条件，
 * 在 Bundler 解析下 TS 无法找到声明（TS7016）。这里给出数据层实际用到的最小接口。
 * 仅声明我们用到的子集，避免引入第三方 @types。
 */
declare module 'better-sqlite3-multiple-ciphers' {
  interface RunResult {
    changes: number;
    lastInsertRowid: number | bigint;
  }

  interface Statement<BindParameters extends unknown[] = unknown[]> {
    run(...params: BindParameters): RunResult;
    get<T = unknown>(...params: BindParameters): T | undefined;
    all<T = unknown>(...params: BindParameters): T[];
  }

  interface Database {
    pragma(source: string, options?: { simple?: boolean }): unknown;
    exec(sql: string): Database;
    prepare<BindParameters extends unknown[] = unknown[]>(sql: string): Statement<BindParameters>;
    transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R;
    /** 注册 SQL 标量函数（T17③a：documents:query 的 onlySubpoena 复用 isSubpoenaFile 判定单一出处） */
    function(name: string, fn: (...args: unknown[]) => unknown): Database;
    close(): void;
  }

  interface DatabaseConstructor {
    new (filename: string, options?: Record<string, unknown>): Database;
  }

  const Database: DatabaseConstructor;
  export = Database;
}
