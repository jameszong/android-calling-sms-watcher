/**
 * pdfAssemble — 卷宗 PDF 拼装层。
 *
 * 在 pdfKit.mergePdfsWithPageNumbers 之上提供：
 * - 按归档项顺序展平的材料清单合并；
 * - 每个文件在合并结果中的起止页码映射（供卷内目录"页次"列）。
 *
 * 纯本地操作，不联网、不调用 Python。
 */
import {
  mergePdfsWithPageNumbers,
  type MergeSource,
} from '../pdfKit';

/** 参与合并的一个材料（带归档项上下文） */
export interface AssembleItem extends MergeSource {
  /** 归档清单编号 */
  itemCode: string;
  /** 归档项名称 */
  itemName: string;
  /** 库中文书 id（调试用） */
  docId?: number;
}

/** 单份材料的页码区间 */
export interface PageRange {
  docId?: number;
  itemCode: string;
  itemName: string;
  title: string;
  filePath: string;
  startPage: number;
  endPage: number;
  pages: number;
}

export interface AssembleResult {
  outPath: string;
  totalPages: number;
  ranges: PageRange[];
  /** 未能并入正文的文件与原因 */
  failed: { filePath: string; reason: string }[];
  /** 因页面旋转而未画页码的页数 */
  pagesWithoutNumber: number;
}

/** pdfKit 合并函数的最小结构，便于测试替身注入 */
export type MergeFn = (
  sources: MergeSource[],
  outPath: string,
  opts?: { onFileDone?: (done: number, total: number) => void },
) => Promise<{
  pages: number;
  perFilePages: number[];
  failed?: { filePath: string; reason: string }[];
  pagesWithoutNumber?: number;
}>;

/**
 * 按 items 顺序合并为一个带页码的 PDF，并产出每个材料的起止页码。
 *
 * - 缺失/不可读文件（pdfKit 会给出 0 页）不会出现在 ranges 中；
 * - 页码从 1 开始连续编号；
 * - 当没有任何有效页时抛出错误（调用方决定是否降级）。
 */
export async function assembleArchivePdf(
  items: AssembleItem[],
  outPath: string,
  mergeFn: MergeFn = mergePdfsWithPageNumbers,
  opts: { onFileDone?: (done: number, total: number) => void } = {},
): Promise<AssembleResult> {
  if (!items || items.length === 0) {
    throw new Error('assembleArchivePdf: 没有可合并的材料');
  }

  const sources: MergeSource[] = items.map((it) => ({
    filePath: it.filePath,
    title: it.title,
  }));

  const {
    pages: totalPages,
    perFilePages,
    failed = [],
    pagesWithoutNumber = 0,
  } = await mergeFn(sources, outPath, opts);

  const ranges: PageRange[] = [];
  let cursor = 1;
  items.forEach((it, idx) => {
    const filePages = perFilePages[idx] ?? 0;
    if (filePages > 0) {
      ranges.push({
        docId: it.docId,
        itemCode: it.itemCode,
        itemName: it.itemName,
        title: it.title ?? it.filePath,
        filePath: it.filePath,
        startPage: cursor,
        endPage: cursor + filePages - 1,
        pages: filePages,
      });
      cursor += filePages;
    }
  });

  return { outPath, totalPages, ranges, failed, pagesWithoutNumber };
}
