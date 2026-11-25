/**
 * 采集状态卡 EC20 行投影（rendererUtil/ec20Display.ts 新增段）先红测试。
 *
 * 用户诉求（2026-11-25）：采集状态卡把 EC20 当一台设备列入（与 ADB 手机并排），
 * 左开关=连接（ec20:setEnabled），右开关=录音（ec20:setRecordingEnabled）；
 * 空态/计数不得把 EC20 漏掉或双计。
 *
 * 钉死：
 *  ① ec20WorkbenchRowView：行投影=展示名（displayName 优先/尾号兜底）+ 有效号码
 *     + 在线判定（本行是活动模块且 status 活跃）+ 状态文案（活动行走
 *     ec20StateLabel；非活动已启用行如实「离线（非活动模块）」；停用行「已停用」）
 *     + 端口/运营商摘要（活动行用 status.operator/atPort，非活动行用 lastAtPort）。
 *     完整 IMEI/ICCID/IMSI 绝不出任何字段；
 *  ② ec20CollectEmptyText：ADB 与 EC20 皆无 → 「未连接任何设备」；
 *     有 EC20 行时绝不回 ADB-only 文案「未连接任何设备（USB 或 adb 无线）」；
 *  ③ ec20OnlineCount：在线 = 本行是活动模块（imeiMasked 命中 status）且
 *     status.state ∈ {ready,connecting,needs-reinit}；停用/非活动行不计；
 *  ④ ec20CollectTotalCount：总数 = adb 行数 + ec20 行数（双域不互吞）。
 *
 * mock 零 IPC：纯函数表驱动。
 */
import { describe, it, expect } from 'vitest';
import {
  ec20CollectEmptyText,
  ec20CollectTotalCount,
  ec20OnlineCount,
  ec20WorkbenchRowView,
  type Ec20DeviceView,
  type Ec20Status,
} from '../src/rendererUtil/ec20Display';

const STATUS_ABSENT: Ec20Status = {
  state: 'absent',
  displayName: null,
  imeiMasked: null,
  phone: null,
  phoneSource: null,
  simIdentity: null,
  operator: null,
  signal: null,
  signalDbm: null,
  registration: null,
  registrationStat: null,
  atPort: null,
  firmware: null,
  sim: null,
  lastError: null,
  lastErrorCode: null,
  lastSeenMs: null,
  recordingEnabled: true,
};

const STATUS_READY: Ec20Status = {
  ...STATUS_ABSENT,
  state: 'ready',
  displayName: 'EC20 尾号1234',
  imeiMasked: '***********1234',
  phone: '13800001234',
  phoneSource: 'cnum',
  operator: '中国电信',
  registration: 'registered',
  registrationStat: 1,
  atPort: 'COM5',
};

const ROW: Ec20DeviceView = {
  imeiMasked: '***********1234',
  displayName: 'EC20 尾号1234',
  phoneNumber: '13800001234',
  phoneSource: 'cnum',
  simIdentity: null,
  firmware: 'FW1',
  lastAtPort: 'COM5',
  lastSeenMs: 1700000000000,
  enabled: true,
  recordingEnabled: true,
};

const ROW2: Ec20DeviceView = {
  ...ROW,
  imeiMasked: '***********9999',
  displayName: '我的模块',
  phoneNumber: null,
  phoneSource: null,
  lastAtPort: 'COM9',
};

describe('ec20WorkbenchRowView：采集状态卡 EC20 行投影', () => {
  it('活动行（imeiMasked 命中 status）→ 在线 + status 状态文案 + 运营商/AT 口', () => {
    const v = ec20WorkbenchRowView(ROW, STATUS_READY);
    expect(v.key).toBe('ec20:***********1234');
    expect(v.label).toBe('EC20 尾号1234');
    expect(v.phone).toBe('13800001234');
    expect(v.online).toBe(true);
    expect(v.stateText).toBe('已就绪');
    expect(v.summary).toContain('中国电信');
    expect(v.summary).toContain('COM5');
    expect(v.enabled).toBe(true);
    expect(v.recordingEnabled).toBe(true);
  });

  it('活动行但 status 缺席（absent）→ 不在线 + 缺席文案', () => {
    const v = ec20WorkbenchRowView(ROW, { ...STATUS_ABSENT, imeiMasked: '***********1234' });
    expect(v.online).toBe(false);
    expect(v.stateText).toBe('未检测到模块');
  });

  it('非活动已启用行 → 离线（非活动模块），summary 用 lastAtPort', () => {
    const v = ec20WorkbenchRowView(ROW2, STATUS_READY);
    expect(v.online).toBe(false);
    expect(v.stateText).toBe('离线（非活动模块）');
    expect(v.summary).toContain('COM9');
    expect(v.label).toBe('我的模块');
    expect(v.phone).toBe(''); // 无号码不编造
  });

  it('停用行 → 「已停用」，永不在线（即便 imeiMasked 恰好命中 status）', () => {
    const v = ec20WorkbenchRowView({ ...ROW, enabled: false }, STATUS_READY);
    expect(v.online).toBe(false);
    expect(v.stateText).toBe('已停用');
  });

  it('status=null（首拉未达）→ 不谎报：已启用行按离线处理', () => {
    const v = ec20WorkbenchRowView(ROW, null);
    expect(v.online).toBe(false);
    expect(v.stateText).toBe('离线（非活动模块）');
  });

  it('评审修复（2026-11-25 A2）：真实形状 absent 快照（resetIdentity 后 imeiMasked=null）' +
    '→ 已启用行显「未检测到模块」，不再误标「离线（非活动模块）」（后者暗示另有模块在线）', () => {
    const v = ec20WorkbenchRowView(ROW, STATUS_ABSENT); // 后端真形状：absent 无 imeiMasked
    expect(v.online).toBe(false);
    expect(v.stateText).toBe('未检测到模块');
  });

  it('无活动模块但 discovering → 「正在查找模块」（当前态如实，不冒充「非活动」）', () => {
    const v = ec20WorkbenchRowView(ROW, { ...STATUS_ABSENT, state: 'discovering' });
    expect(v.stateText).toBe('正在查找模块');
  });

  it('另一台模块正被服务（status.imeiMasked 非空且不同）→ 仍「离线（非活动模块）」', () => {
    const v = ec20WorkbenchRowView(ROW2, STATUS_READY);
    expect(v.stateText).toBe('离线（非活动模块）');
  });

  it('status.stopped（未启动服务，无 imeiMasked）→ 「已停止」如实', () => {
    const v = ec20WorkbenchRowView(ROW, { ...STATUS_ABSENT, state: 'stopped' });
    expect(v.stateText).toBe('已停止');
  });

  it('红线：任何字段不出现 15 位完整 IMEI / 完整 ICCID', () => {
    const v = ec20WorkbenchRowView(ROW, STATUS_READY);
    for (const s of [v.key, v.label, v.stateText, v.summary, v.phone]) {
      expect(s).not.toMatch(/\d{15}/);
      expect(s).not.toMatch(/\d{19,20}/);
    }
  });
});

describe('ec20CollectEmptyText：采集状态空态文案', () => {
  it('ADB + EC20 皆无 → 「未连接任何设备」', () => {
    expect(ec20CollectEmptyText(0, 0)).toBe('未连接任何设备');
  });
  it('有 EC20 无 ADB → null（不出现 ADB-only 空态文案）', () => {
    expect(ec20CollectEmptyText(0, 2)).toBeNull();
  });
  it('有 ADB 无 EC20 → null（有设备列表可渲染）', () => {
    expect(ec20CollectEmptyText(1, 0)).toBeNull();
  });
});

describe('ec20OnlineCount / ec20CollectTotalCount：计数不双计', () => {
  it('在线数 = 活动模块且活跃态；非活动行不计', () => {
    expect(ec20OnlineCount([ROW, ROW2], STATUS_READY)).toBe(1);
    expect(ec20OnlineCount([ROW, ROW2], STATUS_ABSENT)).toBe(0);
    expect(ec20OnlineCount([ROW, ROW2], null)).toBe(0);
  });
  it('停用行即便命中活动 status 也不计（停用是确定信号）', () => {
    expect(ec20OnlineCount([{ ...ROW, enabled: false }], STATUS_READY)).toBe(0);
  });
  it('总数 = adb + ec20 行数之和', () => {
    expect(ec20CollectTotalCount(2, 1)).toBe(3);
    expect(ec20CollectTotalCount(0, 0)).toBe(0);
  });
});
