/**
 * T3a：adb 文本输出解析纯函数 + adbDiscovery 薄封装测试
 * （依据任务书 T3a 与方案 §3.1/§3.3/§5.2/§12）。
 *
 * 铁律：零真机、零网络、零真实 adb。发现层全部走 createAdbDiscovery 注入的
 * fakeExec；本文件一旦 import 到会 spawn 真 adb 的代码路径即为缺陷。
 *
 * 覆盖：
 *  - parseAdbDevicesOutput：三种真实 serial（USB / ip:port / mDNS 名）、
 *    多设备、\r\n、daemon 噪声、空输出、只有表头、offline/unauthorized、
 *    recovery/sideload、-l 字段缺失/乱序/未知状态归 unknown 保留 serial；
 *  - parseAdbMdnsOutput：表头、多服务、CNAME/无 endpoint pending 行、空白、
 *    pairing 服务、\r\n；
 *  - createAdbDiscovery（fakeExec）：指纹成功 5 行、超时、not-ready 跳过且
 *    不执行、非零退出四类、devices/mdns 的 ok/reason 降级、超时毫秒→秒换算、
 *    exec throw 不炸、mdns unsupported 旧版 adb。
 */
import { describe, it, expect, vi } from 'vitest';
import { parseAdbDevicesOutput, parseAdbMdnsOutput } from '../../src/deviceIdentity/adbParsers';
import {
  createAdbDiscovery,
  FINGERPRINT_SHELL_COMMAND,
  DEFAULT_FINGERPRINT_TIMEOUT_MS,
  type AdbRunner,
} from '../../src/deviceIdentity/adbDiscovery';

// ---------------------------------------------------------------------------
// parseAdbDevicesOutput
// ---------------------------------------------------------------------------

describe('parseAdbDevicesOutput · adb devices -l', () => {
  it.each([
    [
      'USB 真机完整 -l 行',
      'List of devices attached\n' +
        'R5CN90784DH device product:o1qxxx model:SM_G9880 device:o1q transport_id:1\n',
      [{ serial: 'R5CN90784DH', state: 'device', model: 'SM_G9880', transportId: 1 }],
    ],
    [
      'WiFi-IP transport（serial 含冒号，仍按空白切列）',
      'List of devices attached\n' +
        '192.168.100.175:43013 device product:o1qxxx model:SM_G9880 device:o1q transport_id:2\n',
      [{ serial: '192.168.100.175:43013', state: 'device', model: 'SM_G9880', transportId: 2 }],
    ],
    [
      'mDNS 名直接出现在 devices 列表',
      'List of devices attached\n' +
        'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp device product:o1qxxx model:SM_G9880 device:o1q transport_id:3\n',
      [
        {
          serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          state: 'device',
          model: 'SM_G9880',
          transportId: 3,
        },
      ],
    ],
    [
      '三身份同在线 + daemon 启动噪声',
      '* daemon not running; starting now at tcp:5037\r\n' +
        '* daemon started successfully\r\n' +
        'List of devices attached\r\n' +
        'R5CN90784DH     device product:o1q model:SM_G9880 device:o1q transport_id:1\r\n' +
        '192.168.100.175:43013 device product:o1q model:SM_G9880 device:o1q transport_id:2\r\n' +
        'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp device product:o1q model:SM_G9880 device:o1q transport_id:3\r\n' +
        '\r\n',
      [
        { serial: 'R5CN90784DH', state: 'device', model: 'SM_G9880', transportId: 1 },
        { serial: '192.168.100.175:43013', state: 'device', model: 'SM_G9880', transportId: 2 },
        {
          serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          state: 'device',
          model: 'SM_G9880',
          transportId: 3,
        },
      ],
    ],
    ['空输出', '', []],
    ['null 输入', null, []],
    ['undefined 输入', undefined, []],
    [
      '只有表头（无设备）',
      'List of devices attached\n\n',
      [],
    ],
    [
      '只有表头 + 裸 \\r 换行',
      'List of devices attached\r\r',
      [],
    ],
    [
      'offline / unauthorized 两台',
      'List of devices attached\n' +
        'R5CN80700YZ offline\n' +
        'emulator-5554 unauthorized\n',
      [
        { serial: 'R5CN80700YZ', state: 'offline' },
        { serial: 'emulator-5554', state: 'unauthorized' },
      ],
    ],
    [
      'recovery / sideload 状态',
      'List of devices attached\n' +
        'R5CN80700YZ recovery transport_id:4\n' +
        'R5CN80700AB sideload transport_id:5\n',
      [
        { serial: 'R5CN80700YZ', state: 'recovery', transportId: 4 },
        { serial: 'R5CN80700AB', state: 'sideload', transportId: 5 },
      ],
    ],
    [
      '无 -l 字段：只有 serial + state，model/transportId 缺失',
      'List of devices attached\nR5CN90784DH device\n',
      [{ serial: 'R5CN90784DH', state: 'device' }],
    ],
    [
      '-l 字段顺序变化（model 在前、product 在后，transport_id 在最前）仍能提取',
      'List of devices attached\n' +
        'R5CN90784DH device transport_id:7 model:SM_G9880 device:o1q product:o1qxxx\n',
      [{ serial: 'R5CN90784DH', state: 'device', model: 'SM_G9880', transportId: 7 }],
    ],
    [
      '未知状态（bootloader/rescue/拼写）归 unknown 但保留 serial',
      'List of devices attached\n' +
        'R5CN80700YZ bootloader transport_id:9\n' +
        '192.168.1.2:5555 disconnecting\n',
      [
        { serial: 'R5CN80700YZ', state: 'unknown', transportId: 9 },
        { serial: '192.168.1.2:5555', state: 'unknown' },
      ],
    ],
    [
      'transport_id 非法（非数字）时忽略，不污染结果',
      'List of devices attached\n' +
        'R5CN90784DH device model:SM_G9880 transport_id:x1 product:p\n',
      [{ serial: 'R5CN90784DH', state: 'device', model: 'SM_G9880' }],
    ],
    [
      '残行（只有一个 token）跳过；空白型号不写入',
      'List of devices attached\n' +
        'GARBAGE_LINE\n' +
        'R5CN90784DH device model: product:p transport_id:1\n',
      [{ serial: 'R5CN90784DH', state: 'device', transportId: 1 }],
    ],
    [
      '版本失配诊断行（T3a 评审 P2-1）：adb:/error: 首词噪声跳过，不产生幽灵 transport',
      'List of devices attached\n' +
        "adb: error: failed to get feature set: protocol fault (couldn't read status): Connection reset by peer\n" +
        'R5CN90784DH device model:SM_G9880 transport_id:1\n',
      [{ serial: 'R5CN90784DH', state: 'device', model: 'SM_G9880', transportId: 1 }],
    ],
  ] as const)('%s', (_label, stdout, want) => {
    const got = parseAdbDevicesOutput(stdout as string | null | undefined);
    expect(got).toEqual(want);
  });
});

// ---------------------------------------------------------------------------
// parseAdbMdnsOutput
// ---------------------------------------------------------------------------

describe('parseAdbMdnsOutput · adb mdns services', () => {
  it.each([
    [
      '单服务（connect 数据通道）',
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp     192.168.100.175:43013\n',
      [
        {
          name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          endpoint: '192.168.100.175:43013',
          state: 'resolved',
        },
      ],
    ],
    [
      '多服务 + 旧版表头 + CNAME 噪声行 + \\r\\n',
      'List of discovered mdns services\r\n' +
        '_adb-tls-connect._tcp     adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp     CNAME\r\n' +
        'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp     192.168.100.175:43013\r\n' +
        'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp     192.168.100.175:39075\r\n' +
        '\r\n',
      [
        {
          name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          endpoint: '192.168.100.175:43013',
          state: 'resolved',
        },
        {
          name: 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp',
          endpoint: '192.168.100.175:39075',
          state: 'resolved',
        },
      ],
    ],
    [
      '只有服务名、endpoint 尚未解析 → pending + null',
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp\n',
      [
        {
          name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          endpoint: null,
          state: 'pending',
        },
      ],
    ],
    [
      'endpoint 非法（残端口/主机名噪声）→ pending；CNAME 首列非 adb- 名跳过',
      '_adb-tls-pairing._tcp     adb-X-000000._adb-tls-pairing._tcp\n' +
        'adb-ABC123-zz9xQ2._adb-tls-connect._tcp     999.1.1.1:43013\n' +
        'adb-DEF456-zz9xQ2._adb-tls-connect._tcp     somehost-no-port\n',
      [
        {
          name: 'adb-ABC123-zz9xQ2._adb-tls-connect._tcp',
          endpoint: null,
          state: 'pending',
        },
        {
          name: 'adb-DEF456-zz9xQ2._adb-tls-connect._tcp',
          endpoint: null,
          state: 'pending',
        },
      ],
    ],
    ['空输出', '', []],
    ['null/undefined', null, []],
    [
      '方括号 IPv6 endpoint 保留归一形态',
      'adb-X-000000._adb-tls-connect._tcp     [2001:db8::1]:43013\n',
      [
        {
          name: 'adb-X-000000._adb-tls-connect._tcp',
          endpoint: '[2001:db8::1]:43013',
          state: 'resolved',
        },
      ],
    ],
    [
      'endpoint 大写域名归一为小写',
      'adb-X-000000._adb-tls-connect._tcp     PHONE.LAN:43013\n',
      [
        {
          name: 'adb-X-000000._adb-tls-connect._tcp',
          endpoint: 'phone.lan:43013',
          state: 'resolved',
        },
      ],
    ],
    [
      '裸 \\r 分隔多服务（无 \\n，T3a 评审 P2-1）也能按行拆开',
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp     192.168.100.175:43013\r' +
        'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp     192.168.100.175:39075\r',
      [
        {
          name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
          endpoint: '192.168.100.175:43013',
          state: 'resolved',
        },
        {
          name: 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp',
          endpoint: '192.168.100.175:39075',
          state: 'resolved',
        },
      ],
    ],
  ] as const)('%s', (_label, stdout, want) => {
    expect(parseAdbMdnsOutput(stdout as string | null)).toEqual(want);
  });
});

// ---------------------------------------------------------------------------
// createAdbDiscovery（fake 注入，零真机零网络）
// ---------------------------------------------------------------------------

interface FakeCall {
  cmdArgs: string[];
  options?: { serial?: string; timeout?: number; input?: string };
}

/** 构造记录调用的假执行器；响应表按首个可识别子命令匹配 */
function makeFakeExec(
  responses: Array<{
    match: RegExp;
    result: { success: boolean; output: string } | (() => { success: boolean; output: string });
  }>,
) {
  const calls: FakeCall[] = [];
  const exec: AdbRunner = vi.fn(async (cmdArgs, options) => {
    calls.push({ cmdArgs: [...cmdArgs], options });
    const joined = cmdArgs.join(' ');
    for (const r of responses) {
      if (r.match.test(joined)) {
        return typeof r.result === 'function' ? r.result() : r.result;
      }
    }
    throw new Error(`fakeExec: 未配置的命令: ${joined}`);
  });
  return { exec, calls };
}

const FINGERPRINT_STDOUT = [
  'R5CN90784DH',
  'R5CN90784DH',
  'samsung',
  'SM-G9880',
  'c2b1b4a5f3407f29',
].join('\n');

describe('createAdbDiscovery.readFingerprint', () => {
  it('成功：5 行标准输出交给 T1 解析器，shell 命令串与方案 §3.1 逐字一致，默认超时 5s', async () => {
    const { exec, calls } = makeFakeExec([
      { match: /^shell /, result: { success: true, output: FINGERPRINT_STDOUT } },
    ]);
    const discovery = createAdbDiscovery({ exec });

    const r = await discovery.readFingerprint('R5CN90784DH');

    expect(r.ok).toBe(true);
    expect(r.reason).toBeNull();
    expect(r.fingerprint).toEqual({
      serialno: 'R5CN90784DH',
      bootSerialno: 'R5CN90784DH',
      manufacturer: 'samsung',
      model: 'SM-G9880',
      androidId: 'c2b1b4a5f3407f29',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].cmdArgs).toEqual(['shell', FINGERPRINT_SHELL_COMMAND]);
    expect(calls[0].options?.serial).toBe('R5CN90784DH');
    // runAdbCommand 超时单位是秒：5000ms → 5s
    expect(calls[0].options?.timeout).toBe(DEFAULT_FINGERPRINT_TIMEOUT_MS / 1000);
  });

  it('可配 8000ms 超时（无线）→ 向上取整为 8s', async () => {
    const { exec, calls } = makeFakeExec([
      { match: /^shell /, result: { success: true, output: FINGERPRINT_STDOUT } },
    ]);
    const discovery = createAdbDiscovery({ exec });

    await discovery.readFingerprint('192.168.100.175:43013', 'device', 8000);

    expect(calls[0].options?.timeout).toBe(8);
  });

  it('超时毫秒→秒一律向上取整（T3a 评审 P2-1）：5500ms→6s，绝不截成 5s', async () => {
    const { exec, calls } = makeFakeExec([
      { match: /^shell /, result: { success: true, output: FINGERPRINT_STDOUT } },
    ]);
    const discovery = createAdbDiscovery({ exec });

    await discovery.readFingerprint('192.168.100.175:43013', 'device', 5500);

    expect(calls[0].options?.timeout).toBe(6);
  });

  it.each([
    ['unauthorized', 'unauthorized'],
    ['offline', 'offline'],
    ['unknown', 'unknown'],
  ] as const)('not-ready：state=%s 直接跳过且不执行 shell', async (_label, state) => {
    const exec = vi.fn(async () => ({ success: true, output: '' }));
    const discovery = createAdbDiscovery({ exec });

    const r = await discovery.readFingerprint('X', state);

    expect(r).toMatchObject({ ok: false, reason: 'not-ready', fingerprint: null });
    expect(exec).not.toHaveBeenCalled();
  });

  it('超时：runAdbCommand 固定超时串 → reason=timeout', async () => {
    const { exec } = makeFakeExec([
      { match: /^shell /, result: { success: false, output: 'Command timeout' } },
    ]);
    const r = await createAdbDiscovery({ exec }).readFingerprint('X');
    expect(r).toMatchObject({ ok: false, reason: 'timeout', fingerprint: null });
  });

  it('非零退出（普通 shell 失败）→ exec-failed', async () => {
    const { exec } = makeFakeExec([
      { match: /^shell /, result: { success: false, output: 'error: closed' } },
    ]);
    const r = await createAdbDiscovery({ exec }).readFingerprint('X');
    expect(r).toMatchObject({ ok: false, reason: 'exec-failed', fingerprint: null });
    expect(r.detail).toContain('closed');
  });

  it('exec 抛异常（假执行器/意外错误）不炸，降级 exec-failed', async () => {
    const exec = vi.fn(async () => {
      throw new Error('boom');
    }) as AdbRunner;
    const r = await createAdbDiscovery({ exec }).readFingerprint('X');
    expect(r).toMatchObject({ ok: false, reason: 'exec-failed', fingerprint: null });
    expect(r.detail).toBe('boom');
  });

  it('命令成功但输出为空：仍 ok:true，指纹全 null（交由 resolveIdentity 判 conflict）', async () => {
    const { exec } = makeFakeExec([
      { match: /^shell /, result: { success: true, output: '\r\n\r\n\r\n\r\n\r\n' } },
    ]);
    const r = await createAdbDiscovery({ exec }).readFingerprint('X');
    expect(r.ok).toBe(true);
    expect(r.fingerprint).toEqual({
      serialno: null,
      bootSerialno: null,
      manufacturer: null,
      model: null,
      androidId: null,
    });
  });
});

describe('createAdbDiscovery.listRawTransports', () => {
  const DEVICES_OUT =
    'List of devices attached\n' +
    'R5CN90784DH device model:SM_G9880 transport_id:1\n' +
    '192.168.100.175:43013 unauthorized\n';

  it('成功：解析为 transports，超时参数 5s', async () => {
    const { exec, calls } = makeFakeExec([
      { match: /^devices -l$/, result: { success: true, output: DEVICES_OUT } },
    ]);
    const r = await createAdbDiscovery({ exec }).listRawTransports();

    expect(r.ok).toBe(true);
    expect(r.reason).toBeNull();
    expect(r.transports).toHaveLength(2);
    expect(r.transports[0]).toMatchObject({ serial: 'R5CN90784DH', state: 'device' });
    expect(calls[0].cmdArgs).toEqual(['devices', '-l']);
    expect(calls[0].options?.timeout).toBe(5);
  });

  it('adb 不存在（ENOENT）→ ok:false, no-adb, 空数组', async () => {
    const { exec } = makeFakeExec([
      { match: /^devices -l$/, result: { success: false, output: 'spawn adb ENOENT' } },
    ]);
    const r = await createAdbDiscovery({ exec }).listRawTransports();
    expect(r).toMatchObject({ ok: false, reason: 'no-adb', transports: [] });
  });

  it('超时 → timeout；普通非零退出 → exec-failed', async () => {
    const execTimeout: AdbRunner = vi.fn(async () => ({
      success: false,
      output: 'Command timeout',
    }));
    const r1 = await createAdbDiscovery({ exec: execTimeout }).listRawTransports();
    expect(r1).toMatchObject({ ok: false, reason: 'timeout', transports: [] });

    const execFail: AdbRunner = vi.fn(async () => ({
      success: false,
      output: 'error: protocol fault',
    }));
    const r2 = await createAdbDiscovery({ exec: execFail }).listRawTransports();
    expect(r2).toMatchObject({ ok: false, reason: 'exec-failed', transports: [] });
  });

  it('exec throw 不炸', async () => {
    const exec: AdbRunner = vi.fn(async () => {
      throw new Error('pipe gone');
    });
    const r = await createAdbDiscovery({ exec }).listRawTransports();
    expect(r).toMatchObject({ ok: false, reason: 'exec-failed', transports: [] });
  });
});

describe('createAdbDiscovery.listMdnsServices', () => {
  const MDNS_OUT =
    'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp     192.168.100.175:43013\n';

  it('成功：解析服务列表', async () => {
    const { exec, calls } = makeFakeExec([
      { match: /^mdns services$/, result: { success: true, output: MDNS_OUT } },
    ]);
    const r = await createAdbDiscovery({ exec }).listMdnsServices();

    expect(r.ok).toBe(true);
    expect(r.services).toEqual([
      {
        name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
        endpoint: '192.168.100.175:43013',
        state: 'resolved',
      },
    ]);
    expect(calls[0].cmdArgs).toEqual(['mdns', 'services']);
  });

  it('旧 platform-tools：非零退出且输出含 unknown/mdns → unsupported', async () => {
    const exec: AdbRunner = vi.fn(async () => ({
      success: false,
      output: 'Unknown command mdns services (the system cannot find the specified command)',
    }));
    const r = await createAdbDiscovery({ exec }).listMdnsServices();
    expect(r).toMatchObject({ ok: false, reason: 'unsupported', services: [] });
  });

  it('非零退出但不是 unsupported（如超时）→ 对应降级原因，不误判 unsupported', async () => {
    const exec: AdbRunner = vi.fn(async () => ({
      success: false,
      output: 'Command timeout',
    }));
    const r = await createAdbDiscovery({ exec }).listMdnsServices();
    expect(r).toMatchObject({ ok: false, reason: 'timeout', services: [] });
  });

  it('exec throw 不炸', async () => {
    const exec: AdbRunner = vi.fn(async () => {
      throw new Error('nope');
    });
    const r = await createAdbDiscovery({ exec }).listMdnsServices();
    expect(r).toMatchObject({ ok: false, reason: 'exec-failed', services: [] });
  });
});

// ---------------------------------------------------------------------------
// T11-A：FQDN 尾点（真机 SM-G9880 实证形态）在解析边界归一
// ---------------------------------------------------------------------------

describe('parseAdbDevicesOutput · FQDN 尾点归一（T11-A）', () => {
  it('用户真机形态：`adb-…_tcp.` 带根点 → serial 已剥点，model/transport_id 提取不回归', () => {
    const got = parseAdbDevicesOutput(
      'List of devices attached\n' +
        'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp. device product:o1qxxx model:SM_G9880 device:o1q transport_id:3\n',
    );
    expect(got).toEqual([
      {
        serial: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
        state: 'device',
        model: 'SM_G9880',
        transportId: 3,
      },
    ]);
  });

  it('无尾点行为原样（不回归）；尾点/无尾点两行解析后 serial 字符串相等（同址合并前提）', () => {
    const dotted = parseAdbDevicesOutput(
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp. device transport_id:3\n',
    );
    const plain = parseAdbDevicesOutput(
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp device transport_id:3\n',
    );
    expect(dotted[0].serial).toBe('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp');
    expect(dotted[0].serial).toBe(plain[0].serial);
  });

  it('ip:port 与裸 USB serial 绝不被误剥', () => {
    const got = parseAdbDevicesOutput(
      'R5CN90784DH device transport_id:1\n' + '192.168.100.175:43013 device transport_id:2\n',
    );
    expect(got.map((t) => t.serial)).toEqual(['R5CN90784DH', '192.168.100.175:43013']);
  });
});

describe('parseAdbMdnsOutput · FQDN 尾点归一（T11-A）', () => {
  it('尾点服务名（connect/pairing 均含 endpoint 列）→ name 剥点、endpoint 照旧', () => {
    const got = parseAdbMdnsOutput(
      'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.    192.168.100.175:43013\r\n' +
        'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp.    192.168.100.175:39075\r\n',
    );
    expect(got).toEqual([
      {
        name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp',
        endpoint: '192.168.100.175:43013',
        state: 'resolved',
      },
      {
        name: 'adb-R5CN90784DH-aB3xZ9._adb-tls-pairing._tcp',
        endpoint: '192.168.100.175:39075',
        state: 'resolved',
      },
    ]);
  });

  it('devices -l 与 mdns services 两源同一尾点设备 → 名字字符串相等（合并前提）', () => {
    const dev = parseAdbDevicesOutput('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp. device transport_id:3\n');
    const mdns = parseAdbMdnsOutput('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.    192.168.100.175:43013\n');
    expect(mdns[0].name).toBe(dev[0].serial);
  });

  it('尾点服务名无 endpoint 列 → pending + null（归一不改变状态判定）', () => {
    const got = parseAdbMdnsOutput('adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp.\n');
    expect(got).toEqual([
      { name: 'adb-R5CN90784DH-9vHkWu._adb-tls-connect._tcp', endpoint: null, state: 'pending' },
    ]);
  });
});
