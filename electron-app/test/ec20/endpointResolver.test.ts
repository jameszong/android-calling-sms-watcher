/**
 * endpointResolver 单测：纯函数 + 注入的注册表快照，表驱动。
 *
 * 契约（任务书 S1-4）：由 AT 口 pnpId 父前缀 + MI_05 接口 ContainerId
 * + SWD MMDEVAPI ContainerID + WASAPI 端点 GUID 四级解析 EC20 音频端点；
 * 歧义/幽灵端点一律拒绝，返回 typed 诊断而不是猜一个端点。
 * 测试绝不碰真实注册表——快照是手工构造的 fixture。
 */
import { describe, it, expect } from 'vitest';
import { resolveEc20AudioEndpoint } from '../../src/ec20/endpointResolver.js';
import type {
  RegistrySnapshot,
  EndpointResolution,
} from '../../src/ec20/endpointResolver.js';

/**
 * 设备实例路径样例（Windows 真实形态，来自 S3 真机取证模板）：
 *   AT 口（MI_02）：USB\VID_2C7C&PID_0125&MI_02\6&2F0C1ABC&0&0002
 *   音频口（MI_05）：USB\VID_2C7C&PID_0125&MI_05\6&2F0C1ABC&0&0005
 * 父设备（composite parent）：USB\VID_2C7C&PID_0125\EC20SERIAL1
 */
const AT_PNPID = 'USB\\VID_2C7C&PID_0125&MI_02\\6&2F0C1ABC&0&0002';
const AUDIO_PNPID = 'USB\\VID_2C7C&PID_0125&MI_05\\6&2F0C1ABC&0&0005';
const CONTAINER_ID = '{A1B2C3D4-0000-1111-2222-333344445555}';
const SWD_ID = '{2}.\\?\\usb#vid_2c7c&pid_0125&mi_05#6&2f0c1abc&0&0005#{e6327cad-dcec-4949-ae8a-991e976a79d2}';
const EP_GUID = '{E0F1A2B3-1234-5678-9ABC-DEF012345678}';
const EP_GUID_2 = '{B4C5D6E7-9999-8888-7777-666655554444}';

/** 完备快照：一条健康的 EC20 音频链路 */
function healthySnapshot(): RegistrySnapshot {
  return {
    // HKLM\SYSTEM\CCS\Enum\USB\<pnpId> → ContainerID
    usbContainers: {
      [AT_PNPID.toUpperCase()]: CONTAINER_ID,
      [AUDIO_PNPID.toUpperCase()]: CONTAINER_ID,
    },
    // HKLM\SYSTEM\CCS\Enum\SWD\MMDEVAPI\<devId> → ContainerID
    swdContainers: {
      [SWD_ID.toUpperCase()]: CONTAINER_ID,
    },
    // WASAPI render 端点：endpointGuid → { containerId, friendlyName, state, formFactor }
    wasapiEndpoints: [
      {
        guid: EP_GUID,
        containerId: CONTAINER_ID,
        friendlyName: 'Headset Earphone (Quectel USB Audio)',
        state: 'active',
        flow: 'render',
      },
      {
        guid: EP_GUID_2,
        containerId: '{OTHER-CONTAINER-9999}',
        friendlyName: 'Speakers (Realtek)',
        state: 'active',
        flow: 'render',
      },
    ],
  };
}

describe('resolveEc20AudioEndpoint', () => {
  it('健康链路 → resolved，GUID 命中 WASAPI 端点', () => {
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: healthySnapshot() });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.renderGuid).toBe(EP_GUID);
      expect(r.containerId).toBe(CONTAINER_ID);
    }
  });

  it('由 AT 口 pnpId 推导 MI_05 同级接口并查 ContainerId', () => {
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: healthySnapshot() });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.audioPnpId.toUpperCase()).toBe(AUDIO_PNPID.toUpperCase());
    }
  });

  it('MI_05 不在枚举里 → rejected:no-audio-interface', () => {
    const snap = healthySnapshot();
    delete snap.usbContainers[AUDIO_PNPID.toUpperCase()];
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('no-audio-interface');
  });

  it('同 VID/PID 下两台模块：按 AT 口父实例前缀选本机 MI_05（不误拒）', () => {
    const snap = healthySnapshot();
    // 第二台 EC20：同 VID/PID、不同父实例 hash 与 ContainerId
    snap.usbContainers['USB\\VID_2C7C&PID_0125&MI_05\\7&OTHERHASH&0&0005'] = '{OTHER-CONTAINER-2}';
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.containerId).toBe(CONTAINER_ID);
      expect(r.renderGuid).toBe(EP_GUID);
    }
  });

  it('同一父实例前缀下两个不同 ContainerId 的 MI_05 → rejected:ambiguous', () => {
    const snap = healthySnapshot();
    snap.usbContainers['USB\\VID_2C7C&PID_0125&MI_05\\6&2F0C1ABC&0&0006'] = '{ANOTHER-CONTAINER}';
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('ambiguous');
  });

  it('SWD 缺 MMDEVAPI 条目 → rejected:no-mmdevapi', () => {
    const snap = healthySnapshot();
    snap.swdContainers = {};
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('no-mmdevapi');
  });

  it('同一 ContainerId 下多个 render 端点 → rejected:ambiguous（不猜）', () => {
    const snap = healthySnapshot();
    snap.wasapiEndpoints.push({
      guid: '{F0F0F0F0-AAAA-BBBB-CCCC-DDDDEEEEFFFF}',
      containerId: CONTAINER_ID,
      friendlyName: 'Another Quectel endpoint',
      state: 'active',
      flow: 'render',
    });
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('ambiguous');
  });

  it('幽灵端点（disabled/unplugged 非 active）被过滤后无候选 → rejected:ghost-only', () => {
    const snap = healthySnapshot();
    snap.wasapiEndpoints = [
      {
        guid: EP_GUID,
        containerId: CONTAINER_ID,
        friendlyName: 'Headset Earphone (Quectel USB Audio)',
        state: 'unplugged',
        flow: 'render',
      },
    ];
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('ghost-only');
  });

  it('ContainerId 下只有 capture 端点（无 render）→ rejected:no-render-endpoint', () => {
    const snap = healthySnapshot();
    snap.wasapiEndpoints = [
      {
        guid: EP_GUID,
        containerId: CONTAINER_ID,
        friendlyName: 'Headset Microphone (Quectel USB Audio)',
        state: 'active',
        flow: 'capture',
      },
    ];
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('no-render-endpoint');
  });

  it('pnpId 大小写/斜杠差异不影响解析', () => {
    const r = resolveEc20AudioEndpoint({
      atPnpId: AT_PNPID.toLowerCase().replaceAll('\\', '/'),
      snapshot: healthySnapshot(),
    });
    expect(r.status).toBe('resolved');
  });

  it('AT pnpId 不是 EC20/无 MI_ 段 → rejected:bad-at-pnpid', () => {
    const r = resolveEc20AudioEndpoint({
      atPnpId: 'USB\\VID_1234&PID_9999\\SOMETHING',
      snapshot: healthySnapshot(),
    });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') expect(r.reason).toBe('bad-at-pnpid');
  });

  it('capture 端点同时解析（双向桥需要 mic+speaker 两条）', () => {
    const snap = healthySnapshot();
    const micGuid = '{AAAA1111-2222-3333-4444-555566667777}';
    snap.wasapiEndpoints.push({
      guid: micGuid,
      containerId: CONTAINER_ID,
      friendlyName: 'Headset Microphone (Quectel USB Audio)',
      state: 'active',
      flow: 'capture',
    });
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.renderGuid).toBe(EP_GUID);
      expect(r.captureGuid).toBe(micGuid);
    }
  });

  it('多个 capture 端点 → captureGuid=null（不猜），render 仍照常解析', () => {
    const snap = healthySnapshot();
    for (const guid of ['{AAAA1111-2222-3333-4444-555566667777}', '{BBBB1111-2222-3333-4444-555566667777}']) {
      snap.wasapiEndpoints.push({
        guid,
        containerId: CONTAINER_ID,
        friendlyName: 'Headset Microphone (Quectel USB Audio)',
        state: 'active',
        flow: 'capture',
      });
    }
    const r = resolveEc20AudioEndpoint({ atPnpId: AT_PNPID, snapshot: snap });
    expect(r.status).toBe('resolved');
    if (r.status === 'resolved') {
      expect(r.renderGuid).toBe(EP_GUID);
      expect(r.captureGuid).toBeNull();
    }
  });

  it('拒绝结果也带 typed 诊断（不返回猜的端点）', () => {
    const r: EndpointResolution = resolveEc20AudioEndpoint({
      atPnpId: 'USB\\VID_2C7C&PID_0125&MI_02\\X',
      snapshot: { usbContainers: {}, swdContainers: {}, wasapiEndpoints: [] },
    });
    expect(r.status).toBe('rejected');
    if (r.status === 'rejected') {
      expect(typeof r.reason).toBe('string');
      expect(r.diagnostics.atPnpId).toContain('MI_02');
    }
  });
});
