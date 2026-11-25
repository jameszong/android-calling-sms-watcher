/**
 * EC20 Windows 通知点击兜底（P1-U2 / Nick 卡）——严格 TDD（本文件先于实现）。
 *
 * 背景（用户真机反馈）：Windows Toast 在部分机器上不派发 action/reply 回调，
 * 点通知本体也无反应。兜底契约：
 *  - 点击通知 → 主窗口 restore/show/focus + 广播 `ec20:notification-click`
 *    （{kind:'call'|'sms', number, displayName}），渲染层据 kind 打开 dock/横幅；
 *  - **绝不自动接听**：点击只是导航，接听/拒接仍是用户的显式动作；
 *  - 既有能力零删除：短信内联回复（hasReply/onReply→sendSms）与来电按钮
 *    （actions/onAction→answer/reject）全部保留。
 *
 * 源码守卫（零运行时副作用）：main.js / preload.js / types.d.ts 三层。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildEc20NotificationClickPayload } from '../../src/ec20/notificationClick';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ============================== 载荷纯函数 ============================== */

describe('buildEc20NotificationClickPayload：唯一载荷形状', () => {
  it('call/sms 两 kind 原样保留，号码/显示名去首尾空白', () => {
    expect(
      buildEc20NotificationClickPayload('call', ' 13800138000 ', ' EC20 尾号0123 '),
    ).toEqual({ kind: 'call', number: '13800138000', displayName: 'EC20 尾号0123' });
    expect(buildEc20NotificationClickPayload('sms', '13900139000', '办公室模块')).toEqual({
      kind: 'sms',
      number: '13900139000',
      displayName: '办公室模块',
    });
  });

  it('缺失/非字符串 → 空串（绝不产生 undefined/对象穿透 IPC）', () => {
    expect(buildEc20NotificationClickPayload('call', undefined, null)).toEqual({
      kind: 'call',
      number: '',
      displayName: '',
    });
    expect(
      buildEc20NotificationClickPayload('sms', 123 as unknown as string, {} as unknown as string),
    ).toEqual({ kind: 'sms', number: '', displayName: '' });
  });
});

/* ============================== main.js 通知点击接线 ============================== */

describe('main.js：通知点击 → 聚焦 + ec20:notification-click（绝无自动接听）', () => {
  it('点击兜底 helper 聚焦主窗口并广播通知点击载荷', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('function focusMainWindowForEc20NotificationClick');
    expect(start, '缺少通知点击兜底 helper').toBeGreaterThanOrEqual(0);
    const end = main.indexOf('\n}', start);
    expect(end).toBeGreaterThan(start);
    const block = main.slice(start, end);

    expect(block).toContain('mainWindow.restore()');
    expect(block).toContain('mainWindow.show()');
    expect(block).toContain('mainWindow.focus()');
    expect(block).toContain('sendToRenderer(');
    expect(block).toContain("'ec20:notification-click'");
    expect(block).toContain('buildEc20NotificationClickPayload');
    // 导航兜底绝不接听
    expect(block).not.toMatch(/answerCall|rejectCall|answer\(\)/);
  });

  it('来电通知：按钮动作保留（接听/拒接），点击回调追加 kind=call 兜底事件', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('createCall:');
    const end = main.indexOf('onInboundError:', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = main.slice(start, end);

    // 既有按钮动作保留
    expect(block).toContain('actions');
    expect(block).toContain("'接听'");
    expect(block).toContain("'拒接'");
    expect(block).toMatch(/onAction\s*:/);
    expect(block).toMatch(/ec20Service\.answerCall\(\)/);
    expect(block).toMatch(/ec20Service\.rejectCall\(\)/);
    // 点击兜底（Toast 不派发 action 时仍能引导用户）
    expect(block).toMatch(/focusMainWindowForEc20NotificationClick\(\s*'call'/);
    expect(block).toMatch(/displayName/);
    expect(block).toMatch(/number/);
  });

  it('新短信通知：内联回复保留（onReply→sendSms），点击回调追加 kind=sms 兜底事件', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('onNewInboundSms:');
    const end = main.indexOf('emitError:', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const block = main.slice(start, end);

    // 既有内联回复保留
    expect(block).toContain('hasReply');
    expect(block).toContain('replyPlaceholder');
    expect(block).toMatch(/onReply\s*:/);
    expect(block).toMatch(/ec20Service\.sendSms\(/);
    expect(block).toMatch(/destination:\s*event\.number/);
    // 点击兜底：带发件号码与显示名
    expect(block).toMatch(/focusMainWindowForEc20NotificationClick\(\s*'sms'/);
    expect(block).toContain('event.number');
    expect(block).toContain('event.displayName');
  });
});

/* ============================== preload / types 两层 ============================== */

describe('preload.js / types.d.ts：onEc20NotificationClick 订阅桥', () => {
  it('preload 暴露 onEc20NotificationClick，返回反订阅函数（T15a 同口径）', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(/onEc20NotificationClick\s*:\s*\(callback\)\s*=>\s*\{/);
    expect(preload).toContain("ipcRenderer.on('ec20:notification-click', listener)");
    expect(preload).toMatch(
      /return\s*\(\)\s*=>\s*ipcRenderer\.removeListener\('ec20:notification-click',\s*listener\)/,
    );
  });

  it('types.d.ts 声明 onEc20NotificationClick，形状 type-only 转发自 src/ec20/notificationClick.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20NotificationClickPayload\b[\s\S]*?\}\s*from\s*'\.\/ec20\/notificationClick'/,
    );
    expect(types).toMatch(
      /onEc20NotificationClick\s*:\s*\(\s*callback:\s*\(\s*data:\s*_Ec20NotificationClickPayload\s*\)\s*=>\s*void\s*\)\s*=>\s*\(\)\s*=>\s*void/,
    );
    expect(types).toMatch(/type\s+Ec20NotificationClickPayload\s*=\s*_Ec20NotificationClickPayload/);
  });
});