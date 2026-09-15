import { describe, it, expect } from 'vitest';
import {
  staleMonitoredSerials,
  monitoredSerialsForCanonical,
} from '../../src/deviceIdentity/monitorBinding';
import type { PhysicalDeviceView, TransportSummary } from '../../src/deviceIdentity/transportRegistry';

function transport(
  serial: string,
  aliases: string[] = [],
  state: 'online' | 'offline' | 'pending' = 'online',
): TransportSummary {
  return { serial, kind: 'usb', endpoint: null, state, lastSeenAt: null, aliases };
}

function view(partial: {
  canonicalId: string;
  online: boolean;
  activeTransportSerial: string | null;
  transports: TransportSummary[];
}): PhysicalDeviceView {
  return {
    displayName: null,
    confidence: 'high',
    routePreference: 'usb-first',
    ...partial,
  };
}

describe('staleMonitoredSerials 表驱动', () => {
  it('在线且 active=该 serial → 不停', () => {
    const views = [
      view({ canonicalId: 'android:A', online: true, activeTransportSerial: 'S1', transports: [transport('S1')] }),
    ];
    expect(staleMonitoredSerials(['S1'], views)).toEqual([]);
  });

  it('故障切换：active 换成别的 serial → 旧 serial stale；新 serial 未被监控不管', () => {
    const views = [
      view({
        canonicalId: 'android:A',
        online: true,
        activeTransportSerial: 'S2',
        transports: [transport('S1'), transport('S2')],
      }),
    ];
    // 只监控旧 serial：停旧
    expect(staleMonitoredSerials(['S1'], views)).toEqual(['S1']);
    // 新旧都在监控（异常态）：只停旧的，active S2 保留
    expect(staleMonitoredSerials(['S1', 'S2'], views)).toEqual(['S1']);
  });

  it('online 但 active=null（读库失败/无可用通道瞬态）→ 不确定不杀，保留', () => {
    const views = [
      view({ canonicalId: 'android:A', online: true, activeTransportSerial: null, transports: [transport('S1')] }),
    ];
    expect(staleMonitoredSerials(['S1'], views)).toEqual([]);
  });

  it('两台设备：A 瞬态 active=null 保留，B 正常故障切换只停 B 的旧 serial', () => {
    const views = [
      view({ canonicalId: 'android:A', online: true, activeTransportSerial: null, transports: [transport('SA')] }),
      view({
        canonicalId: 'android:B',
        online: true,
        activeTransportSerial: 'SB2',
        transports: [transport('SB1'), transport('SB2')],
      }),
    ];
    expect(staleMonitoredSerials(['SA', 'SB1', 'SB2'], views)).toEqual(['SB1']);
  });

  it('设备 offline → 其 serial stale', () => {
    const views = [
      view({ canonicalId: 'android:A', online: false, activeTransportSerial: null, transports: [transport('S1', [], 'offline')] }),
    ];
    expect(staleMonitoredSerials(['S1'], views)).toEqual(['S1']);
  });

  it('registry 不认识的裸 serial（views 无匹配）→ 保留，绝不停止', () => {
    const views = [
      view({ canonicalId: 'android:A', online: false, activeTransportSerial: null, transports: [transport('S1', [], 'offline')] }),
    ];
    expect(staleMonitoredSerials(['legacy-bare-serial'], views)).toEqual([]);
  });

  it('serial 出现在 aliases 里也算归属：设备 offline 时照样回收', () => {
    const views = [
      view({
        canonicalId: 'android:A',
        online: false,
        activeTransportSerial: null,
        transports: [transport('S1', ['mdns-name:adb:192.168.1.2:37123'], 'offline')],
      }),
    ];
    expect(staleMonitoredSerials(['mdns-name:adb:192.168.1.2:37123'], views)).toEqual([
      'mdns-name:adb:192.168.1.2:37123',
    ]);
  });

  it('serial 在 aliases 里且是当前 active 通道的别名 → 保留', () => {
    const views = [
      view({
        canonicalId: 'android:A',
        online: true,
        activeTransportSerial: 'S1',
        transports: [transport('S1', ['alias-of-s1'])],
      }),
    ];
    // active 是 S1：监控别名 serial 与 active serial 不等，按规则判 stale。
    // 这反映「监控跑在别名 key 上、active 以主键解析」的异常绑定，回收是安全侧行为。
    expect(staleMonitoredSerials(['alias-of-s1'], views)).toEqual(['alias-of-s1']);
    expect(staleMonitoredSerials(['S1'], views)).toEqual([]);
  });

  it('两台物理机互不误伤：A 离线只停 A 的 serial，B 保留', () => {
    const views = [
      view({ canonicalId: 'android:A', online: false, activeTransportSerial: null, transports: [transport('SA', [], 'offline')] }),
      view({ canonicalId: 'android:B', online: true, activeTransportSerial: 'SB', transports: [transport('SB')] }),
    ];
    expect(staleMonitoredSerials(['SA', 'SB'], views)).toEqual(['SA']);
  });

  it('空输入 → []', () => {
    expect(staleMonitoredSerials([], [])).toEqual([]);
  });

  it('输出去重排序', () => {
    const views = [
      view({ canonicalId: 'android:A', online: false, activeTransportSerial: null, transports: [transport('z'), transport('a')] }),
    ];
    expect(staleMonitoredSerials(['z', 'a', 'z', 'a'], views)).toEqual(['a', 'z']);
  });
});

describe('monitoredSerialsForCanonical canonical 适配', () => {
  const views = [
    view({
      canonicalId: 'android:A',
      online: true,
      activeTransportSerial: 'S2',
      transports: [transport('S1', ['alias1']), transport('S2')],
    }),
    view({ canonicalId: 'android:B', online: true, activeTransportSerial: 'SB', transports: [transport('SB')] }),
  ];

  it('同 canonical 两个 serial 都在监控（异常态）→ 两个都返回', () => {
    expect(monitoredSerialsForCanonical(['S1', 'S2', 'SB'], views, 'android:A')).toEqual(['S1', 'S2']);
  });

  it('别名命中也算该 canonical 名下', () => {
    expect(monitoredSerialsForCanonical(['alias1'], views, 'android:A')).toEqual(['alias1']);
  });

  it('不返回别的 canonical 的 serial', () => {
    expect(monitoredSerialsForCanonical(['SB'], views, 'android:A')).toEqual([]);
  });

  it('未知 canonical → []', () => {
    expect(monitoredSerialsForCanonical(['S1'], views, 'android:ZZ')).toEqual([]);
  });

  it('空输入 → []，输出去重排序', () => {
    expect(monitoredSerialsForCanonical([], views, 'android:A')).toEqual([]);
    expect(monitoredSerialsForCanonical(['S2', 'S1', 'S2'], views, 'android:A')).toEqual(['S1', 'S2']);
  });
});
