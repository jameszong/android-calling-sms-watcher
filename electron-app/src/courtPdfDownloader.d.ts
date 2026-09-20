/**
 * src/courtPdfDownloader.js（历史 .js 模块，不在 tsconfig.include）的最小类型声明。
 *
 * 仅声明 TS 消费方实际用到的导出的子集（传票文件名检测，M4 待办快照用，
 * 任务书 §4.3 summons_unscheduled 行——检测口径唯一出处仍是 .js 本体，
 * 本声明不复制正则）。后续 TS 消费方新增导出时按 .js 的 JSDoc 同步补，
 * 不得在此改写语义。先例：src/db/better-sqlite3-multiple-ciphers.d.ts。
 */

/** 文件名是否命中「传票」（/传票/ 测试；空入参 false） */
export function isSubpoenaFile(filename: string | null | undefined): boolean;

/** 从文本抽取标准案号子串（CASE_NUMBER_REGEX 组 1，去【】外壳；无命中 null。卡⑧ batchCaseNumber 消费，口径唯一出处仍是 .js 本体） */
export function extractCaseNumber(text: string | null | undefined): string | null;

/** 从下载文件列表中筛出传票文件项 */
export function findSubpoenaFiles(
  files: Array<{ name: string; filePath: string }>,
): Array<{ name: string; filePath: string }>;
