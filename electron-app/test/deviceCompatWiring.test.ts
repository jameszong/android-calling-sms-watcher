/**
 * L-A 五层接线守卫（读源码 readFileSync，教训 D7-4/6B：只钉纯函数会漏接线断裂）。
 * 面：IPC 链五层逐层在位；事件 union 主/声明两侧字节等价；类型形状单一出处不手抄；
 * 诚实文案/MIUI 目录常量全仓唯一；轮询 kick 两个调用点在位；红线残留检查。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../src');
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), 'utf8');

const mainSrc = read('main.js');
const preloadSrc = read('preload.js');
const typesSrc = read('types.d.ts');
const monitorSrc = read('deviceMonitor.js');
const serviceSrc = read('callAudio/callAudioService.ts');
const bootSrc = read('callAudio/bootstrap.ts');

/** 全 src 递归文面（含 .vue），用于「唯一出处」计数 */
function allSrcFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
    }
  };
  walk(SRC);
  return out;
}
const FILES = allSrcFiles();
function countInSrc(needle: string): Array<{ rel: string; n: number }> {
  const hits: Array<{ rel: string; n: number }> = [];
  for (const f of FILES) {
    const n = f.endsWith('.map') ? 0 : read(path.relative(SRC, f).split(path.sep).join('/')).split(needle).length - 1;
    if (n > 0) hits.push({ rel: path.relative(SRC, f).split(path.sep).join('/'), n });
  }
  return hits;
}

describe('device:capabilities IPC 五层链', () => {
  it('main.js：注册 + 探测注入 + 适配器唯一包装点', () => {
    expect(mainSrc).toContain("ipcMain.handle('device:capabilities'");
    expect(mainSrc).toContain('capabilityProbe: probeDeviceCompat,');
    expect(mainSrc).toContain('makeRunAdbProbeAdapter(runAdbCommand)');
    expect(mainSrc).toContain('getCapabilities'); // 通道读监控实例的缓存口
  });
  it('preload.js：桥接行逐字在位', () => {
    expect(preloadSrc).toContain(
      "deviceCapabilities: (input) => ipcRenderer.invoke('device:capabilities', input),",
    );
  });
  it('types.d.ts：成员 + import type 转发（形状不手抄）', () => {
    expect(typesSrc).toContain('DeviceCapabilities as _DeviceCapabilities');
    expect(typesSrc).toContain('deviceCapabilities: (input: { target: string; refresh?: boolean })');
    expect(typesSrc).toContain('{ ok: true; capabilities: _DeviceCapabilities } | { ok: false; error: string }');
    expect(typesSrc).not.toContain('interface DeviceCapabilities'); // 禁手抄形状
  });
  it('deviceMonitor：getCapabilities 实现 + _ensureCapabilities 缓存口', () => {
    expect(monitorSrc).toContain('async getCapabilities({ refresh = false } = {})');
    expect(monitorSrc).toContain('getSharedCompatCache');
  });
});

describe('L-A 行为接线在源码现场（不是只活在测试里）', () => {
  it('deviceMonitor kick 两个调用点：start 首通道 + poll 恢复', () => {
    expect(monitorSrc).toContain('this._kickCapabilityProbe();');
    expect(monitorSrc).toContain('this._kickCapabilityProbe(serial);');
    expect(monitorSrc).toContain("this._capabilityUnsupported('sms')");
    expect(monitorSrc).toContain("this._capabilityUnsupported('mms')");
    expect(monitorSrc).toContain("this._capabilityUnsupported('calls')");
  });
  it('callAudio 闸：事件 union + reason 常量 + 每 serial 一次告知集在位', () => {
    expect(serviceSrc).toContain("| { type: 'unsupported'; serial: string; reason: string }");
    expect(serviceSrc).toContain('CALL_AUDIO_UNSUPPORTED_MIUI_REASON');
    expect(serviceSrc).toContain('_unsupportedNoticeSent');
    expect(serviceSrc).toContain('this._callAudioCapabilityBlocked(serial)');
  });
  it('bootstrap 注入 deviceCapabilities 端口（评审轮 P2：只等不发起——走缓存 waitInflight）', () => {
    expect(bootSrc).toContain('async deviceCapabilities(serial: string)');
    expect(bootSrc).toContain('getSharedCompatCache');
    expect(bootSrc).toContain('waitInflight');
    expect(bootSrc).not.toContain('probeDeviceCapabilities'); // 端口直发探测已拆除（arm 热路径禁发起新 adb）
  });
  it('评审轮 P1：arm 纪元三闸在源码现场（递增点 + 闸前快照 + 闸后复核）', () => {
    expect(serviceSrc).toContain('this.armIdleEpoch.set(serial, (this.armIdleEpoch.get(serial) ?? 0) + 1);');
    expect(serviceSrc).toContain('const epochAtGate = this.armIdleEpoch.get(serial) ?? 0;');
    expect(serviceSrc).toContain('(this.armIdleEpoch.get(serial) ?? 0) !== epochAtGate');
  });
  it('评审轮 P2：monitor 热路径保鲜续探接线在位（peek 落空即 kick，非只活在测试里）', () => {
    expect(monitorSrc).toContain('this._maintainCapabilityProbe();');
    const cacheSrc = read('deviceCompatCache.ts');
    expect(cacheSrc).toContain('async waitInflight(');
  });
  it('types.d.ts 事件 union 同步收录 unsupported（主/声明两侧字节等价）', () => {
    expect(typesSrc).toContain("| { type: 'unsupported'; serial: string; reason: string }");
  });
});

describe('B2 辅助 APK 接线（2026-11-13，五层链之外的后端三处）', () => {
  const syncSrc = read('syncManager.js');
  const helperSrc = read('helper/helperClient.ts');
  const probeSrc = read('deviceCompatProbe.ts');
  it('main.js：helperQueries 组装在位并注入 startPhysicalDevice（注册点零逻辑：只绑适配器）', () => {
    expect(mainSrc).toContain("from './helper/helperClient'");
    expect(mainSrc).toContain('const helperQueries = {');
    expect(mainSrc).toContain('queryHelperSms(serial, sinceId, deviceCompatProbeRunAdb, opts)');
    expect(mainSrc).toContain('helperQueries,'); // 注入监控启动（与 capabilityProbe 同列）
  });
  it('deviceMonitor：路由三点在位（sms 轮询先 helper 后 L-A；calls 收尾 helper；syncAllHistory 组装）', () => {
    expect(monitorSrc).toContain("this._helperReads('sms')");
    expect(monitorSrc).toContain("this._helperReads('calls')");
    expect(monitorSrc).toContain('await this.checkSmsViaHelper(serial)');
    expect(monitorSrc).toContain('await this.fetchAndSaveCallLogViaHelper(serial)');
    expect(monitorSrc).toContain('const helper = this._helperSyncOptions(capsForHelper);');
    expect(monitorSrc).toContain('...(helper ? { helper } : {})');
    // helper 启用时禁 notif 双链：helper 失败分支不得回落通知栏（谓词文件里无 checkSmsViaNotification 调用）
    const helperSmsBlock = monitorSrc.slice(
      monitorSrc.indexOf('async checkSmsViaHelper'),
      monitorSrc.indexOf('async fetchAndSaveCallLogViaHelper'),
    );
    expect(helperSmsBlock).not.toContain('checkSmsViaNotification');
  });
  it('syncManager：按类启用 + helper: 前缀唯一出处在编排层（两处 batch 各一）', () => {
    expect(syncSrc).toContain("typeof this.helper.querySms === 'function'");
    expect(syncSrc).toContain("typeof this.helper.queryCalls === 'function'");
    expect(syncSrc.split("'helper:' + row._id").length - 1).toBe(2); // sms/calls 各一，不再多
  });
  it('deviceCompatProbe：probeHelper 每轮取证并送进 decide', () => {
    expect(probeSrc).toContain("import { probeHelper } from './helper/helperClient'");
    expect(probeSrc).toContain('const helper = await probeHelper(trimmed, runAdb)');
    expect(probeSrc).toMatch(/\n\s*helper,\n\s*checkedAt/);
  });
  it('helperClient 契约常量与 B1 APK 逐字一致；写端点严禁（只读红线：文件内不得出现 insert/delete/update 命令词）', () => {
    expect(helperSrc).toContain("'com.zongxin.androidphonemonitor.helper'");
    expect(helperSrc).toContain("'com.zongxin.androidphonemonitor.helper.exports'");
    expect(helperSrc).toContain("['shell', 'pm', 'path', HELPER_PACKAGE]");
    expect(helperSrc).not.toMatch(/content', '(insert|delete|update)/);
    expect(helperSrc).not.toContain('pm grant'); // 开通道归手机端，工具零变更类命令
    // authority 字面量全仓唯一（住 helperClient.ts；deviceMonitor/syncManager 不抄 URI）
    const hits = countInSrc('helper.exports');
    expect(hits.map((h) => h.rel).sort()).toEqual(['helper/helperClient.ts']);
  });
  it('判定唯一出处：providerOk/overlay 只住 deviceCompat.ts；historyReadViaHelper 消费点=deviceMonitor', () => {
    expect(monitorSrc).toContain('historyReadViaHelper');
    // SyncManager 不做能力判定：不碰 caps/helper 证据（providerOk 字样只许出现在解释性注释）
    expect(syncSrc).not.toContain('caps.helper');
    expect(syncSrc).not.toContain('.providerOk');
    expect(monitorSrc).not.toContain('providerOk === true'); // 消费侧不重抄判据（overlay 蕴含于谓词）
  });
});

describe('红线残留扫描（全 src 文面唯一性）', () => {
  it('MIUI 诚实文案：实现侧唯一出处=callAudioService.ts 常量；types.d.ts 只许 JSDoc 引用（禁第二实现拷贝）', () => {
    // L-C 评审 P1-2 后新串（不含「（M1）」后缀）；types.d.ts JSDoc 仍旧措辞——新串是其子串，
    // 计数形态不变；JSDoc 刷新归 L-C 前端卡（types.d.ts 由 Mary 在途），本卡只钉实现侧干净。
    const hits = countInSrc('工具直采不可用，已切换 MIUI 系统录音导入');
    expect([...hits].sort((a, b) => a.rel.localeCompare(b.rel))).toEqual([
      { rel: 'callAudio/callAudioService.ts', n: 1 },
      { rel: 'types.d.ts', n: 1 },
    ]);
    expect(serviceSrc).not.toContain('工具直采不可用，已切换 MIUI 系统录音导入（M1）'); // 实现侧里程碑后缀已摘
    const typesLine = typesSrc.split('\n').find((l) => l.includes('工具直采不可用'));
    expect(typesLine?.trim().startsWith('*')).toBe(true); // 文档引用非代码
  });
  it('MIUI 录音目录字面量只住在 miuiRecorder.ts（M1 冻结语义），probe 走常量复用', () => {
    const hits = countInSrc('/storage/emulated/0/MIUI/sound_recorder/call_rec');
    expect(hits).toEqual([{ rel: 'callAudio/miuiRecorder.ts', n: 1 }]);
  });
  it('deviceCompat.ts 无 repairable 字段（唯一命中=禁令注释否定式，钉住豁免面）', () => {
    const compatSrc = read('deviceCompat.ts');
    expect(compatSrc.split('repairable').length - 1).toBe(1);
    const line = compatSrc.split('\n').find((l) => l.includes('repairable'));
    expect(line).toContain('没有'); // 声明「没有 repairable 字段」的注释，不是字段本身
    expect(compatSrc).not.toMatch(/repairable\s*[?:]/); // 禁任何形式的字段/类型成员
  });
  it('src 全仓无 pm grant 实际调用（命中=两处禁令注释：deviceCompat.ts + L-C display 头注，钉住豁免面）', () => {
    const hits = countInSrc('pm grant');
    expect([...hits].sort((a, b) => a.rel.localeCompare(b.rel))).toEqual([
      { rel: 'deviceCompat.ts', n: 1 },
      { rel: 'rendererUtil/deviceCompatDisplay.ts', n: 1 },
    ]);
    const line = read('deviceCompat.ts').split('\n').find((l) => l.includes('pm grant'));
    expect(line).toContain('没有'); // 否定式声明，不是调用点
    const dispLine = read('rendererUtil/deviceCompatDisplay.ts').split('\n').find((l) => l.includes('pm grant'));
    expect(dispLine?.trim().startsWith('*')).toBe(true); // 头注释禁令引用非代码
    expect(dispLine).toContain('不得承诺');
  });  it('L-C 接线落地：deviceCapabilities 引用只许住 stores/devices.ts（组件仍 0＝「组件不直调 IPC」红线不变）', () => {
    const frontend = FILES.filter(
      (f) => f.includes(`${path.sep}components${path.sep}`) || f.includes(`${path.sep}stores${path.sep}`),
    );
    let consumers = 0;
    for (const f of frontend) {
      const rel = f.split(path.sep).slice(-2).join('/');
      const src = fs.readFileSync(f, 'utf8');
      if (rel === 'stores/devices.ts') {
        expect(src).toContain('deviceCapabilities'); // L-C 唯一消费者（envelope 直用 + refresh 透传）
        consumers += 1;
      } else {
        expect(src, `deviceCapabilities 泄漏进 ${rel}`).not.toContain('deviceCapabilities');
      }
    }
    expect(consumers).toBe(1); // 前端消费面确有且仅有一处，别退回空扫描
  });
  it('评审轮 P2：设备够不着口径唯一（特征正则只住 miuiRecorder.ts，probe 复用 import 禁复刻）', () => {
    const miuiSrc = read('callAudio/miuiRecorder.ts');
    const probeSrc = read('deviceCompatProbe.ts');
    expect(miuiSrc).toContain('export function looksDeviceError');
    expect(probeSrc).toContain("looksDeviceError } from './callAudio/miuiRecorder'");
    expect(probeSrc).toContain('looksDeviceError(r.output)');
    // 特征正则全仓只许出现一次（曾两处逐字节复刻＝改一处漏一处的地雷）
    const hits = countInSrc("not found|device offline|unauthorized|no devices");
    expect(hits).toEqual([{ rel: 'callAudio/miuiRecorder.ts', n: 1 }]);
  });
});
