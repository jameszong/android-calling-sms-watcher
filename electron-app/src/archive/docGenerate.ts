/**
 * docGenerate — 卷宗三件套 docx 生成（封面 / 归档登记表 / 卷内目录）。
 *
 * 只用 `docx` 库（纯 JS），不依赖 Word/LibreOffice，也不做 docx→PDF。
 * 中文字体声明为宋体（SimSun）、西文 Times New Roman；字体缺失时
 * Word/WPS 会自动回退，文件本身合法。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  AlignmentType,
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
  VerticalAlign,
} from 'docx';
import type { ArchiveCaseMeta, CatalogEntry } from './archiveTypes';

export type ArchiveDocKind = 'cover' | 'register' | 'catalog';

export interface ArchiveDocModel {
  kind: ArchiveDocKind;
  meta: ArchiveCaseMeta;
  date: string;
  entries?: CatalogEntry[];
  missingRequired?: string[];
  pages?: number;
}

const FONT = { ascii: 'Times New Roman', eastAsia: 'SimSun', hAnsi: 'Times New Roman' };
const TABLE_BORDERS = {
  top: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
  bottom: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
  left: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
  right: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
  insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
  insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '000000' },
};

function run(text: string, opts: { bold?: boolean; size?: number } = {}): TextRun {
  return new TextRun({
    text: text || '',
    bold: opts.bold ?? false,
    size: opts.size ?? 24, // 半磅，24 = 12pt（小四）
    font: FONT,
  });
}

function para(text: string, opts: { bold?: boolean; size?: number; align?: (typeof AlignmentType)[keyof typeof AlignmentType]; spacing?: number } = {}): Paragraph {
  return new Paragraph({
    alignment: opts.align ?? AlignmentType.LEFT,
    spacing: { after: opts.spacing ?? 160 },
    children: [run(text, { bold: opts.bold, size: opts.size })],
  });
}

function blankPara(count = 1): Paragraph[] {
  return Array.from({ length: count }, () => new Paragraph({ children: [run('')] }));
}

function cell(text: string, opts: { bold?: boolean; width?: number; align?: (typeof AlignmentType)[keyof typeof AlignmentType] } = {}): TableCell {
  return new TableCell({
    verticalAlign: VerticalAlign.CENTER,
    width: opts.width ? { size: opts.width, type: WidthType.DXA } : undefined,
    margins: { top: 80, bottom: 80, left: 120, right: 120 },
    children: [
      new Paragraph({
        alignment: opts.align ?? AlignmentType.LEFT,
        children: [run(text, { bold: opts.bold })],
      }),
    ],
  });
}

function infoRow(label: string, value: string): TableRow {
  return new TableRow({
    children: [
      cell(label, { bold: true, width: 2200, align: AlignmentType.CENTER }),
      cell(value || '', { width: 6800 }),
    ],
  });
}

function noBorderInfoTable(rows: [string, string][]): Table {
  const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
  const noBorders = { top: none, bottom: none, left: none, right: none, insideHorizontal: none, insideVertical: none };
  return new Table({
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: noBorders,
    rows: rows.map(([label, value]) => new TableRow({
      children: [
        new TableCell({
          borders: noBorders,
          width: { size: 2200, type: WidthType.DXA },
          children: [new Paragraph({ children: [run(label, { bold: true, size: 28 })] })],
        }),
        new TableCell({
          borders: noBorders,
          children: [new Paragraph({
            border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '000000', space: 2 } },
            children: [run(value, { size: 28 })],
          })],
        }),
      ],
    })),
  });
}

function buildCover(model: ArchiveDocModel): Document {
  const { meta, date } = model;
  return new Document({
    sections: [{
      properties: {},
      children: [
        ...blankPara(3),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 200 },
          children: [run('卷 宗 封 面', { bold: true, size: 52 })],
        }),
        ...blankPara(4),
        noBorderInfoTable([
          ['案件名称', meta.title || ''],
          ['案　　号', meta.caseNumber || ''],
          ['受理法院', meta.courtName || ''],
          ['当 事 人', meta.parties || ''],
          ['归档日期', date],
        ]),
      ],
    }],
  });
}

function buildRegister(model: ArchiveDocModel): Document {
  const { meta, date, pages = 0, missingRequired = [] } = model;
  return new Document({
    sections: [{
      children: [
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          alignment: AlignmentType.CENTER,
          spacing: { after: 300 },
          children: [run('归档登记表', { bold: true, size: 36 })],
        }),
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: TABLE_BORDERS,
          rows: [
            infoRow('案号', meta.caseNumber || ''),
            infoRow('受理法院', meta.courtName || ''),
            infoRow('案件名称（案由）', meta.title || ''),
            infoRow('当事人', meta.parties || ''),
            infoRow('卷宗页数', pages > 0 ? String(pages) : '—'),
            infoRow('归档日期', date),
            infoRow('归档人', ''),
            infoRow('备注', missingRequired.length > 0 ? `缺少必需材料：${missingRequired.join('、')}` : ''),
          ],
        }),
      ],
    }],
  });
}

function pageRangeText(e: CatalogEntry): string {
  if (!e.merged || e.startPage == null || e.endPage == null) return '—';
  return e.startPage === e.endPage ? String(e.startPage) : `${e.startPage}-${e.endPage}`;
}

function buildCatalog(model: ArchiveDocModel): Document {
  const { meta, entries = [], pages = 0 } = model;
  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      cell('序号', { bold: true, width: 800, align: AlignmentType.CENTER }),
      cell('材料名称', { bold: true, width: 6800, align: AlignmentType.CENTER }),
      cell('页次', { bold: true, width: 1400, align: AlignmentType.CENTER }),
    ],
  });

  const bodyRows = entries.map((e) => new TableRow({
    children: [
      cell(String(e.seq), { width: 800, align: AlignmentType.CENTER }),
      cell(e.documentName, { width: 6800 }),
      cell(pageRangeText(e), { width: 1400, align: AlignmentType.CENTER }),
    ],
  }));

  return new Document({
    sections: [{
      children: [
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          alignment: AlignmentType.CENTER,
          spacing: { after: 120 },
          children: [run('卷 内 目 录', { bold: true, size: 36 })],
        }),
        new Paragraph({
          alignment: AlignmentType.CENTER,
          spacing: { after: 280 },
          children: [run(meta.caseNumber ? `案号：${meta.caseNumber}` : '', { size: 22 })],
        }),
        new Table({
          width: { size: 100, type: WidthType.PERCENTAGE },
          borders: TABLE_BORDERS,
          rows: [headerRow, ...bodyRows],
        }),
        para(''),
        para(`本卷材料共 ${entries.length} 件，卷宗正文 ${pages > 0 ? `${pages} 页` : '页数待补'}。`, { size: 22 }),
      ],
    }],
  });
}

/** 生成指定类型的 docx 并写入磁盘（目录自动创建）。 */
export async function writeArchiveDocx(outPath: string, model: ArchiveDocModel): Promise<void> {
  let doc: Document;
  switch (model.kind) {
    case 'cover':
      doc = buildCover(model);
      break;
    case 'register':
      doc = buildRegister(model);
      break;
    case 'catalog':
      doc = buildCatalog(model);
      break;
    default:
      throw new Error(`未知归档文书类型: ${String(model.kind)}`);
  }
  const buffer = await Packer.toBuffer(doc);
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });
  await fs.promises.writeFile(outPath, buffer);
}
