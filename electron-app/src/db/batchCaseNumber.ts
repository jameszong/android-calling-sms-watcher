/**
 * 卡⑧（2026-09-20，docs/开发任务书-⑧案号继承与待办降噪.md 裁决 A/B）：
 * 同批（同一 sms_id）文书的案号继承——纯函数，零 IO、零 electron、零网络。
 *
 * 背景：12368 短信正文常不含案号，批内只有部分文件名带案号；其余文件
 * 走 database.js:1512 派生（path+name+url）也抽不到 ⇒ case_number=NULL
 * ⇒ 立即产「文书未归案：未识别案号」待办（噪声源）。本模块判定
 * 「批内案号唯一可继承」，接线在 courtPdfDownloader.processSmsCourtLinks
 * （继承者显式传 case_number 给 addCourtDocument，建案/关联由写入即富化
 * enrichDocumentOnInsert 自动完成）；存量口径同源于 documentService
 * .backfillSmsDocCaseNumbers（其复用本模块的两个抽取函数）。
 *
 * 口径（裁决 A，逐字对应）：
 *  - 候选集 S = {归一(短信正文)} ∪ {归一(每文件 name/URL 抽取)}；
 *  - 文件抽取 = database.js:1512 同口径（extractCaseNumber，唯一出处），
 *    **去掉 path 前缀**——路径前缀案号即正文案号，已含于 S（裁决 A 括注）；
 *  - 正文抽取 = normalizeCaseNumber 先行（半角括号/空格先归一再判），
 *    再用 extractCaseNumber 判定归一结果确为标准案号子串
 *    （normalize 无匹配时原样返回整串，不能以「非空」当作「有案号」）；
 *  - |S|==1 ⇒ 批内无案号文件继承该案号；|S|>1 歧义不猜；|S|==0 无源可继；
 *  - 文件自身可抽到 ⇒ 返回 null（走既有入库派生，继承不覆写自己的号）。
 *
 * 循环依赖说明：本模块静态 import courtPdfDownloader.js（取 extractCaseNumber
 * 口径），downloader 侧对本模块只经 processSmsCourtLinks 内动态 import
 * （该函数既有约定：database/pusher/settingsService 均是 await import），
 * 静态图无环。documentService→此处→downloader 与既有
 * documentService→courtPdfDownloader(isSubpoenaFile) 同边向，不成环。
 */
import { extractCaseNumber } from '../courtPdfDownloader.js';
import { normalizeCaseNumber } from './caseNumber';

/** 批内单个文件的最小形态（裁决 B 签名；与下载器 returnedFiles 字段对齐） */
export interface BatchFileRef {
  /** 文件名（court_documents.document_name 同值） */
  name?: string | null;
  /** 落盘路径——**不参与抽取**（裁决 A：路径前缀案号=正文案号，已含于 S），字段保留以对齐裁决 B 入参形态 */
  filePath?: string | null;
  /** 来源 URL（court_documents.original_url 同值） */
  originalUrl?: string | null;
}

/**
 * 文件自身的案号（裁决 A「归一(文件 name/URL 抽取)」）：
 * 拼接 name+URL 后走 database.js:1512 同一抽取函数 extractCaseNumber，
 * 命中再 normalizeCaseNumber 收口（与入库派生逐字节同结果）。
 * 抽不到 → ''。
 */
export function extractFileCaseNumber(file: BatchFileRef): string {
  const joined = `${file?.name ?? ''} ${file?.originalUrl ?? ''}`.trim();
  if (!joined) return '';
  const raw = extractCaseNumber(joined);
  return raw ? normalizeCaseNumber(raw) : '';
}

/**
 * 短信正文的案号（裁决 A「归一(短信正文)」）：先 normalizeCaseNumber
 * （去空白 + 半角括号转全角 + 命中标准子串则抽取），再用 extractCaseNumber
 * 验证归一结果确为标准案号——normalizeCaseNumber 对无案号串会原样返回
 * 整串（如文件名/目录串），非空 ≠ 有案号，必须过抽取口径判定。
 * 无案号 → ''。
 */
export function extractSmsBodyCaseNumber(smsContent: string | null | undefined): string {
  if (!smsContent) return '';
  const normalized = normalizeCaseNumber(smsContent);
  if (!normalized) return '';
  return extractCaseNumber(normalized) ? normalized : '';
}

/**
 * 裁决 B 主函数：逐文件返回「应显式继承的案号」（null=不继承）。
 *
 * 返回数组与入参 files 等长、同序：
 *  - 文件自身可抽到案号 → null（既有入库派生会写到同一个值，继承不重复介入）；
 *  - 抽不到且 |S|==1 → S 的唯一值（继承）；
 *  - 其余（|S|>1 歧义 / |S|==0 无源 / 空批）→ null。
 */
export function deriveBatchCaseInheritance(
  files: BatchFileRef[],
  smsContent: string,
): Array<string | null> {
  if (!files || files.length === 0) return [];
  const own = files.map(extractFileCaseNumber);
  const set = new Set<string>();
  const body = extractSmsBodyCaseNumber(smsContent);
  if (body) set.add(body);
  for (const c of own) if (c) set.add(c);
  const sole = set.size === 1 ? [...set][0] : null;
  return own.map((c) => (c ? null : sole));
}
