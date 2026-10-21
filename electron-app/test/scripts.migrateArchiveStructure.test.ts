/**
 * scripts/migrate-archive-structure.js 纯函数表驱动测试。
 *
 * 该脚本是一次性存量迁移工具，真正危险的是「路径算错」与「回退脚本生成错」：
 * 算错路径会把 192 个文书搬到错误的归档项目录，生成错的回退脚本会在出事时
 * 什么都救不回来。这里只钉零 IO 的纯函数（路径口径 / 引号转义 / 清单与回退
 * 脚本渲染 / CLI 解析），文件移动与写库的实际流程由 dry-run + 沙盒 apply 实测覆盖。
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const mig = require('../scripts/migrate-archive-structure.js');

type Case = [string, boolean];

describe('归档项目录识别（只认顶层归档项文件夹）', () => {
  const cases: Case[] = [
    ['01-立案受理', true],
    ['09-送达与通知', true],
    ['p10-其他材料', true],
    ['未识别案号', false],
    ['（2026）云2504民初2495号', false],
    ['散落文件.pdf', false],
    ['1-立案受理', false],
    ['001-立案受理', false],
    ['01_立案受理', false],
  ];
  it.each(cases)('%s => %s', (name, expected) => {
    expect(mig.isArchiveItemFolderName(name)).toBe(expected);
  });
});

describe('案号能否直接作目录名（fail-closed，不改写）', () => {
  const cases: Case[] = [
    ['（2026）云2504民初2495号', true],
    ['(2026)京01民初1号', true],
    ['', false],
    ['   ', false],
    ['（2026）云/2504号', false],
    ['（2026）云2504号?', false],
    ['（2026）云2504号.', false],
    // 首尾空白：校验与 path 构造同用 trim（唯一「改写」= 两端空白，Win 会静默裁掉它，属必要归一）
    ['（2026）云2504号 ', true],
    ['  （2026）云2504号', true],
    ['x'.repeat(121), false],
  ];
  it.each(cases)('%j => %s', (value, expected) => {
    expect(mig.isUsableCaseFolder(value)).toBe(expected);
  });

  it('首尾空白在目标路径里被裁掉（不留尾随空格目录）', () => {
    expect(mig.targetPathFor('X:\\法院文书', '01-立案受理', 'a.pdf', ' （2026）云2504号 ', true)).toBe(
      path.join('X:\\法院文书', '（2026）云2504号', '01-立案受理', 'a.pdf'),
    );
  });
});

describe('目标路径口径', () => {
  const root = 'X:\\法院文书';

  it('默认口径：无论有无案号，全部落「未识别案号/<归档项>/<文件名>」', () => {
    expect(mig.targetPathFor(root, '01-立案受理', '传票.pdf', '（2026）云2504民初2495号', false)).toBe(
      path.join(root, '未识别案号', '01-立案受理', '传票.pdf'),
    );
    expect(mig.targetPathFor(root, '01-立案受理', '传票.pdf', null, false)).toBe(
      path.join(root, '未识别案号', '01-立案受理', '传票.pdf'),
    );
  });

  it('--by-case-number：有合法案号才用案号目录，否则回退未识别案号', () => {
    expect(mig.targetPathFor(root, 'p10-其他材料', '廉政监督卡.pdf', '（2026）粤0785民初4018号', true)).toBe(
      path.join(root, '（2026）粤0785民初4018号', 'p10-其他材料', '廉政监督卡.pdf'),
    );
    expect(mig.targetPathFor(root, 'p10-其他材料', '廉政监督卡.pdf', '', true)).toBe(
      path.join(root, '未识别案号', 'p10-其他材料', '廉政监督卡.pdf'),
    );
  });

  it('盘符与根目录原样保留（不做大小写/分隔符改写）', () => {
    const out = mig.targetPathFor(root, '09-送达与通知', 'a.pdf', null, false);
    expect(out.startsWith('X:\\法院文书\\')).toBe(true);
  });
});

describe('回退脚本转义', () => {
  it('PowerShell 单引号字面量：内部单引号加倍', () => {
    expect(mig.psQuote("D:\\a'b\\c.pdf")).toBe("'D:\\a''b\\c.pdf'");
  });
  it('SQL 单引号字面量：内部单引号加倍', () => {
    expect(mig.sqlQuote("D:\\a'b\\c.pdf")).toBe("'D:\\a''b\\c.pdf'");
  });
  it('路径键：分隔符归一 + 小写（Windows 大小写不敏感）', () => {
    expect(mig.normalizePathKey('X:\\法院文书\\A.PDF')).toBe('x:/法院文书/a.pdf');
  });
});

describe('file_path → doc 行索引（同文件多行）', () => {
  it('同路径多行聚成一组，路径键大小写/分隔符等价', () => {
    const index = mig.buildDocIndex([
      { id: 1, file_path: 'X:\\法院文书\\09-送达与通知\\a.pdf', case_number: 'A' },
      { id: 2, file_path: 'x:/法院文书/09-送达与通知/A.pdf', case_number: 'A' },
      { id: 3, file_path: null },
    ]);
    expect(index.get('x:/法院文书/09-送达与通知/a.pdf')!.map((r: { id: number }) => r.id)).toEqual([1, 2]);
    expect(index.size).toBe(1);
  });
});

describe('迁移清单条目', () => {
  it('保留任务书四字段，并附 doc_ids/size', () => {
    const entry = mig.makeManifestEntry({
      docRows: [{ id: 7 }, { id: 9 }],
      originalPath: 'X:\\法院文书\\01-立案受理\\a.pdf',
      targetPath: 'X:\\法院文书\\未识别案号\\01-立案受理\\a.pdf',
      sha256: 'abc',
      size: 42,
    });
    expect(entry).toEqual({
      doc_id: 7,
      original_path: 'X:\\法院文书\\01-立案受理\\a.pdf',
      sha256: 'abc',
      target_path: 'X:\\法院文书\\未识别案号\\01-立案受理\\a.pdf',
      doc_ids: [7, 9],
      size: 42,
    });
  });

  it('库中无对应行时 doc_id=null、doc_ids=[]', () => {
    const entry = mig.makeManifestEntry({
      docRows: [],
      originalPath: 'X:\\法院文书\\05-x\\a.pdf',
      targetPath: 'X:\\法院文书\\未识别案号\\05-x\\a.pdf',
      sha256: 'abc',
      size: 1,
    });
    expect(entry.doc_id).toBeNull();
    expect(entry.doc_ids).toEqual([]);
  });
});

describe('回退脚本渲染', () => {
  const entries = [
    {
      doc_id: 12,
      original_path: 'X:\\法院文书\\01-立案受理\\传票.pdf',
      target_path: 'X:\\法院文书\\未识别案号\\01-立案受理\\传票.pdf',
      doc_ids: [12],
      sha256: 'a',
      size: 1,
    },
    {
      doc_id: 13,
      original_path: 'X:\\法院文书\\09-送达与通知\\送达回证.pdf',
      target_path: 'X:\\法院文书\\未识别案号\\09-送达与通知\\送达回证.pdf',
      doc_ids: [13, 14],
      sha256: 'b',
      size: 2,
    },
  ];

  it('PowerShell：逐条 Move-Item，源目录按需重建，不递归删除', () => {
    const text: string = mig.renderRollbackPs1(entries, '2026-10-21');
    expect(text).toContain('# 回退脚本 - 2026-10-21');
    const moveLines = text.split('\n').filter((l: string) => l.includes('Move-Item'));
    expect(moveLines).toHaveLength(2);
    expect(moveLines[0]).toContain(entries[0].target_path);
    expect(moveLines[0]).toContain(entries[0].original_path);
    // 源目录重建（迁移时可能已被清空删除）
    expect(text).toContain(`New-Item -ItemType Directory -Path '${path.dirname(entries[0].original_path)}'`);
    expect(text).not.toContain('Remove-Item -Recurse');
  });

  it('SQL：按 doc_ids 逐 id 复原（同文件多行都要回滚）', () => {
    const text: string = mig.renderRollbackSql(entries, '2026-10-21');
    expect(text).toContain('BEGIN TRANSACTION;');
    expect(text).toContain('COMMIT;');
    const updates = text.split('\n').filter((l: string) => l.startsWith('UPDATE court_documents'));
    expect(updates).toHaveLength(3); // 12 + 13 + 14
    expect(updates[2]).toBe(`UPDATE court_documents SET file_path = '${entries[1].original_path}' WHERE id = 14;`);
  });

  it('空清单也产出合法脚本（不抛、不留半截语句）', () => {
    expect(mig.renderRollbackPs1([], '2026-10-21')).not.toContain('Move-Item');
    const sql: string = mig.renderRollbackSql([], '2026-10-21');
    expect(sql).toContain('BEGIN TRANSACTION;');
    expect(sql).toContain('COMMIT;');
    expect(sql).not.toContain('UPDATE court_documents');
  });
});

describe('CLI 参数', () => {
  it('默认 dry-run，未给 --apply 不得置位', () => {
    expect(mig.parseArgs([])).toMatchObject({ apply: false, byCaseNumber: false, root: null, db: null });
  });

  it('--apply / --by-case-number / --root=… / --db 分隔与等号两种写法', () => {
    expect(mig.parseArgs(['--apply', '--by-case-number'])).toMatchObject({ apply: true, byCaseNumber: true });
    expect(mig.parseArgs(['--root', 'X:\\法院文书']).root).toBe('X:\\法院文书');
    expect(mig.parseArgs(['--root=X:\\法院文书']).root).toBe('X:\\法院文书');
    expect(mig.parseArgs(['--db=C:\\a.db']).db).toBe('C:\\a.db');
  });

  it('--dry-run 覆盖 --apply（显式 dry-run 永远不写盘）', () => {
    expect(mig.parseArgs(['--apply', '--dry-run']).apply).toBe(false);
  });

  it('未知参数直接报错，不静默忽略', () => {
    expect(() => mig.parseArgs(['--wat'])).toThrow(/未知参数/);
  });
});
