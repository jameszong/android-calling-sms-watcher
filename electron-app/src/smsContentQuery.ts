/**
 * adb `content query` 输出解析（系统 sms provider 与 B2 辅助 APK provider 同构）
 * —— **唯一出处**（纯函数、零 IO）。
 *
 * 背景（2026-11-27 长短信缺陷）：设备对 body 含真实换行的短信，输出形态是
 *   Row: 0 _id=…, date=…, type=…, address=…, body=首行
 *   第二行
 *   第三行
 *   Row: 1 …
 * 旧实现（deviceMonitor.parseSmsLog / syncManager.parseSmsLogs / helperClient
 * .parseHelperRows）各自按 `\n` 逐行切，只对含 `Row: N` 的那一行做 `body=(.*)`，
 * 于是正文只剩首行（库内 ≥90 条同型残文）；B2 辅助 APK 链（Android 9/MIUI）
 * 同型截断。本模块是三条链共享的**列感知分块解析核心**。
 *
 * 本模块的契约：
 *  - **不按 `\n` 切行**：按「行首 `Row: N ` 且同行带签名」分块。签名 =
 *    `columns[0]=` 且（columns 含 date 时）`date=` —— 正文里恰好以
 *    `Row: 9 用户正文` 开头的行不会被误切。
 *    ⚠ 残余风险：正文若出现**完整伪行** `Row: 9 _id=99, date=…`（adb 文本无转义，
 *    无法与真实块首区分）仍会被当成新块；不为此引入状态机（已评估：收益低、
 *    复杂度高，且真实长短信正文极少恰好满足该签名）。
 *  - **列感知**：按 columns 顺序以「`, 下一列=`」锚定；最后一列贪婪到块尾，允许
 *    包含 `\n`、`,`、`=`、中文标点、空行；内部换行原样保留；
 *  - 输出统一把 `\r\n` 归一为 `\n`（Windows adb 传输会把 LF 翻成 CRLF），
 *    入库/UI 两平台稳定；
 *  - `parseContentQueryRows` 返回**实际出现的列**（缺列不虚构）+ hasBody，
 *    调用方按各自旧口径补值：系统短信链缺字段给 null（旧正则不匹配语义），
 *    helper 链缺列/空值给 ''（helper 旧口径）；
 *  - 没有任何可识别字段的脏块跳过；**永不抛**：调用方（实时监控/历史同步/
 *    辅助 APK 分页）对异常零容忍，脏输出只要可解析就返回。
 *
 * 调用方接线（本模块不做映射，保持零依赖）：
 *  - `src/deviceMonitor.js#parseSmsLog` → 取首个块（`Row: 0`，date DESC 最新），
 *    缺 body 字段 ⇒ 返回 null 由下轮重试（android_id 去重不得锁死空正文）；
 *  - `src/syncManager.js#parseSmsLogs` → 全部块映射为 sync record（缺 body ⇒ ''）；
 *  - `src/helper/helperClient.ts#parseHelperRows` → 全部块按 columns 补 ''。
 */

/**
 * 系统短信 provider 的 content query 投影（deviceMonitor / syncManager 共用
 * **唯一出处**）。
 * ⚠ body 必须是最后一列：解析器把「最后一列」贪婪到块尾以容纳正文里的真实换行；
 * 顺序变更会让 body 截断/串列（test/smsContentQuery.test.ts 有防呆断言）。
 */
export const SMS_CONTENT_QUERY_PROJECTION = '_id:date:type:address:body';

/** 系统短信投影列序（与常量同源，不另抄一份字符串）。 */
const SMS_CONTENT_QUERY_COLUMNS: readonly string[] = SMS_CONTENT_QUERY_PROJECTION.split(':');

/** 单个 `Row: N` 块的短信解析结果；缺失字段为 null，body 恒为 string（空为 ''）。 */
export interface SmsContentQueryRow {
  _id: string | null;
  date: string | null;
  type: string | null;
  address: string | null;
  body: string;
  /** 块内是否出现 `body=` 字段（值为空也算 true；字段缺失 ⇒ false）。 */
  hasBody: boolean;
}

/** 共享分块核心的单行结果（列无关，helper/短信两条链共用）。 */
export interface ParsedContentQueryRow {
  /** 实际出现的列 → trim 后的值；缺列不出现在这里（调用方按旧口径补 ''/null）。 */
  values: Record<string, string>;
  /** 块内是否出现 `body=` 字段（columns 未包含 body 时恒 false）。 */
  hasBody: boolean;
}

/** 剥块首的 `Row: N ` 前缀（容忍 `Row:0` / `Row: 0` 的空白差异，helper 旧口径）。 */
const ROW_PREFIX = /^Row:[ \t]*\d+[ \t]+/;
/** _id 只认纯数字（与旧 /_id=(\d+)/ 口径一致）。 */
const PURE_DIGITS = /^\d+$/;

/**
 * 解析 adb `content query` 原始输出，返回按出现顺序排列的全部分块（列感知）。
 *
 * @param output  adb 原始 stdout（可能 CRLF/LF，可能含 adb 杂音或空输出）
 * @param columns 投影列序（第一条为签名列；含 `date` 时 date 也进签名）
 */
export function parseContentQueryRows(
  output: string | null | undefined,
  columns: readonly string[],
): ParsedContentQueryRow[] {
  if (typeof output !== 'string' || output.length === 0 || columns.length === 0) return [];

  // CRLF → LF：Windows adb 传输的换行翻译；保留正文内部真实换行。
  let normalized = output.replace(/\r\n/g, '\n');
  if (normalized.charCodeAt(0) === 0xfeff) normalized = normalized.slice(1);

  const starts = findRowStarts(normalized, columns);
  const rows: ParsedContentQueryRow[] = [];
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : normalized.length;
    let block = normalized.slice(starts[i], end).replace(ROW_PREFIX, '');
    // 块尾那个换行是「下一 Row 的分隔符」/ adb 输出终止符，不属于最后一列。
    if (block.endsWith('\n')) block = block.slice(0, -1);

    const row = parseContentBlock(block, columns);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * 收集所有「成立」的块首偏移。
 *
 * 边界签名（P2，2026-11-27 复审）：行首 `Row: N ` 的**同一行**还必须出现
 * `columns[0]=`，且 columns 含 date 时还须出现 `date=`；这样正文里的
 * `Row: 9 用户正文`、`Row: 9 _id=99`（无 date）等伪行都不会切块。
 */
function findRowStarts(text: string, columns: readonly string[]): number[] {
  const firstMarker = `${columns[0]}=`;
  const needsDate = columns.includes('date');
  const starts: number[] = [];
  // 每次调用新建 g 正则：不把带 lastIndex 的状态挂在模块级（重入/worker 安全）。
  const rowLine = /^Row:[ \t]*\d+[ \t]+/gm;
  for (const m of text.matchAll(rowLine)) {
    const start = m.index ?? 0;
    const lineEndRaw = text.indexOf('\n', start);
    const line = text.slice(start, lineEndRaw === -1 ? text.length : lineEndRaw);
    if (!line.includes(firstMarker)) continue;
    if (needsDate && !line.includes('date=')) continue;
    starts.push(start);
  }
  return starts;
}

/** 单块解析：按列序锚定、最后一列到块尾；没有任何可识别字段 ⇒ null。 */
function parseContentBlock(
  block: string,
  columns: readonly string[],
): ParsedContentQueryRow | null {
  interface Marker {
    /** 该列 `col=` 之后的第一个字符偏移（值的起点）。 */
    colEnd: number;
    /** 该列标记的边界起点（`, ` 里逗号的位置；块首列 = 0），上一个值到此为止。 */
    boundaryStart: number;
  }

  // content query 把一行的所有列值打印在**同一物理行**，换行只可能出现在最后一列
  // （body）的值里。标记搜索因此限制在块首行：
  //  - 防止缺列（如 date 缺失）时把后面正文/伪行里的同名列当成该列；
  //  - 天然满足「最后一列取到块尾」（body 的换行不被任何标记搜索穿越）。
  const firstLineEnd = block.indexOf('\n');
  const firstLine = firstLineEnd === -1 ? block : block.slice(0, firstLineEnd);

  const markers: Array<Marker | null> = new Array(columns.length).fill(null);
  let searchFrom = 0;

  for (let i = 0; i < columns.length; i++) {
    const marker = `${columns[i]}=`;
    let nameStart = -1;
    let boundaryStart = 0;

    if (i === 0) {
      // 首列：允许块首有少量缩进空白（真实 adb 输出没有，防御脏输出）。
      const lead = /^[ \t]*/.exec(firstLine)![0].length;
      if (firstLine.startsWith(marker, lead)) {
        nameStart = lead;
        boundaryStart = 0;
      }
    }
    if (nameStart < 0) {
      const idx = firstLine.indexOf(`, ${marker}`, searchFrom);
      if (idx >= 0) {
        nameStart = idx + 2; // 跳过 ", "
        boundaryStart = idx;
      }
    }
    if (nameStart < 0) continue;
    markers[i] = { colEnd: nameStart + marker.length, boundaryStart };
    searchFrom = nameStart + marker.length;
  }

  const found = markers.some((m) => m !== null);
  if (!found) return null;

  const values: Record<string, string> = {};
  for (let i = 0; i < columns.length; i++) {
    const marker = markers[i];
    if (!marker) continue;

    // 值边界：下一个**实际找到**的列标记（列缺失时跳过，继续向后锚定）。
    let end = firstLine.length;
    let nextBoundary: number | null = null;
    for (let j = i + 1; j < columns.length; j++) {
      const next = markers[j];
      if (next) {
        nextBoundary = next.boundaryStart;
        break;
      }
    }
    if (nextBoundary !== null) {
      end = nextBoundary;
    } else if (i === columns.length - 1) {
      // 末列（body/name）：贪婪到块尾，允许内部真实换行。
      end = block.length;
    } else {
      // 非末列且后面已没有任何已知列标记（异形/未知列尾巴）：截在块首行内
      // 下一个 `, `（或行尾），绝不吞掉后续正文/伪行（非末列的值按
      // content query 格式不可能含换行）。
      const comma = firstLine.indexOf(', ', marker.colEnd);
      if (comma >= 0) end = comma;
    }
    values[columns[i]] = block.slice(marker.colEnd, end).trim();
  }

  return { values, hasBody: Object.prototype.hasOwnProperty.call(values, 'body') };
}

/**
 * 解析系统短信 content query 的原始输出，返回按出现顺序排列的全部短信块。
 *
 * 缺字段保持 null（调用方沿用各自的 `|| '未知'` / `|| ''` 兜底）；
 * 缺 body 字段时 body='' 且 hasBody=false —— 实时监控据此返回 null（下轮重试），
 * 历史同步据此写 ''（旧 fallback 口径）。
 */
export function parseSmsContentQuery(output: string | null | undefined): SmsContentQueryRow[] {
  return parseContentQueryRows(output, SMS_CONTENT_QUERY_COLUMNS).map(({ values, hasBody }) => {
    const idRaw = values._id;
    return {
      _id: idRaw !== undefined && PURE_DIGITS.test(idRaw) ? idRaw : null,
      date: values.date ?? null,
      type: values.type ?? null,
      address: values.address ?? null,
      body: values.body ?? '',
      hasBody,
    };
  });
}