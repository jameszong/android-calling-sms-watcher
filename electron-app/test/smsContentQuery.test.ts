/**
 * adb `content query` 短信输出解析 —— 单一出处 `src/smsContentQuery.ts` 表驱动测试。
 *
 * 背景（2026-11-27 长短信缺陷）：body 含真实换行时，旧实现把整段输出按 `\n`
 * 逐行切，再对 `Row: 0 ... body=` 那一行做 `(.*)` 匹配，于是只留下首行。
 * 本文件钉住共享解析器的契约：
 *  - 按「行首 `Row: N `」分块，绝不按 `\n` 切行；
 *  - body 允许包含 `\n`/`\r\n`、逗号、等号、中文标点、空行，取到块尾，
 *    内部换行保留且 CRLF 归一为 LF；
 *  - 多块各自成行、边界不串；空/缺 body 为 ''，缺字段为 null；
 *  - 旧单行夹具行为不变；
 *  - 回归反证：旧 `split('\n')` 的残文必然短于新解析结果。
 */
import { describe, it, expect } from 'vitest';
import {
  parseSmsContentQuery,
  parseContentQueryRows,
  SMS_CONTENT_QUERY_PROJECTION,
} from '../src/smsContentQuery';

const D = 1764210600000;

describe('parseSmsContentQuery —— 单块', () => {
  it('单行 body 含逗号、等号、中文标点：全文保留', () => {
    const body =
      '【北京市第一中级人民法院】您好，请于11月28日9:30到庭，案号=（2026）京01民初123号，链接=https://example.com/a?b=1&c=2。';
    const output = `Row: 0 _id=100, date=${D}, type=1, address=106865254005794, body=${body}`;

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      _id: '100',
      date: String(D),
      type: '1',
      address: '106865254005794',
      body,
      hasBody: true,
    });
  });

  it('body 含真实 CRLF 多行（用户那条长短信形态）：全文保留，内部换行归一为 LF', () => {
    const lines = [
      '尊敬的律师：',
      '您有一份新的法院文书，请及时查收。',
      '案号：（2026）京01民初123号',
      '点击链接查看。',
    ];
    const output = [
      `Row: 0 _id=101, date=${D}, type=1, address=106865254005794, body=${lines[0]}`,
      ...lines.slice(1),
    ].join('\r\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe(lines.join('\n'));
    expect(rows[0].body).not.toContain('\r');
  });

  it('body 含空行（连续两个换行）：内部空行保留', () => {
    const output = [
      `Row: 0 _id=102, date=${D}, type=1, address=10086, body=第一段`,
      '',
      '第三段',
    ].join('\n');

    expect(parseSmsContentQuery(output)[0].body).toBe('第一段\n\n第三段');
  });
});

describe('parseSmsContentQuery —— 多块', () => {
  it('Row: 0 + Row: 1 各自 body 多行：全部返回，边界不串', () => {
    const output = [
      `Row: 0 _id=201, date=${D}, type=1, address=10086, body=第一条第一行`,
      '第一条第二行',
      '第一条第三行',
      `Row: 1 _id=202, date=${D + 1000}, type=2, address=10010, body=第二条第一行`,
      '第二条第二行',
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ _id: '201', type: '1', address: '10086' });
    expect(rows[0].body).toBe('第一条第一行\n第一条第二行\n第一条第三行');
    expect(rows[1]).toMatchObject({ _id: '202', type: '2', address: '10010' });
    expect(rows[1].body).toBe('第二条第一行\n第二条第二行');
    // 边界不串：第二块内容不得出现在第一块
    expect(rows[0].body).not.toContain('第二条');
  });

  it('CRLF 多块：Row 边界仍按行首识别，各块 body 均归一 LF', () => {
    const output = [
      `Row: 0 _id=211, date=${D}, type=1, address=10086, body=甲一`,
      '甲二',
      `Row: 1 _id=212, date=${D + 1000}, type=1, address=10010, body=乙一`,
      '乙二',
    ].join('\r\n');

    const rows = parseSmsContentQuery(output);
    expect(rows.map((r) => r.body)).toEqual(['甲一\n甲二', '乙一\n乙二']);
  });
});

describe('parseSmsContentQuery —— 空/缺字段与脏行', () => {
  it("空 body 与缺 body 都给 ''；缺 type 给 null；字段序仍是 _id,date,type,address,body", () => {
    const output = [
      `Row: 0 _id=301, date=${D}, type=1, address=10086, body=`,
      `Row: 1 _id=302, date=${D + 1000}, type=1, address=10010`,
      `Row: 2 _id=303, date=${D + 2000}, address=10000, body=无类型字段`,
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ _id: '301', type: '1', body: '' });
    expect(rows[1]).toMatchObject({ _id: '302', type: '1', address: '10010', body: '' });
    expect(rows[2].type).toBeNull();
    expect(rows[2].body).toBe('无类型字段');
  });

  it('整体为空 / 非 Row 文本 / 无任何 kv 的空块 ⇒ [] 或跳过脏块，不抛', () => {
    expect(parseSmsContentQuery('')).toEqual([]);
    expect(parseSmsContentQuery(undefined)).toEqual([]);
    expect(parseSmsContentQuery(null)).toEqual([]);
    expect(parseSmsContentQuery('No entries found, matching 0 rows')).toEqual([]);
    // 空块（Row 后无字段）被跳过，只返回有效块
    const rows = parseSmsContentQuery([`Row: 0 `, `Row: 1 _id=401, date=${D}, type=1, address=10086, body=有效`].join('\n'));
    expect(rows).toHaveLength(1);
    expect(rows[0]._id).toBe('401');
  });

  it('_id 非纯数字 ⇒ null（与旧 /_id=(\\d+)/ 口径一致）', () => {
    const rows = parseSmsContentQuery(`Row: 0 _id=abc, date=${D}, type=1, address=10086, body=x`);
    expect(rows[0]._id).toBeNull();
    expect(rows[0].body).toBe('x');
  });
});

describe('parseSmsContentQuery —— 旧夹具兼容', () => {
  it('deviceMonitor 单行夹具（SMS_PROBE_ROW）与 syncCursor 多行夹具均按旧口径解析', () => {
    const output = [
      'Row: 0 _id=7, date=1767323045000, type=1, address=13800000001, body=第一条',
      'Row: 1 _id=8, date=1767323045000, type=1, address=13800000002, body=第二条',
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ _id: '7', address: '13800000001', body: '第一条' });
    expect(rows[1]).toMatchObject({ _id: '8', address: '13800000002', body: '第二条' });
  });
});

describe('parseSmsContentQuery —— 回归反证（旧实现必截断）', () => {
  it('旧 split("\\n") 只拿到首句，新解析拿到后续行且更长', () => {
    const output = [
      `Row: 0 _id=501, date=${D}, type=1, address=106865254005794, body=第一句：`,
      '第二行',
      '第三行',
    ].join('\n');

    // 旧实现口径（仅用于反证，不进入生产代码）
    const legacyLine = output.split('\n').find((line) => line.startsWith('Row: 0'))!;
    const legacyBody = legacyLine.match(/body=(.*)/)![1].trim();
    expect(legacyBody).toBe('第一句：');

    const row = parseSmsContentQuery(output)[0];
    expect(row.body).toBe('第一句：\n第二行\n第三行');
    expect(row.body).toContain('第二行');
    expect(row.body.length).toBeGreaterThan(legacyBody.length);
  });
});

/* ===========================================================================
 * 2026-11-27 复审收口（P1 共享分块核心 + P2 边界/缺 body/投影单源）
 * ========================================================================= */

describe('分块边界（P2）：Row: N 必须同行带首列与 date 才算新块', () => {
  it('body 内含「Row: 9 用户正文」行：不切块，整段保留在 body', () => {
    const output = [
      `Row: 0 _id=601, date=${D}, type=1, address=10086, body=甲`,
      'Row: 9 用户正文',
      '下一行',
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe('甲\nRow: 9 用户正文\n下一行');
  });

  it('body 内含「Row: 9 _id=99」但同行无 date=：仍不切块（签名不全）', () => {
    const output = [
      `Row: 0 _id=602, date=${D}, type=1, address=10086, body=甲`,
      'Row: 9 _id=99 用户正文',
      '尾部',
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe('甲\nRow: 9 _id=99 用户正文\n尾部');
  });
});

describe('缺 body（P2）：hasBody 区分「没有该字段」与「空正文」', () => {
  it('缺 body= ⇒ hasBody=false、body=""；body= 空值 ⇒ hasBody=true、body=""', () => {
    const output = [
      `Row: 0 _id=701, date=${D}, type=1, address=10086, body=有`,
      `Row: 1 _id=702, date=${D}, type=1, address=10010`,
      `Row: 2 _id=703, date=${D}, type=1, address=10000, body=`,
    ].join('\n');

    const rows = parseSmsContentQuery(output);
    expect(rows.map((r) => r.hasBody)).toEqual([true, false, true]);
    expect(rows.map((r) => r.body)).toEqual(['有', '', '']);
  });
});

describe('SMS_CONTENT_QUERY_PROJECTION（P2 投影单源）', () => {
  it('值逐字固定且 body 必须是最后一列（解析器依赖此顺序贪婪到块尾）', () => {
    expect(SMS_CONTENT_QUERY_PROJECTION).toBe('_id:date:type:address:body');
    const cols = SMS_CONTENT_QUERY_PROJECTION.split(':');
    expect(cols[cols.length - 1]).toBe('body');
    expect(cols).toEqual(['_id', 'date', 'type', 'address', 'body']);
  });
});

describe('parseContentQueryRows（共享分块核心 P1）', () => {
  it('列感知：正常行返回全部列 + hasBody；值可含逗号/换行', () => {
    const rows = parseContentQueryRows(
      [
        `Row: 0 _id=801, date=${D}, type=1, address=10086, body=甲, 含逗号`,
        '乙=含等号',
      ].join('\r\n'),
      ['_id', 'date', 'type', 'address', 'body'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      values: { _id: '801', date: String(D), type: '1', address: '10086', body: '甲, 含逗号\n乙=含等号' },
      hasBody: true,
    });
  });

  it('缺列不虚构（values 只含实际出现的列）；无签名的脏行跳过；永不抛', () => {
    const rows = parseContentQueryRows(
      [
        `Row: 0 _id=901, date=${D}, type=1`,
        'Row: 1 完全脏的一行',
        'not a row line',
      ].join('\n'),
      ['_id', 'date', 'type', 'address', 'body'],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].values).toEqual({ _id: '901', date: String(D), type: '1' });
    expect(rows[0].hasBody).toBe(false);
    expect(parseContentQueryRows('', ['_id'])).toEqual([]);
    expect(parseContentQueryRows(null, ['_id'])).toEqual([]);
  });
});