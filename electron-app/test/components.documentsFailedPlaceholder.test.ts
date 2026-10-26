/**
 * 文书库「下载失败占位行」操作禁用守卫（2026-10-12 12368 dxqm 卡，A2）
 *
 * 背景：Nick 的后端卡新增 court_documents.status='failed' 占位行形态（链接下载失败，
 * file_path=''），并派生 doc_download_failed 待办。占位行无本地文件，故依赖文件的
 * 无文件前提操作（打开 / 定位·所在文件夹 / AI 识别）必须禁用；编辑、删除、手动归案
 * 保持可用（删除＝清掉占位的主出口，手动归案＝无案号占位可挂案）。
 *
 * 本文件用 readSrc 静态守卫钉死（分组件与分组视图守卫同门先例：零 IO、不起组件）：
 *  1. 谓词单一出处＝documentsDisplay.isFailedPlaceholder（组件模板零 status 字面量）；
 *  2. 三类禁用操作在三种视图面（分组组内行 / 未识别卡片 / 平铺表格）全部带上禁用谓词；
 *  3. 编辑 / 删除 / 手动归案**不得**被误禁（负向钉）；
 *  4. 行本身仍可见：红 tag 的既有 `status !== 'completed'` 分支保留。
 *
 * 修复轮 2（Tom P2-3 / P2-4）追加：
 *  5. 组卡头「所在文件夹」定位源＝组内**首个 file_path 非空行**（firstLocatedRow 单一出处）；
 *     全组无文件行 → 按钮禁用 + FAILED_PLACEHOLDER_TIP（第 9 处，与行级 8 点同构）；
 *  6. 红 tag 文案收敛中文：两视图 tag 全走 documentsDisplay.statusTagText，零裸 `{{ d.status }}`
 *     / `{{ row.status }}` 残留。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isFailedPlaceholder,
  FAILED_PLACEHOLDER_TIP,
  firstLocatedRow,
  statusTagText,
} from '../src/components/documentsDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('documentsDisplay：isFailedPlaceholder 纯函数（表驱动，零 IO）', () => {
  it("status === 'failed' 为真；其余（completed / null / '' / 其它脏值）为假", () => {
    const cases: Array<[string | null, boolean]> = [
      ['failed', true],
      ['completed', false],
      [null, false],
      ['', false],
      ['pending', false],
      ['Failed', false], // 大小写敏感（后端写入侧唯一值 'failed'）
    ];
    for (const [status, expected] of cases) {
      expect(isFailedPlaceholder({ status }), `status=${JSON.stringify(status)}`).toBe(expected);
    }
  });

  it('tooltip 文案为单串常量（组件三处禁用按钮共用，非就地拼写）', () => {
    expect(FAILED_PLACEHOLDER_TIP).toContain('下载失败占位行');
  });
});

describe('DocumentsPage：失败占位行操作禁用接线（A2）', () => {
  const src = readSrc('src/components/DocumentsPage.vue');

  it('谓词单一出处：模板零 status 字面量比较，谓词声明唯一在 documentsDisplay（组件只 import）', () => {
    // 正反两向都不比较字面量（status='failed' / 'failed' === status 形态）
    expect(src).not.toMatch(/status\s*===?\s*['"]failed['"]/);
    expect(src).not.toMatch(/['"]failed['"]\s*===?/);
    // 组件只用谓词、不就地重写；声明唯一出处＝documentsDisplay.ts
    expect(src).toContain('isFailedPlaceholder');
    expect(src).not.toContain('function isFailedPlaceholder');
    const disp = readSrc('src/components/documentsDisplay.ts');
    expect(disp.match(/function isFailedPlaceholder/g)).toHaveLength(1);
  });

  it('无文件前提操作全部禁用：9 处按钮（组头 1 + 分组 2 + 未识别卡片 3 + 平铺 3）带 :disabled', () => {
    // 行级禁用谓词（打开 / 所在文件夹 / 定位 / AI识别）8 处，计数不变
    expect(src.match(/:disabled="isFailedPlaceholder\((?:d|row)\)"/g)).toHaveLength(8);
    // 对应 tooltip 只在禁用态生效（禁用按钮无鼠标事件，tooltip 挂说明）
    expect(src.match(/:disabled="!isFailedPlaceholder\((?:d|row)\)"/g)).toHaveLength(8);
    // 组头「所在文件夹」（P2-3）用 groupHeadTarget（组内首个有文件行）而非行谓词 ⇒ tooltip 单串共 9 处
    expect(src.match(/:content="FAILED_PLACEHOLDER_TIP"/g)).toHaveLength(9);
    // 逐类点名（防把「定位」误写成别的 handler）
    expect(src).toContain(':disabled="isFailedPlaceholder(d)" @click="openRow(d)"');
    expect(src).toContain(':disabled="isFailedPlaceholder(d)" @click="revealRow(d)"');
    expect(src).toMatch(/isFailedPlaceholder\(d\)"[\s\S]{0,120}@click="autoArchiveRow\(d\)"/);
    expect(src).toContain(':disabled="isFailedPlaceholder(row)" @click="openRow(row as DecoratedDocRow)"');
    expect(src).toContain(':disabled="isFailedPlaceholder(row)" @click="revealRow(row as DecoratedDocRow)"');
    expect(src).toMatch(/isFailedPlaceholder\(row\)"[\s\S]{0,160}@click="autoArchiveRow\(row as DecoratedDocRow\)"/);
  });

  it('负向钉：编辑 / 删除 / 手动归案 未被误禁（这三个是占位行的处理出口）', () => {
    const handlerLines = src
      .split('\n')
      .filter((l) => /@click="(openEditDialog|removeRow|openAssignDialog)\(/.test(l));
    expect(handlerLines.length).toBeGreaterThanOrEqual(6);
    for (const l of handlerLines) {
      expect(l, `不得禁用：${l.trim()}`).not.toContain(':disabled');
      expect(l, `不得挂失败 tooltip：${l.trim()}`).not.toContain('FAILED_PLACEHOLDER_TIP');
    }
  });

  it('行本身仍可见：红 tag 由既有 status !== \'completed\' 分支显示（两种视图都在，未重复加）', () => {
    expect(src.match(/v-if="d\.status !== 'completed'"/g)).toHaveLength(1);
    expect(src.match(/v-if="row\.status !== 'completed'"/g)).toHaveLength(1);
  });

  it('P2-4：红 tag 文案走 statusTagText 单出处，零裸 {{ d.status }} / {{ row.status }} 残留', () => {
    // 两视图 tag 均经纯函数（后端枚举不直渲）
    expect(src.match(/\{\{ statusTagText\(d\.status\) \}\}/g)).toHaveLength(1);
    expect(src.match(/\{\{ statusTagText\(row\.status\) \}\}/g)).toHaveLength(1);
    // 裸插值零残留
    expect(src).not.toContain('{{ d.status }}');
    expect(src).not.toContain('{{ row.status }}');
    // 单一出处＝documentsDisplay.statusTagText（组件只 import，不就地映射）
    expect(src).toContain('statusTagText');
    expect(src).not.toContain('function statusTagText');
    expect(readSrc('src/components/documentsDisplay.ts').match(/function statusTagText/g)).toHaveLength(1);
  });
});

describe('documentsDisplay：firstLocatedRow 纯函数（P2-3，表驱动，零 IO）', () => {
  const row = (file_path: string | null) => ({ file_path }) as unknown as DecoratedDocRow;

  it('取组内首个 file_path 非空行；跳过无文件行', () => {
    const second = row('D:\\dl\\b.pdf');
    const cases: Array<[DecoratedDocRow[], DecoratedDocRow | null]> = [
      // ① 首行无文件但次行有文件 → 取次行（组头启用，取次行路径）
      [[row(null), second], second],
      [[row(''), second], second],
      // 首行即有文件 → 取首行
      [[second, row(null)], second],
      // 全组无文件 → null（组头禁用谓词成立）
      [[row(null), row('')], null],
      [[], null],
    ];
    for (const [docs, expected] of cases) {
      expect(firstLocatedRow(docs)).toBe(expected);
    }
  });

  it('未加载（undefined / null）返回 null（防御，不抛）', () => {
    expect(firstLocatedRow(undefined)).toBeNull();
    expect(firstLocatedRow(null)).toBeNull();
  });
});

describe('DocumentsPage：组头定位源接线（P2-3）', () => {
  const src = readSrc('src/components/DocumentsPage.vue');

  it('组头「所在文件夹」取首个有文件行 + 全组无文件则禁用（谓词单一出处）', () => {
    // 定位源走 firstLocatedRow（唯一出处＝documentsDisplay）
    expect(src).toContain('function groupHeadTarget(key: string): DecoratedDocRow | null {');
    expect(src).toContain('return firstLocatedRow(store.groupDocs[key]);');
    expect(readSrc('src/components/documentsDisplay.ts').match(/function firstLocatedRow/g)).toHaveLength(1);
    // 按钮带禁用谓词（组内无文件行 → 禁用），且 tooltip 同门
    expect(src).toContain(':disabled="!groupHeadTarget(groupKeyOf(g))"');
    expect(src).toContain(':disabled="!!groupHeadTarget(groupKeyOf(g))"');
    // 不再裸取组内首行作路径源（旧漏点形态）
    expect(src).not.toMatch(/\(store\.groupDocs\[groupKeyOf\(g\)\] \|\| \[\]\)\[0\]\?\.file_path/);
    // revealGroupHead 只对存在目标发起定位
    expect(src).toContain('const target = groupHeadTarget(key);');
    expect(src).toContain('if (target) void revealRow(target);');
  });
});

describe('documentsDisplay：statusTagText 纯函数（P2-4，表驱动，零 IO）', () => {
  it("'failed' → '下载失败'；其它非 completed 值原样透传；null 防御为空串", () => {
    const cases: Array<[string | null, string]> = [
      ['failed', '下载失败'],
      ['xyz', 'xyz'], // 未来新枚举不静默吞
      ['pending', 'pending'],
      ['', ''],
      [null, ''], // 与旧 {{ row.status }} 渲染 null 逐字一致
    ];
    for (const [status, expected] of cases) {
      expect(statusTagText(status), `status=${JSON.stringify(status)}`).toBe(expected);
    }
  });
});