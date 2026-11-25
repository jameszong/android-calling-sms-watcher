/**
 * EC20 宿主音频端点只读枚举（ec20:audioDevices）——严格 TDD（本文件先于实现）。
 *
 * 契约（P1-U2 / Nick 卡）：
 *  - 返回**宿主输入/输出端点**，每条只暴露 id / guid / name / isDefault / kind；
 *  - **只读**：只调 decibri 适配器的 listInputs/listOutputs（不开任何流）；
 *  - 适配器 lazy import decibri：模块加载/枚举失败一律收敛成
 *    `{ok:false,inputs:[],outputs:[],error}`，绝不 throw 到 IPC；
 *  - 形状唯一出处 = src/ec20/audioDevices.ts（types.d.ts type-only 转发）。
 *
 * 源码守卫（零运行时副作用）：main.js 注册通道、preload 暴露桥、types 声明。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AudioDevice } from '../../src/ec20/audioBridge';
import {
  ec20AudioDevicesFromPort,
  listEc20AudioDevices,
  projectEc20AudioDevice,
} from '../../src/ec20/audioDevices';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function dev(over: Partial<AudioDevice> = {}): AudioDevice {
  return {
    id: 'wasapi:{0.0.1.00000000}.{HOST-MIC-GUID}',
    guid: '{HOST-MIC-GUID}',
    name: '耳机麦克风',
    index: 3,
    kind: 'input',
    isDefault: false,
    ...over,
  };
}

/* ============================== 投影 ============================== */

describe('projectEc20AudioDevice：只暴露五个 IPC 字段', () => {
  it('id/guid/name/isDefault/kind 原样投影；index 等内部字段绝不跨 IPC', () => {
    const view = projectEc20AudioDevice(dev());
    expect(view).toEqual({
      id: 'wasapi:{0.0.1.00000000}.{HOST-MIC-GUID}',
      guid: '{HOST-MIC-GUID}',
      name: '耳机麦克风',
      isDefault: false,
      kind: 'input',
    });
    expect(Object.keys(view).sort()).toEqual(['guid', 'id', 'isDefault', 'kind', 'name']);
    expect(JSON.stringify(view)).not.toContain('index');
  });

  it('非 WASAPI（guid=null）如实 null；isDefault 只认 true（不把缺省说成默认）', () => {
    const view = projectEc20AudioDevice(
      dev({ guid: null, isDefault: undefined as unknown as boolean, kind: 'output' }),
    );
    expect(view.guid).toBeNull();
    expect(view.isDefault).toBe(false);
    expect(view.kind).toBe('output');
  });
});

/* ============================== 只读端口 ============================== */

describe('ec20AudioDevicesFromPort：只枚举、绝不开流', () => {
  it('按 kind 分入 inputs/outputs，且只调用 listInputs/listOutputs', () => {
    let listInputs = 0;
    let listOutputs = 0;
    let openCalls = 0;
    const port = {
      listInputs: () => {
        listInputs += 1;
        return [dev(), dev({ id: 'mic-2', guid: '{MIC-2}' })];
      },
      listOutputs: () => {
        listOutputs += 1;
        return [dev({ id: 'spk-1', guid: '{SPK-1}', name: '耳机扬声器', kind: 'output' })];
      },
      // 若实现尝试开流，这两条会立刻暴露（TypeScript 侧也不允许，行为侧双保险）
      startInput: () => {
        openCalls += 1;
        throw new Error('ec20:audioDevices 不得开输入流');
      },
      startOutput: () => {
        openCalls += 1;
        throw new Error('ec20:audioDevices 不得开输出流');
      },
    } as never;

    const envelope = ec20AudioDevicesFromPort(port);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) throw new Error(envelope.error);
    expect(envelope.inputs).toHaveLength(2);
    expect(envelope.outputs).toHaveLength(1);
    expect(envelope.outputs[0]).toMatchObject({ id: 'spk-1', kind: 'output' });
    expect(listInputs).toBe(1);
    expect(listOutputs).toBe(1);
    expect(openCalls).toBe(0);
  });

  it('设备表读取抛错 → {ok:false,inputs:[],outputs:[],error}（半数列表绝不上抛）', () => {
    const envelope = ec20AudioDevicesFromPort({
      listInputs: () => {
        throw new Error('WASAPI enumerator failed');
      },
      listOutputs: () => [],
    } as never);
    expect(envelope).toEqual({
      ok: false,
      inputs: [],
      outputs: [],
      error: 'WASAPI enumerator failed',
    });
  });
});

/* ============================== lazy 适配器 ============================== */

describe('listEc20AudioDevices：decibri 惰性适配，失败收敛不 reject', () => {
  it('端口工厂成功 → 正常信封（工厂注入，测试绝不加载 decibri 原生绑定）', async () => {
    const envelope = await listEc20AudioDevices(async () => ({
      listInputs: () => [dev()],
      listOutputs: () => [],
    }) as never);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.inputs).toHaveLength(1);
  });

  it('端口工厂失败（decibri 原生模块缺失/枚举崩）→ 失败信封，绝不 reject', async () => {
    const envelope = await listEc20AudioDevices(async () => {
      throw new Error('decibri native binding missing');
    });
    expect(envelope.ok).toBe(false);
    if (envelope.ok) return;
    expect(envelope.error).toContain('decibri native binding missing');
    expect(envelope.inputs).toEqual([]);
    expect(envelope.outputs).toEqual([]);
  });

  it('源码不在模块顶层 import decibri（必须经 createDecibriAudioPort 惰性加载）', () => {
    const src = readSrc('src/ec20/audioDevices.ts');
    expect(src).not.toMatch(/from\s+['"]decibri['"]/);
    expect(src).not.toMatch(/import\(\s*['"]decibri['"]\s*\)/);
    // 只读口：不得实例化 Microphone/Speaker
    expect(src).not.toMatch(/Microphone\.open|Speaker\.open/);
  });
});

/* ============================== IPC 五层接线守卫 ============================== */

describe('ec20:audioDevices IPC 接线守卫（main/preload/types）', () => {
  it('A. main.js 注册 ec20:audioDevices，一行委派给唯一实现', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(
      /import\s*\{[^}]*\blistEc20AudioDevices\b[^}]*\}\s*from\s*'\.\/ec20\/audioDevices'/,
    );
    expect(main).toMatch(
      /ipcMain\.handle\(\s*'ec20:audioDevices'\s*,\s*async\s*\(\s*\)\s*=>\s*listEc20AudioDevices\(\s*\)\s*\)/,
    );
  });

  it('B. preload.js 暴露 ec20AudioDevices 桥并指向 ec20:audioDevices', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20AudioDevices\s*:\s*\(\s*\)\s*=>\s*ipcRenderer\.invoke\(\s*'ec20:audioDevices'\s*\)/,
    );
  });

  it('C. types.d.ts 声明 ec20AudioDevices 且形状 type-only 转发自 src/ec20/audioDevices.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20AudioDevicesEnvelope\b[\s\S]*?\}\s*from\s*'\.\/ec20\/audioDevices'/,
    );
    expect(types).toMatch(
      /\bec20AudioDevices\s*:\s*\(\s*\)\s*=>\s*Promise<_Ec20AudioDevicesEnvelope>/,
    );
    expect(types).toMatch(/type\s+Ec20AudioDeviceView\s*=\s*_Ec20AudioDeviceView/);
  });

  it('D. main.js 的宿主端点选择是 getter：保存设置后下一次呼叫即生效（无需重连）', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(
      /get\s+hostMic\s*\(\s*\)\s*\{\s*return\s+ec20HostAudioSelector\(\s*'ec20_host_mic'\s*\)/,
    );
    expect(main).toMatch(
      /get\s+hostSpeaker\s*\(\s*\)\s*\{\s*return\s+ec20HostAudioSelector\(\s*'ec20_host_speaker'\s*\)/,
    );
    // 默认端点规则不得被改写：空值仍交给 audioRouting 的唯一候选门禁
    expect(main).toContain('ec20_host_mic');
    expect(main).toContain('ec20_host_speaker');
  });
});