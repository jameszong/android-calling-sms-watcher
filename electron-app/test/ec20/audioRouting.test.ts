/**
 * EC20 P1-S3a 音频端点选择（严格 TDD：本文件先于实现编写并跑红）。
 *
 * 硬契约（任务书 §3 S3 / 需求评审 P0-1）：
 *  - EC20 的 UAC mic/speaker 由 endpointResolver 按 AT 口 pnpId + ContainerID 解析成
 *    WASAPI GUID（decibri id 尾部同 GUID）；
 *  - 宿主耳机**只能显式选择**（稳定 id/GUID），**绝不允许 `{kind:'default'}` 或仅显示名**；
 *    未显式配置时只接受「唯一的非默认、非 EC20 端点」，多于一个/没有都 fail closed；
 *  - 无 EC20 麦克风（captureGuid=null）⇒ 拒绝（本产品不存在仅监听）；
 *  - 任一端点缺失/歧义/重复角色 ⇒ typed error，绝不猜端点给上层。
 *
 * 纯函数：只读注入的注册表快照与 decibri 设备表，零真实设备/注册表。
 */
import { describe, it, expect } from 'vitest';
import type { AudioDevice, EndpointSelector } from '../../src/ec20/audioBridge';
import type { RegistrySnapshot } from '../../src/ec20/endpointResolver';
import {
  CallAudioGateError,
  resolveEc20CallAudioPlan,
  selectHostEndpoint,
} from '../../src/ec20/audioRouting';

const AT_PNP = 'USB\\VID_2C7C&PID_0125&MI_02\\6&ABC&0&2';
const CONTAINER = '{CONTAINER-EC20}';
const EC20_RENDER = '{EC20-RENDER-GUID}';
const EC20_CAPTURE = '{EC20-CAPTURE-GUID}';
const HOST_MIC = '{HOST-MIC-GUID}';
const HOST_SPEAKER = '{HOST-SPEAKER-GUID}';

function device(
  guid: string,
  kind: 'input' | 'output',
  over: Partial<AudioDevice> = {},
): AudioDevice {
  return {
    id: `wasapi:{0.0.1.00000000}.${guid}`,
    guid,
    name: `${kind}-${guid}`,
    index: Math.abs(guid.length * 7 + kind.length),
    kind,
    isDefault: false,
    ...over,
  };
}

const ec20Render = device(EC20_RENDER, 'output', { isDefault: true });
const ec20Capture = device(EC20_CAPTURE, 'input', { isDefault: true });
const headsetMic = device(HOST_MIC, 'input');
const headsetSpeaker = device(HOST_SPEAKER, 'output');

const snapshot: RegistrySnapshot = {
  usbContainers: {
    'USB\\VID_2C7C&PID_0125&MI_05\\6&ABC&0&5': CONTAINER,
  },
  swdContainers: {
    [`{0.0.1.00000000}.${EC20_RENDER}`]: CONTAINER,
    [`{0.0.1.00000000}.${EC20_CAPTURE}`]: CONTAINER,
  },
  wasapiEndpoints: [
    {
      guid: EC20_RENDER,
      containerId: CONTAINER,
      friendlyName: 'Quectel EC20 Headset Earphone',
      state: 'active',
      flow: 'render',
    },
    {
      guid: EC20_CAPTURE,
      containerId: CONTAINER,
      friendlyName: 'Quectel EC20 Headset Microphone',
      state: 'active',
      flow: 'capture',
    },
  ],
};

const baseInputs = [ec20Capture, headsetMic];
const baseOutputs = [ec20Render, headsetSpeaker];

function plan(over: Partial<Parameters<typeof resolveEc20CallAudioPlan>[0]> = {}) {
  return resolveEc20CallAudioPlan({
    atPnpId: AT_PNP,
    snapshot,
    inputs: baseInputs,
    outputs: baseOutputs,
    hostMic: null,
    hostSpeaker: null,
    ...over,
  });
}

function expectGate(fn: () => unknown, code: string): void {
  let error: unknown = null;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect(error, `期望抛 CallAudioGateError(${code})`).toBeInstanceOf(CallAudioGateError);
  expect((error as CallAudioGateError).code).toBe(code);
}

/* ============================== 正常解析 ============================== */

describe('resolveEc20CallAudioPlan：四路显式端点', () => {
  it('EC20 两路用 WASAPI GUID；宿主耳机自动选唯一非默认端点（绝不 default）', () => {
    const p = plan();
    expect(p.remoteSpeaker).toEqual({ kind: 'guid', guid: EC20_RENDER });
    expect(p.remoteMic).toEqual({ kind: 'guid', guid: EC20_CAPTURE });
    // 宿主端点必须落成显式 id，而不是 {kind:'default'}
    expect(p.localMic).toEqual({ kind: 'id', id: headsetMic.id });
    expect(p.localSpeaker).toEqual({ kind: 'id', id: headsetSpeaker.id });
    expect(p.localMicDevice.guid).toBe(HOST_MIC);
    expect(p.localSpeakerDevice.guid).toBe(HOST_SPEAKER);
    expect(p.containerId).toBe(CONTAINER);
  });

  it('显式宿主 selector（GUID）优先于自动选择，且仍落成稳定 id', () => {
    const p = plan({
      hostMic: { kind: 'guid', guid: HOST_MIC },
      hostSpeaker: { kind: 'guid', guid: HOST_SPEAKER },
    });
    expect(p.localMic).toEqual({ kind: 'id', id: headsetMic.id });
    expect(p.localSpeaker).toEqual({ kind: 'id', id: headsetSpeaker.id });
  });

  it('宿主端点按稳定 id 显式选择', () => {
    const p = plan({
      hostMic: { kind: 'id', id: headsetMic.id },
      hostSpeaker: { kind: 'id', id: headsetSpeaker.id },
    });
    expect(p.localMicDevice.id).toBe(headsetMic.id);
    expect(p.localSpeakerDevice.id).toBe(headsetSpeaker.id);
  });
});

/* ============================== fail closed ============================== */

describe('resolveEc20CallAudioPlan：不可用一律拒绝', () => {
  it('无 AT pnpId ⇒ no-at-pnp-id', () => {
    expectGate(() => plan({ atPnpId: null }), 'no-at-pnp-id');
  });

  it('EC20 无 capture 端点 ⇒ ec20-capture-missing（禁止仅监听）', () => {
    const onlyRender: RegistrySnapshot = {
      ...snapshot,
      wasapiEndpoints: snapshot.wasapiEndpoints.filter((e) => e.flow === 'render'),
    };
    expectGate(() => plan({ snapshot: onlyRender }), 'ec20-capture-missing');
  });

  it('EC20 端点解析被拒（无音频接口）⇒ ec20-endpoint-rejected', () => {
    expectGate(
      () =>
        plan({
          snapshot: { usbContainers: {}, swdContainers: {}, wasapiEndpoints: [] },
        }),
      'ec20-endpoint-rejected',
    );
  });

  it('宿主 selector 为 OS 默认 ⇒ host-*-default（永不使用系统默认）', () => {
    expectGate(() => plan({ hostMic: { kind: 'default' } }), 'host-mic-default');
    expectGate(() => plan({ hostSpeaker: { kind: 'default' } }), 'host-speaker-default');
  });

  it('宿主 selector 仅给显示名 ⇒ host-*-label-only', () => {
    expectGate(
      () => plan({ hostMic: { label: 'Headset Microphone' } as unknown as EndpointSelector }),
      'host-mic-label-only',
    );
  });

  it('宿主 selector 指向 EC20 端点 ⇒ host-*-ec20（禁止回环）', () => {
    expectGate(
      () => plan({ hostMic: { kind: 'guid', guid: EC20_CAPTURE } }),
      'host-mic-ec20',
    );
    expectGate(
      () => plan({ hostSpeaker: { kind: 'guid', guid: EC20_RENDER } }),
      'host-speaker-ec20',
    );
  });

  it('宿主端点缺失 ⇒ host-*-missing', () => {
    expectGate(
      () => plan({ inputs: [ec20Capture], outputs: [ec20Render, headsetSpeaker] }),
      'host-mic-missing',
    );
  });

  it('宿主端点多于一个且未显式选择 ⇒ host-*-ambiguous（绝不猜）', () => {
    const secondMic = device('{HOST-MIC-2}', 'input');
    expectGate(() => plan({ inputs: [ec20Capture, headsetMic, secondMic] }), 'host-mic-ambiguous');
  });

  it('EC20 默认端点不会污染宿主候选（即使 isDefault=true）', () => {
    // 宿主无任何非默认端点：EC20 默认输入被排除后必须 missing
    expectGate(() => plan({ inputs: [ec20Capture] }), 'host-mic-missing');
  });
});

/* ============================== selectHostEndpoint 单函数 ============================== */

describe('selectHostEndpoint：显式/唯一自动选择', () => {
  it('自动选择排除默认端点与 EC20 GUID', () => {
    const picked = selectHostEndpoint(baseInputs, 'input', new Set([EC20_CAPTURE]), 'localMic');
    expect(picked.id).toBe(headsetMic.id);
  });

  it('只有默认端点时拒绝', () => {
    expectGate(
      () => selectHostEndpoint([ec20Capture], 'input', new Set([EC20_CAPTURE]), 'localMic'),
      'host-mic-missing',
    );
  });
});