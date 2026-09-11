import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import {
  renderPdfFirstPageBase64,
  extractPdfText,
  getPdfPageCount,
  sha256File,
  mergePdfsWithPageNumbers,
} from '../src/pdfKit';

let tmpDir: string;
let onePagePdf: string;
let twoPagePdf: string;

async function makePdf(filePath: string, pageCount: number, label: string) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.addPage([595, 842]);
    page.drawText(`${label} Page ${i + 1}`, {
      x: 60,
      y: 700,
      size: 20,
      font,
    });
  }
  fs.writeFileSync(filePath, await doc.save());
}

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfkit-test-'));
  onePagePdf = path.join(tmpDir, 'one.pdf');
  twoPagePdf = path.join(tmpDir, 'two.pdf');
  await makePdf(onePagePdf, 1, 'Alpha');
  await makePdf(twoPagePdf, 2, 'Beta');
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('getPdfPageCount', () => {
  it('returns correct page counts', async () => {
    expect(await getPdfPageCount(onePagePdf)).toBe(1);
    expect(await getPdfPageCount(twoPagePdf)).toBe(2);
  });

  it('throws for missing file', async () => {
    await expect(getPdfPageCount(path.join(tmpDir, 'nope.pdf'))).rejects.toThrow();
  });
});

describe('renderPdfFirstPageBase64', () => {
  it('renders a non-empty PNG with positive dimensions at 150dpi', async () => {
    const r = await renderPdfFirstPageBase64(twoPagePdf, 150);
    expect(r.data.length).toBeGreaterThan(1000);
    // 150/72 * A4(595x842) ≈ 1240x1754
    expect(r.width).toBeGreaterThan(1000);
    expect(r.height).toBeGreaterThan(1000);
    expect(/^[A-Za-z0-9+/]+={0,2}$/.test(r.data)).toBe(true);
    // PNG magic bytes after base64 decode
    const buf = Buffer.from(r.data, 'base64');
    expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  });
});

describe('extractPdfText', () => {
  it('extracts embedded text', async () => {
    const text = await extractPdfText(onePagePdf);
    expect(text).toContain('Alpha Page 1');
  });

  it('respects maxPages', async () => {
    const text = await extractPdfText(twoPagePdf, 1);
    expect(text).toContain('Beta Page 1');
    expect(text).not.toContain('Beta Page 2');
  });
});

describe('sha256File', () => {
  it('is stable and 64-hex for the same file', async () => {
    const a = await sha256File(onePagePdf);
    const b = await sha256File(onePagePdf);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('differs between files', async () => {
    expect(await sha256File(onePagePdf)).not.toBe(await sha256File(twoPagePdf));
  });
});

describe('mergePdfsWithPageNumbers', () => {
  it('merges pages in order and reports per-file page counts', async () => {
    const out = path.join(tmpDir, 'merged.pdf');
    const result = await mergePdfsWithPageNumbers(
      [
        { filePath: onePagePdf, title: 'one' },
        { filePath: twoPagePdf, title: 'two' },
      ],
      out,
    );
    expect(result.pages).toBe(3);
    expect(result.perFilePages).toEqual([1, 2]);
    expect(fs.existsSync(out)).toBe(true);
    // merged output is itself a readable 3-page PDF
    expect(await getPdfPageCount(out)).toBe(3);
    // merged content preserved
    const text = await extractPdfText(out);
    expect(text).toContain('Alpha Page 1');
    expect(text).toContain('Beta Page 2');
  });

  it('tolerates a missing source in the middle', async () => {
    const out = path.join(tmpDir, 'merged-gap.pdf');
    const result = await mergePdfsWithPageNumbers(
      [{ filePath: onePagePdf }, { filePath: path.join(tmpDir, 'missing.pdf') }],
      out,
    );
    expect(result.pages).toBe(1);
    expect(result.perFilePages).toEqual([1, 0]);
  });

  it('throws when everything is missing', async () => {
    await expect(
      mergePdfsWithPageNumbers(
        [{ filePath: path.join(tmpDir, 'x.pdf') }],
        path.join(tmpDir, 'bad.pdf'),
      ),
    ).rejects.toThrow();
  });
});
describe('合并容错与逐文件进度（第 2/3 轮评审缺口）', () => {
  it('onFileDone 对每个源回调一次，含被跳过的缺失文件', async () => {
    const missing = path.join(tmpDir, 'absent.pdf');
    const calls: Array<[number, number]> = [];
    const r = await mergePdfsWithPageNumbers(
      [{ filePath: onePagePdf }, { filePath: missing }, { filePath: twoPagePdf }],
      path.join(tmpDir, 'progress.pdf'),
      { onFileDone: (done, total) => calls.push([done, total]) },
    );
    expect(calls).toEqual([[1, 3], [2, 3], [3, 3]]);
    expect(r.perFilePages).toEqual([1, 0, 2]);
    expect(r.pages).toBe(3);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].reason).toContain('文件不存在');
  });

  it('损坏/非 PDF 文件只跳过该文件并上报原因，不中断整本合并', async () => {
    const broken = path.join(tmpDir, 'broken.pdf');
    fs.writeFileSync(broken, Buffer.from('这根本不是 PDF 内容'.repeat(4)));
    const r = await mergePdfsWithPageNumbers(
      [{ filePath: broken }, { filePath: onePagePdf }],
      path.join(tmpDir, 'partial.pdf'),
    );
    expect(r.pages).toBeGreaterThan(0); // 好文件仍并入
    expect(r.perFilePages[0]).toBe(0);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].filePath).toBe(broken);
    expect(r.failed[0].reason).toBeTruthy();
  });

  it('旋转页不画页码但被计数上报（不静默错画）', async () => {
    const doc = await PDFDocument.create();
    const page = doc.addPage([595, 842]);
    page.setRotation(degrees(90));
    const rotated = path.join(tmpDir, 'rotated.pdf');
    fs.writeFileSync(rotated, await doc.save());
    const r = await mergePdfsWithPageNumbers(
      [{ filePath: rotated }, { filePath: onePagePdf }],
      path.join(tmpDir, 'mixed.pdf'),
    );
    expect(r.pages).toBe(2);
    expect(r.pagesWithoutNumber).toBe(1);
  });
});
