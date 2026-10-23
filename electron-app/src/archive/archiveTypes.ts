/**
 * 卷宗归档模块共享类型与清单转发。
 *
 * 本文件只包含纯数据/类型，不 import 数据库、PDF 库或 Electron，
 * 便于在任意层（主进程、测试）复用。
 *
 * 清单口径：仅 practical 实用版 10 项（按诉讼进程，本项目自研）。
 * 评查版（诉讼/刑事/非诉）本期不提供：早期草案的条目名称与数组编排
 * 派生自一个 Elastic License 2.0 仓库的数据表，已于 2026-09-10 评审后
 * 删除；恢复需按《律师业务档案管理办法》与律协公开评查细则独立取证。
 * 详见 src/classifier/checklist.ts 头部说明。
 */

/** 归档模板类型 */
/**
 * 归档模板类型与清单项类型统一来自 classifier/checklist（单一事实源）。
 */
import { PRACTICAL_CHECKLIST, getChecklist as getChecklistFromSource } from '../classifier/checklist';

export type { ArchiveTemplate, ChecklistItem } from '../classifier/checklist';
import type { ArchiveTemplate, ChecklistItem } from '../classifier/checklist';

/** 归档文书输入行（对应 court_documents 的归档相关字段） */
export interface ArchiveDocumentInput {
  id: number;
  document_name: string;
  file_path: string;
  /** 归档清单编号（当前仅 p01..p10；lt_/cr_/nl_ 已废弃），空或未分类归最后一项 */
  archive_item: string | null;
  /** 文书规范种类标签（传票/判决书…），仅用于目录展示 */
  doc_type: string | null;
  doc_title: string | null;
  /** 内容哈希，已去重时可直接提供；为空则构建时实时计算 */
  content_hash: string | null;
  /** 组内排序（小在前） */
  sort_order: number;
}

/** 案件元信息（封面/登记表用，全部可选，缺省以空字符串占位） */
export interface ArchiveCaseMeta {
  caseNumber: string;
  courtName?: string;
  title?: string;
  parties?: string;
}

/** 归档构建入参 */
export interface BuildArchiveOptions {
  caseNumber: string;
  template: ArchiveTemplate;
  outRoot: string;
  /** 案件元信息（不传则只使用案号） */
  caseMeta?: ArchiveCaseMeta;
  /** 文书行（repository 层读取后传入时使用）；与直接读库互斥 */
  documents?: ArchiveDocumentInput[];
  /** 测试用：显式数据库路径；生产留空走 userData 默认库 */
  dbPath?: string;
  /**
   * 进度回调（卷宗合并是同步重 IO/CPU 任务，主进程靠它向前端转发百分比，
   * 否则大卷宗期间界面只有转圈，用户无法判断是否卡死）。
   */
  onProgress?: (phase: 'group' | 'merge' | 'docx' | 'done', done: number, total: number) => void;
}

/** 已按归档项分组的材料 */
export interface ArchiveGroup {
  itemCode: string;
  itemName: string;
  required: boolean;
  docs: ArchiveDocumentInput[];
}

/** 产出的单个文件 */
export interface ProducedFile {
  path: string;
  kind: 'cover' | 'register' | 'catalog' | 'merged_pdf';
}

/** 兼容名（db/types 转发用）：同一概念不另定义第二份 */
export type ArchiveOutFile = ProducedFile;
export type ArchiveOutFileKind = ProducedFile['kind'];

/** 构建结果 */
export interface BuildArchiveResult {
  ok: boolean;
  outDir: string;
  files: ProducedFile[];
  /** 缺失的必需清单项名称 */
  missingRequired: string[];
  warnings: string[];
  /** 合并后的卷宗材料总页数（未能合并时为 0） */
  pages: number;
  /** 仅 IPC 包装层失败时附带（服务层失败靠抛错，不产此字段） */
  error?: string;
}

/** 卷内目录中的一行材料（页码区间） */
export interface CatalogEntry {
  seq: number;
  itemCode: string;
  itemName: string;
  documentName: string;
  /** 起始页（无 PDF 页时为空） */
  startPage: number | null;
  /** 结束页 */
  endPage: number | null;
  merged: boolean;
}

/**
 * 构建依赖（文件 IO / PDF 合并 / docx 生成 / 哈希），默认用真实实现，
 * 测试可注入替身。核心纯逻辑 buildArchiveFromGroups 通过本接口与副作用隔离。
 *
 * 任务 I（2026-10-24）：IO 端口一律**异步**——卷宗内单份文书常见 5–30MB，
 * 同步 `readFileSync`/`existsSync` 会把主进程事件循环按住（界面转圈、IPC 无响应）。
 */
export interface ArchiveDeps {
  exists(p: string): Promise<boolean>;
  mkdir(p: string, opts: { recursive: boolean }): Promise<void>;
  /** 整文件读（哈希与存在性判定的唯一入口：ENOENT 即"文件丢失"） */
  readFile(p: string): Promise<Buffer>;
  mergePdfsWithPageNumbers(
    sources: { filePath: string; title?: string }[],
    outPath: string,
    opts?: { onFileDone?: (done: number, total: number) => void },
  ): Promise<{
    pages: number;
    perFilePages: number[];
    failed?: { filePath: string; reason: string }[];
    pagesWithoutNumber?: number;
  }>;
  writeDocx(
    outPath: string,
    model: {
      kind: 'cover' | 'register' | 'catalog';
      meta: ArchiveCaseMeta;
      date: string;
      entries?: CatalogEntry[];
      missingRequired?: string[];
      pages?: number;
    },
  ): Promise<void>;
}

/* ------------------------------------------------------------------ */
/* 清单常量：来自 classifier/checklist（单一事实源），此处仅再导出          */
/* ------------------------------------------------------------------ */

export { PRACTICAL_CHECKLIST };

export function getChecklist(template: ArchiveTemplate): ChecklistItem[] {
  return getChecklistFromSource(template);
}