/**
 * showLocalNotification 交互能力契约（EC20 CNUM + 交互式 Windows 通知卡）。
 *
 * 覆盖面（零真实 Electron/零真实库）：
 *  - 既有行为不回归：local_notification_enabled / Notification.isSupported / 点击回调；
 *  - 新 options：actions / hasReply / replyPlaceholder 透传给 Notification，
 *    onAction / onReply 绑定到 Electron 事件（新 details 形态 + 旧参数形态都兼容）；
 *  - 返回值：成功返回 Notification 实例；开关关闭/不支持/构造失败返回 null；
 *  - 一次性推送（无 onClick/options）不得多绑事件。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const hoisted = vi.hoisted(() => ({
  enabled: 'true',
  supported: true,
  throwOnConstruct: false,
  instances: [] as Array<{
    options: Record<string, unknown>;
    shown: boolean;
    handlers: Map<string, Array<(...args: unknown[]) => void>>;
    emit: (event: string, ...args: unknown[]) => void;
  }>,
}));

vi.mock('electron', () => {
  class FakeNotification {
    static isSupported(): boolean {
      return hoisted.supported;
    }
    options: Record<string, unknown>;
    shown = false;
    handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    constructor(options: Record<string, unknown>) {
      if (hoisted.throwOnConstruct) throw new Error('notification backend unavailable');
      this.options = options;
      hoisted.instances.push(this);
    }
    on(event: string, listener: (...args: unknown[]) => void): this {
      const list = this.handlers.get(event) ?? [];
      list.push(listener);
      this.handlers.set(event, list);
      return this;
    }
    show(): void {
      this.shown = true;
    }
    emit(event: string, ...args: unknown[]): void {
      for (const listener of this.handlers.get(event) ?? []) listener(...args);
    }
  }
  return {
    Notification: FakeNotification,
    app: { isPackaged: false, getAppPath: () => process.cwd() },
  };
});

vi.mock('../src/database.js', () => ({
  getSetting: (key: string, fallback?: string) =>
    key === 'local_notification_enabled' ? hoisted.enabled : fallback,
  getRulesByDevice: () => [],
}));
vi.mock('../src/db/caseService', () => ({ toEpochMs: () => 0 }));
vi.mock('../src/adb.js', () => ({ runAdbCommand: async () => ({ success: true }) }));

import { showLocalNotification } from '../src/pusher.js';

beforeEach(() => {
  hoisted.enabled = 'true';
  hoisted.supported = true;
  hoisted.throwOnConstruct = false;
  hoisted.instances.length = 0;
});

describe('showLocalNotification：既有行为', () => {
  it('local_notification_enabled=false → 不创建通知，返回 null', () => {
    hoisted.enabled = 'false';
    expect(showLocalNotification('来电', 'EC20 尾号0123：13800138000', () => {})).toBeNull();
    expect(hoisted.instances).toHaveLength(0);
  });

  it('Notification.isSupported()=false → 不创建通知，返回 null', () => {
    hoisted.supported = false;
    expect(showLocalNotification('来电', 'x')).toBeNull();
    expect(hoisted.instances).toHaveLength(0);
  });

  it('成功时返回通知实例、show() 被调用，title/body 原样', () => {
    const notif = showLocalNotification('来电', 'EC20 尾号0123：13800138000');
    expect(notif).not.toBeNull();
    expect(notif).toBe(hoisted.instances[0]);
    expect(hoisted.instances[0].shown).toBe(true);
    expect(hoisted.instances[0].options.title).toBe('来电');
    expect(hoisted.instances[0].options.body).toBe('EC20 尾号0123：13800138000');
    // 未传 options 时不注入交互键
    expect(hoisted.instances[0].options).not.toHaveProperty('actions');
    expect(hoisted.instances[0].options).not.toHaveProperty('hasReply');
  });

  it('点击回调保持原样', () => {
    const onClick = vi.fn();
    showLocalNotification('来电', 'x', onClick);
    hoisted.instances[0].emit('click');
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('构造失败 → 返回 null（不抛穿调用方）', () => {
    hoisted.throwOnConstruct = true;
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(showLocalNotification('来电', 'x')).toBeNull();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('showLocalNotification：交互 options', () => {
  it('actions / hasReply / replyPlaceholder 透传给 Notification', () => {
    const actions = [
      { type: 'button' as const, text: '接听' },
      { type: 'button' as const, text: '拒接' },
    ];
    showLocalNotification('来电', 'x', () => {}, {
      actions,
      hasReply: true,
      replyPlaceholder: '回复短信…',
    });
    const options = hoisted.instances[0].options;
    expect(options.actions).toEqual(actions);
    expect(options.hasReply).toBe(true);
    expect(options.replyPlaceholder).toBe('回复短信…');
    // 交互通知不能被默认 5s 超时吞掉：用户需要时间点「接听/拒接」或输入回复。
    expect(options.timeoutType).toBe('never');
  });

  it('onAction：新 details 形态取 details.actionIndex', () => {
    const onAction = vi.fn();
    showLocalNotification('来电', 'x', () => {}, {
      actions: [
        { type: 'button', text: '接听' },
        { type: 'button', text: '拒接' },
      ],
      onAction,
    });
    hoisted.instances[0].emit('action', { actionIndex: 1 }, 1, 0);
    expect(onAction).toHaveBeenCalledWith(1);
  });

  it('onAction：旧参数形态（无 details）也能取到索引', () => {
    const onAction = vi.fn();
    showLocalNotification('来电', 'x', () => {}, {
      actions: [{ type: 'button', text: '接听' }],
      onAction,
    });
    hoisted.instances[0].emit('action', undefined, 0);
    expect(onAction).toHaveBeenCalledWith(0);
  });

  it('onReply：新 details 形态取 details.reply', () => {
    const onReply = vi.fn();
    showLocalNotification('新短信', 'x', () => {}, { hasReply: true, onReply });
    hoisted.instances[0].emit('reply', { reply: '好的' }, '旧值');
    expect(onReply).toHaveBeenCalledWith('好的');
  });

  it('onReply：旧参数形态也能取到文本', () => {
    const onReply = vi.fn();
    showLocalNotification('新短信', 'x', () => {}, { hasReply: true, onReply });
    hoisted.instances[0].emit('reply', undefined, '旧形态回复');
    expect(onReply).toHaveBeenCalledWith('旧形态回复');
  });

  it('纯普通通知不强制常驻（不注入 timeoutType）', () => {
    showLocalNotification('新短信', 'x');
    expect(hoisted.instances[0].options).not.toHaveProperty('timeoutType');
  });

  it('未提供 onAction/onReply 时不绑定对应事件', () => {
    showLocalNotification('x', 'y');
    expect(hoisted.instances[0].handlers.has('action')).toBe(false);
    expect(hoisted.instances[0].handlers.has('reply')).toBe(false);
  });
});