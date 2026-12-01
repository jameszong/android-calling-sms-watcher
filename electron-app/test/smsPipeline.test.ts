/**
 * EC20 P1-D2：短信后处理共享管线（src/smsPipeline.ts）单测（零真机零网络零 DB）。
 *
 * 契约来源：
 *  - `DeviceMonitor._afterNewSms`（src/deviceMonitor.js）抽取为共享 `afterNewSms`，
 *    push（恒跑）/ forward（缺省 true）/ court（缺省 true）三连的**射程、顺序、
 *    载荷与文案**逐字节等价；
 *  - 全部动作依赖注入，本文件不 mock 任何生产模块 ⇒ 物理上不可能发网络/碰库/碰设备；
 *  - 任一动作失败（同步抛错或 Promise 拒绝）都只落日志、绝不外抛成 caller 异常或
 *    未处理拒绝；转发规则失败额外经注入 emitError 暴露（生产 = DeviceMonitor.emit('error')）。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  afterNewSms,
  type ForwardRuleResultRow,
  type NewSmsRow,
  type SmsPipelineDeps,
} from '../src/smsPipeline';

const SERIAL = 'R5CN90784DH';
const FIXED_CLOCK = new Date('2026-11-23T10:00:00+08:00').getTime();

/** 等到所有 microtask（三连的 then/catch 链）跑完 */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

interface Harness {
  deps: SmsPipelineDeps;
  /** 三连「被发起」的同步顺序（push/forward/court） */
  order: string[];
  pushNotification: ReturnType<typeof vi.fn>;
  forwardSmsViaRules: ReturnType<typeof vi.fn>;
  processCourtLinks: ReturnType<typeof vi.fn>;
  emitError: ReturnType<typeof vi.fn>;
  log: { error: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };
}

function makeHarness(overrides: Partial<SmsPipelineDeps> = {}): Harness {
  const order: string[] = [];
  const pushNotification = vi.fn(async () => {
    order.push('push');
    return [];
  });
  const forwardSmsViaRules = vi.fn(async () => {
    order.push('forward');
    return [] as ForwardRuleResultRow[];
  });
  const processCourtLinks = vi.fn(async () => {
    order.push('court');
    return [];
  });
  const emitError = vi.fn();
  const log = { error: vi.fn(), log: vi.fn() };
  const deps: SmsPipelineDeps = {
    pushNotification,
    forwardSmsViaRules,
    processCourtLinks,
    emitError,
    log,
    ...overrides,
  };
  return { deps, order, pushNotification, forwardSmsViaRules, processCourtLinks, emitError, log };
}

function baseRow(over: Partial<NewSmsRow> = {}): NewSmsRow {
  return {
    id: 21,
    number: '13900001111',
    content: '短信正文',
    displayTime: '2026-11-23 10:00:00',
    direction: '接收',
    ...over,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EC20 P1-D2 共享短信后处理管线：三连射程与调用顺序', () => {
  it('push 恒跑：默认射程按 push→forward→court 顺序发起，载荷键序与五字段逐字不变', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow(), h.deps);

    // 三连均为 fire-and-forget，但「发起」是同步且有序的（旧实现同一口径）
    expect(h.order).toEqual(['push', 'forward', 'court']);

    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    const [title, dict] = h.pushNotification.mock.calls[0] as [string, Record<string, unknown>];
    expect(title).toBe('💬 短信消息');
    expect(Object.keys(dict)).toEqual(['设备', '方向', '号码', '短信内容', '时间']);
    expect(dict).toEqual({
      '设备': SERIAL, // 未注入 resolveDeviceLabel ⇒ 与旧实现 resolveDeviceLabel() || serial 等价
      '方向': '接收',
      '号码': '13900001111',
      '短信内容': '短信正文',
      '时间': '2026-11-23 10:00:00',
    });
    expect(h.forwardSmsViaRules).toHaveBeenCalledWith(SERIAL, '13900001111', '短信正文');
    expect(h.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: undefined,
      direction: '接收',
    });
    await flush();
  });

  // 2026-12-01 签收回执卡：来源标记透传给法院链（EC20 live/drain 与 Android 实时适配器
  // 据此决定 receipt 开关；sync/iOS/手动不经过本管线）。
  it('meta.source 透传：live 与 drain 原样传给 processCourtLinks', async () => {
    const live = makeHarness();
    afterNewSms(SERIAL, baseRow({ source: 'live' }), live.deps);
    expect(live.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: 'live',
      direction: '接收',
    });
    await flush();

    const drain = makeHarness();
    afterNewSms(SERIAL, baseRow({ source: 'drain' }), drain.deps);
    expect(drain.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: 'drain',
      direction: '接收',
    });
    await flush();
  });

  // P1-1（2026-12-01 收口）：provider 链不区分方向，发送方向也会进法院链；
  // direction 必须原样透传，主进程适配器据此关闭自动签收（下载行为不变）。
  it('meta.direction 透传：发送方向原样传给 processCourtLinks', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ source: 'live', direction: '发送' }), h.deps);
    expect(h.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: 'live',
      direction: '发送',
    });
    await flush();
  });

  it('设备别名由注入的 resolveDeviceLabel 决定（返回空 ⇒ 回落 serial）', async () => {
    const labeled = makeHarness({ resolveDeviceLabel: () => '张三的手机' });
    afterNewSms(SERIAL, baseRow(), labeled.deps);
    expect(labeled.pushNotification.mock.calls[0][1]['设备']).toBe('张三的手机');
    await flush();

    const unlabeled = makeHarness({ resolveDeviceLabel: () => null });
    afterNewSms(SERIAL, baseRow(), unlabeled.deps);
    expect(unlabeled.pushNotification.mock.calls[0][1]['设备']).toBe(SERIAL);
    await flush();
  });

  it('forward 缺省 true；forward=false 只压转发（push/court 照跑）', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ forward: false }), h.deps);
    expect(h.order).toEqual(['push', 'court']);
    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    expect(h.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(h.processCourtLinks).toHaveBeenCalledTimes(1);
    await flush();
  });

  it('court 缺省 true；court=false 只压法院链（push/forward 照跑）', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ court: false }), h.deps);
    expect(h.order).toEqual(['push', 'forward']);
    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    expect(h.forwardSmsViaRules).toHaveBeenCalledTimes(1);
    expect(h.processCourtLinks).not.toHaveBeenCalled();
    await flush();
  });

  it('forward/court 均 false（辅助 APK 发送短信路径）仍然 push', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ forward: false, court: false }), h.deps);
    expect(h.order).toEqual(['push']);
    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    expect(h.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(h.processCourtLinks).not.toHaveBeenCalled();
    await flush();
  });

  it('push 缺省 true；push=false 只压推送（forward/court 照跑，顺序不变）', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ push: false }), h.deps);
    expect(h.order).toEqual(['forward', 'court']);
    expect(h.pushNotification).not.toHaveBeenCalled();
    expect(h.forwardSmsViaRules).toHaveBeenCalledWith(SERIAL, '13900001111', '短信正文');
    expect(h.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: undefined,
      direction: '接收',
    });
    await flush();
  });

  it('push 显式假值（null/0/空串）一律压制；仅 undefined 才视为缺省 true', async () => {
    for (const push of [null, 0, ''] as unknown as boolean[]) {
      const h = makeHarness();
      afterNewSms(SERIAL, baseRow({ push }), h.deps);
      expect(h.pushNotification).not.toHaveBeenCalled();
      expect(h.order).toEqual(['forward', 'court']);
      await flush();
    }
  });

  it('射程参数按旧实现真值判定：null/0/空串只压该跳，不得被当成缺省 true', async () => {
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({
      forward: null as unknown as boolean,
      court: 0 as unknown as boolean,
    }), h.deps);
    expect(h.order).toEqual(['push']);
    expect(h.forwardSmsViaRules).not.toHaveBeenCalled();
    expect(h.processCourtLinks).not.toHaveBeenCalled();
    await flush();
  });

  it("未知/空号码与空内容：push 显示「未知」、forward 匹配键为 ''（不伪装号码）、正文按 '' 透传", async () => {
    for (const number of ['未知', '', undefined, null]) {
      for (const content of ['', undefined, null]) {
        const h = makeHarness();
        afterNewSms(SERIAL, baseRow({ number, content }), h.deps);
        const dict = h.pushNotification.mock.calls[0][1] as Record<string, unknown>;
        expect(dict['号码']).toBe('未知');
        expect(dict['方向']).toBe('接收');
        expect(dict['短信内容']).toBe('');
        expect(h.forwardSmsViaRules).toHaveBeenCalledWith(SERIAL, '', '');
        expect(h.processCourtLinks).toHaveBeenCalledWith(21, '', SERIAL, {
          source: undefined,
          direction: '接收',
        });
        await flush();
      }
    }
  });

  it('方向/时间缺省沿用旧兜底（「未知」与 new Date().toLocaleString()）', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_CLOCK);
    const h = makeHarness();
    afterNewSms(SERIAL, baseRow({ direction: undefined, displayTime: undefined }), h.deps);
    const expectedTime = new Date().toLocaleString();
    const dict = h.pushNotification.mock.calls[0][1] as Record<string, unknown>;
    expect(dict['方向']).toBe('未知');
    expect(dict['时间']).toBe(expectedTime);
    vi.useRealTimers(); // flush 用 setImmediate，假时钟下不会触发
    await flush();
  });
});

describe('EC20 P1-D2 共享短信后处理管线：失败隔离与 emitError', () => {
  it('转发规则失败：逐规则 log + emitError 一次，消息类与旧实现逐字一致', async () => {
    const h = makeHarness({
      forwardSmsViaRules: vi.fn(async () => [
        { ruleId: 7, success: false, data: 'boom' },
        { ruleId: 8, success: true },
        { ruleId: 9, success: false, data: { code: 1 }, message: 'ignored' },
      ] as ForwardRuleResultRow[]),
    });
    afterNewSms(SERIAL, baseRow(), h.deps);
    await flush();

    expect(h.emitError).toHaveBeenCalledTimes(2);
    const first = h.emitError.mock.calls[0][0] as Error;
    expect(first).toBeInstanceOf(Error);
    expect(first.message).toBe('转发规则 #7 失败: boom');
    // 对象载荷走 JSON.stringify（旧实现 typeof data === 'object' 分支）
    const second = h.emitError.mock.calls[1][0] as Error;
    expect(second.message).toBe('转发规则 #9 失败: {"code":1}');
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] Forward rule 7 failed:`, 'boom');
    expect(h.log.log).toHaveBeenCalledWith(`[${SERIAL}] Forward rule 8: OK`);
    expect(h.log.error).not.toHaveBeenCalledWith(
      expect.stringContaining('SMS forward error'),
      expect.anything(),
    );
  });

  it('非对象 data 时优先 message（message 为空才 String(data)）', async () => {
    const h = makeHarness({
      forwardSmsViaRules: vi.fn(async () => [
        { ruleId: 11, success: false, data: 'raw', message: 'human' },
        { ruleId: 12, success: false, data: 'raw', message: '' },
      ] as ForwardRuleResultRow[]),
    });
    afterNewSms(SERIAL, baseRow(), h.deps);
    await flush();
    expect((h.emitError.mock.calls[0][0] as Error).message).toBe('转发规则 #11 失败: human');
    expect((h.emitError.mock.calls[1][0] as Error).message).toBe('转发规则 #12 失败: raw');
  });

  it('forwardSmsViaRules 整体拒绝：被捕获只 log、不抛给调用方、不影响 push/court', async () => {
    const h = makeHarness({
      forwardSmsViaRules: vi.fn(async () => {
        throw new Error('fwd down');
      }),
    });
    expect(() => afterNewSms(SERIAL, baseRow(), h.deps)).not.toThrow();
    await flush();
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] SMS forward error:`, 'fwd down');
    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    expect(h.processCourtLinks).toHaveBeenCalledTimes(1);
    expect(h.emitError).not.toHaveBeenCalled();
  });

  it('法院链拒绝：被捕获只 log、不抛给调用方、不影响 push/forward', async () => {
    const h = makeHarness({
      processCourtLinks: vi.fn(async () => {
        throw new Error('court down');
      }),
    });
    expect(() => afterNewSms(SERIAL, baseRow(), h.deps)).not.toThrow();
    await flush();
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] Court PDF processing error:`, 'court down');
    expect(h.pushNotification).toHaveBeenCalledTimes(1);
    expect(h.forwardSmsViaRules).toHaveBeenCalledTimes(1);
  });

  it('push 拒绝：被捕获只 log，forward/court 照走（push 不阻断后两跳）', async () => {
    const h = makeHarness({
      pushNotification: vi.fn(async () => {
        throw new Error('push down');
      }),
    });
    expect(() => afterNewSms(SERIAL, baseRow(), h.deps)).not.toThrow();
    await flush();
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] Push SMS notification error:`, 'push down');
    expect(h.order).toEqual(['forward', 'court']);
  });

  it('依赖同步抛错也不外抛：三连各自兜底、互不阻断', async () => {
    const h = makeHarness({
      pushNotification: vi.fn(() => {
        throw new Error('push sync');
      }),
      forwardSmsViaRules: vi.fn(() => {
        throw new Error('fwd sync');
      }),
      processCourtLinks: vi.fn(() => {
        throw new Error('court sync');
      }),
    });
    expect(() => afterNewSms(SERIAL, baseRow(), h.deps)).not.toThrow();
    await flush();
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] Push SMS notification error:`, 'push sync');
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] SMS forward error:`, 'fwd sync');
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] Court PDF processing error:`, 'court sync');
  });

  it('emitError 自身抛错不外抛（不得变成未处理拒绝）', async () => {
    const h = makeHarness({
      forwardSmsViaRules: vi.fn(async () => [{ ruleId: 7, success: false, data: 'boom' }]),
      emitError: vi.fn(() => {
        throw new Error('listener exploded');
      }),
    });
    expect(() => afterNewSms(SERIAL, baseRow(), h.deps)).not.toThrow();
    await flush();
    // 旧实现里 emit 抛错同样落进 forward 的 .catch，不升级为未处理拒绝
    expect(h.log.error).toHaveBeenCalledWith(`[${SERIAL}] SMS forward error:`, 'listener exploded');
    expect(h.processCourtLinks).toHaveBeenCalledTimes(1);
  });

  it('logSerial 只决定日志前缀（生产传 this.serial）；三连入参仍用本轮 serial', async () => {
    const h = makeHarness({ logSerial: 'THIS-SERIAL' });
    h.pushNotification.mockRejectedValueOnce(new Error('down'));
    afterNewSms(SERIAL, baseRow(), h.deps);
    await flush();
    expect(h.log.error).toHaveBeenCalledWith('[THIS-SERIAL] Push SMS notification error:', 'down');
    expect((h.pushNotification.mock.calls[0][1] as Record<string, unknown>)['设备']).toBe(SERIAL);
    expect(h.forwardSmsViaRules).toHaveBeenCalledWith(SERIAL, '13900001111', '短信正文');
    expect(h.processCourtLinks).toHaveBeenCalledWith(21, '短信正文', SERIAL, {
      source: undefined,
      direction: '接收',
    });
  });
});

describe('EC20 P1-D2 共享短信后处理管线：依赖边界守卫', () => {
  it('不得 import 设备/采集基础设施（防 EC20 反向依赖 adb/deviceMonitor）', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(path.resolve(here, '../src/smsPipeline.ts'), 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);
    const banned = [
      './deviceMonitor',
      './adb',
      './deviceIdentity',
      './syncManager',
      './callAudioService',
      './scrcpyRunner',
      './bootstrap',
    ];
    for (const spec of specifiers) {
      for (const base of banned) {
        const hit = spec === base || spec === `${base}.js` || spec.startsWith(`${base}/`);
        expect(hit, `禁止依赖 ${base}（实际 import ${spec}）`).toBe(false);
      }
    }
    expect(source).not.toMatch(/\brequire\s*\(/);
  });
});