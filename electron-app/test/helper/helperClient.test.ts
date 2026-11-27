/**
 * B2（老机型兼容，2026-11-13）：src/helper/helperClient.ts 单测（零真机零网络）。
 *
 * 三层各钉一件事：
 *  a) 纯函数：parseHelperStatus（-1 语义/脏值/CRLF）、parseHelperRows（content query
 *     格式锚定、值内逗号、空值/'null' 字面、回落解析、脏行不抛）、mapSmsRow/mapCallRow
 *     （与 parseSmsLog/parseCallLog 同形状：方向/时间/时长口径逐字对齐）；
 *  b) probeHelper：安装/未安装/够不着/未授权（全 -1）/部分侧不可读 五态 +
 *     「0 行 0 计数=空库可读」+「未安装不多烧 status」的命令面；
 *  c) 分页 IO：页窗终止判据（200/200/37、恰好 200、空库）、where 数字白名单（防注入）、
 *     shouldStop 取消、中途失败保已收行 + error、游标不前进硬停、maxPages 触顶、
 *     DESC 单查询取 max。
 * runAdb 全假件（与 deviceCompatProbe.test.ts 同形状），严禁真实设备/子进程。
 */
import { describe, it, expect } from 'vitest';
import {
  HELPER_PACKAGE,
  HELPER_AUTHORITY,
  HELPER_SMS_URI,
  HELPER_CALLLOG_URI,
  HELPER_STATUS_URI,
  HELPER_SMS_COLUMNS,
  HELPER_CALLLOG_COLUMNS,
  HELPER_PAGE_LIMIT,
  parseHelperStatus,
  parseHelperRows,
  parseHelperId,
  mapSmsRow,
  mapCallRow,
  probeHelper,
  queryHelperSms,
  queryHelperCalls,
  queryHelperSmsMaxId,
  queryHelperCallsMaxId,
  type HelperRunAdb,
} from '../../src/helper/helperClient';

/* ==================== 假件 ==================== */

/** 记录调用并按签名表分发（键 = args.join(' ') 的特征串；未命中 ⇒ ok:false 空输出） */
function fakeAdb(table: Record<string, { ok: boolean; output: string }>) {
  const calls: Array<{ serial: string; args: string[]; timeoutSec?: number }> = [];
  const runAdb: HelperRunAdb = async (serial, args, timeoutSec) => {
    calls.push({ serial, args, timeoutSec });
    const joined = args.join(' ');
    for (const [needle, res] of Object.entries(table)) {
      if (joined.includes(needle)) return res;
    }
    return { ok: false, output: '' };
  };
  return { runAdb, calls };
}

const PM_OK = { ok: true, output: 'package:/data/app/~~x==/com.zongxin.androidphonemonitor.helper-1/base.apk\n' };
const PM_NOT_INSTALLED = { ok: true, output: '' };

function smsRowLine(idx: number, over: Record<string, string> = {}): string {
  const r = { _id: String(idx), date: '1700000000000', type: '1', address: '10086', body: `正文${idx}`, ...over };
  return `Row: ${idx} _id=${r._id}, date=${r.date}, type=${r.type}, address=${r.address}, body=${r.body}`;
}

/** 造一个「表内 id 1..total、每页最多 200」的假 provider（解析 where 里的 cursor） */
function fakePagedProvider(total: number, opts: { columns?: 'sms' | 'call'; failAfterPage?: number; failOutput?: string; fixedRows?: string } = {}) {
  const columns = opts.columns === 'call'
    ? ['_id', 'date', 'type', 'number', 'duration', 'name']
    : ['_id', 'date', 'type', 'address', 'body'];
  const uriNeedle = opts.columns === 'call' ? HELPER_CALLLOG_URI : HELPER_SMS_URI;
  const calls: Array<{ where: string | null; args: string[] }> = [];
  let page = 0;
  const runAdb: HelperRunAdb = async (_serial, args) => {
    const joined = args.join(' ');
    if (!joined.includes(uriNeedle)) return { ok: false, output: '' };
    page++;
    calls.push({ where: joined.match(/--where '(_id > \d+)'/)?.[1] ?? null, args: [...args] });
    if (opts.fixedRows !== undefined) return { ok: true, output: opts.fixedRows };
    if (opts.failAfterPage !== undefined && page > opts.failAfterPage) {
      return { ok: true, output: opts.failOutput ?? 'Error while accessing provider: null\njava.lang.SecurityException: Permission Denial' };
    }
    const cursorMatch = joined.match(/_id > (\d+)/);
    const from = cursorMatch ? Number(cursorMatch[1]) : 0;
    const lines: string[] = [];
    let emitted = 0;
    for (let id = from + 1; id <= total && emitted < HELPER_PAGE_LIMIT; id++) {
      if (opts.columns === 'call') {
        lines.push(`Row: ${emitted} _id=${id}, date=${1700000000000 + id}, type=2, number=13900000000, duration=${id}, name=`);
      } else {
        lines.push(smsRowLine(emitted, { _id: String(id), body: `正文${id}` }));
      }
      emitted++;
    }
    return { ok: true, output: lines.join('\n') + (lines.length ? '\n' : '') };
  };
  return { runAdb, calls };
}

/**
 * 真机实测形态（2026-11-13，用户手动授权后取证）：B1 provider **无视 `--projection _id`**、
 * 恒回自身固定投影。逐行兜底取证必须按完整列序解析（脱敏假数据，号码为占位串）。
 */
function callDescFullProjection(...ids: number[]): string {
  return ids
    .map((id, i) => `Row: ${i} _id=${id}, date=${1700000000000 + id}, type=${i === 0 ? 1 : 3}, number=13900000000, duration=${i}, name=NULL`)
    .join('\n') + '\n';
}
function smsDescFullProjection(...ids: number[]): string {
  return ids
    .map((id, i) => `Row: ${i} _id=${id}, date=${1700000000000 + id}, type=2, address=10086, body=正文${i}`)
    .join('\n') + '\n';
}
/** 真机空表形态：exit 0 + stdout「No result found.」（不是错误，是「查通了但没数据」） */
const NO_RESULT = { ok: true, output: 'No result found.\n' };
const DESC_DENY = {
  ok: true,
  output: 'Error while accessing provider:com.zongxin.androidphonemonitor.helper.exports\njava.lang.SecurityException: Permission Denial',
};

/** 用户 2026-11-13 真机 status 原文（脱敏：只留数字读数）——通话侧聚合被 MIUI 拒 */
const STATUS_CALL_AGG_DENIED = { ok: true, output: 'Row: 0 sms_max_id=130, sms_count=129, call_max_id=-1, call_count=-1\n' };
const STATUS_ALL_DENIED = { ok: true, output: 'Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=-1, call_count=-1\n' };
const STATUS_BOTH_OK = { ok: true, output: 'Row: 0 sms_max_id=312, sms_count=89, call_max_id=44, call_count=12\n' };

/* ==================== a) 纯函数 ==================== */

describe('parseHelperStatus：Row 行四字段与 -1 语义', () => {
  it('正常行：四值取数字', () => {
    expect(parseHelperStatus('Row: 0 sms_max_id=312, sms_count=89, call_max_id=44, call_count=12\n'))
      .toEqual({ smsMaxId: 312, smsCount: 89, callMaxId: 44, callCount: 12 });
  });
  it('-1 保留原值（未授权记号在 probeHelper 才有语义）', () => {
    expect(parseHelperStatus('Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=-1, call_count=-1'))
      .toEqual({ smsMaxId: -1, smsCount: -1, callMaxId: -1, callCount: -1 });
  });
  it('CRLF + null 值 + 键缺失 ⇒ 对应 null', () => {
    expect(parseHelperStatus('Row: 0 sms_max_id=null, sms_count=0\r\n'))
      .toEqual({ smsMaxId: null, smsCount: 0, callMaxId: null, callCount: null });
  });
  it('非 Row 行 / 空 / null 输入 ⇒ 全 null，不抛', () => {
    expect(parseHelperStatus('Error while accessing provider')).toEqual({ smsMaxId: null, smsCount: null, callMaxId: null, callCount: null });
    expect(parseHelperStatus('')).toEqual({ smsMaxId: null, smsCount: null, callMaxId: null, callCount: null });
    expect(parseHelperStatus(null)).toEqual({ smsMaxId: null, smsCount: null, callMaxId: null, callCount: null });
  });
});

describe('parseHelperRows：content query 格式解析（值内逗号/空值/脏行）', () => {
  it('标准行：按列序锚定切分', () => {
    const rows = parseHelperRows(smsRowLine(0, { _id: '1' }) + '\n', ['_id', 'date', 'type', 'address', 'body']);
    expect(rows).toEqual([{ _id: '1', date: '1700000000000', type: '1', address: '10086', body: '正文0' }]);
  });
  it('值内逗号不切行：body 贪婪到行尾（与 parseSmsLogs 同款锚定思路）', () => {
    const out = 'Row: 0 _id=7, date=123, type=2, address=+8613800000000, body=你好，世界, 再见, 12345';
    const rows = parseHelperRows(out, ['_id', 'date', 'type', 'address', 'body']);
    expect(rows[0].body).toBe('你好，世界, 再见, 12345');
    expect(rows[0]._id).toBe('7');
    expect(rows[0].address).toBe('+8613800000000');
  });
  it('空值行：值给空串不缺席', () => {
    const rows = parseHelperRows('Row: 0 _id=1, date=, type=, address=, body=', ['_id', 'date', 'type', 'address', 'body']);
    expect(rows).toEqual([{ _id: '1', date: '', type: '', address: '', body: '' }]);
  });
  it('单列 _id 形态（DESC max 查询）', () => {
    expect(parseHelperRows('Row: 0 _id=99\nRow: 1 _id=98\n', ['_id']))
      .toEqual([{ _id: '99' }, { _id: '98' }]);
  });
  it('缺列行：已知列保留、缺列给空串；无签名/脏行跳过且永不抛（P1 收编后口径）', () => {
    const rows = parseHelperRows([
      'Row: 0 _id=1, date=2, extra=abc', // 已知 _id/date 保留；未知列 extra 收编后不再透传
      'Row: 1 完全脏的一行', // 同行无 _id=/date= ⇒ 不是块首（并入上一块或忽略）
      'not a row line',
      '',
    ].join('\n'), ['_id', 'date', 'type', 'address', 'body']);
    expect(rows.length).toBe(1);
    expect(rows[0]).toEqual({ _id: '1', date: '2', type: '', address: '', body: '' });
    // 纯脏块（无任何可识别字段）⇒ 空数组
    expect(parseHelperRows('Row: 0 完全脏的一行\nnot a row\n', ['_id', 'date'])).toEqual([]);
  });
  it('CRLF 值尾不残留', () => {
    const rows = parseHelperRows('Row: 0 _id=5, date=9\r\n', ['_id', 'date']);
    expect(rows[0].date).toBe('9');
  });
});

/* ===========================================================================
 * 2026-11-27 复审收口（P1 helper APK 链同型截断）
 *  - 共享分块核心列感知、多行 body 全文；calllog 列不变；
 *  - 正文里的「Row: 9 用户正文」伪行不切块。
 * ========================================================================= */

describe('parseHelperRows：SMS 多行 body（P1 helper APK 链同型截断）', () => {
  it('SMS 多行 body（CRLF、4 段）⇒ 全文，不再只取首行', () => {
    const paragraphs = ['第一段', '第二段', '第三段', '第四段'];
    const out = [
      `Row: 0 _id=42, date=1700000000000, type=1, address=106865254005794, body=${paragraphs[0]}`,
      ...paragraphs.slice(1),
    ].join('\r\n') + '\r\n';

    const rows = parseHelperRows(out, HELPER_SMS_COLUMNS);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe(paragraphs.join('\n'));
    expect(rows[0].body).not.toContain('\r');
    expect(rows[0]._id).toBe('42');
    expect(rows[0].address).toBe('106865254005794');
  });

  it('body 内含「Row: 9 用户正文」行：不切块（同行缺 _id=/date= 签名）', () => {
    const out = [
      'Row: 0 _id=7, date=1700000000000, type=1, address=10086, body=甲',
      'Row: 9 用户正文',
      '下一行',
    ].join('\n');

    const rows = parseHelperRows(out, HELPER_SMS_COLUMNS);
    expect(rows).toHaveLength(1);
    expect(rows[0].body).toBe('甲\nRow: 9 用户正文\n下一行');
  });

  it('多块多行：边界不串，各块 body 全文（CRLF）', () => {
    const out = [
      'Row: 0 _id=11, date=1700000000000, type=1, address=10086, body=甲一',
      '甲二',
      'Row: 1 _id=12, date=1700000001000, type=2, address=10010, body=乙一',
      '乙二',
      '乙三',
    ].join('\r\n');

    const rows = parseHelperRows(out, HELPER_SMS_COLUMNS);
    expect(rows.map((r) => r.body)).toEqual(['甲一\n甲二', '乙一\n乙二\n乙三']);
    expect(rows.map((r) => r._id)).toEqual(['11', '12']);
  });

  it('calllog 六列不受影响（列序/空串/字面 NULL 与旧口径一致）', () => {
    const out = [
      'Row: 0 _id=1, date=1700000000000, type=3, number=13900000000, duration=12, name=张三',
      'Row: 1 _id=2, date=1700000001000, type=1, number=10086, duration=0, name=NULL',
    ].join('\n');

    expect(parseHelperRows(out, HELPER_CALLLOG_COLUMNS)).toEqual([
      { _id: '1', date: '1700000000000', type: '3', number: '13900000000', duration: '12', name: '张三' },
      { _id: '2', date: '1700000001000', type: '1', number: '10086', duration: '0', name: 'NULL' },
    ]);
  });

  it('queryHelperSms 接线：多行 body 经 mapSmsRow 全文返回', async () => {
    const fixedRows = [
      'Row: 0 _id=42, date=1700000000000, type=1, address=106865254005794, body=第一段',
      '第二段',
      '第三段',
      '第四段',
    ].join('\r\n') + '\r\n';
    const { runAdb } = fakePagedProvider(0, { fixedRows });
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]._id).toBe('42');
    expect(r.rows[0].body).toBe('第一段\n第二段\n第三段\n第四段');
  });
});

describe('parseHelperId / mapSmsRow / mapCallRow：与既有 parseSmsLog/parseCallLog 同形状', () => {
  it('parseHelperId：仅认非负纯数字', () => {
    expect(parseHelperId('123')).toBe('123');
    expect(parseHelperId(' 123 ')).toBe('123');
    expect(parseHelperId('-1')).toBeNull();
    expect(parseHelperId('null')).toBeNull();
    expect(parseHelperId(undefined)).toBeNull();
    expect(parseHelperId('1.5')).toBeNull();
  });

  it('mapSmsRow：type=1 ⇒ 接收；数字 date ⇒ ISO + zh-CN 展示串；字段名对齐 parseSmsLog', () => {
    const d = 1700000000000;
    const row = mapSmsRow({ _id: '11', date: String(d), type: '1', address: '10086', body: '验证码 1234' });
    expect(row._id).toBe('11');
    expect(row.number).toBe('10086');
    expect(row.body).toBe('验证码 1234');
    expect(row.direction).toBe('接收');
    expect(row.formatted_time).toBe(new Date(d).toISOString());
    expect(row.rawDate).toBe(d);
    // formatted_display_time 走本机 locale（表驱动只钉「与直接 toLocaleString 同串」）
    expect(row.formatted_display_time).toBe(new Date(d).toLocaleString('zh-CN'));
  });
  it('mapSmsRow：type=2 ⇒ 发送（B2 发送短信方向口径）；未知 type ⇒ 其他(x) 与 provider 链逐字同式', () => {
    expect(mapSmsRow({ type: '2' }).direction).toBe('发送');
    expect(mapSmsRow({ type: '9' }).direction).toBe('其他(9)');
    expect(mapSmsRow({}).direction).toBe('其他()');
  });
  it('mapSmsRow：null 字面洗成空串；脏 date ⇒ rawDate/formatted null/空', () => {
    const row = mapSmsRow({ _id: 'x', date: 'abc', type: '1', address: 'null', body: 'null' });
    expect(row._id).toBeNull();
    expect(row.rawDate).toBeNull();
    expect(row.formatted_time).toBe('');
    expect(row.formatted_display_time).toBe('');
    expect(row.number).toBe('');
    expect(row.body).toBe('');
  });

  it('mapCallRow：type 映射 呼入/呼出/未接/拒接；duration 秒 ⇒ h:mm:ss（与 parseCallLog 同式）', () => {
    expect(mapCallRow({ type: '1' }).direction).toBe('呼入');
    expect(mapCallRow({ type: '2' }).direction).toBe('呼出');
    expect(mapCallRow({ type: '3' }).direction).toBe('未接');
    expect(mapCallRow({ type: '5' }).direction).toBe('拒接');
    expect(mapCallRow({ type: '4' }).direction).toBe('其他(4)');
    expect(mapCallRow({ duration: '3725' }).formatted_duration).toBe('1:02:05');
    expect(mapCallRow({ duration: '0' }).formatted_duration).toBe('0:00:00');
    expect(mapCallRow({ duration: 'null' }).formatted_duration).toBe('');
  });
  it('mapCallRow：号码/姓名透传，_id 仅认数字', () => {
    const row = mapCallRow({ _id: '44', date: '1700000000000', type: '3', number: '10086', duration: '0', name: '陌生号码' });
    expect(row.number).toBe('10086');
    expect(row.name).toBe('陌生号码');
    expect(row._id).toBe('44');
    expect(row.rawDate).toBe(1700000000000);
  });
});

/* ==================== b) probeHelper 五态 ==================== */

describe('probeHelper：安装/providerOk/未授权三态与命令面', () => {
  it('未安装：pm path 空 ⇒ installed=false、providerOk=false，且不多烧一条 status', async () => {
    const { runAdb, calls } = fakeAdb({ 'pm path': PM_NOT_INSTALLED });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ available: true, installed: false, providerOk: false });
    expect(r.reason).toContain(HELPER_PACKAGE);
    expect(calls.length).toBe(1);
  });

  it('够不着设备：pm path 超时/空 ⇒ available=false（不得定罪「未安装」）', async () => {
    const r1 = await probeHelper('S', async () => ({ ok: false, output: 'Command timeout' }));
    expect(r1).toMatchObject({ available: false, installed: false, providerOk: false });
    const r2 = await probeHelper('S', async () => { throw new Error('boom'); });
    expect(r2.available).toBe(false);
    const r3 = await probeHelper('S', async () => ({ ok: false, output: "adb.exe: device 'S' not found" }));
    expect(r3.available).toBe(false);
  });

  it('已装已授权：status 数字 ⇒ providerOk=true，max/count 全带上', async () => {
    const { runAdb, calls } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'Row: 0 sms_max_id=312, sms_count=89, call_max_id=44, call_count=12\n' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ available: true, installed: true, providerOk: true, smsMaxId: 312, smsCount: 89, callMaxId: 44, callCount: 12 });
    expect(calls.length).toBe(2);
    const statusArgs = calls[1].args.join(' ');
    expect(statusArgs).toContain(`--uri ${HELPER_STATUS_URI}`);
  });

  it('空库可读：0 行 0 计数 ⇒ providerOk=true（红线：空 ≠ 未授权）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'Row: 0 sms_max_id=0, sms_count=0, call_max_id=0, call_count=0\n' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r.providerOk).toBe(true);
    expect(r.smsMaxId).toBe(0);
  });

  it('全 -1 ⇒ providerOk=false 且 reason 指向手机端授权（不伪造数据）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=-1, call_count=-1\n' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r.installed).toBe(true);
    expect(r.providerOk).toBe(false);
    expect(r.reason).toContain('权限中心');
  });

  it('单侧 -1：providerOk 可为 true，但该侧 max/count 归 null（overlay 层据此不谎报该侧）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=44, call_count=12\n' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r.providerOk).toBe(true);
    expect(r.smsMaxId).toBeNull();
    expect(r.callMaxId).toBe(44);
  });

  it('status 被 MIUI 拦截（exit 0 + SecurityException 文本）⇒ providerOk=false 归类 permission', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'java.lang.SecurityException: Permission Denial: ... requires android.permission.READ_SMS' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r.providerOk).toBe(false);
    expect(r.reason).toContain('权限');
  });

  it('status exit0 但无 Row 行 ⇒ providerOk=false（provider 异常形态不谎报）', async () => {
    const { runAdb } = fakeAdb({ 'pm path': PM_OK, [HELPER_STATUS_URI]: { ok: true, output: '' } });
    const r = await probeHelper('S', runAdb);
    expect(r.providerOk).toBe(false);
    expect(r.reason).toContain('status');
  });

  it('空 serial ⇒ 不表态（available=false），一条 adb 都不发', async () => {
    const { runAdb, calls } = fakeAdb({});
    const r = await probeHelper('   ', runAdb);
    expect(r.available).toBe(false);
    expect(calls.length).toBe(0);
  });
});

/* ==================== b2) B2 微修：status 按侧聚合失败 ⇒ 逐行取证兜底 ==================== */

describe('B2 微修 probeHelper：某侧 status 聚合不可用时用逐行查询定该案', () => {
  it('真机形态（status call_max_id=-1 而 /calllog 逐行可读）⇒ 两侧都 ok、callMax 取逐行真值', async () => {
    const { runAdb, calls } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_CALL_AGG_DENIED,
      [HELPER_CALLLOG_URI]: { ok: true, output: callDescFullProjection(113, 112, 111) },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({
      available: true, installed: true, providerOk: true,
      smsOk: true, callOk: true,
      smsMaxId: 130, smsCount: 129,
      callMaxId: 113, callCount: null,
    });
    // 红线：reason 如实写证据出处，不谎称 status 可读，也不谎称未授权
    expect(r.reason).toContain('通话侧 status 聚合不可用，逐行可读');
    expect(r.reason).not.toContain('权限中心');
    // 逐行兜底命令形状：DESC 单查询（无 --where），sms 侧 status 已可读 ⇒ 一条不多烧
    const desc = calls.filter((c) => c.args.join(' ').includes(HELPER_CALLLOG_URI));
    expect(desc.length).toBe(1);
    const line = desc[0].args.join(' ');
    expect(line).toContain(`--uri ${HELPER_CALLLOG_URI}`);
    expect(line).toContain(`--sort '_id DESC'`);
    expect(line).not.toContain('--where');
    expect(calls.some((c) => c.args.join(' ').includes(HELPER_SMS_URI))).toBe(false);
  });

  it('逐行返回全投影（provider 无视 --projection）仍能取到 max ⇒ 按完整列序锚定（真机回归钉）', async () => {
    // 若实现按 ['_id'] 单列解析，末列贪婪到行尾 ⇒ _id 值吃进整行 ⇒ 数字校验失败 ⇒ max 恒 null
    const runAdb: HelperRunAdb = async (_s, args) => ({
      ok: true,
      output: args.join(' ').includes(HELPER_CALLLOG_URI)
        ? callDescFullProjection(90, 113, 7)
        : smsDescFullProjection(130, 12),
    });
    expect(await queryHelperCallsMaxId('S', runAdb)).toBe(113);
    expect(await queryHelperSmsMaxId('S', runAdb)).toBe(130);
  });

  it('两侧 status 都可读 ⇒ 零额外逐行 adb（A13/已授权设备命令面逐字不变）', async () => {
    const { runAdb, calls } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_BOTH_OK,
      [HELPER_SMS_URI]: { ok: true, output: smsDescFullProjection(999) },
      [HELPER_CALLLOG_URI]: { ok: true, output: callDescFullProjection(999) },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: true, smsOk: true, callOk: true, smsMaxId: 312, callMaxId: 44 });
    expect(r.reason).toBe('辅助 APK 已授权（status 探测可读）');
    expect(calls.length).toBe(2); // 只有 pm path + status
  });

  it('空表逐行（exit 0 + No result found.）⇒ 该侧 ok=true、max 记 0（空≠不可读，红线两不得）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_ALL_DENIED,
      [HELPER_SMS_URI]: NO_RESULT,
      [HELPER_CALLLOG_URI]: NO_RESULT,
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: true, smsOk: true, callOk: true, smsMaxId: 0, callMaxId: 0 });
    expect(r.reason).toContain('逐行可读');
  });

  it('status 全 -1 且逐行两侧都查不通 ⇒ providerOk=false、两侧 ok=false、reason 仍指权限中心', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_ALL_DENIED,
      [HELPER_SMS_URI]: DESC_DENY,
      [HELPER_CALLLOG_URI]: DESC_DENY,
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ available: true, installed: true, providerOk: false, smsOk: false, callOk: false });
    expect(r.smsMaxId).toBeNull();
    expect(r.callMaxId).toBeNull();
    expect(r.reason).toContain('权限中心');
  });

  it('按侧独立：status 全 -1 而只有短信侧逐行读通 ⇒ smsOk=true、callOk=false（不连坐也不谎报）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_ALL_DENIED,
      [HELPER_SMS_URI]: { ok: true, output: smsDescFullProjection(88, 5) },
      [HELPER_CALLLOG_URI]: DESC_DENY,
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: true, smsOk: true, callOk: false, smsMaxId: 88, callMaxId: null });
    expect(r.reason).toContain('短信侧 status 聚合不可用，逐行可读');
    expect(r.reason).toContain('通话侧 status 与逐行查询均不可读');
  });

  it('单侧 -1 + 该侧逐行读通 ⇒ providerOk 与两侧 ok 全真（overlay 可升级通话侧）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: 'Row: 0 sms_max_id=-1, sms_count=-1, call_max_id=44, call_count=12\n' },
      [HELPER_SMS_URI]: { ok: true, output: smsDescFullProjection(7) },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: true, smsOk: true, callOk: true, smsMaxId: 7, smsCount: null, callMaxId: 44 });
    expect(r.reason).toContain('短信侧 status 聚合不可用，逐行可读');
  });

  it('status exit0 无 Row 行但逐行读通 ⇒ 以逐行真凭据表态（providerOk=true，不拿异形当死账）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: { ok: true, output: '' },
      [HELPER_SMS_URI]: { ok: true, output: smsDescFullProjection(3, 1) },
      [HELPER_CALLLOG_URI]: { ok: true, output: callDescFullProjection(11) },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: true, smsOk: true, callOk: true, smsMaxId: 3, callMaxId: 11 });
    expect(r.reason).not.toContain('权限中心');
  });

  it('逐行命令失败（exit≠0/超时）⇒ 该侧 ok=false（失败归类优先于「拿不到 max」的宽容）', async () => {
    const { runAdb } = fakeAdb({
      'pm path': PM_OK,
      [HELPER_STATUS_URI]: STATUS_ALL_DENIED,
      [HELPER_SMS_URI]: { ok: false, output: 'Command timeout after 20s' },
      [HELPER_CALLLOG_URI]: { ok: false, output: '' },
    });
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: false, smsOk: false, callOk: false });
  });

  it('未安装 / 够不着 ⇒ 不发 status 也不发逐行兜底（ok 旗标一律不表态）', async () => {
    const { runAdb, calls } = fakeAdb({ 'pm path': PM_NOT_INSTALLED });
    const r = await probeHelper('S', runAdb);
    expect(r.providerOk).toBe(false);
    expect(r.smsOk).toBeUndefined();
    expect(r.callOk).toBeUndefined();
    expect(calls.length).toBe(1);
  });

  it('假件抛错（适配器 reject）⇒ 逐行兜底同样吞异常，永不 reject', async () => {
    const runAdb: HelperRunAdb = async (_s, args) => {
      if (args.join(' ').includes('pm path')) return PM_OK;
      if (args.join(' ').includes(HELPER_STATUS_URI)) return STATUS_ALL_DENIED;
      throw new Error('boom');
    };
    const r = await probeHelper('S', runAdb);
    expect(r).toMatchObject({ providerOk: false, smsOk: false, callOk: false });
  });
});

/* ==================== c) 分页查询 ==================== */

describe('queryHelperSms：分页/游标/取消/失败语义', () => {
  it('437 行三页取完：200+200+37，where 游标逐页推进（页满才续页，<200 即停）', async () => {
    const { runAdb, calls } = fakePagedProvider(437);
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.error).toBeNull();
    expect(r.rows.length).toBe(437);
    expect(r.pages).toBe(3);
    expect(r.maxId).toBe(437);
    expect(calls.map((c) => c.where)).toEqual(['_id > 0', '_id > 200', '_id > 400']);
    expect(calls[0].args).toContain('_id:date:type:address:body');
  });

  it('恰好 200 行：第二页空集 ⇒ pages=2 正常收口（空集不是失败）', async () => {
    const { runAdb } = fakePagedProvider(200);
    const r = await queryHelperSms('S', null, runAdb);
    expect(r.rows.length).toBe(200);
    expect(r.maxId).toBe(200);
    expect(r.error).toBeNull();
    expect(r.pages).toBe(2);
  });

  it('空库：一页 0 行 ⇒ rows=[]、maxId=null、error=null（空=可读事实）', async () => {
    const { runAdb } = fakePagedProvider(0);
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r).toMatchObject({ rows: [], maxId: null, pages: 1, error: null });
  });

  it('增量起点：sinceId=400 ⇒ 只拉 _id>400 的尾窗', async () => {
    const { runAdb, calls } = fakePagedProvider(437);
    const r = await queryHelperSms('S', 400, runAdb);
    expect(r.rows.length).toBe(37);
    expect(calls[0].where).toBe('_id > 400');
  });

  it('sinceId 非数字白名单：NaN/-7/1.5/undefined 一律归一为 0（注入面为零，命令里只可能出现纯数字）', async () => {
    for (const bad of [NaN, -7, 1.5, undefined, null, Number.MAX_SAFE_INTEGER + 1]) {
      const { runAdb, calls } = fakePagedProvider(0);
      await queryHelperSms('S', bad as number, runAdb);
      expect(calls[0].args).toContain(`'_id > 0'`);
    }
  });

  it('中途权限失败：保留已收 200 行 + error 指授权；providerOk 语义由上层判', async () => {
    const { runAdb } = fakePagedProvider(437, { failAfterPage: 1 });
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.rows.length).toBe(200);
    expect(r.maxId).toBe(200);
    expect(r.error).not.toBeNull();
    expect(r.error).toContain('权限');
  });

  it('设备中途失联（exit≠0 + not found）⇒ error 如实，已收行保留', async () => {
    let page = 0;
    const runAdb: HelperRunAdb = async () => {
      page++;
      if (page === 1) return { ok: true, output: [smsRowLine(0)].join('\n') };
      return { ok: false, output: "adb.exe: device 'S' not found" };
    };
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.rows.length).toBe(1);
    expect(r.error).toContain('设备');
  });

  it('shouldStop：分页循环每页前询问，取消即停且不算失败（error=null，行保留）', async () => {
    const { runAdb, calls } = fakePagedProvider(500);
    const r = await queryHelperSms('S', 0, runAdb); // 不带 shouldStop ⇒ 跑满
    const fake2 = fakePagedProvider(500);
    let n = 0;
    const r2 = await queryHelperSms('S', 0, fake2.runAdb, {
      shouldStop: () => { n++; return n > 1; }, // 第 1 页前 false（n=1），第 2 页前 true ⇒ 只拿一页
    });
    expect(r.rows.length).toBe(500);
    expect(r2.rows.length).toBe(200);
    expect(r2.error).toBeNull();
    expect(r2.maxId).toBe(200);
    expect(calls.length).toBe(3);
  });

  it('游标不前进硬停：设备端无视 where 反复回同一窗 ⇒ error，不死循环', async () => {
    const stuck = Array.from({ length: 200 }, (_, i) => smsRowLine(i, { _id: String(i + 5) })).join('\n');
    const { runAdb } = fakePagedProvider(0, { fixedRows: stuck });
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.error).toContain('游标未前进');
    expect(r.pages).toBe(2); // 第 1 页推进 5..204，第 2 页原地踏步 ⇒ 硬停
  });

  it('maxPages 触顶：如实 error（不静默截断），游标停在已推进处', async () => {
    const { runAdb } = fakePagedProvider(100000);
    const r = await queryHelperSms('S', 0, runAdb, { maxPages: 2 });
    expect(r.pages).toBe(2);
    expect(r.rows.length).toBe(400);
    expect(r.maxId).toBe(400);
    expect(r.error).toContain('上限');
  });

  it('onPage 回调：每完成一页报一次（累计/本页行数）', async () => {
    const { runAdb } = fakePagedProvider(250);
    const frames: Array<[number, number]> = [];
    await queryHelperSms('S', 0, runAdb, { onPage: (t, p) => frames.push([t, p]) });
    expect(frames).toEqual([[200, 200], [250, 50]]);
  });

  it('mapSmsRow 直通：rows 形状含 direction/formatted_time/_id（消费方零再解析）', async () => {
    const { runAdb } = fakePagedProvider(1);
    const r = await queryHelperSms('S', 0, runAdb);
    expect(r.rows[0]).toMatchObject({ _id: '1', type: '1', direction: '接收', number: '10086' });
    expect(typeof r.rows[0].formatted_time).toBe('string');
  });
});

describe('queryHelperCalls / queryHelperMaxId', () => {
  it('话单分页：投影与 uri 正确，方向/时长来自设备真实值', async () => {
    const { runAdb, calls } = fakePagedProvider(2, { columns: 'call' });
    const r = await queryHelperCalls('S', 0, runAdb);
    expect(calls[0].args).toContain('_id:date:type:number:duration:name');
    expect(calls[0].args.join(' ')).toContain(HELPER_CALLLOG_URI);
    expect(r.rows.length).toBe(2);
    expect(r.rows[0].direction).toBe('呼出'); // fake type=2
    expect(r.rows[0].number).toBe('13900000000');
  });

  it('DESC max 查询：投影 _id + --sort，取全页最大值（不信排序）', async () => {
    const runAdb: HelperRunAdb = async (_s, args) => ({
      ok: true,
      // 真机 provider 无视 --projection、恒回完整投影（2026-11-13 实证）：
      // 新分块签名要求 Row 行同带 _id= 与 date=，夹具按真实形态给全。
      output: [
        'Row: 0 _id=57, date=1700000000057',
        'Row: 1 _id=99, date=1700000000099', // 故意乱序：实现必须取 max 而非首行
        'Row: 2 _id=12, date=1700000000012',
      ].join('\n'),
    });
    const max = await queryHelperSmsMaxId('S', runAdb);
    expect(max).toBe(99);
  });

  it('DESC 失败/无行 ⇒ null（调用方下轮重试，绝不播 -1）', async () => {
    expect(await queryHelperCallsMaxId('S', async () => ({ ok: false, output: 'Command timeout' }))).toBeNull();
    expect(await queryHelperSmsMaxId('S', async () => ({ ok: true, output: '' }))).toBeNull();
    expect(await queryHelperSmsMaxId('S', async () => ({ ok: true, output: 'Row: 0 _id=abc' }))).toBeNull();
  });

  it('空 serial ⇒ 零 adb（分页与 max 同纪律）', async () => {
    const seen: string[][] = [];
    const runAdb: HelperRunAdb = async (_s, args) => { seen.push(args); return { ok: false, output: '' }; };
    const r = await queryHelperSms('', 5, runAdb);
    expect(r).toMatchObject({ rows: [], maxId: null, pages: 0 });
    expect(r.error).toContain('无可用通道');
    expect(await queryHelperSmsMaxId('', runAdb)).toBeNull();
    expect(seen.length).toBe(0);
  });

  it('常量契约：authority/包名与 B1 APK 逐字一致（ExportProvider.java 改动必翻这里）', () => {
    expect(HELPER_PACKAGE).toBe('com.zongxin.androidphonemonitor.helper');
    expect(HELPER_AUTHORITY).toBe('com.zongxin.androidphonemonitor.helper.exports');
    expect(HELPER_SMS_URI).toBe(`content://${HELPER_AUTHORITY}/sms`);
    expect(HELPER_CALLLOG_URI).toBe(`content://${HELPER_AUTHORITY}/calllog`);
    expect(HELPER_PAGE_LIMIT).toBe(200);
  });
});
