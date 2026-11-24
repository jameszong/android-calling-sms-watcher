/**
 * EC20 P1-S3a 通话 IPC 接线守卫（源码守卫：零运行时副作用）。
 *
 * 五层契约：
 *  A. src/ec20/callTypes.ts 是通话状态/信封/动作入参的唯一出处，且视图不含完整 IMEI；
 *  B. service.ts 暴露 getCallState / dialCall / answerCall / rejectCall / hangupCall，
 *     并按 createCall 工厂在 ready 装配、teardown dispose、URC 派发；
 *  C. main.js 注册 ec20:callState / ec20:callDial / ec20:callAnswer / ec20:callReject /
 *     ec20:callHangup，全部 try/catch 收敛（绝不 reject），且不在主进程拼 ATD；
 *  D. preload.js 暴露五个桥并指向对应通道；
 *  E. types.d.ts 声明五个成员且 type-only 转发自 src/ec20/callTypes.ts；
 *  F. call* 模块不得 import ADB/deviceMonitor/syncManager/callAudioService/scrcpyRunner/bootstrap，
 *     不得出现 lcm.npaicu.cn（架构宪法第 1 条）。
 *
 * 本卡无 UI：不得在 main/preload 里 import .vue/渲染层 store。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CHANNELS = [
  ['ec20:callState', 'getCallState'],
  ['ec20:callDial', 'dialCall'],
  ['ec20:callAnswer', 'answerCall'],
  ['ec20:callReject', 'rejectCall'],
  ['ec20:callHangup', 'hangupCall'],
] as const;

describe('A. callTypes.ts 是通话形状唯一出处', () => {
  it('定义 state/envelope/action/result/dial input，且视图无裸 IMEI', () => {
    const src = readSrc('src/ec20/callTypes.ts');
    expect(src).toMatch(/export\s+interface\s+Ec20CallStateView\b/);
    expect(src).toMatch(/export\s+type\s+Ec20CallStateEnvelope\b/);
    expect(src).toMatch(/export\s+type\s+Ec20CallActionResult\b/);
    expect(src).toMatch(/export\s+interface\s+Ec20CallDialInput\b/);
    expect(src).toMatch(/export\s+interface\s+Ec20CallController\b/);

    const block = /export\s+interface\s+Ec20CallStateView\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(block, 'Ec20CallStateView 结构体缺失').not.toBe('');
    expect(block).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);
  });
});

describe('B. service.ts 生命周期与动作面', () => {
  it('服务接口暴露五个通话方法', () => {
    const src = readSrc('src/ec20/service.ts');
    for (const [, method] of CHANNELS) {
      expect(src, `缺少 ${method}`).toMatch(new RegExp(`${method}\\s*\\(`));
    }
  });

  it('createCall 工厂在 ready 装配、teardown dispose、URC 派发到通话控制器', () => {
    const src = readSrc('src/ec20/service.ts');
    expect(src).toMatch(/createCall\??\s*:/);
    expect(src).toMatch(/attachCall\s*\(/);
    expect(src).toMatch(/detachCall\s*\(/);
    // URC 必须同时派发给通话控制器（不能只给入站短信）
    expect(src).toMatch(/handleUrc\(e\)/);
    const onUrcBlock = src.slice(src.indexOf('onUrc:'), src.indexOf('const outcome = await runInitSequence'));
    expect(onUrcBlock).toContain('callCtl.handleUrc(e)');
    expect(onUrcBlock).toContain('smsCtl.handleUrc(e)');
  });
});

describe('C. main.js 五通道 + 注入式控制器', () => {
  it('注册五条通道，均经服务方法且 try/catch 收敛', () => {
    const main = readSrc('src/main.js');
    for (const [channel, method] of CHANNELS) {
      expect(main, `缺少 ipcMain.handle('${channel}')`).toContain(`ipcMain.handle('${channel}'`);
      const start = main.indexOf(`ipcMain.handle('${channel}'`);
      const block = main.slice(start, start + 900);
      expect(block, `${channel} 未委派 ${method}`).toContain(`ec20Service.${method}(`);
      expect(block, `${channel} 缺少 try/catch`).toMatch(/try\s*\{/);
      expect(block, `${channel} 缺少 catch`).toMatch(/catch\s*\(/);
    }
  });

  it('main.js 装配 createCall 控制器（D1 store + 录音 store/io + 音频端点）', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/createCall\s*:/);
    expect(main).toMatch(/createEc20CallController\(/);
    expect(main).toMatch(/createEc20CallStoreAdapter\(/);
    expect(main).toMatch(/createEc20CallRecordingStoreAdapter\(/);
    expect(main).toMatch(/createEc20CallRecordingIo\(/);
    // 号码校验/AT 拼接只在控制器，主进程不得拼 ATD
    expect(main).not.toMatch(/['"`]ATD[^'"`]*['"`]/);
    // 本卡无 UI
    expect(main).not.toMatch(/from\s+['"][^'"]*\.vue['"]/);
  });
});

describe('D. preload.js 五个桥', () => {
  it('每个桥指向对应通道', () => {
    const preload = readSrc('src/preload.js');
    const bridges = [
      ['ec20CallState', 'ec20:callState'],
      ['ec20CallDial', 'ec20:callDial'],
      ['ec20CallAnswer', 'ec20:callAnswer'],
      ['ec20CallReject', 'ec20:callReject'],
      ['ec20CallHangup', 'ec20:callHangup'],
    ] as const;
    for (const [bridge, channel] of bridges) {
      expect(preload, `缺少 ${bridge}`).toContain(bridge);
      expect(preload, `${bridge} 未指向 ${channel}`).toContain(`'${channel}'`);
    }
  });
});

describe('E. types.d.ts 五成员 + type-only 转发', () => {
  it('声明五个成员且从 callTypes 转发', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/from\s*'\.\/ec20\/callTypes'/);
    expect(types).toMatch(/ec20CallState\s*:\s*\(\)\s*=>\s*Promise<_Ec20CallStateEnvelope>/);
    expect(types).toMatch(
      /ec20CallDial\s*:\s*\(input:\s*Ec20CallDialInput\)\s*=>\s*Promise<_Ec20CallActionResult>/,
    );
    expect(types).toMatch(/ec20CallAnswer\s*:\s*\(\)\s*=>\s*Promise<_Ec20CallActionResult>/);
    expect(types).toMatch(/ec20CallReject\s*:\s*\(\)\s*=>\s*Promise<_Ec20CallActionResult>/);
    expect(types).toMatch(/ec20CallHangup\s*:\s*\(\)\s*=>\s*Promise<_Ec20CallActionResult>/);
  });
});

describe('F. 边界守卫：禁 import / 禁转发代理', () => {
  const files = [
    'src/ec20/callTypes.ts',
    'src/ec20/callState.ts',
    'src/ec20/callController.ts',
    'src/ec20/audioRouting.ts',
    'src/ec20/registrySnapshot.ts',
    'src/ec20/reconcile.ts',
  ];

  it('call* 模块不 import 手机采集/录音状态机（不得形成横向耦合）', () => {
    for (const rel of files) {
      const src = readSrc(rel);
      // 只看 import/require 目标（注释里说明「不得 import 什么」是允许的）
      const imports = [...src.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g)].map(
        (m) => m[1],
      );
      for (const target of imports) {
        expect(target, `${rel} 不得 import ${target}`).not.toMatch(
          /(^|\/)(adb(\.js)?|deviceMonitor|syncManager|callAudioService|asrQueue|scrcpyRunner|bootstrap)(\.js)?$/,
        );
      }
    }
  });

  it('不得出现 lcm.npaicu.cn 或第三方转发代理', () => {
    for (const rel of files) {
      expect(readSrc(rel)).not.toContain('lcm.npaicu.cn');
    }
  });
});

describe('G. P1-1 ASR 接线 / P1-3 退出有界 / P1-4 启动对账', () => {
  it('onRecordingFinalized 调既有 callAudioTranscribe(recordingId)（EC20 不 import callAudioService）', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('onRecordingFinalized:');
    expect(start, '缺少 onRecordingFinalized 钩子').toBeGreaterThanOrEqual(0);
    const block = main.slice(start, start + 800);
    expect(block, '封存后必须入既有 ASR 队列').toContain('callAudioTranscribe(recordingId)');
    expect(block, '不得把手机录音状态机拉进 EC20 链路').not.toContain('callAudioService');
    // 队列只在 controller 判定 finalized（frames>0）后回调；失败/空录音的断言见 callController.test。
    expect(block).toContain('recordingId');
  });

  it('startEc20Service 启动时执行崩溃对账（非终态 calls / EC20 capturing 录音认领）', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('function startEc20Service(');
    const end = main.indexOf('function stopEc20Service(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = main.slice(start, end);
    expect(block).toContain('reconcileEc20CrashState(');
  });

  it('before-quit 等待 EC20 有界收尾并设 5s 总上限', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/stopEc20Service\s*\(/);
    // 总预算 ≤5s（技术方案 §5-11）；Promise.race 保证永不吊死退出
    expect(main).toMatch(/EC20_SHUTDOWN_BUDGET_MS\s*=\s*5_000/);
    expect(main).toMatch(/Promise\.race\(/);
  });
});