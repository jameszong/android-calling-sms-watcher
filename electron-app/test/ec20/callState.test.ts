/**
 * EC20 P1-S3a 通话状态纯函数（严格 TDD：本文件先于实现编写并跑红）。
 *
 * 覆盖任务书 §3 S3 的解析/校验/映射面：
 *  - 拨号号码白名单：只允许 `+` / 数字 / `*` / `#`，拒绝注入、空白、分号、引号、字母；
 *    紧急号码硬禁用（含 `+86110` / `0086110` / `000` 旁路），正常手机号不误杀；
 *  - +CLIP 号码解析（fields 优先，text 兜底）；
 *  - +CLCC 只保留 mode=0（语音）且 stat 0..5；幽灵数据行（RUNBOOK 实测）必须丢弃；
 *  - CLCC stat → setup/active/incoming/waiting 信号；
 *  - NO CARRIER / BUSY / NO ANSWER → call_status 的诚实上下文映射；
 *  - +CME/+CMS 命令失败文案。
 *
 * 零 IO / 零设备 / 零网络。
 */
import { describe, it, expect } from 'vitest';
import type { AtCommandResult, UrcEvent } from '../../src/ec20/atEngine.js';
import type { ClccRecord } from '../../src/ec20/atLines.js';
import {
  Ec20CallValidationError,
  clccSignals,
  describeCallCommandFailure,
  parseClipNumber,
  parseClccRecords,
  terminalStatusForUrc,
  validateDialNumber,
} from '../../src/ec20/callState';

/* ============================== 拨号号码白名单 ============================== */

describe('validateDialNumber：注入白名单', () => {
  const accepts = [
    '+8613800138000',
    '+14155550123',
    '13800138000',
    '10086',
    '*100#',
    '#31#',
    '*#06#',
    '**21*13800138000#',
  ];
  for (const number of accepts) {
    it(`接受 ${number}`, () => {
      expect(validateDialNumber(number)).toBe(number);
    });
  }

  const rejects: Array<[string, string]> = [
    ['', '空串'],
    ['   ', '纯空白'],
    ['138 0013 8000', '号码内空白'],
    ['13800138000\nAT+CHUP', '换行注入'],
    ['13800138000\r', 'CR 注入'],
    ['13800138000;', '分号注入'],
    ['1;AT+CFUN=1,1', 'AT 命令链注入'],
    ['ATD10086', '字母'],
    ['１３８００１３８０００', '全角数字'],
    ['13800138000"', '引号'],
    ["13800138000'", '单引号'],
    ['13800138000,', '逗号（拨号暂停）'],
    ['13800138000\\', '反斜杠'],
    ['++8613800138000', '多个 +'],
    ['1+8613800138000', '+ 不在开头'],
    ['+8613800138000*#', '+ 与 * / # 混用'],
    ['*#', '只有 * / # 没有数字'],
    ['#', '单独 #'],
  ];
  for (const [raw, label] of rejects) {
    it(`拒绝 ${label}`, () => {
      expect(() => validateDialNumber(raw)).toThrow(Ec20CallValidationError);
    });
  }

  it('紧急号码硬禁用（完整串精确匹配，不用 last-3 后缀）', () => {
    for (const raw of ['110', '112', '119', '120', '122', '911', '999', '000', '0000']) {
      expect(() => validateDialNumber(raw), raw).toThrow(Ec20CallValidationError);
    }
    // 国家码形式与 * / # 旁路也不得放过
    for (const raw of ['+86110', '+86119', '0086110', '*110#', '#110#', '+1911']) {
      expect(() => validateDialNumber(raw), raw).toThrow(Ec20CallValidationError);
    }
  });

  it('正常手机号含 110 片段绝不误杀', () => {
    expect(validateDialNumber('13911000000')).toBe('13911000000');
    expect(validateDialNumber('13800138000')).toBe('13800138000');
  });

  it('非字符串/超长值拒绝', () => {
    expect(() => validateDialNumber(null)).toThrow(Ec20CallValidationError);
    expect(() => validateDialNumber(13911000000)).toThrow(Ec20CallValidationError);
    expect(() => validateDialNumber('1'.repeat(33))).toThrow(Ec20CallValidationError);
  });
});

/* ============================== +CLIP 解析 ============================== */

describe('parseClipNumber：+CLIP 号码', () => {
  it('优先使用 atLines 已解析的 fields.number', () => {
    expect(parseClipNumber({ number: '+8613800138000' }, '+CLIP: "+8613800138000",145')).toBe(
      '+8613800138000',
    );
  });

  it('fields 缺失时从 text 兜底解析', () => {
    expect(parseClipNumber(undefined, '+CLIP: "13800138000",129')).toBe('13800138000');
  });

  it('隐藏号/空号/畸形一律 null（绝不编造号码）', () => {
    expect(parseClipNumber({ number: '' }, '+CLIP: "",128')).toBeNull();
    expect(parseClipNumber(undefined, '+CLIP:')).toBeNull();
    expect(parseClipNumber(undefined, '')).toBeNull();
  });
});

/* ============================== +CLCC 解析 ============================== */

describe('parseClccRecords：mode=0 / stat 0..5', () => {
  const lines = [
    '+CLCC: 1,1,4,0,0,"+8613800138000",145',
    // RUNBOOK 实测幽灵行：mode=1（数据承载）必须丢弃
    '+CLCC: 2,1,0,1,0,"",128',
    '+CLCC: 3,0,0,0,0,"10086",129',
    '+CLCC: 4,0,9,0,0,"garbage",129',
    'garbage line',
  ];

  it('只保留 mode=0 且 stat 0..5 的语音行', () => {
    const records = parseClccRecords(lines);
    expect(records.map((r) => r.idx)).toEqual([1, 3]);
    expect(records.every((r) => r.voice)).toBe(true);
    expect(records.every((r) => r.stat >= 0 && r.stat <= 5)).toBe(true);
  });

  it('statName 如实映射（不虚构派生态）', () => {
    const records = parseClccRecords(lines);
    expect(records[0].statName).toBe('incoming');
    expect(records[1].statName).toBe('active');
  });

  it('参数不足/畸形行丢弃而不是猜', () => {
    expect(parseClccRecords(['+CLCC: 1,1', '+CLCC: x,y,z,a,b,c'])).toEqual([]);
  });
});

describe('clccSignals：stat 0..5 语义', () => {
  const rec = (stat: number): ClccRecord => ({
    idx: 1,
    dir: 0,
    stat,
    statName: 'unknown',
    mode: 0,
    voice: true,
    mpty: 0,
    number: '',
    numberType: null,
  });

  it('stat=0/1 视为已连接（active/held）', () => {
    expect(clccSignals(rec(0))).toEqual({ active: true, setup: false, incoming: false, waiting: false });
    expect(clccSignals(rec(1)).active).toBe(true);
  });

  it('stat=2/3 视为呼叫建立中（dialing/alerting）', () => {
    expect(clccSignals(rec(2)).setup).toBe(true);
    expect(clccSignals(rec(3)).setup).toBe(true);
  });

  it('stat=4 呼入振铃、stat=5 呼叫等待', () => {
    expect(clccSignals(rec(4)).incoming).toBe(true);
    expect(clccSignals(rec(5)).waiting).toBe(true);
  });
});

/* ============================== 终止 URC 映射 ============================== */

describe('terminalStatusForUrc：miss/reject/busy/no-answer/failed 诚实', () => {
  it('BUSY → busy；NO ANSWER → no_answer', () => {
    expect(terminalStatusForUrc('BUSY', { active: false, direction: '呼出' })).toBe('busy');
    expect(terminalStatusForUrc('NO_ANSWER', { active: false, direction: '呼出' })).toBe('no_answer');
  });

  it('NO CARRIER：已连接 ⇒ ended；呼入未接 ⇒ missed；呼出未接通 ⇒ no_answer', () => {
    expect(terminalStatusForUrc('NO_CARRIER', { active: true, direction: '呼入' })).toBe('ended');
    expect(terminalStatusForUrc('NO_CARRIER', { active: false, direction: '呼入' })).toBe('missed');
    expect(terminalStatusForUrc('NO_CARRIER', { active: false, direction: '呼出' })).toBe('no_answer');
  });
});

describe('describeCallCommandFailure：+CME/+CMS 原码如实带出', () => {
  const error = (errorCode: string): AtCommandResult => ({ status: 'error', lines: [], errorCode });

  it('保留 CME/CMS 错误码', () => {
    expect(describeCallCommandFailure('接听', error('CME:3'))).toContain('CME:3');
    expect(describeCallCommandFailure('拨号', error('CMS:302'))).toContain('CMS:302');
  });

  it('超时/io-error 也如实描述（不伪装成成功）', () => {
    expect(describeCallCommandFailure('接听', { status: 'timeout', lines: [] })).toContain('timeout');
    expect(
      describeCallCommandFailure('拨号', { status: 'io-error', lines: [], errorCode: 'port gone' }),
    ).toContain('port gone');
  });
});

/* ============================== URC 形状守卫 ============================== */

describe('URC 事件形状（防止测试/实现漂移）', () => {
  it('+CLIP URC 携带 fields.number（atLines 单一出处）', () => {
    const e: UrcEvent = { urc: 'CLIP', text: '+CLIP: "13800138000",145', fields: { number: '13800138000' } };
    expect(parseClipNumber(e.fields, e.text)).toBe('13800138000');
  });
});