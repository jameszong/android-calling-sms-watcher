/**
 * P1-U1（2026-11-23）先红测试：rendererUtil/ec20Display —— EC20 面板/卡片
 * 全部文案与视图投影的**唯一出处**（单一出处纪律：组件/store 零本地文案）。
 *
 * 钉死：
 *  ① 状态/注册态/信号 三闭集→中文标签（未知/未读 = null → 如实「未知」，
 *     绝不把 99 说成 0 格、把未读 CEREG 说成未注册）；
 *  ② 能力标签：含「屏幕投影：不支持」与「通话能力未接入」（S3 前如实标注，
 *     不得伪造拨号/接听按钮）；
 *  ③ 短信校验：destination/text 最小校验（+ 白名单、紧急号、空正文）——
 *     渲染层只做提示级预检，权威校验仍在主进程 smsOutbound（双口径同规则）；
 *  ④ 设备标签：`ec20:` device_id → ec20_devices.display_name / `EC20 尾号xxxx`，
 *     **完整 IMEI 绝不出现**（15 位数字串不得原样穿透到任何标签）；
 *  ⑤ 在线判定：open-panel 可点性/禁用原因投影（ready 才可点，其余如实说明）。
 *
 * 零 IO / 零依赖：环境 node，表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  ec20StateLabel,
  ec20StateTagType,
  ec20RegistrationLabel,
  ec20SignalText,
  ec20CapabilityTags,
  ec20SmsHistoryLabel,
  ec20SmsValidationMessage,
  ec20DeviceLabel,
  ec20ActiveDeviceLabel,
  ec20LabelForDeviceId,
  buildEc20LabelMap,
  ec20OpenPanelGate,
  ec20SmsSendResultText,
  ec20DockPhoneLabel,
  ec20DockDeviceIdentityLabel,
  ec20DockPhoneDisplay,
  ec20ManualPhoneValidationMessage,
  ec20HostAudioOptions,
  ec20HostAudioSelectionLabel,
  ec20NotificationTarget,
  ec20SignalView,
  ec20OperatorBadge,
  ec20RegistrationDot,
  ec20SimPhoneEditorState,
  type Ec20CapabilityTag,
  type Ec20HostAudioDevice,
} from '../src/rendererUtil/ec20Display';
import type { Ec20Status, Ec20DeviceView } from '../src/rendererUtil/ec20Display';

/* ============================== 测试夹具 ============================== */

function statusFixture(over: Partial<Ec20Status> = {}): Ec20Status {
  return {
    state: 'ready',
    displayName: 'EC20 尾号1234',
    imeiMasked: '***********1234',
    phone: '13800001234',
    phoneSource: 'cnum',
    simIdentity: null,
    operator: '中国电信',
    signal: 20,
    signalDbm: -73,
    registration: 'registered',
    registrationStat: 1,
    atPort: 'COM5',
    firmware: 'EC20CEFAGR06A11M4G',
    sim: 'READY',
    lastError: null,
    lastErrorCode: null,
    lastSeenMs: 1700000000000,
    recordingEnabled: true,
    ...over,
  };
}

function deviceViewFixture(over: Partial<Ec20DeviceView> = {}): Ec20DeviceView {
  return {
    imeiMasked: '***********1234',
    displayName: 'EC20 尾号1234',
    phoneNumber: '13800001234',
    phoneSource: 'cnum',
    simIdentity: null,
    firmware: 'EC20CEFAGR06A11M4G',
    lastAtPort: 'COM5',
    lastSeenMs: 1700000000000,
    enabled: true,
    recordingEnabled: true,
    ...over,
  };
}

/* ============================== ① 状态标签 ============================== */

describe('ec20StateLabel / ec20StateTagType（①）', () => {
  const cases: Array<[Ec20Status['state'], string, string]> = [
    ['absent', '未检测到模块', 'info'],
    ['discovering', '正在查找模块', 'warning'],
    ['connecting', '正在连接', 'warning'],
    ['ready', '已就绪', 'success'],
    ['needs-reinit', '需要重新初始化', 'warning'],
    ['error', '错误', 'danger'],
    ['stopped', '已停止', 'info'],
  ];
  for (const [state, label, tag] of cases) {
    it(`${state} → 「${label}」/ ${tag}`, () => {
      expect(ec20StateLabel(state)).toBe(label);
      expect(ec20StateTagType(state)).toBe(tag);
    });
  }
});

describe('ec20RegistrationLabel（①）', () => {
  const cases: Array<[Ec20Status['registration'], string]> = [
    ['registered', '已注册'],
    ['roaming', '漫游注册'],
    ['searching', '搜网中'],
    ['denied', '注册被拒'],
    ['not-registered', '未注册'],
    ['unknown', '注册状态未知'],
    [null, '未读取'],
  ];
  for (const [reg, want] of cases) {
    it(`${String(reg)} → 「${want}」`, () => {
      expect(ec20RegistrationLabel(reg)).toBe(want);
    });
  }
});

describe('ec20SignalText（①：99/未读绝不谎称 0 格）', () => {
  it('signal=20 → 「20 (-73 dBm)」', () => {
    expect(ec20SignalText(20, -73)).toBe('20 (-73 dBm)');
  });
  it('signal 有效但 dbm 缺失 → 只给格数', () => {
    expect(ec20SignalText(15, null)).toBe('15');
  });
  it('signal=null → 「未知」（未读 ≠ 0 格）', () => {
    expect(ec20SignalText(null, null)).toBe('未知');
  });
  it('越界值不猜 → 「未知」', () => {
    expect(ec20SignalText(99, null)).toBe('未知');
    expect(ec20SignalText(-1, -111)).toBe('未知');
  });
});

/* ============================== ② 能力标签 ============================== */

describe('ec20CapabilityTags（②）', () => {
  it('能力表含「屏幕投影：不支持」且明确不谎称镜像', () => {
    const tags = ec20CapabilityTags();
    const proj = tags.find((t: Ec20CapabilityTag) => t.key === 'projection');
    expect(proj).toBeDefined();
    expect(proj!.supported).toBe(false);
    expect(proj!.text).toContain('不支持');
    // 不得出现任何「可投影」字样
    for (const t of tags) {
      expect(t.text).not.toMatch(/可投影|支持投影/);
    }
  });

  it('能力表含短信已接入 + 通话已接入两态（S3b：真实 IPC 已落地）', () => {
    const tags = ec20CapabilityTags();
    const sms = tags.find((t: Ec20CapabilityTag) => t.key === 'sms');
    const call = tags.find((t: Ec20CapabilityTag) => t.key === 'call');
    expect(sms?.supported).toBe(true);
    expect(call?.supported).toBe(true);
  });

  it('通话标签不再标「未接入」（S3b 起真实控制已落地；不得谎报）', () => {
    const call = ec20CapabilityTags().find((t: Ec20CapabilityTag) => t.key === 'call');
    expect(call).toBeDefined();
    expect(call!.text).not.toContain('未接入');
  });

  it('最近短信入口文案＝「短信记录」，不夹带号码（P1-2：跳转无号码预筛能力，不谎述）', () => {
    expect(ec20SmsHistoryLabel()).toBe('短信记录');
    expect(ec20SmsHistoryLabel()).not.toMatch(/\d/);
  });
});

/* ============================== ③ 短信校验 ============================== */

describe('ec20SmsValidationMessage（③：预检提示，权威在主进程）', () => {
  const cases: Array<[{ destination: string; text: string }, string | null]> = [
    [{ destination: '', text: 'hi' }, '收件号码不能为空'],
    [{ destination: '13900001111', text: '' }, '短信内容不能为空'],
    [{ destination: '13900001111', text: '你好' }, null],
    [{ destination: '+8613900001111', text: 'x' }, null],
    // 注入面：分号/换行/空格/引号/字母一律拒绝（与主进程白名单同口径）
    [{ destination: '13900001111;AT+CFUN=1', text: 'x' }, expect.stringMatching(/只允许|不得包含/)],
    [{ destination: '1390 001111', text: 'x' }, expect.stringMatching(/空白|空格|不得包含/)],
    [{ destination: '13900001111\n', text: 'x' }, expect.stringMatching(/空白|换行|不得包含/)],
    [{ destination: 'abc', text: 'x' }, expect.stringMatching(/只允许|不得包含/)],
    [{ destination: '13900001111"', text: 'x' }, expect.stringMatching(/只允许|不得包含/)],
    // 紧急号码：110/119/120/911 硬禁用（提示走手机）
    [{ destination: '110', text: 'x' }, expect.stringMatching(/紧急/)],
    [{ destination: '119', text: 'x' }, expect.stringMatching(/紧急/)],
    [{ destination: '911', text: 'x' }, expect.stringMatching(/紧急/)],
    [{ destination: '+86110', text: 'x' }, expect.stringMatching(/紧急/)],
    // 含紧急片段的正常手机号不误杀
    [{ destination: '13911000000', text: 'x' }, null],
    // P2：00 国际前缀后过短 → 与主进程 EC20_SMS_MIN_INTERNATIONAL_DIGITS=5 同口径拒绝
    [{ destination: '001', text: 'x' }, expect.stringMatching(/00.*前缀|国际前缀|长度|过短|至少/)],
    [{ destination: '009', text: 'x' }, expect.stringMatching(/00.*前缀|国际前缀|长度|过短|至少/)],
    [{ destination: '00123', text: 'x' }, expect.stringMatching(/00.*前缀|国际前缀|长度|过短|至少/)],
    // 00 + 合理长度国际号不误杀
    [{ destination: '008613800001234', text: 'x' }, null],
    // 全零仍拒绝（00 前缀剥后残留也全零）
    [{ destination: '0000', text: 'x' }, expect.stringMatching(/无效|全零|紧急/)],
  ];
  for (const [input, want] of cases) {
    it(`dest=${JSON.stringify(input.destination)} text=${JSON.stringify(input.text)} → ${JSON.stringify(want)}`, () => {
      const got = ec20SmsValidationMessage(input);
      if (typeof want === 'string') expect(got).toBe(want);
      else if (want === null) expect(got).toBeNull();
      else expect(got).toEqual(want);
    });
  }
});

/* ============================== ④ 设备标签 ============================== */

describe('ec20DeviceLabel / ec20LabelForDeviceId / buildEc20LabelMap（④：完整 IMEI 绝不出现）', () => {
  it('ec20DeviceLabel：display_name 优先', () => {
    expect(ec20DeviceLabel(deviceViewFixture({ displayName: '办公室模块' }))).toBe('办公室模块');
  });
  it('ec20DeviceLabel：display_name 空 → 兜底名（脱敏，不含完整 IMEI）', () => {
    const label = ec20DeviceLabel(deviceViewFixture({ displayName: '' }));
    expect(label).toMatch(/^EC20/);
    expect(label).toContain('1234');
    expect(label).not.toMatch(/\d{15}/);
  });
  it('ec20LabelForDeviceId：ec20: 前缀键 → 映射名；未知 ec20 键回退尾号兜底，非 ec20 键原样返回', () => {
    const map = buildEc20LabelMap([deviceViewFixture()]);
    expect(ec20LabelForDeviceId(map, 'ec20:1234')).toBe('EC20 尾号1234');
    expect(ec20LabelForDeviceId(map, 'emulator-5554')).toBe('emulator-5554');
    // 未命中 ec20: 键不再原样穿透——回退「EC20 尾号<tail>」（P0）
    expect(ec20LabelForDeviceId(map, 'ec20:9999')).toBe('EC20 尾号9999');
  });
  it('buildEc20LabelMap：display_name 与 masked 尾号双键均可命中', () => {
    const map = buildEc20LabelMap([deviceViewFixture({ imeiMasked: '***********5678', displayName: '前台模块' })]);
    expect(ec20LabelForDeviceId(map, 'ec20:5678')).toBe('前台模块');
  });
  it('任何标签输出不含 15 位完整 IMEI', () => {
    const v = deviceViewFixture({ imeiMasked: '***********1234' });
    for (const s of [ec20DeviceLabel(v), ec20LabelForDeviceId(buildEc20LabelMap([v]), 'ec20:1234')]) {
      expect(s).not.toMatch(/\d{15}/);
    }
  });

  /* ---- P0：生产形状键 `ec20:<15位IMEI>` 绝不回退原串 ---- */

  it('ec20:<15位IMEI> 键按尾 4 位解析到登记设备', () => {
    const map = buildEc20LabelMap([deviceViewFixture({ imeiMasked: '***********1234', displayName: '办公室模块' })]);
    // DB device_id = ec20:<完整IMEI>；尾 4 位 1234 命中 masked map
    expect(ec20LabelForDeviceId(map, 'ec20:8613800001234')).toBe('办公室模块');
    expect(ec20LabelForDeviceId(map, 'ec20:8613800001234')).not.toBe('ec20:8613800001234');
  });

  it('ec20:<15位IMEI> miss → 回退 EC20 尾号<tail>，绝不原样返回完整 IMEI', () => {
    const map = buildEc20LabelMap([deviceViewFixture({ imeiMasked: '***********1234' })]);
    const got = ec20LabelForDeviceId(map, 'ec20:8613800009999');
    expect(got).toBe('EC20 尾号9999');
    expect(got).not.toMatch(/\d{15}/);
    expect(got).not.toBe('ec20:8613800009999');
  });

  it('ec20:<无法取尾号> miss → 回退 EC20，绝不原样返回', () => {
    const map = buildEc20LabelMap([deviceViewFixture()]);
    expect(ec20LabelForDeviceId(map, 'ec20:abc')).toBe('EC20');
    expect(ec20LabelForDeviceId(map, 'ec20:')).toBe('EC20');
  });

  it('尾号冲突（两设备同尾4）→ 歧义如实标注，不张冠李戴', () => {
    const map = buildEc20LabelMap([
      deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块甲' }),
      deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块乙' }),
    ]);
    const got = ec20LabelForDeviceId(map, 'ec20:8613800001234');
    // 歧义：不得返回任一具体命名
    expect(got).not.toBe('模块甲');
    expect(got).not.toBe('模块乙');
    expect(got).toContain('1234');
    expect(got).not.toMatch(/\d{15}/);
    // 尾4键同路径同样歧义
    expect(ec20LabelForDeviceId(map, 'ec20:1234')).toBe(got);
  });
});

/* ============================== P1-1：活动设备标签 ============================== */

describe('ec20ActiveDeviceLabel（P1-1：不拿 devices[0] 与 status 张冠李戴）', () => {
  it('status.displayName 优先（权威已解析名）', () => {
    const s = statusFixture({ displayName: '活动模块', imeiMasked: '***********1234' });
    const devices = [deviceViewFixture({ imeiMasked: '***********9999', displayName: '旧模块' })];
    expect(ec20ActiveDeviceLabel(s, devices)).toBe('活动模块');
  });

  it('status.displayName 空 → 按 status.imeiMasked 尾号匹配 devices', () => {
    const s = statusFixture({ displayName: null, imeiMasked: '***********5678' });
    const devices = [
      deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块甲' }),
      deviceViewFixture({ imeiMasked: '***********5678', displayName: '模块乙' }),
    ];
    expect(ec20ActiveDeviceLabel(s, devices)).toBe('模块乙');
  });

  it('status.imeiMasked 匹配不到任何设备 → 用尾号兜底不拿 devices[0]', () => {
    const s = statusFixture({ displayName: null, imeiMasked: '***********7777' });
    const devices = [deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块甲' })];
    const got = ec20ActiveDeviceLabel(s, devices);
    expect(got).not.toBe('模块甲');
    expect(got).toContain('7777');
  });

  it('尾号歧义（两设备同尾）→ 歧义如实标注', () => {
    const s = statusFixture({ displayName: null, imeiMasked: '***********1234' });
    const devices = [
      deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块甲' }),
      deviceViewFixture({ imeiMasked: '***********1234', displayName: '模块乙' }),
    ];
    const got = ec20ActiveDeviceLabel(s, devices);
    expect(got).not.toBe('模块甲');
    expect(got).not.toBe('模块乙');
    expect(got).toContain('1234');
  });

  it('status.imeiMasked 也空 → 唯一设备可用其命名，多设备如实回落 EC20', () => {
    const s = statusFixture({ displayName: null, imeiMasked: null });
    expect(ec20ActiveDeviceLabel(s, [deviceViewFixture({ displayName: '唯一模块' })])).toBe('唯一模块');
    expect(
      ec20ActiveDeviceLabel(s, [
        deviceViewFixture({ displayName: '模块甲' }),
        deviceViewFixture({ imeiMasked: '***********5678', displayName: '模块乙' }),
      ]),
    ).toBe('EC20');
    expect(ec20ActiveDeviceLabel(s, [])).toBe('EC20');
  });
});

/* ============================== ⑤ open-panel 可点性 ============================== */

describe('ec20OpenPanelGate（⑤：禁用如实给原因，不伪造可点性）', () => {
  it('ready → 可开', () => {
    const g = ec20OpenPanelGate(statusFixture());
    expect(g.enabled).toBe(true);
    expect(g.reason).toBe('');
  });
  const disabled: Array<[Ec20Status['state'], RegExp]> = [
    ['absent', /未检测到|模块/],
    ['discovering', /查找|检测/],
    ['connecting', /连接/],
    ['needs-reinit', /重新初始化/],
    ['error', /错误|失败/],
    ['stopped', /停止|停用/],
  ];
  for (const [state, re] of disabled) {
    it(`${state} → 禁用且原因非空`, () => {
      const g = ec20OpenPanelGate(statusFixture({ state }));
      expect(g.enabled).toBe(false);
      expect(g.reason).toMatch(re);
    });
  }
  it('error 态附带 lastError 原文', () => {
    const g = ec20OpenPanelGate(statusFixture({ state: 'error', lastError: '打开串口失败' }));
    expect(g.reason).toContain('打开串口失败');
  });

  it('status=null（快照未达）如实标「检测中/未检测」，不伪装成 absent', () => {
    const g = ec20OpenPanelGate(null);
    expect(g.enabled).toBe(false);
    expect(g.reason).toMatch(/检测|加载/);
    expect(g.reason).not.toBe('未检测到模块');
  });
});

/* ============================== ⑥ 发送结果文案（诚实：不伪造已送达） ============================== */

describe('ec20SmsSendResultText（⑥）', () => {
  it('submitted → 「已提交」，绝不写「已送达」', () => {
    const t = ec20SmsSendResultText({ ok: true, outboxId: 'x', status: 'submitted' });
    expect(t).toContain('已提交');
    expect(t).not.toContain('已送达');
  });
  it('delivered → 「已送达」', () => {
    expect(ec20SmsSendResultText({ ok: true, outboxId: 'x', status: 'delivered' })).toContain('已送达');
  });
  it('failed → 原样转述 error', () => {
    expect(
      ec20SmsSendResultText({ ok: false, outboxId: 'x', status: 'failed', error: '网络拥塞（CMS:42）' }),
    ).toContain('网络拥塞');
  });
  it('failed 无 error → 兜底文案', () => {
    expect(ec20SmsSendResultText({ ok: false, outboxId: 'x', status: 'failed' })).toContain('失败');
  });
});

/* ============================== ⑦ dock 头手机号标签（不脱敏） ============================== */

describe('ec20DockPhoneLabel（⑦：手机号原样透出，绝不脱敏）', () => {
  it('有手机号 → 原样返回（完整数字，不打码）', () => {
    expect(ec20DockPhoneLabel('13800001234')).toBe('13800001234');
    expect(ec20DockPhoneLabel('+8613800001234')).toBe('+8613800001234');
  });
  it('null/空串 → 「手机号未读取」诚实兜底', () => {
    expect(ec20DockPhoneLabel(null)).toBe('手机号未读取');
    expect(ec20DockPhoneLabel('')).toBe('手机号未读取');
    expect(ec20DockPhoneLabel('  ')).toBe('手机号未读取');
  });
  it('undefined → 「手机号未读取」', () => {
    expect(ec20DockPhoneLabel(undefined)).toBe('手机号未读取');
  });
  it('输出绝不出现脱敏星号（手机号非 IMEI，不打码）', () => {
    const label = ec20DockPhoneLabel('13800001234');
    expect(label).not.toContain('*');
    expect(label).not.toMatch(/\*{2,}/);
  });
});

/* ============================== ⑧ EC20-U2：设备身份标签（防与 SIM 号混淆） ============================== */

describe('ec20DockDeviceIdentityLabel（EC20-U2：默认尾号名改述「设备」，自定义名穿透）', () => {
  it('默认 IMEI 尾号名「EC20 尾号6849」→ 改述「EC20 设备 6849」（防误读为手机号尾号）', () => {
    const s = statusFixture({ displayName: 'EC20 尾号6849', imeiMasked: '***********6849' });
    expect(ec20DockDeviceIdentityLabel(s, [])).toBe('EC20 设备 6849');
  });

  it('自定义 displayName 原样穿透（用户命名不是 IMEI 派生，不得改写）', () => {
    const s = statusFixture({ displayName: '办公室模块', imeiMasked: '***********6849' });
    expect(ec20DockDeviceIdentityLabel(s, [])).toBe('办公室模块');
  });

  it('displayName 为空 → 按 imeiMasked 尾号给「EC20 设备 <tail>」', () => {
    const s = statusFixture({ displayName: null, imeiMasked: '***********6849' });
    expect(ec20DockDeviceIdentityLabel(s, [])).toBe('EC20 设备 6849');
  });

  it('displayName 空 + devices 唯一命中命名设备 → 用自定义名穿透', () => {
    const s = statusFixture({ displayName: null, imeiMasked: '***********6849' });
    const devices = [deviceViewFixture({ imeiMasked: '***********6849', displayName: '前台模块' })];
    expect(ec20DockDeviceIdentityLabel(s, devices)).toBe('前台模块');
  });

  it('无尾号/无设备 → 如实「EC20 设备」（不猜尾号、不穿透 IMEI）', () => {
    const s = statusFixture({ displayName: null, imeiMasked: null });
    expect(ec20DockDeviceIdentityLabel(s, [])).toBe('EC20 设备');
    expect(ec20DockDeviceIdentityLabel(null, [])).toBe('EC20 设备');
  });

  it('输出绝不含 15 位完整 IMEI；绝不含「尾号」（防与手机号尾号混读）', () => {
    const s = statusFixture({ displayName: 'EC20 尾号6849', imeiMasked: '***********6849' });
    const label = ec20DockDeviceIdentityLabel(s, []);
    expect(label).not.toMatch(/\d{15}/);
    expect(label).not.toContain('尾号');
  });
});

/* ============================== ⑨ EC20-U2：本机号码（CNUM 优先 + 手动兜底） ============================== */

describe('ec20DockPhoneDisplay（EC20-U2：AT+CNUM 优先，手动填写兜底）', () => {
  it('AT+CNUM 有值 → 原样透出（主来源；手动值不顶包）', () => {
    expect(ec20DockPhoneDisplay('13800001234', '13911112222')).toBe('13800001234');
  });

  it('AT+CNUM 缺失 + 手动填写 → 显示手动值原样（不打码）', () => {
    expect(ec20DockPhoneDisplay(null, '13911112222')).toBe('13911112222');
    expect(ec20DockPhoneDisplay('', ' 13911112222 ')).toBe('13911112222');
  });

  it('两者皆空 → 「手机号未读取」（不编造、不回退 IMEI）', () => {
    expect(ec20DockPhoneDisplay(null, '')).toBe('手机号未读取');
    expect(ec20DockPhoneDisplay(undefined, undefined)).toBe('手机号未读取');
  });

  it('手动值只作兜底：CNUM 空串/空白视为缺失才取手动', () => {
    expect(ec20DockPhoneDisplay('  ', '13911112222')).toBe('13911112222');
  });
});

describe('ec20ManualPhoneValidationMessage（EC20-U2：手动号码提示级校验）', () => {
  it('空串 = 未填写 → null（合法态，不强制填写）', () => {
    expect(ec20ManualPhoneValidationMessage('')).toBeNull();
    expect(ec20ManualPhoneValidationMessage('   ')).toBeNull();
  });

  it('合法手机号/带 + 国际号 → null', () => {
    expect(ec20ManualPhoneValidationMessage('13800001234')).toBeNull();
    expect(ec20ManualPhoneValidationMessage('+8613800001234')).toBeNull();
  });

  it('注入面（字母/空白/分号/控制字符）→ 非空错误', () => {
    for (const bad of ['abc', '138 0000', '13800001234;AT+CFUN=1', '13800\n001234', '13800001234\x00']) {
      expect(ec20ManualPhoneValidationMessage(bad)).not.toBeNull();
    }
  });

  it('超长/全零 → 非空错误（与短信目的号同口径上限 15 位）', () => {
    expect(ec20ManualPhoneValidationMessage('1'.repeat(16))).not.toBeNull();
    expect(ec20ManualPhoneValidationMessage('0000')).not.toBeNull();
  });
});

/* ============================== ⑩ EC20-U2：宿主音频端点投影 ============================== */

function audioDeviceFixture(over: Partial<Ec20HostAudioDevice> = {}): Ec20HostAudioDevice {
  return {
    id: 'wasapi:{0.0.1.00000000}.{AAAA-1}',
    guid: '{AAAA-1}',
    name: '耳机麦克风',
    kind: 'input',
    isDefault: false,
    isEc20: false,
    ...over,
  };
}

describe('ec20HostAudioOptions（A2：候选=非 EC20 端点；默认/虚拟保留并打徽标）', () => {
  it('EC20 端点永不入列；默认/虚拟保留（手动口径与后端一致：显式 id 选默认/虚拟合法）；按 id 稳定排序', () => {
    const devices = [
      audioDeviceFixture({ id: 'id-b', name: '乙' }),
      audioDeviceFixture({ id: 'id-a', name: '甲' }),
      audioDeviceFixture({ id: 'id-def', name: '默认麦', isDefault: true }),
      audioDeviceFixture({ id: 'id-ec20', name: 'EC20 USB Audio', isEc20: true }),
    ];
    const opts = ec20HostAudioOptions(devices, 'input');
    // EC20 剔除，其余全部保留并按 id 排序
    expect(opts.map((o) => o.value)).toEqual(['id-a', 'id-b', 'id-def']);
    // 可区分标签（友好名/name + 短尾 + 徽标），不再裸 name
    expect(opts[0].label).toContain('甲');
    expect(opts[1].label).toContain('乙');
    // 默认端点如实带徽标
    expect(opts.find((o) => o.value === 'id-def')?.label).toContain('默认');
    // EC20 绝不出现
    expect(opts.map((o) => o.value)).not.toContain('id-ec20');
  });

  it('kind 过滤：只列 input / output 对应侧', () => {
    const devices = [
      audioDeviceFixture({ id: 'mic', kind: 'input' }),
      audioDeviceFixture({ id: 'spk', kind: 'output' }),
    ];
    expect(ec20HostAudioOptions(devices, 'input').map((o) => o.value)).toEqual(['mic']);
    expect(ec20HostAudioOptions(devices, 'output').map((o) => o.value)).toEqual(['spk']);
  });

  it('空候选（全 EC20/全空 id）→ 空数组（组件据此显「无可用端点」，绝不编造设备）', () => {
    expect(ec20HostAudioOptions([], 'input')).toEqual([]);
    expect(ec20HostAudioOptions([audioDeviceFixture({ isEc20: true })], 'input')).toEqual([]);
    expect(ec20HostAudioOptions([audioDeviceFixture({ id: '  ' })], 'input')).toEqual([]);
  });

  it('选项 label 缺失 name 时回退中性名+短尾（不显示空白项、不回显完整 GUID）', () => {
    const opts = ec20HostAudioOptions(
      [audioDeviceFixture({ id: 'id-x', guid: '{12345678-ABCD-1234-EF01-1A2B3C4D5E6F}', name: '' })],
      'input',
    );
    expect(opts[0].label).toContain('未命名');
    expect(opts[0].label).toContain('5E6F');
    expect(opts[0].label).not.toContain('12345678-ABCD-1234-EF01-1A2B3C4D5E6F');
  });
});

describe('ec20HostAudioSelectionLabel（EC20-U2：当前选择如实显示/未选择）', () => {
  const opts = [
    { value: 'id-a', label: '耳机麦' },
    { value: 'id-b', label: '乙麦' },
  ];
  it('已选 id 命中选项 → 显示该设备名', () => {
    expect(ec20HostAudioSelectionLabel('id-b', opts)).toBe('乙麦');
  });
  it('已选 id 不在选项（设备拔出）→ 如实「未选择」不残留旧名', () => {
    expect(ec20HostAudioSelectionLabel('id-gone', opts)).toBe('未选择');
  });
  it('未配置（空串）→ 「未选择」', () => {
    expect(ec20HostAudioSelectionLabel('', opts)).toBe('未选择');
    expect(ec20HostAudioSelectionLabel(null, opts)).toBe('未选择');
  });
});

/* ============================== ⑪ EC20-U2：通知点击目的地 ============================== */

describe('ec20NotificationTarget（EC20-U2：通知点击→开 dock/预填；绝不假发送）', () => {
  it('sms 点击带号码 → 开 dock + 预填回复号码', () => {
    const t = ec20NotificationTarget({ kind: 'sms', number: '13900001111' });
    expect(t).toEqual({ openDock: true, prefillSmsNumber: '13900001111', focusCallBanner: false });
  });

  it('sms 点击无号码 → 只开 dock（不谎称按号预填）', () => {
    const t = ec20NotificationTarget({ kind: 'sms' });
    expect(t).toEqual({ openDock: true, prefillSmsNumber: null, focusCallBanner: false });
  });

  it('call 点击 → 开 dock + 聚焦来电横幅（接听裁决仍在用户，不自动接听）', () => {
    const t = ec20NotificationTarget({ kind: 'call', number: '139' });
    expect(t).toEqual({ openDock: true, prefillSmsNumber: null, focusCallBanner: true });
  });

  it('未知 kind / 缺失 → 只开 dock（保守兜底，不静默丢）', () => {
    const t = ec20NotificationTarget({ kind: 'unknown' as 'sms' | 'call' });
    expect(t.openDock).toBe(true);
    expect(t.prefillSmsNumber).toBeNull();
    expect(t.focusCallBanner).toBe(false);
  });
});

/* ============================== ⑫ 信号视图（三角形/格条图标投影） ============================== */

describe('ec20SignalView（信号→4级格条视图投影，唯一出处）', () => {
  // CSQ rssi 0..31 有效；99/越界/null → unknown 灰
  const cases: Array<[number | null, number | null, { level: number | 'unknown'; filled: number; label: string }]> = [
    // null / 99 / 越界 → unknown（绝不谎报 0 格）
    [null, null, { level: 'unknown', filled: 0, label: '未知' }],
    [99, null, { level: 'unknown', filled: 0, label: '未知' }],
    [-1, null, { level: 'unknown', filled: 0, label: '未知' }],
    [32, null, { level: 'unknown', filled: 0, label: '未知' }],
    // 弱：0-9 → level 1
    [0, -113, { level: 1, filled: 1, label: '弱' }],
    [5, -103, { level: 1, filled: 1, label: '弱' }],
    [9, -95, { level: 1, filled: 1, label: '弱' }],
    // 中：10-19 → level 2
    [10, -93, { level: 2, filled: 2, label: '中' }],
    [15, -83, { level: 2, filled: 2, label: '中' }],
    [19, -75, { level: 2, filled: 2, label: '中' }],
    // 强：20-31 → level 3..4（再细分两档）
    [20, -73, { level: 3, filled: 3, label: '强' }],
    [26, -61, { level: 4, filled: 4, label: '很强' }],
    [31, -51, { level: 4, filled: 4, label: '很强' }],
  ];
  for (const [signal, dbm, want] of cases) {
    it(`signal=${signal} dbm=${dbm} → level=${want.level} filled=${want.filled} 「${want.label}」`, () => {
      const v = ec20SignalView(signal, dbm);
      expect(v.level).toBe(want.level);
      expect(v.filled).toBe(want.filled);
      expect(v.label).toBe(want.label);
    });
  }

  it('tooltip 保留原始数值（signal/dbm/label 三段）', () => {
    const v = ec20SignalView(29, -55);
    expect(v.tooltip).toContain('29/31');
    expect(v.tooltip).toContain('-55');
    expect(v.tooltip).toContain('很强');
  });

  it('unknown 时 tooltip 如实说「未知」，不编造数字', () => {
    const v = ec20SignalView(null, null);
    expect(v.tooltip).toContain('未知');
    expect(v.tooltip).not.toMatch(/\d+\s*dBm/);
  });

  it('dbm 缺失时 tooltip 只给格数不给 dBm', () => {
    const v = ec20SignalView(20, null);
    expect(v.tooltip).toContain('20/31');
    expect(v.tooltip).not.toContain('dBm');
  });

  it('色调分级：弱=warning 系、中=primary 系、强/很强=success 系、未知=灰色', () => {
    expect(ec20SignalView(5, -103).tone).toBe('warning');
    expect(ec20SignalView(15, -83).tone).toBe('primary');
    expect(ec20SignalView(20, -73).tone).toBe('success');
    expect(ec20SignalView(29, -55).tone).toBe('success');
    expect(ec20SignalView(null, null).tone).toBe('info');
  });
});

/* ============================== ⑬ 运营商徽标（电信/联通/移动/广电/未知） ============================== */

describe('ec20OperatorBadge（运营商→中性徽标投影，唯一出处；不用官方商标）', () => {
  const cases: Array<[string | null, { iconKey: string; label: string }]> = [
    // 电信
    ['CHN-CT', { iconKey: 'ct', label: '电信' }],
    ['中国电信', { iconKey: 'ct', label: '电信' }],
    ['CT', { iconKey: 'ct', label: '电信' }],
    // 联通
    ['CHN-CU', { iconKey: 'cu', label: '联通' }],
    ['中国联通', { iconKey: 'cu', label: '联通' }],
    ['CU', { iconKey: 'cu', label: '联通' }],
    // 移动
    ['CHN-CM', { iconKey: 'cm', label: '移动' }],
    ['中国移动', { iconKey: 'cm', label: '移动' }],
    ['CMCC', { iconKey: 'cm', label: '移动' }],
    ['CM', { iconKey: 'cm', label: '移动' }],
    // 广电
    ['CBTN', { iconKey: 'cbtn', label: '广电' }],
    ['中国广电', { iconKey: 'cbtn', label: '广电' }],
    // 未知 → generic
    ['UNKNOWN_OP', { iconKey: 'generic', label: '未知' }],
    ['XYZ', { iconKey: 'generic', label: '未知' }],
    [null, { iconKey: 'generic', label: '未知' }],
    ['', { iconKey: 'generic', label: '未知' }],
  ];
  for (const [op, want] of cases) {
    it(`operator=${JSON.stringify(op)} → iconKey=${want.iconKey} 「${want.label}」`, () => {
      const b = ec20OperatorBadge(op);
      expect(b.iconKey).toBe(want.iconKey);
      expect(b.label).toBe(want.label);
    });
  }

  it('tooltip 保留运营商原始值（未识别时原样透出）', () => {
    const b = ec20OperatorBadge('SOME_CARRIER');
    expect(b.tooltip).toContain('SOME_CARRIER');
  });

  it('已识别时 tooltip 含中文名+原始值', () => {
    const b = ec20OperatorBadge('CHN-CT');
    expect(b.tooltip).toContain('电信');
    expect(b.tooltip).toContain('CHN-CT');
  });

  it('null → tooltip 如实「未读取」，不编造运营商', () => {
    const b = ec20OperatorBadge(null);
    expect(b.tooltip).toContain('未读取');
  });
});

/* ============================== ⑭ 注册态指示点 ============================== */

describe('ec20RegistrationDot（注册态→视觉指示点投影，唯一出处）', () => {
  const cases: Array<[Ec20Status['registration'], { tone: string }]> = [
    ['registered', { tone: 'success' }],
    ['roaming', { tone: 'success' }],
    ['searching', { tone: 'warning' }],
    ['denied', { tone: 'danger' }],
    ['not-registered', { tone: 'danger' }],
    ['unknown', { tone: 'info' }],
    [null, { tone: 'info' }],
  ];
  for (const [reg, want] of cases) {
    it(`registration=${String(reg)} → tone=${want.tone}`, () => {
      const d = ec20RegistrationDot(reg);
      expect(d.tone).toBe(want.tone);
    });
  }

  it('registered/roaming 给实心点（已注册可视），其余给空心或灰点', () => {
    expect(ec20RegistrationDot('registered').filled).toBe(true);
    expect(ec20RegistrationDot('roaming').filled).toBe(true);
    expect(ec20RegistrationDot('searching').filled).toBe(false);
    expect(ec20RegistrationDot('denied').filled).toBe(false);
    expect(ec20RegistrationDot('not-registered').filled).toBe(false);
    expect(ec20RegistrationDot(null).filled).toBe(false);
  });

  it('label 与 ec20RegistrationLabel 同口径（同一文案源）', () => {
    expect(ec20RegistrationDot('registered').label).toBe('已注册');
    expect(ec20RegistrationDot(null).label).toBe('未读取');
  });
});

/* ============================== ⑮ SIM 手工号码编辑器状态 ============================== */

describe('ec20SimPhoneEditorState（SIM 手工号编辑器可编辑性投影，唯一出处）', () => {
  it('有 SIM 身份（ICCID）→ enabled + masked 透出 + phoneSource', () => {
    const s = statusFixture({
      simIdentity: { kind: 'iccid', masked: 'ICCID ••••1234' },
      phoneSource: 'sim-manual',
      phone: '13900001111',
    });
    const st = ec20SimPhoneEditorState(s);
    expect(st.enabled).toBe(true);
    expect(st.maskedIdentity).toBe('ICCID ••••1234');
    expect(st.phoneSource).toBe('sim-manual');
    expect(st.effectivePhone).toBe('13900001111');
  });

  it('SIM 身份为 null（未读到 ICCID/IMSI）→ disabled + 原因如实说明', () => {
    const s = statusFixture({ simIdentity: null });
    const st = ec20SimPhoneEditorState(s);
    expect(st.enabled).toBe(false);
    expect(st.disableReason).toMatch(/SIM|身份|无法/);
    expect(st.maskedIdentity).toBeNull();
  });

  it('CNUM 权威（phoneSource=cnum）→ enabled 但标注 cnum 权威', () => {
    const s = statusFixture({
      simIdentity: { kind: 'iccid', masked: 'ICCID ••••5678' },
      phoneSource: 'cnum',
      phone: '13800001234',
    });
    const st = ec20SimPhoneEditorState(s);
    expect(st.enabled).toBe(true);
    expect(st.phoneSource).toBe('cnum');
    expect(st.effectivePhone).toBe('13800001234');
  });

  it('SIM 手工兜底（phoneSource=sim-manual）→ enabled + effectivePhone=手工号', () => {
    const s = statusFixture({
      simIdentity: { kind: 'imsi', masked: 'IMSI ••••9012' },
      phoneSource: 'sim-manual',
      phone: '13911112222',
    });
    const st = ec20SimPhoneEditorState(s);
    expect(st.enabled).toBe(true);
    expect(st.effectivePhone).toBe('13911112222');
  });

  it('status=null → disabled + 原因「检测中」', () => {
    const st = ec20SimPhoneEditorState(null);
    expect(st.enabled).toBe(false);
    expect(st.disableReason).toMatch(/检测|加载/);
  });

  it('无有效号码（phone=null, source=null）→ enabled + effectivePhone=null', () => {
    const s = statusFixture({
      simIdentity: { kind: 'iccid', masked: 'ICCID ••••1234' },
      phoneSource: null,
      phone: null,
    });
    const st = ec20SimPhoneEditorState(s);
    expect(st.enabled).toBe(true);
    expect(st.effectivePhone).toBeNull();
  });
});
