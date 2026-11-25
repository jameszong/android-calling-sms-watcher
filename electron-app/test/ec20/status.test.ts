/**
 * EC20 P1-S1 状态投影与 AT 应答解析契约（严格 TDD：先于 src/ec20/status.ts 跑红）。
 *
 * 钉死任务书 P1-S1 第 4 条：
 *  - Ec20Status 含 state/displayName/masked IMEI/phone/operator/signal/registration/
 *    atPort/firmware/lastError/lastSeenMs；
 *  - **绝不出现完整 IMEI**（JSON 化后也不许）；显示名与脱敏走 D1 store 单源；
 *  - 未读到的字段一律 null / 'unknown'，**不编造**（99=未知、99≠0 格信号；
 *    缺行 ≠ 未注册）；
 *  - 解析器全部零 IO 表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  EC20_SERVICE_STATES,
  csqToDbm,
  ec20StoppedStatus,
  parseAtiFirmware,
  parseCereg,
  parseCnum,
  parseCopsOperator,
  parseCpin,
  parseCsq,
  parseImei,
  parseQurcCfgPort,
  projectEc20DeviceView,
  projectEc20Status,
  registrationFromStat,
} from '../../src/ec20/status';
import { maskImei } from '../../src/ec20/store';

const IMEI = '861234567890123';

describe('状态枚举与停用快照', () => {
  it('状态闭集 = absent/discovering/connecting/ready/needs-reinit/error/stopped', () => {
    expect([...EC20_SERVICE_STATES]).toEqual([
      'absent',
      'discovering',
      'connecting',
      'ready',
      'needs-reinit',
      'error',
      'stopped',
    ]);
  });

  it('stopped 快照全部为 null，不编造任何值', () => {
    const s = ec20StoppedStatus();
    expect(s.state).toBe('stopped');
    for (const key of [
      'displayName',
      'imeiMasked',
      'phone',
      'operator',
      'signal',
      'signalDbm',
      'registration',
      'registrationStat',
      'atPort',
      'firmware',
      'sim',
      'lastError',
      'lastErrorCode',
      'lastSeenMs',
    ] as const) {
      expect(s[key]).toBeNull();
    }
  });
});

describe('IMEI 解析（15 位硬约束）', () => {
  const cases: Array<{ name: string; lines: string[]; expected: string | null }> = [
    { name: 'AT+GSN 单行 15 位', lines: [IMEI, 'OK'], expected: IMEI },
    { name: '前后空白剥除', lines: [' 861234567890123 ', 'OK'], expected: '861234567890123' },
    { name: '14 位不认', lines: ['86123456789012', 'OK'], expected: null },
    { name: '16 位不认', lines: ['8612345678901234', 'OK'], expected: null },
    { name: '带字母不认', lines: ['86123456789012A', 'OK'], expected: null },
    { name: '只有 OK', lines: ['OK'], expected: null },
    { name: '空行不认', lines: [], expected: null },
  ];
  it.each(cases)('$name', ({ lines, expected }) => {
    expect(parseImei(lines)).toBe(expected);
  });
});

describe('CSQ / dBm（99 = 未知，绝不落成 0）', () => {
  const cases: Array<{ line: string; expected: number | null }> = [
    { line: '+CSQ: 28,99', expected: 28 },
    { line: '+CSQ: 0,99', expected: 0 },
    { line: '+CSQ: 31,99', expected: 31 },
    { line: '+CSQ: 99,99', expected: null },
    { line: '+CSQ: 32,99', expected: null },
    { line: '+CSQ: 28', expected: 28 },
    { line: '+CSQ: abc,99', expected: null },
    { line: 'OK', expected: null },
  ];
  it.each(cases)('parseCsq($line) → $expected', ({ line, expected }) => {
    expect(parseCsq([line, 'OK'])).toBe(expected);
  });

  it('dBm 按 3GPP 27.007：-113 + 2*rssi；null 保持 null', () => {
    expect(csqToDbm(0)).toBe(-113);
    expect(csqToDbm(28)).toBe(-57);
    expect(csqToDbm(31)).toBe(-51);
    expect(csqToDbm(null)).toBeNull();
  });
});

describe('CEREG 注册态（原始 stat 保留，标签不臆造）', () => {
  const cases: Array<{ name: string; line: string; stat: number | null; label: string }> = [
    { name: '0,1 = 本地已注册', line: '+CEREG: 0,1', stat: 1, label: 'registered' },
    { name: '0,5 = 漫游已注册', line: '+CEREG: 0,5', stat: 5, label: 'roaming' },
    { name: '0,0 = 未注册', line: '+CEREG: 0,0', stat: 0, label: 'not-registered' },
    { name: '0,2 = 搜索中', line: '+CEREG: 0,2', stat: 2, label: 'searching' },
    { name: '0,3 = 被拒', line: '+CEREG: 0,3', stat: 3, label: 'denied' },
    { name: '0,4 = 未知（原始 stat 保留）', line: '+CEREG: 0,4', stat: 4, label: 'unknown' },
    {
      name: '查询响应带 TAC/CI/AcT',
      line: '+CEREG: 2,1,"1A2B","0C3D4E5F",7',
      stat: 1,
      label: 'registered',
    },
    { name: '只有 stat 的单字段形态', line: '+CEREG: 1', stat: 1, label: 'registered' },
    { name: '畸形行 → 未解析', line: '+CEREG:', stat: null, label: 'unknown' },
  ];
  it.each(cases)('$name', ({ line, stat, label }) => {
    const parsed = parseCereg([line, 'OK']);
    expect(parsed?.stat ?? null).toBe(stat);
    expect(parsed?.state ?? 'unknown').toBe(label);
  });

  it('没有 CEREG 响应 → null（未读到 ≠ 未注册）', () => {
    expect(parseCereg(['OK'])).toBeNull();
  });

  it('stat → 标签映射表（未知 stat 落 unknown，不崩）', () => {
    expect(registrationFromStat(1)).toBe('registered');
    expect(registrationFromStat(5)).toBe('roaming');
    expect(registrationFromStat(0)).toBe('not-registered');
    expect(registrationFromStat(2)).toBe('searching');
    expect(registrationFromStat(3)).toBe('denied');
    expect(registrationFromStat(4)).toBe('unknown');
    expect(registrationFromStat(9)).toBe('unknown');
    expect(registrationFromStat(null)).toBeNull();
  });
});

describe('COPS / CPIN / ATI / QURCCFG 解析', () => {
  it('COPS 取运营商引号串；无引号 → null', () => {
    expect(parseCopsOperator(['+COPS: 0,0,"CHN-CT",7', 'OK'])).toBe('CHN-CT');
    expect(parseCopsOperator(['+COPS: 0,2,"CHN UNICOM",7', 'OK'])).toBe('CHN UNICOM');
    expect(parseCopsOperator(['+COPS: 0', 'OK'])).toBeNull();
    expect(parseCopsOperator(['OK'])).toBeNull();
  });

  it('CPIN 取 +CPIN: 后的原样值（READY / SIM PIN / 空）', () => {
    expect(parseCpin(['+CPIN: READY', 'OK'])).toBe('READY');
    expect(parseCpin(['+CPIN: SIM PIN', 'OK'])).toBe('SIM PIN');
    expect(parseCpin(['OK'])).toBeNull();
  });

  it('ATI 固件取 Revision 行；没有 Revision 就不编造', () => {
    expect(parseAtiFirmware(['Quectel', 'EC20F', 'Revision: EC20CEFAGR08A03M4G', 'OK'])).toBe(
      'EC20CEFAGR08A03M4G',
    );
    expect(parseAtiFirmware(['Quectel', 'EC20F', 'OK'])).toBeNull();
    expect(parseAtiFirmware([])).toBeNull();
  });

  it('QURCCFG 读取值：兼容 "urcport",usbat 与 "usbat",4 两种真机/手册形态', () => {
    expect(parseQurcCfgPort(['+QURCCFG: "urcport",usbat', 'OK'])).toBe('usbat');
    expect(parseQurcCfgPort(['+QURCCFG: "usbat",4', 'OK'])).toBe('usbat');
    expect(parseQurcCfgPort(['+QURCCFG: "urcport",uart1', 'OK'])).toBe('uart1');
    expect(parseQurcCfgPort(['+QURCCFG: "urcport","usbmodem"', 'OK'])).toBe('usbmodem');
    expect(parseQurcCfgPort(['OK'])).toBeNull();
  });
});

/* ============================== AT+CNUM（本机号码） ============================== */

/**
 * 3GPP 27.007 §7.12：`+CNUM: <alpha>,<number>,<type>`。
 * 号码可能为空（未写卡）、带引号、带 +86 前缀；name 可空可含逗号。
 * 解析必须给归一形态（normalizePhoneNumber 单源）；空/缺行/畸形一律 null，绝不编造。
 */
describe('CNUM 本机号码解析（空 name/空号码/引号/归一）', () => {
  const cases: Array<{ name: string; lines: string[]; expected: string | null }> = [
    {
      name: '空 name + 带引号 +86 号码 → 归一（剥 86）',
      lines: ['+CNUM: "","+8613800138000",145', 'OK'],
      expected: '13800138000',
    },
    {
      name: '带 name 的号码',
      lines: ['+CNUM: "中国移动","13800138000",129', 'OK'],
      expected: '13800138000',
    },
    {
      name: 'name 含逗号（引号感知切分）',
      lines: ['+CNUM: "Doe, John","13900139000",145', 'OK'],
      expected: '13900139000',
    },
    {
      name: '未加引号的号码',
      lines: ['+CNUM: ,13800138000,129', 'OK'],
      expected: '13800138000',
    },
    {
      name: '号码带空格/横线 → 归一',
      lines: ['+CNUM: "","+86 138-0013-8000",145', 'OK'],
      expected: '13800138000',
    },
    {
      name: '空号码（SIM 未写号）→ null',
      lines: ['+CNUM: "","",145', 'OK'],
      expected: null,
    },
    {
      name: '逗号占位但无号码 → null',
      lines: ['+CNUM: ,,145', 'OK'],
      expected: null,
    },
    {
      name: '多行时取第一条有效号码',
      lines: ['+CNUM: "","",145', '+CNUM: "副卡","13900139000",129', 'OK'],
      expected: '13900139000',
    },
    { name: '只有 OK → null（未读取）', lines: ['OK'], expected: null },
    { name: 'ERROR 响应 → null', lines: ['ERROR'], expected: null },
    { name: '+CNUM: 空体 → null', lines: ['+CNUM:', 'OK'], expected: null },
    { name: '缺号码字段 → null', lines: ['+CNUM: "name"', 'OK'], expected: null },
  ];
  it.each(cases)('$name', ({ lines, expected }) => {
    expect(parseCnum(lines)).toBe(expected);
  });

  it('国际号码保留 +；不截断/不掩码（与 IMEI 脱敏不同）', () => {
    expect(parseCnum(['+CNUM: "","+14155550123",145', 'OK'])).toBe('+14155550123');
  });

  it('0086 前缀与 +86 同口径归一', () => {
    expect(parseCnum(['+CNUM: "","008613800138000",145', 'OK'])).toBe('13800138000');
  });
});

describe('projectEc20Status：脱敏与不编造', () => {
  it('完整 IMEI 只用于计算脱敏值与默认显示名，JSON 中绝不出现', () => {
    const s = projectEc20Status({
      state: 'ready',
      imei: IMEI,
      firmware: 'EC20CEFAGR08A03M4G',
      atPort: 'COM17',
      signal: 28,
      registrationStat: 1,
      operator: 'CHN-CT',
    });
    expect(s.imeiMasked).toBe(maskImei(IMEI));
    expect(s.displayName).toBe('EC20 尾号0123');
    expect(JSON.stringify(s)).not.toContain(IMEI);
    expect(s.signal).toBe(28);
    expect(s.signalDbm).toBe(-57);
    expect(s.registration).toBe('registered');
    expect(s.registrationStat).toBe(1);
    expect(s.operator).toBe('CHN-CT');
    expect(s.atPort).toBe('COM17');
    expect(s.firmware).toBe('EC20CEFAGR08A03M4G');
    expect(s.sim).toBeNull(); // 未读 CPIN 不编造 READY
  });

  it('CPIN 读取值原样投影（不把 SIM PIN 伪装成 READY）', () => {
    const s = projectEc20Status({ state: 'ready', imei: IMEI, sim: 'SIM PIN' });
    expect(s.sim).toBe('SIM PIN');
  });

  it('已有设备行提供显示名/号码时原样投影（display_name 是标签唯一源）', () => {
    const s = projectEc20Status({
      state: 'ready',
      imei: IMEI,
      device: {
        imei: IMEI,
        display_name: '办公室 EC20',
        phone_number: '13800138000',
        iccid: null,
        firmware: 'F',
        last_at_port: 'COM17',
        last_seen_ms: 123,
        created_ms: 1,
        updated_ms: 2,
        enabled: 1,
        record_enabled: 0,
      },
    });
    expect(s.displayName).toBe('办公室 EC20');
    expect(s.recordingEnabled).toBe(false);
    expect(s.phone).toBe('13800138000');
    expect(s.lastSeenMs).toBe(123);
  });

  it('未知/缺读字段保持 null，不落 0 / 不落空串', () => {
    const s = projectEc20Status({ state: 'ready', imei: IMEI, signal: null });
    expect(s.signal).toBeNull();
    expect(s.signalDbm).toBeNull();
    expect(s.registration).toBeNull();
    expect(s.registrationStat).toBeNull();
    expect(s.phone).toBeNull();
    expect(s.operator).toBeNull();
    expect(s.firmware).toBeNull();
    expect(s.atPort).toBeNull();
    expect(s.lastError).toBeNull();
  });

  it('错误码/错误串原样带出（诊断面）', () => {
    const s = projectEc20Status({
      state: 'error',
      imei: null,
      lastError: 'urc-port-mismatch: uart1 != usbat',
      lastErrorCode: 'urc-port-mismatch',
    });
    expect(s.state).toBe('error');
    expect(s.lastErrorCode).toBe('urc-port-mismatch');
    expect(s.lastError).toContain('uart1');
    expect(s.imeiMasked).toBeNull();
    expect(s.displayName).toBeNull();
  });
});

describe('projectEc20DeviceView（ec20:list 视图，脱敏唯一出处）', () => {
  const row = {
    imei: IMEI,
    display_name: '办公室 EC20',
    phone_number: '13800138000',
    iccid: null,
    firmware: 'EC20CEFAGR08A03M4G',
    last_at_port: 'COM17',
    last_seen_ms: 123,
    created_ms: 1,
    updated_ms: 2,
    enabled: 1 as const,
    record_enabled: 1 as const,
  };

  it('字段投影：脱敏 IMEI、布尔 enabled、有效号码来源/脱敏 SIM 身份', () => {
    expect(projectEc20DeviceView(row)).toEqual({
      imeiMasked: maskImei(IMEI),
      displayName: '办公室 EC20',
      phoneNumber: '13800138000',
      phoneSource: 'cnum',
      simIdentity: null,
      firmware: 'EC20CEFAGR08A03M4G',
      lastAtPort: 'COM17',
      lastSeenMs: 123,
      enabled: true,
      recordingEnabled: true,
    });
  });

  it('SIM 档案兜底：无 CNUM 时手工号码生效；ICCID 只出 kind+尾 4 位', () => {
    const ICCID = '89860012345678901234';
    const view = projectEc20DeviceView(
      { ...row, phone_number: null, iccid: ICCID },
      { profilePhone: '13900139000' },
    );
    expect(view.phoneNumber).toBe('13900139000');
    expect(view.phoneSource).toBe('sim-manual');
    expect(view.simIdentity).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    const wire = JSON.stringify(view);
    expect(wire).not.toContain(ICCID);
  });

  it('CNUM 优先于手工档案（source=cnum）', () => {
    const view = projectEc20DeviceView(
      { ...row, iccid: '89860012345678901234' },
      { profilePhone: '13900139000' },
    );
    expect(view.phoneNumber).toBe('13800138000');
    expect(view.phoneSource).toBe('cnum');
  });

  it('enabled=0 → false；空值字段如实 null，不落空串', () => {
    const view = projectEc20DeviceView({
      ...row,
      phone_number: null,
      firmware: null,
      last_at_port: null,
      last_seen_ms: 0,
      enabled: 0,
    });
    expect(view.enabled).toBe(false);
    expect(view.phoneNumber).toBeNull();
    expect(view.firmware).toBeNull();
    expect(view.lastAtPort).toBeNull();
    expect(view.lastSeenMs).toBe(0);
  });

  it('JSON 化后不含完整 IMEI（脱敏是硬约束）', () => {
    expect(JSON.stringify(projectEc20DeviceView(row))).not.toContain(IMEI);
  });
});