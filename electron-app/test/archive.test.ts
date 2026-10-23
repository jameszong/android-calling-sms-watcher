/**
 * 卷宗归档模块测试。
 *
 * - 用 pdf-lib 生成临时 PDF（1 页 / 2 页），合并链路只依赖 pdf-lib，
 *   不加载 mupdf WASM，因此测试快速且无外部运行时；
 * - docx 产物只校验 ZIP 头（PK）与文件存在，不依赖 Word/WPS。
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument } from 'pdf-lib';
import {
  buildArchiveFromGroups,
  groupDocuments,
  findMissingRequired,
  defaultDeps,
} from '../src/archive/archiveBuilder';
import { assembleArchivePdf } from '../src/archive/pdfAssemble';
import type { ArchiveDocumentInput, BuildArchiveOptions } from '../src/archive/archiveTypes';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-test-'));

async function makePdf(filePath: string, pages: number): Promise<void> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage([300, 400]);
    page.drawText(`p${i + 1}`, { x: 20, y: 360, size: 12 });
  }
  const bytes = await doc.save();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, bytes);
}

function docInput(partial: Partial<ArchiveDocumentInput> & { id: number; document_name: string; file_path: string }): ArchiveDocumentInput {
  return {
    archive_item: null,
    doc_type: null,
    doc_title: null,
    content_hash: null,
    sort_order: 0,
    ...partial,
  };
}

const createdDirs: string[] = [];

async function buildOnce(docs: ArchiveDocumentInput[], caseNumber: string, template: BuildArchiveOptions['template'] = 'practical') {
  const outRoot = fs.mkdtempSync(path.join(tmpRoot, 'out-'));
  createdDirs.push(outRoot);
  const groups = groupDocuments(docs, template);
  const result = await buildArchiveFromGroups(groups, {
    caseNumber,
    template,
    outRoot,
    caseMeta: { caseNumber, courtName: '测试法院', title: '测试案由', parties: '张三、李四' },
  }, defaultDeps);
  return { result, outRoot, groups };
}

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('pdfAssemble 页码映射', () => {
  it('根据合并结果计算每个材料的起止页', async () => {
    const items = [
      { filePath: '/a.pdf', title: 'A', itemCode: 'p01', itemName: '立案受理材料', docId: 1 },
      { filePath: '/b.pdf', title: 'B', itemCode: 'p02', itemName: '传票', docId: 2 },
      { filePath: '/missing.pdf', title: 'C', itemCode: 'p10', itemName: '其他', docId: 3 },
    ];
    const fakeMerge = async () => ({ pages: 3, perFilePages: [1, 2, 0] });
    const res = await assembleArchivePdf(items, '/tmp/out.pdf', fakeMerge);
    expect(res.totalPages).toBe(3);
    expect(res.ranges).toHaveLength(2);
    expect(res.ranges[0]).toMatchObject({ startPage: 1, endPage: 1 });
    expect(res.ranges[1]).toMatchObject({ startPage: 2, endPage: 3 });
  });
});

describe('buildArchiveFromGroups 一键卷宗', () => {
  it('产出四件套、页码正确、内容去重、跳过丢失文件', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src-'));
    const pdf1 = path.join(srcDir, '受理通知书.pdf');
    const pdf2 = path.join(srcDir, '传票.pdf');
    const dupCopy = path.join(srcDir, '受理通知书副本.pdf');
    await makePdf(pdf1, 1);
    await makePdf(pdf2, 2);
    // 与 pdf1 完全相同的字节 → 内容哈希去重
    fs.copyFileSync(pdf1, dupCopy);

    const docs: ArchiveDocumentInput[] = [
      docInput({ id: 1, document_name: '受理通知书.pdf', file_path: pdf1, archive_item: 'p01', doc_title: '受理案件通知书' }),
      docInput({ id: 2, document_name: '传票.pdf', file_path: pdf2, archive_item: 'p02' }),
      docInput({ id: 3, document_name: '受理通知书副本.pdf', file_path: dupCopy, archive_item: 'p06' }),
      docInput({ id: 4, document_name: '丢失文件.pdf', file_path: path.join(srcDir, 'nope.pdf'), archive_item: 'p04' }),
    ];

    const { result } = await buildOnce(docs, '（2026）云0381民初1号');

    // 四个产物
    expect(result.ok).toBe(true);
    const kinds = result.files.map((f) => f.kind).sort();
    expect(kinds).toEqual(['catalog', 'cover', 'merged_pdf', 'register'].sort());

    // 路径与文件存在
    for (const f of result.files) {
      expect(fs.existsSync(f.path)).toBe(true);
    }
    const merged = result.files.find((f) => f.kind === 'merged_pdf')!;
    expect(path.basename(merged.path)).toBe('4-卷宗材料.pdf');
    expect(result.outDir).toContain(path.join('（2026）云0381民初1号', '归档'));

    // 去重后仅 pdf1(1页)+pdf2(2页)=3 页
    expect(result.pages).toBe(3);
    const mergedBytes = fs.readFileSync(merged.path);
    const mergedDoc = await PDFDocument.load(mergedBytes);
    expect(mergedDoc.getPageCount()).toBe(3);

    // docx 是合法 zip（PK 头）
    for (const kind of ['cover', 'register', 'catalog'] as const) {
      const f = result.files.find((x) => x.kind === kind)!;
      const head = fs.readFileSync(f.path).subarray(0, 2).toString('latin1');
      expect(head).toBe('PK');
    }

    // 丢失文件有告警；重复文件有去重告警
    expect(result.warnings.some((w) => w.includes('丢失'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('重复'))).toBe(true);

    // 三个必需组 p01/p02/p06 均有内容
    expect(result.missingRequired).toEqual([]);
  });

  it('缺失必需项时写入 missingRequired 但不阻断生成', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src2-'));
    const pdf1 = path.join(srcDir, '受理.pdf');
    await makePdf(pdf1, 1);
    const docs: ArchiveDocumentInput[] = [
      docInput({ id: 10, document_name: '受理.pdf', file_path: pdf1, archive_item: 'p01' }),
    ];
    const { result, groups } = await buildOnce(docs, '（2026）京0105民初2号');

    const missing = findMissingRequired(groups, 'practical');
    expect(missing).toContain('应诉通知与传票');
    expect(missing).toContain('裁判文书');
    expect(result.missingRequired).toEqual(missing);
    expect(result.files).toHaveLength(4); // 仍然全部生成
  });

  it('未识别归档项的文书进入兜底组并参与合并', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src3-'));
    const pdf = path.join(srcDir, '杂项.pdf');
    await makePdf(pdf, 1);
    const docs: ArchiveDocumentInput[] = [
      docInput({ id: 20, document_name: '杂项.pdf', file_path: pdf, archive_item: '' }),
      docInput({ id: 21, document_name: '杂项2.pdf', file_path: pdf, archive_item: 'zzz_unknown' }),
    ];
    const groups = groupDocuments(docs, 'practical');
    const fallback = groups.find((g) => g.itemCode === 'other');
    expect(fallback).toBeDefined();
    expect(fallback!.docs).toHaveLength(2);
  });

  it('重名归档目录自动追加 -2', async () => {

    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'src4-'));
    const pdf = path.join(srcDir, 'a.pdf');
    await makePdf(pdf, 1);
    const docs: ArchiveDocumentInput[] = [
      docInput({ id: 30, document_name: 'a.pdf', file_path: pdf, archive_item: 'p01' }),
      docInput({ id: 31, document_name: 'b.pdf', file_path: pdf, archive_item: 'p02' }),
      docInput({ id: 32, document_name: 'c.pdf', file_path: pdf, archive_item: 'p06' }),
    ];
    // 同一 outRoot + 同一案号 + 同一天，第二次必须走 -2 碰撞分支
    const sharedRoot = fs.mkdtempSync(path.join(tmpRoot, 'shared-'));
    createdDirs.push(sharedRoot);
    const opts = {
      caseNumber: '（2026）粤0305民初3号',
      template: 'practical' as const,
      outRoot: sharedRoot,
    };
    const first = await buildArchiveFromGroups(groupDocuments(docs, 'practical'), opts, defaultDeps);
    const second = await buildArchiveFromGroups(groupDocuments(docs, 'practical'), opts, defaultDeps);
    expect(first.outDir).not.toBe(second.outDir);
    expect(second.outDir.endsWith('-2')).toBe(true);
  });
});

/* ==================== 任务 I：IO 全异步 + 触碰次数收敛 ==================== */

describe('buildArchiveFromGroups · 任务 I 异步 IO', () => {
  it('已有 content_hash 但文件已丢失：仍按「文件丢失，已跳过」过滤（行为等价钉）', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'task-i-missing-'));
    const present = path.join(srcDir, 'present.pdf');
    await makePdf(present, 1);
    const ghost = path.join(srcDir, 'ghost.pdf');
    const docs: ArchiveDocumentInput[] = [
      // 带存量 content_hash：跳过哈希计算分支，只做存在性判定
      docInput({ id: 40, document_name: '幽灵.pdf', file_path: ghost, archive_item: 'p02', content_hash: 'f'.repeat(64) }),
      docInput({ id: 41, document_name: '在盘.pdf', file_path: present, archive_item: 'p01', content_hash: 'e'.repeat(64) }),
    ];
    const { result } = await buildOnce(docs, '（2026）京0105民初77号');
    expect(result.warnings.some((w) => w.includes('文件丢失，已跳过：幽灵.pdf'))).toBe(true);
    // 幽灵件不得以「⚠ 未装订」混进卷内目录（省掉存在性判定就会这样）
    expect(result.warnings.some((w) => w.includes('幽灵'))).toBe(true);
    expect(result.pages).toBe(1);
  });

  it('无 content_hash：一次读同时得到存在性与哈希（不再 existsSync + 读两趟）', async () => {
    const srcDir = fs.mkdtempSync(path.join(tmpRoot, 'task-i-read-'));
    const pdf = path.join(srcDir, 'a.pdf');
    await makePdf(pdf, 1);

    const reads: string[] = [];
    const existsCalls: string[] = [];
    const deps = {
      ...defaultDeps,
      readFile: async (p: string) => {
        reads.push(p);
        return defaultDeps.readFile(p);
      },
      exists: async (p: string) => {
        existsCalls.push(p);
        return defaultDeps.exists(p);
      },
    };
    const outRoot = fs.mkdtempSync(path.join(tmpRoot, 'out-i-'));
    createdDirs.push(outRoot);
    const docs: ArchiveDocumentInput[] = [
      docInput({ id: 50, document_name: 'a.pdf', file_path: pdf, archive_item: 'p01' }),
    ];
    const res = await buildArchiveFromGroups(
      groupDocuments(docs, 'practical'),
      { caseNumber: '（2026）京0105民初88号', template: 'practical', outRoot },
      deps,
    );
    expect(res.pages).toBe(1);
    // 文书本体只被读一次（哈希）；merged 阶段的读由 pdfKit 自己的 fs.promises 完成，不经本端口
    expect(reads).toEqual([pdf]);
    // 存在性判定：只有输出目录避让会走 exists，文书路径不再被单独探测
    expect(existsCalls.filter((p) => p === pdf)).toHaveLength(0);
  });
});
