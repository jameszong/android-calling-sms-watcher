/**
 * T7c-push-limit：pusher.js「网络体被渠道队列包装」的行为单测。
 *
 * 方法选择（任务书二选一，此处显式声明）：pusher 的队列是**模块级、不注入 sleep**
 * ⇒ 采用 **vi.useFakeTimers()** 方案（Vitest 缺省连 Date 一起 fake；pushRateLimit
 * 默认 sleep/now 在调用时才读全局，因此对模块级队列生效）。
 * before/afterEach 把假时钟整体拨快 10 分钟做「跨用例冷却」——模块级队列的间隔记账
 * 不随测试文件内用例切换而重置，冷却保证每条用例第一个任务都不等待（确定性）。
 *
 * 与任务书的偏差（代码为准）：任务书写「全局 fetch 假件」，但实际只有
 * sendTelegramDocument 走 fetch；sendWecomWebhook/sendWecomApi/sendTelegramMessage/
 * sendWecomSmartSheet 全走 httpPost（node:https/node:http.request）⇒ 网络假件做成
 * node:https + node:http（自造 EventEmitter 微对象）与 fetch（stubGlobal）两套。
 *
 * 红线：零真网络（URL 全 example.invalid，假件无 IO）；零真等待（全 fake timers）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** node:https / node:http.request 假件：记录发起时刻（Date.now）与 URL，微任务里回响应 */
const http = vi.hoisted(() => {
  const state = {
    starts: [] as number[],
    urls: [] as string[],
    body: '{"errcode":0,"code":200,"ok":true}',
  };
  const makeRequest = (_label: string) => (url: unknown, _opts: unknown, cb: (res: unknown) => void) => {
    state.starts.push(Date.now());
    state.urls.push(String((url as URL).href ?? url));
    const resHandlers: Record<string, Array<(chunk?: string) => void>> = {};
    const req = {
      on: (_evt: string, _h: unknown) => req,
      write: (_data: unknown) => undefined,
      destroy: () => undefined,
      end: () => {
        cb({
          on: (evt: string, h: (chunk?: string) => void) => {
            (resHandlers[evt] ??= []).push(h);
          },
        });
        queueMicrotask(() => {
          for (const h of resHandlers.data ?? []) h(state.body);
          for (const h of resHandlers.end ?? []) h();
        });
      },
    };
    return req;
  };
  return { state, makeRequest };
});

/** settings KV 假件（database.js getSetting 的取值源，逐用例重置） */
const settings = vi.hoisted(() => ({ values: {} as Record<string, string> }));

/** node:fs 假件（sendTelegramDocument 的读取门禁：任务 I 起走异步 readFile） */
const fsFlags = vi.hoisted(() => ({ exists: true }));

/** 全局 fetch 假件：记录发起时刻与 URL */
const tgFetch = vi.hoisted(() => ({
  calls: [] as Array<{ at: number; url: string }>,
}));

vi.mock('node:https', () => ({ default: { request: http.makeRequest('https') } }));
vi.mock('node:http', () => ({ default: { request: http.makeRequest('http') } }));
vi.mock('electron', () => ({
  Notification: class {
    static isSupported() { return false; }
    on() { /* noop */ }
    show() { /* noop */ }
  },
  app: { isPackaged: false, getAppPath: () => '/' },
}));
vi.mock('../src/database.js', () => ({
  getSetting: (key: string, def = '') => settings.values[key] ?? def,
  getRulesByDevice: () => [],
}));
vi.mock('../src/db/caseService', () => ({
  toEpochMs: () => 1725000000000,
}));
vi.mock('../src/adb.js', () => ({
  runAdbCommand: async () => ({ success: false, output: '' }),
}));
/**
 * node:fs 假件：任务 I 起 pusher 只剩 `fs.promises.readFile`（存在性由 ENOENT 给出，
 * 旧 existsSync 探测已删）。fsFlags.exists=false 时按 ENOENT 拒绝，覆盖「文件不存在」分支。
 */
vi.mock('node:fs', () => ({
  default: {
    promises: {
      readFile: async () => {
        if (!fsFlags.exists) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        return new Uint8Array([1, 2, 3]);
      },
    },
  },
}));

import * as pusher from '../src/pusher.js';

function resetNetLog() {
  http.state.starts.length = 0;
  http.state.urls.length = 0;
  tgFetch.calls.length = 0;
}

/**
 * 跨用例「冷却」：模块级队列的 lastStart 记账不随用例切换重置，且 vi.useFakeTimers()
 * 每轮把假时钟重新锚回真实当前时刻（上一用例在测试内推进的几百毫秒假时间会「倒挂」）。
 * 解法：每个用例把系统时间再单调前移 10 分钟（≫ 最大间隔 500ms + 单用例内假时间推进
 * ≲2s），保证每条用例第一个任务 waitMs ≤ 0、立即发起（断言才有确定性）。
 */
const COOL_BASE_MS = 1_760_000_000_000;
const COOL_STEP_MS = 10 * 60 * 1000;
let coolAccumMs = 0;

beforeEach(() => {
  vi.useFakeTimers();
  coolAccumMs += COOL_STEP_MS;
  vi.setSystemTime(new Date(COOL_BASE_MS + coolAccumMs));
  resetNetLog();
  settings.values = {};
  fsFlags.exists = true;
  vi.stubGlobal('fetch', async (url: unknown) => {
    tgFetch.calls.push({ at: Date.now(), url: String(url) });
    return { json: async () => ({ ok: true }) };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// 1. wecomWebhook 渠道（300ms）
// ---------------------------------------------------------------------------
describe('sendWecomWebhook 队列包装（wecomWebhook 300ms）', () => {
  it('并发 2 次：严格按提交序，第二次恰在第一次开始 300ms 后发起', async () => {
    const p1 = pusher.sendWecomWebhook('https://example.invalid/hook/first', 't1', { a: 1 });
    const p2 = pusher.sendWecomWebhook('https://example.invalid/hook/second', 't2', { b: 2 });
    await vi.advanceTimersByTimeAsync(0);
    expect(http.state.starts).toHaveLength(1);      // 第二条还在等间隔，网络未发起
    expect(http.state.urls[0]).toContain('first');  // FIFO：先提交先发
    await vi.advanceTimersByTimeAsync(299);
    expect(http.state.starts).toHaveLength(1);      // 差 1ms 都不放行
    await vi.advanceTimersByTimeAsync(1);
    expect(http.state.starts).toHaveLength(2);
    expect(http.state.urls[1]).toContain('second');
    expect(http.state.starts[1] - http.state.starts[0]).toBe(300);
    expect(await p1).toEqual({ success: true, message: '发送成功' });
    expect(await p2).toEqual({ success: true, message: '发送成功' });
  });

  it('缺配置早退不进队列：零网络、不占间隔（下一条只等真实发送的 300ms）', async () => {
    const p1 = pusher.sendWecomWebhook('https://example.invalid/hook/a', 't', { x: 1 });
    await vi.advanceTimersByTimeAsync(0);
    const firstStart = http.state.starts[0];
    const rMissing = await pusher.sendWecomWebhook('', 't', { x: 2 });
    expect(rMissing).toEqual({ success: false, message: 'Webhook URL 未配置' });
    expect(http.state.starts).toHaveLength(1);      // 早退没碰网络
    const p3 = pusher.sendWecomWebhook('https://example.invalid/hook/b', 't', { x: 3 });
    await vi.advanceTimersByTimeAsync(299);
    expect(http.state.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.state.starts).toHaveLength(2);
    // 若早退也占了队列/间隔，这条会被推到 ~600ms；恰为 300 ⇒ 记账里根本没有它
    expect(http.state.starts[1] - firstStart).toBe(300);
    await Promise.all([p1, p3]);
  });
});

// ---------------------------------------------------------------------------
// 2. wecomApi 渠道（500ms）—— 同步增量突发的主受灾路径
// ---------------------------------------------------------------------------
describe('sendWecomApi 队列包装（wecomApi 500ms）', () => {
  it('并发 2 次：串行、间隔恰 500ms、返回形状不变 {success,data}', async () => {
    const p1 = pusher.sendWecomApi('1', 'sec', 'n', 'corp', 'msg-one', ['u']);
    const p2 = pusher.sendWecomApi('1', 'sec', 'n', 'corp', 'msg-two', ['u']);
    await vi.advanceTimersByTimeAsync(0);
    expect(http.state.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(499);
    expect(http.state.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.state.starts).toHaveLength(2);
    expect(http.state.starts[1] - http.state.starts[0]).toBe(500);
    expect(await p1).toEqual({ success: true, data: { errcode: 0, code: 200, ok: true } });
    expect(await p2).toEqual({ success: true, data: { errcode: 0, code: 200, ok: true } });
  });
});

// ---------------------------------------------------------------------------
// 3. telegram 渠道（300ms）：文本（httpPost）与 PDF（fetch）共用同一队列
// ---------------------------------------------------------------------------
describe('telegram 渠道共用（300ms）', () => {
  it('早退不进队列：缺 token/缺文件 ⇒ 零 fetch、零 http', async () => {
    const r1 = await pusher.sendTelegramMessage('', '', 't', {});
    expect(r1).toEqual({ success: false, message: 'Bot Token 或 Chat ID 未配置' });
    fsFlags.exists = false;
    const r2 = await pusher.sendTelegramDocument('token', '123', '/tmp/gone.pdf');
    expect(r2.success).toBe(false);
    expect(r2.message).toContain('文件不存在');
    expect(http.state.starts).toHaveLength(0);
    expect(tgFetch.calls).toHaveLength(0);
  });

  it('消息(httpPost) + 文档(fetch) 并发：同一队列串行，第二次恰 300ms 后', async () => {
    const pMsg = pusher.sendTelegramMessage('token', '123', '标题', { a: 1 });
    const pDoc = pusher.sendTelegramDocument('token', '123', '/tmp/x.pdf');
    await vi.advanceTimersByTimeAsync(0);
    expect(http.state.starts).toHaveLength(1);
    expect(tgFetch.calls).toHaveLength(0);          // 文档排在消息后面（共用渠道）
    await vi.advanceTimersByTimeAsync(300);
    expect(tgFetch.calls).toHaveLength(1);
    // 跨两种网络实现比较开始时刻 ⇒ 证明同一只队列在管
    expect(tgFetch.calls[0].at - http.state.starts[0]).toBe(300);
    expect(await pMsg).toEqual({ success: true, message: '发送成功' });
    expect(await pDoc).toEqual({ success: true, message: '发送成功' });
  });
});

// ---------------------------------------------------------------------------
// 4. smartSheet 渠道（500ms）+ isSmartSheetConfigured 单一出处
//    （sendWecomSmartSheet 未导出，经导出的包装 pushHearingToWecom 观察）
// ---------------------------------------------------------------------------
describe('pushHearingToWecom（smartSheet 500ms 渠道）/ isSmartSheetConfigured', () => {
  const hearing = {
    id: 1,
    hearing_time: '2026-09-20 09:00:00',
    court_name: '示例法院',
    case_number: '（2026）京0105民初1号',
  };

  it('isSmartSheetConfigured 两态：settings 空⇒false，非空⇒true', () => {
    expect(pusher.isSmartSheetConfigured()).toBe(false);
    settings.values = { wecom_smartsheet_webhook: 'https://example.invalid/sheet' };
    expect(pusher.isSmartSheetConfigured()).toBe(true);
  });

  it('缺配置早退：返回「未配置」原消息、零网络、不占间隔', async () => {
    settings.values = { wecom_smartsheet_webhook: 'https://example.invalid/sheet' };
    const p1 = pusher.pushHearingToWecom(hearing);
    await vi.advanceTimersByTimeAsync(0);
    expect(http.state.starts).toHaveLength(1);
    const firstStart = http.state.starts[0];

    settings.values = {}; // 中途清空配置
    const rMiss = await pusher.pushHearingToWecom(hearing);
    expect(rMiss).toEqual({ success: false, message: '未配置企微智能表格 webhook' });
    expect(http.state.starts).toHaveLength(1);      // 早退未发起网络、未占队列

    settings.values = { wecom_smartsheet_webhook: 'https://example.invalid/sheet' };
    const p3 = pusher.pushHearingToWecom(hearing);
    await vi.advanceTimersByTimeAsync(499);
    expect(http.state.starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http.state.starts).toHaveLength(2);
    expect(http.state.starts[1] - firstStart).toBe(500);
    expect(await p1).toEqual({ success: true, message: '推送成功' });
    expect(await p3).toEqual({ success: true, message: '推送成功' });
  });

  it('数据为空早退同样不进队列', async () => {
    const r = await pusher.pushHearingToWecom(null);
    expect(r).toEqual({ success: false, message: '数据为空' });
    expect(http.state.starts).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 5. pushNotification 远程路由（⑤a H 裁决，行为变更 B-1；三态 + 缺失/空/旧值兜底）
//    双渠道均有配置时观察 notification_type 的路由效果；本地通知分支不在此路径。
// ---------------------------------------------------------------------------
describe('pushNotification 远程路由（notification_type 实际生效，⑤a）', () => {
  const BOTH = {
    wecom_webhook: 'https://example.invalid/hook/route',
    tg_bot_token: 'token',
    tg_chat_id: '123',
  };

  async function runOnce(notificationType: string | undefined) {
    settings.values = { ...BOTH };
    if (notificationType !== undefined) settings.values.notification_type = notificationType;
    const results = await pusher.pushNotification('标题', { a: 1 });
    await vi.advanceTimersByTimeAsync(0);
    return results;
  }

  it("'WeCom' → 仅企微：TG 端点零发起，results 只含 WeCom", async () => {
    const results = await runOnce('WeCom');
    expect(http.state.urls.some((u) => u.includes('api.telegram.org'))).toBe(false);
    expect(http.state.urls.some((u) => u.includes('/hook/route'))).toBe(true);
    expect(results.map((r) => r.channel)).toEqual(['WeCom']);
  });

  it("'Telegram' → 仅 TG：webhook 端点零发起，results 只含 Telegram", async () => {
    const results = await runOnce('Telegram');
    expect(http.state.urls.filter((u) => u.includes('/hook/route'))).toHaveLength(0);
    expect(http.state.urls.some((u) => u.includes('api.telegram.org'))).toBe(true);
    expect(results.map((r) => r.channel)).toEqual(['Telegram']);
  });

  it("'None' → 不远程推：零网络发起、results 为空", async () => {
    const results = await runOnce('None');
    expect(http.state.starts).toHaveLength(0);
    expect(results).toEqual([]);
  });

  const FALLBACK: Array<[string | undefined, string]> = [
    [undefined, '键缺失（从未保存过的旧库）'],
    ['', '空串'],
    ['Local', '其他旧值（未知枚举）'],
    ['wecom', '小写非枚举值（精确匹配，不误伤兜底）'],
  ];
  it.each(FALLBACK)('%s → 兜底=全推已配置（旧行为零突变）', async (type, _label) => {
    const results = await runOnce(type);
    expect(results.map((r) => r.channel).sort()).toEqual(['Telegram', 'WeCom']);
    expect(http.state.urls.some((u) => u.includes('/hook/route'))).toBe(true);
    expect(http.state.urls.some((u) => u.includes('api.telegram.org'))).toBe(true);
  });

  it("路由只影响渠道选择：'WeCom' 且企微未配置 → 零发起零结果（不因路由新增发送）", async () => {
    settings.values = { notification_type: 'WeCom', tg_bot_token: 't', tg_chat_id: '1' };
    const results = await pusher.pushNotification('标题', {});
    expect(http.state.starts).toHaveLength(0);
    expect(results).toEqual([]);
  });
});
