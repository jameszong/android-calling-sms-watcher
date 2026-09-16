/**
 * T1：物理设备身份归一纯函数的表驱动测试（依据任务书 T1「验收」与方案 §3.2/§7/§12）。
 *
 * 覆盖清单（每条分支至少 1 例）：
 *  - mDNS 名：真实三样本、随机 6 位组字母数字、长度变化（5/7 位拒绝）、组内含
 *    -/_ 拒绝、缺后缀、缺前缀、空串/空白/非字符串；
 *  - classifyTransportKind：裸序列号 / ip:port / mDNS 名 / 方括号 IPv6 / 域名 /
 *    裸 IPv6 无括号 / 裸 IP 无端口 → unknown；
 *  - endpoint：IPv4/IPv6/v4-mapped v6 等价、大小写、括号、端口数值化、非法端口；
 *  - 指纹：标准 5 行、\r\n、空行、unknown/null、serialno 空、多余噪声行、全空；
 *  - resolveIdentity：high（boot 空 / boot 一致）/ conflict（双 serial 冲突）/
 *    medium anon（稳定性、区分度）/ conflict（全空）/ manual-merge；
 *  - epoch：恢复出厂 +1、model 大小写漂移不 +1、prev 缺失不 +1、换主板不自动 +1；
 *  - overlapEvidence：交集/并集/Jaccard/空集。
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  normalizeTransportSerial,
  parseMdnsServiceName,
  classifyTransportKind,
  parseEndpoint,
  endpointOfMdns,
  endpointFromSerial,
  sameEndpoint,
  formatEndpoint,
  parseFingerprintShellOutput,
  resolveIdentity,
  isCanonicalId,
  isFingerprintDiscontinuous,
  nextEpoch,
  overlapEvidence,
  type DeviceFingerprint,
  type Endpoint,
} from '../../src/deviceIdentity';

const REAL_MDNS = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp';
const REAL_WIFI_IP = '192.168.100.175:43013';
const REAL_USB = 'R5CN90784DH';

function expectedAnon(androidId: string, model: string, manufacturer: string): string {
  // 与实现同口径的「长度前缀」单射编码（独立用 node:crypto 计算，不与实现共享代码）
  const material = [androidId, model, manufacturer].map((v) => `${v.length}:${v}`).join('');
  return `anon:${createHash('sha1').update(material, 'utf8').digest('hex').slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// parseMdnsServiceName
// ---------------------------------------------------------------------------

describe('parseMdnsServiceName · adb-<SERIAL>-<6位组>._adb-tls-connect._tcp', () => {
  it.each([
    ['真实样本', REAL_MDNS, { serial: 'R5CN90784DH', suffix: '9vHkWu' }],
    // 真实规则：随机组是恰好 6 位 [A-Za-z0-9]（无 -/_）；serial 自身可含 -，故从右切
    ['随机组含大小写字母与数字', 'adb-R5CN90784DH-aB3xZ9._adb-tls-connect._tcp', { serial: 'R5CN90784DH', suffix: 'aB3xZ9' }],
    ['serial 含连字符（随机组仍为 6 位字母数字，从右切）', 'adb-R5CN-90784DH-zz9xQ2._adb-tls-connect._tcp', { serial: 'R5CN-90784DH', suffix: 'zz9xQ2' }],
    ['随机组纯数字', 'adb-ABC123-000000._adb-tls-connect._tcp', { serial: 'ABC123', suffix: '000000' }],
    ['序列号含下划线', 'adb-SERIAL_X-9vHkWu._adb-tls-connect._tcp', { serial: 'SERIAL_X', suffix: '9vHkWu' }],
    ['首尾空白被容忍', `  ${REAL_MDNS}\t`, { serial: 'R5CN90784DH', suffix: '9vHkWu' }],
  ] as const)('合法：%s', (_label, name, want) => {
    expect(parseMdnsServiceName(name)).toEqual(want);
  });

  it.each([
    ['空串', ''],
    ['纯空白', '   '],
    ['null 输入', null],
    ['undefined 输入', undefined],
    ['缺服务后缀', 'adb-R5CN90784DH-9vHkWu'],
    ['服务后缀不完整', 'adb-R5CN90784DH-9vHkWu._adb-tls-connect'],
    ['pairing 服务不是数据通道', 'adb-R5CN90784DH-9vHkWu._adb-tls-pairing._tcp'],
    ['缺 adb- 前缀', 'R5CN90784DH-9vHkWu._adb-tls-connect._tcp'],
    ['随机组只有 5 位（长度变化必须拒绝）', 'adb-R5CN90784DH-9vHkW._adb-tls-connect._tcp'],
    ['随机组 7 位（长度变化必须拒绝）', 'adb-R5CN90784DH-9vHkWux._adb-tls-connect._tcp'],
    ['随机组缺失', 'adb-R5CN90784DH-._adb-tls-connect._tcp'],
    ['序列号段为空', 'adb--9vHkWu._adb-tls-connect._tcp'],
    ['随机组含非法字符点', 'adb-R5CN90784DH-9vHkW.._adb-tls-connect._tcp'],
    ['随机组含下划线（真实规则只允许字母数字）', 'adb-R5CN90784DH-a_b_c_._adb-tls-connect._tcp'],
    ['随机组含连字符（6 位组无连字符，连字符属于 serial 分隔）', 'adb-R5CN-90784DH-zz-9x-._adb-tls-connect._tcp'],
    ['大小写后缀不合法', REAL_MDNS.toUpperCase()],
    ['真实 IP:port 不是 mDNS 名', REAL_WIFI_IP],
    ['裸序列号不是 mDNS 名', REAL_USB],
  ] as const)('非法：%s', (_label, name) => {
    expect(parseMdnsServiceName(name as string | null | undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// classifyTransportKind
// ---------------------------------------------------------------------------

describe('classifyTransportKind · 裸序列号/ip:port/mDNS 名', () => {
  it.each([
    ['真实 USB 裸序列号', REAL_USB, 'usb'],
    ['emulator 序列号也是裸 token', 'emulator-5554', 'usb'],
    ['test-device 形态仍是裸 token（隔离是 T9 的事）', 'test-device', 'usb'],
    ['真实 wifi-ip', REAL_WIFI_IP, 'wifi-ip'],
    ['方括号 IPv6 endpoint', '[2001:db8::1]:43013', 'wifi-ip'],
    ['v4-mapped IPv6 endpoint', '[::ffff:192.168.100.175]:43013', 'wifi-ip'],
    ['域名 endpoint（小写归一）', 'Phone.LAN:5555', 'wifi-ip'],
    ['真实 mDNS 名（adb devices 也会直接列出）', REAL_MDNS, 'wifi-mdns'],
    ['空串 → unknown', '', 'unknown'],
    ['null → unknown', null, 'unknown'],
    ['undefined → unknown', undefined, 'unknown'],
    ['裸 IPv4 无端口 → 拿不准归 unknown', '192.168.100.175', 'unknown'],
    ['裸 IPv6 无方括号无端口 → unknown', '2001:db8::1', 'unknown'],
    ['非法 IPv4 octet → unknown', '999.1.1.1:5555', 'unknown'],
    ['端口越界 → unknown', '192.168.100.175:70000', 'unknown'],
    ['端口 0 → unknown', '192.168.100.175:0', 'unknown'],
    ['含空格 → unknown', 'R5CN907 84DH', 'unknown'],
  ] as const)('%s', (_label, serial, want) => {
    expect(classifyTransportKind(serial as string | null | undefined)).toBe(want);
  });
});

// ---------------------------------------------------------------------------
// endpoint 解析 / 归一化 / 同址判定
// ---------------------------------------------------------------------------

describe('parseEndpoint / endpointFromSerial / endpointOfMdns', () => {
  it.each([
    ['真实 IP:port', REAL_WIFI_IP, { host: '192.168.100.175', port: 43013 }],
    ['完整 IPv6', '[2001:0db8:0000:0000:0000:0000:0000:0001]:43013', { host: '2001:db8::1', port: 43013 }],
    ['IPv6 环回', '[::1]:5555', { host: '::1', port: 5555 }],
    ['全零地址', '[::]:5555', { host: '::', port: 5555 }],
    ['v4-mapped dotted 写法解包为 v4', '[::ffff:192.168.100.175]:43013', { host: '192.168.100.175', port: 43013 }],
    ['v4-mapped dotted 含合法单 0 段解包为 v4', '[::ffff:192.168.0.175]:43013', { host: '192.168.0.175', port: 43013 }],
    ['v4-mapped hex 写法解包为 v4', '[::ffff:c0a8:64af]:43013', { host: '192.168.100.175', port: 43013 }],
    ['域名小写', 'Phone.LAN:43013', { host: 'phone.lan', port: 43013 }],
    ['带空白', `  ${REAL_WIFI_IP}\r`, { host: '192.168.100.175', port: 43013 }],
  ] as const)('解析成功：%s', (_label, text, want) => {
    expect(parseEndpoint(text as string)).toEqual(want);
  });

  it.each([
    ['空串', ''],
    ['null', null],
    ['裸 IPv4 无端口', '192.168.100.175'],
    ['裸 IPv6（无方括号）', '2001:db8::1:5555'],
    ['方括号未闭合', '[2001:db8::1:5555'],
    ['端口非数字', '192.168.100.175:abcd'],
    ['端口越界', '192.168.100.175:99999'],
    ['IPv6 两个 ::', '[2001::db8::1]:5555'],
    ['IPv6 组数超 8', '[2001:db8:0:0:0:0:0:0:1]:5555'],
    ['带 zone id（拿不准拒绝）', '[fe80::1%wlan0]:5555'],
    ['非法 IPv4 octet', '256.1.1.1:5555'],
    // 前导零有八进制/十进制歧义（010 可能被解释成 8），拿不准一律拒绝
    ['IPv4 前导零（八进制歧义，拒绝）', '192.168.000.001:43013'],
    ['v4-mapped IPv6 内嵌 v4 前导零（不得绕过同口径拒绝）', '[::ffff:192.168.000.175]:43013'],
  ] as const)('解析失败：%s', (_label, text) => {
    expect(parseEndpoint(text as string | null)).toBeNull();
  });

  it('formatEndpoint 对 IPv6 重新加方括号，往返稳定', () => {
    const ep: Endpoint = { host: '2001:db8::1', port: 43013 };
    expect(formatEndpoint(ep)).toBe('[2001:db8::1]:43013');
    expect(parseEndpoint(formatEndpoint(ep))).toEqual(ep);
    expect(formatEndpoint({ host: '192.168.100.175', port: 43013 })).toBe(REAL_WIFI_IP);
  });

  it('endpointFromSerial：wifi-ip 取得到，mDNS 名与裸序列号没有内联 endpoint', () => {
    expect(endpointFromSerial(REAL_WIFI_IP)).toEqual({ host: '192.168.100.175', port: 43013 });
    expect(endpointFromSerial(REAL_MDNS)).toBeNull();
    expect(endpointFromSerial(REAL_USB)).toBeNull();
    expect(endpointFromSerial('')).toBeNull();
    expect(endpointFromSerial(null)).toBeNull();
  });

  it.each([
    ['真实 adb mdns services 行', `${REAL_MDNS}\t192.168.100.175:43013`, undefined],
    ['多空白分隔 + \\r 行尾', ` ${REAL_MDNS}    192.168.100.175:43013\r`, undefined],
    ['带 state 列的新版本输出', `${REAL_MDNS}  connected  192.168.100.175:43013`, undefined],
    ['name + 独立 endpointField（解析器已拆列）', REAL_MDNS, REAL_WIFI_IP],
  ] as const)('endpointOfMdns 从输出行取 endpoint：%s', (_label, line, field) => {
    expect(endpointOfMdns(line, field as string | undefined)).toEqual({ host: '192.168.100.175', port: 43013 });
  });

  it('endpointOfMdns：纯服务名不含 endpoint，返回 null', () => {
    expect(endpointOfMdns(REAL_MDNS)).toBeNull();
  });
});

describe('sameEndpoint · 归一化后比较，拿不准一律 false', () => {
  const v4 = '192.168.100.175:43013';
  it.each([
    ['同字符串', v4, v4, true],
    ['大小写域名', 'Phone.LAN:43013', 'phone.lan:43013', true],
    // 前导零有八进制歧义（POSIX 按 8 进制、Windows 按 10 进制），拿不准一律 false
    ['IPv4 前导零（八进制歧义，不判同址）', '192.168.000.175:43013', v4, false],
    // 双侧都用 v4-mapped 写法：左内嵌前导零不可解析、右合法解包，false 必须因「左侧拒绝」而非别的
    ['v4-mapped v6 双侧 mapped：一侧内嵌 v4 带前导零（同口径拒绝）', '[::ffff:192.168.000.175]:43013', '[::ffff:192.168.0.175]:43013', false],
    ['IPv6 完整写法 vs 压缩写法', '[2001:0db8:0000:0000:0000:0000:0000:0001]:43013', '[2001:db8::1]:43013', true],
    ['IPv6 大小写 hex', '[2001:DB8::1]:43013', '[2001:db8::1]:43013', true],
    ['IPv4 vs v4-mapped v6（dotted）', v4, '[::ffff:192.168.100.175]:43013', true],
    ['IPv4 vs v4-mapped v6（hex）', v4, '[::ffff:c0a8:64af]:43013', true],
    ['字符串与 Endpoint 对象混用', v4, { host: '192.168.100.175', port: 43013 }, true],
    ['端口不同', v4, '192.168.100.175:40000', false],
    ['host 不同', v4, '192.168.100.176:43013', false],
    ['IPv6 不同地址', '[2001:db8::1]:43013', '[2001:db8::2]:43013', false],
    ['一边不可解析', v4, 'not-an-endpoint', false],
    ['一边 null', v4, null, false],
    ['两边都空字符串', '', '', false],
  ] as const)('%s', (_label, a, b, want) => {
    expect(sameEndpoint(a as string | Endpoint | null, b as string | Endpoint | null)).toBe(want);
  });

  it('v4-mapped 前导零：非法侧独立断言为 null，合法侧独立断言可解包', () => {
    // 先分别断言两侧，保证上面 false 的理由是「前导零侧被拒绝」而非两侧碰巧都不可解析
    expect(parseEndpoint('[::ffff:192.168.000.175]:43013')).toBeNull();
    expect(parseEndpoint('[::ffff:192.168.0.175]:43013')).toEqual({ host: '192.168.0.175', port: 43013 });
    expect(sameEndpoint('[::ffff:192.168.000.175]:43013', '[::ffff:192.168.0.175]:43013')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// parseFingerprintShellOutput
// ---------------------------------------------------------------------------

describe('parseFingerprintShellOutput · 五行按行序，空/\\r/unknown 归 null', () => {
  const base: DeviceFingerprint = {
    serialno: 'R5CN90784DH',
    bootSerialno: 'R5CN90784DH',
    manufacturer: 'samsung',
    model: 'SM-G9880',
    androidId: 'c2b1b4a5f3407f29',
  };

  it.each([
    ['标准 5 行 \\n', 'R5CN90784DH\nR5CN90784DH\nsamsung\nSM-G9880\nc2b1b4a5f3407f29\n', base],
    ['Windows 风格 \\r\\n', 'R5CN90784DH\r\nR5CN90784DH\r\nsamsung\r\nSM-G9880\r\nc2b1b4a5f3407f29\r\n', base],
    ['行尾 \\r（无 \\n）', 'R5CN90784DH\rR5CN90784DH\rsamsung\rSM-G9880\rc2b1b4a5f3407f29', base],
    [
      'boot 行为空行',
      'R5CN90784DH\n\nsamsung\nSM-G9880\nc2b1b4a5f3407f29',
      { ...base, bootSerialno: null },
    ],
    [
      'serialno 为空（首行空）',
      '\nR5CN90784DH\nsamsung\nSM-G9880\nc2b1b4a5f3407f29',
      { ...base, serialno: null },
    ],
    [
      'unknown / null / (null) / none 哨兵都归 null（与 resolveIdentity 入口同一出处）',
      'unknown\n(null)\nunknown\nSM-G9880\nnone',
      { serialno: null, bootSerialno: null, manufacturer: null, model: 'SM-G9880', androidId: null },
    ],
    [
      '值两侧空白被 trim',
      '  R5CN90784DH  \n R5CN90784DH\nsamsung\nSM-G9880\nc2b1b4a5f3407f29 ',
      base,
    ],
    [
      '尾部多余输出行容忍不崩，只认前 5 行',
      'R5CN90784DH\nR5CN90784DH\nsamsung\nSM-G9880\nc2b1b4a5f3407f29\nextra line 1\nextra line 2\n',
      base,
    ],
    [
      '前导噪声不做猜测：严格按行序（剥 daemon 横幅是 T3 发现层的职责）',
      '* daemon started successfully *\nR5CN90784DH\nR5CN90784DH\nsamsung\nSM-G9880\nc2b1b4a5f3407f29\n',
      {
        // 噪声占了首行 ⇒ serialno 拿到的是噪声文本；这正是发现层必须先剥横幅的理由
        serialno: '* daemon started successfully *',
        bootSerialno: 'R5CN90784DH',
        manufacturer: 'R5CN90784DH',
        model: 'samsung',
        androidId: 'SM-G9880',
      },
    ],
    ['全空输出', '\n\n\n\n', { serialno: null, bootSerialno: null, manufacturer: null, model: null, androidId: null }],
    ['空字符串', '', { serialno: null, bootSerialno: null, manufacturer: null, model: null, androidId: null }],
    ['null/undefined 输入', null, { serialno: null, bootSerialno: null, manufacturer: null, model: null, androidId: null }],
    [
      '少于 5 行（命令超时截断）',
      'R5CN90784DH\nR5CN90784DH\n',
      { ...base, manufacturer: null, model: null, androidId: null },
    ],
  ] as const)('%s', (_label, stdout, want) => {
    expect(parseFingerprintShellOutput(stdout as string | null)).toEqual(want);
  });
});

// ---------------------------------------------------------------------------
// resolveIdentity（方案 §3.2）
// ---------------------------------------------------------------------------

describe('resolveIdentity · canonical id 与置信度', () => {
  const fpHigh = (): DeviceFingerprint => ({
    serialno: 'R5CN90784DH',
    bootSerialno: 'R5CN90784DH',
    manufacturer: 'samsung',
    model: 'SM-G9880',
    androidId: 'c2b1b4a5f3407f29',
  });

  it('真实样本：serialno 与 boot 一致 → android: 高置信', () => {
    const r = resolveIdentity(fpHigh());
    expect(r).toMatchObject({ canonicalId: 'android:R5CN90784DH', source: 'serialno', confidence: 'high' });
  });

  it('bootSerialno 为空（个别 ROM 不暴露）→ 仍 high，理由里注明', () => {
    const r = resolveIdentity({ ...fpHigh(), bootSerialno: null });
    expect(r).toMatchObject({ canonicalId: 'android:R5CN90784DH', source: 'serialno', confidence: 'high' });
    expect(r.reasons.join(';')).toContain('boot');
  });

  it('双 serial 冲突 → conflict、不落定、两个值都进 reasons', () => {
    const r = resolveIdentity({ ...fpHigh(), serialno: 'R5CN90784DH', bootSerialno: 'X9CN00000XX' });
    expect(r.canonicalId).toBeNull();
    expect(r.confidence).toBe('conflict');
    expect(r.reasons.join(';')).toContain('R5CN90784DH');
    expect(r.reasons.join(';')).toContain('X9CN00000XX');
    expect(r.reasons.join(';')).toContain('人工');
  });

  it('serialno 为空但 androidId 在场 → anon: 中置信', () => {
    const fp: DeviceFingerprint = { serialno: null, bootSerialno: null, manufacturer: 'samsung', model: 'SM-G9880', androidId: 'c2b1b4a5f3407f29' };
    const r = resolveIdentity(fp);
    expect(r.source).toBe('fingerprint');
    expect(r.confidence).toBe('medium');
    // 期望值硬编码（独立用 node:crypto 按长度前缀编码算），不用实现本身自证
    expect(r.canonicalId).toBe('anon:b0fa02c4df29e948');
    expect(r.canonicalId).toBe(expectedAnon('c2b1b4a5f3407f29', 'SM-G9880', 'samsung'));
  });

  it('anon 稳定性：相同输入多次解析永远同 id', () => {
    const fp: DeviceFingerprint = { serialno: null, bootSerialno: null, manufacturer: 'samsung', model: 'SM-G9880', androidId: 'c2b1b4a5f3407f29' };
    const first = resolveIdentity(fp).canonicalId;
    for (let i = 0; i < 10; i += 1) {
      expect(resolveIdentity({ ...fp }).canonicalId).toBe(first);
    }
  });

  it.each([
    ['androidId 不同必不同', { androidId: 'dddddddddddddddd' }, expectedAnon('dddddddddddddddd', 'SM-G9880', 'samsung')],
  ] as const)('anon 区分度：%s', (_label, patch, other) => {
    const fp: DeviceFingerprint = { serialno: null, bootSerialno: null, manufacturer: 'samsung', model: 'SM-G9880', androidId: 'c2b1b4a5f3407f29' };
    const changed = resolveIdentity({ ...fp, ...patch });
    expect(changed.canonicalId).not.toBe(resolveIdentity(fp).canonicalId);
    expect(changed.canonicalId).toBe(other);
  });

  it('anon 编码单射：成分内含 | 的两组不同切分不得撞 id（长度前缀防注入）', () => {
    // join('|') 下两组拼出同一串 "a|b|c"；长度前缀编码后材料不同
    const a = resolveIdentity({ serialno: null, bootSerialno: null, androidId: 'a|b', model: 'c', manufacturer: '' });
    const b = resolveIdentity({ serialno: null, bootSerialno: null, androidId: 'a', model: 'b|c', manufacturer: '' });
    expect(a.canonicalId).toBe('anon:991d08e93b2f9531'); // 3:a|b1:c0:
    expect(b.canonicalId).toBe('anon:06f00a2e4773fd76'); // 1:a3:b|c0:
    expect(a.canonicalId).not.toBe(b.canonicalId);
  });

  it('入口哨兵归一：serialno/bootSerialno 为 unknown 字面量时不得产出 android:unknown，落 anon medium', () => {
    const r = resolveIdentity({ serialno: 'unknown', bootSerialno: 'unknown', androidId: 'x', model: 'm', manufacturer: 'mf' });
    expect(r.confidence).toBe('medium');
    expect(r.source).toBe('fingerprint');
    expect(r.canonicalId).toBe('anon:087e71785ead4d5e');
    expect(r.canonicalId).not.toBe('android:unknown');
  });

  it('model/manufacturer 不同也会区分（同 androidId 极小概率碰撞不在此层处理）', () => {
    const a = resolveIdentity({ serialno: null, bootSerialno: null, manufacturer: 'samsung', model: 'SM-G9880', androidId: 'sameid' });
    const b = resolveIdentity({ serialno: null, bootSerialno: null, manufacturer: 'Google', model: 'Pixel 7', androidId: 'sameid' });
    expect(a.canonicalId).not.toBe(b.canonicalId);
  });

  it('全空（serialno 与 androidId 都缺）→ conflict、canonicalId=null，model 绝不能单独当身份', () => {
    const r = resolveIdentity({ serialno: null, bootSerialno: null, manufacturer: 'samsung', model: 'SM-G9880', androidId: null });
    expect(r.canonicalId).toBeNull();
    expect(r.confidence).toBe('conflict');
    expect(r.reasons.join(';')).toContain('android_id');
  });

  it('只有 model/manufacturer（无 serialno 无 androidId）同样不落定', () => {
    const r = resolveIdentity({ serialno: null, bootSerialno: 'unknown-boot', manufacturer: 'samsung', model: 'SM-G9880', androidId: null });
    expect(r.canonicalId).toBeNull();
    expect(r.confidence).toBe('conflict');
  });

  it('manualCanonicalId：人工合并直接产出 manual-merge/high，不经自动规则', () => {
    const fp = fpHigh();
    const r = resolveIdentity({ ...fp, serialno: 'OTHER', bootSerialno: 'CONFLICT' }, { manualCanonicalId: 'android:R5CN90784DH' });
    expect(r).toMatchObject({ canonicalId: 'android:R5CN90784DH', source: 'manual-merge', confidence: 'high' });
  });

  it('manualCanonicalId 非法（裸序列号/旧值）→ conflict，不制造脏键', () => {
    const r = resolveIdentity(fpHigh(), { manualCanonicalId: 'R5CN90784DH' });
    expect(r.canonicalId).toBeNull();
    expect(r.source).toBe('manual-merge');
    expect(r.confidence).toBe('conflict');
  });
});

describe('canonical id 形态与 isCanonicalId', () => {
  it.each([
    ['android:R5CN90784DH', true],
    ['anon:b0fa02c4df29e948', true],
    ['anon:' + '0'.repeat(16), true],
    ['R5CN90784DH', false],
    ['192.168.100.175:43013', false],
    [REAL_MDNS, false],
    ['android:', false],
    ['anon:ZZZZZZZZZZZZZZZZ', false], // 非 hex
    ['anon:abc', false],
    ['', false],
    [null, false],
  ] as const)('%s → %s', (value, want) => {
    expect(isCanonicalId(value as string | null)).toBe(want);
  });
});

// ---------------------------------------------------------------------------
// 身份纪元（D3）
// ---------------------------------------------------------------------------

describe('isFingerprintDiscontinuous / nextEpoch · 恢复出厂判据', () => {
  const before = { serialno: 'R5CN90784DH', androidId: 'c2b1b4a5f3407f29', model: 'SM-G9880', manufacturer: 'samsung' };

  it.each([
    ['恢复出厂：serial 相同 + android_id 变化', before, { ...before, androidId: '1111111111111111' }, true],
    ['普通指纹漂移：model 大小写/空格变化，android_id 不变', before, { ...before, model: ' sm-g9880 ' }, false],
    ['manufacturer 字符串漂移不算', before, { ...before, manufacturer: 'SAMSUNG' }, false],
    ['两侧指纹完全相同', before, { ...before }, false],
    ['新指纹 androidId 缺失（读不到 ≠ 恢复出厂）', before, { ...before, androidId: null }, false],
    ['旧指纹 androidId 缺失', { ...before, androidId: null }, { ...before, androidId: '1111111111111111' }, false],
    ['序列号变化（换主板/另一台机）不自动判 +1，走人工合并', before, { ...before, serialno: 'NEWBOARD01', androidId: '2222222222222222' }, false],
    ['一侧 serial 缺失', before, { ...before, serialno: null }, false],
    // T1 评审遗留：两侧 serialno 同为哨兵 'unknown' 时没有有效序列号锚定，
    // 即便 androidId 变化也不得按恢复出厂 +1（按无有效序列号处理）
    ["两侧 serialno 都是 'unknown'、androidId 变化不判不连续",
      { ...before, serialno: 'unknown', androidId: 'aaaaaaaaaaaaaaaa' },
      { ...before, serialno: 'unknown', androidId: 'bbbbbbbbbbbbbbbb' },
      false],
    ["一侧 serialno 为 'null' 哨兵（与真实序列号不等价）",
      { ...before, serialno: 'R5CN90784DH' },
      { ...before, serialno: 'null' },
      false],
    ["androidId 一侧为 'none' 哨兵：读不到 ≠ 恢复出厂",
      before,
      { ...before, androidId: 'none' },
      false],
    ['prev 为 null（首次出现）', null, before, false],
    ['next 为 null', before, null, false],
  ] as const)('%s', (_label, prev, next, want) => {
    expect(isFingerprintDiscontinuous(prev, next)).toBe(want);
  });

  it.each([
    [0, true, 1],
    [2, true, 3],
    [0, false, 0],
    [5, false, 5],
    [null, true, 1],
    [null, false, 0],
    [undefined, false, 0],
    [-3, true, 1], // 非法纪元归零后再 +1
    [1.5, true, 1],
  ] as const)('nextEpoch(prev=%s, discont=%s) → %s', (prev, discontinuity, want) => {
    expect(nextEpoch(prev as number | null, discontinuity as boolean)).toBe(want);
  });

  it('端到端：真机恢复出厂序列 epoch 0 → 1，随后普通漂移保持 1', () => {
    const afterReset = { serialno: 'R5CN90784DH', androidId: 'ffffffffffffffff', model: 'SM-G9880', manufacturer: 'samsung' };
    let epoch = nextEpoch(0, isFingerprintDiscontinuous(before, afterReset));
    expect(epoch).toBe(1);
    const drift = { ...afterReset, model: 'SM-G9880 ' };
    epoch = nextEpoch(epoch, isFingerprintDiscontinuous(afterReset, drift));
    expect(epoch).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// overlapEvidence（T9 迁移归并先实现）
// ---------------------------------------------------------------------------

describe('overlapEvidence · 交集/并集/Jaccard（T9 证据，阈值不在这里）', () => {
  it.each([
    {
      label: '完全重合（生产库三 transport 实测形态）',
      a: ['1', '2', '3'],
      b: ['1', '2', '3'],
      want: { shared: 3, aOnly: 0, bOnly: 0, ratio: 1 },
    },
    {
      label: '部分重合',
      a: ['1', '2', '3', '4'],
      b: ['3', '4', '5'],
      want: { shared: 2, aOnly: 2, bOnly: 1, ratio: 2 / 5 },
    },
    {
      label: '完全不重合',
      a: ['1', '2'],
      b: ['3', '4'],
      want: { shared: 0, aOnly: 2, bOnly: 2, ratio: 0 },
    },
    {
      label: '输入去重：同集合多传不影响统计',
      a: ['1', '1', '2', '2'],
      b: ['1', '1'],
      want: { shared: 1, aOnly: 1, bOnly: 0, ratio: 0.5 },
    },
    {
      label: '空串/null/undefined 被过滤',
      a: ['1', '', null as unknown as string, undefined as unknown as string],
      b: ['1', ''],
      want: { shared: 1, aOnly: 0, bOnly: 0, ratio: 1 },
    },
    {
      label: '两集合皆空：ratio=0（没有证据，不构成归并理由）',
      a: [],
      b: [],
      want: { shared: 0, aOnly: 0, bOnly: 0, ratio: 0 },
    },
    {
      label: '仅一边空',
      a: ['1', '2'],
      b: [],
      want: { shared: 0, aOnly: 2, bOnly: 0, ratio: 0 },
    },
  ])('$label', ({ a, b, want }) => {
    expect(overlapEvidence(a, b)).toEqual(want);
  });

  it('T9 阈值口径 sanity：ratio≥0.90 且样本≥50 才自动归并（阈值归属 aliasRules，这里只验证比率正确）', () => {
    const ids = Array.from({ length: 100 }, (_, i) => `id${i}`);
    const e = overlapEvidence(ids, [...ids.slice(0, 95), 'x1', 'x2', 'x3', 'x4', 'x5']);
    expect(e.shared).toBe(95);
    expect(e.ratio).toBeCloseTo(95 / 105, 10);
    expect(e.ratio).toBeGreaterThanOrEqual(0.9);
  });
});

// ---------------------------------------------------------------------------
// T11-A：mDNS FQDN 尾点归一（真机 SM-G9880 实证：devices 列表带 DNS 根点）
// ---------------------------------------------------------------------------

const DOTTED_CONNECT = 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.';
const DOTTED_PAIRING = 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp.';

describe('normalizeTransportSerial · FQDN 根点剥离/不误伤矩阵（T11-A）', () => {
  it.each([
    ['尾点 connect 名 → 剥一个根点', DOTTED_CONNECT, REAL_MDNS],
    ['尾点 pairing 名 → 剥一个根点', DOTTED_PAIRING, 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp'],
    ['无尾点 connect 名原样', REAL_MDNS, REAL_MDNS],
    ['无尾点 pairing 名原样', 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp', 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp'],
    ['ip:port 原样（绝不误伤）', REAL_WIFI_IP, REAL_WIFI_IP],
    ['方括号 IPv6:port 原样', '[2001:db8::1]:43013', '[2001:db8::1]:43013'],
    ['裸 USB serial 原样', REAL_USB, REAL_USB],
    ['域名主机原样', 'phone.lan:5555', 'phone.lan:5555'],
    ['任意主机.结尾 原样（非 adb 服务后缀）', 'myhost.example.', 'myhost.example.'],
    // 边界：双点畸形串**不**以单一根点形态结尾（结尾是 `..`），按"只认合法
    // FQDN 根点形态、其余绝不误伤"的规格原样返回；单次剥点、无循环剥。
    ['`…_tcp..` 双点畸形 → 原样（不匹配单一根点形态）', `${REAL_MDNS}..`, `${REAL_MDNS}..`],
    ['剥点单次性：对已剥结果再调用不再变（幂等）', REAL_MDNS, normalizeTransportSerial(REAL_MDNS)],
    ['大小写异形的 adb 服务名原样（协议名小写，不放宽）', 'ADB-X-9vHkWU._ADB-TLS-CONNECT._TCP.', 'ADB-X-9vHkWU._ADB-TLS-CONNECT._TCP.'],
    ['空串原样', '', ''],
  ])('%s', (_label, input, want) => {
    expect(normalizeTransportSerial(input)).toBe(want);
  });

  it('尾点名归一后 parseMdnsServiceName/classify 与规范名收敛到同一结果（幂等）', () => {
    const norm = normalizeTransportSerial(DOTTED_CONNECT);
    expect(norm).toBe(REAL_MDNS);
    expect(normalizeTransportSerial(norm)).toBe(norm);
  });
});

describe('classifyTransportKind · 尾点 FQDN 名归 wifi-mdns（T11-A）', () => {
  it('尾点 connect 名 → wifi-mdns（旧行为是 unknown，UI 出"未知通道"）', () => {
    expect(classifyTransportKind(DOTTED_CONNECT)).toBe('wifi-mdns');
  });
  it('尾点名与无尾点名分类一致', () => {
    expect(classifyTransportKind(DOTTED_CONNECT)).toBe(classifyTransportKind(REAL_MDNS));
  });
  it('尾点 pairing 名不归 usb（含点），维持 unknown（配对通道不是数据通道）', () => {
    expect(classifyTransportKind(DOTTED_PAIRING)).toBe('unknown');
  });
});

describe('parseMdnsServiceName · 直接喂尾点串仍可解析（防御已持久化旧值，T11-A）', () => {
  it('尾点 connect 名解析出与无尾点相同的 {serial,suffix}', () => {
    expect(parseMdnsServiceName(DOTTED_CONNECT)).toEqual({ serial: 'R5CN90784DH', suffix: '9vHkWu' });
  });
  it('尾点名 → mdnsSerialHint 与规范名同值 ⇒ canonical 仍归 android:R5CN90784DH（身份连续性）', () => {
    const hint = parseMdnsServiceName(DOTTED_CONNECT)?.serial ?? null;
    expect(hint).toBe(REAL_USB);
    const r = resolveIdentity({
      serialno: hint,
      bootSerialno: null,
      manufacturer: 'samsung',
      model: 'SM-G9880',
      androidId: 'c2b1b4a5f3407f29',
    });
    expect(r.canonicalId).toBe(`android:${REAL_USB}`);
  });
});
