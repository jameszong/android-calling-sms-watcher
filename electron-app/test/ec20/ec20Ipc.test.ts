/**
 * EC20 IPC 接线守卫（P1-S1 补齐 ec20:list，2026-11-23；形制同 test/appInfoIpc.test.ts）。
 *
 * 源码守卫（零运行时副作用：只读源码文本，无网络/无设备/无 DB）：
 *  A. src/ec20/status.ts 是 Ec20DeviceView / Ec20DeviceListEnvelope 的唯一出处，
 *     且视图结构只有脱敏 IMEI（无裸 imei 字段）；
 *  B. src/ec20/service.ts 暴露 listDevices() 且 store 端口带 list（注入单口）；
 *  C. src/main.js 注册 ec20:status / ec20:reconnect / ec20:list 三条通道，
 *     并挂 powerMonitor 'resume' → 服务唤醒（P1-2）；
 *  D. src/preload.js 暴露 ec20Status / ec20Reconnect / ec20List 桥并指向对应通道；
 *  E. src/types.d.ts 声明三个成员且经 type-only 转发自 src/ec20/status.ts
 *     （不手抄字段，防漂移；同 _AppInfoEnvelope 先例）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ec20DeviceListEnvelope } from '../../src/ec20/service';
import type { Ec20DeviceRow } from '../../src/ec20/store';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('EC20 IPC 接线守卫（ec20:status / ec20:reconnect / ec20:list）', () => {
  it('A. status.ts 是 Ec20DeviceView / Ec20DeviceListEnvelope 唯一出处，视图无裸 imei', () => {
    const src = readSrc('src/ec20/status.ts');
    expect(src).toMatch(/export\s+interface\s+Ec20DeviceView\b/);
    expect(src).toMatch(/export\s+type\s+Ec20DeviceListEnvelope\b/);

    const block = /export\s+interface\s+Ec20DeviceView\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(block, 'Ec20DeviceView 结构体缺失').not.toBe('');
    expect(block).toContain('imeiMasked');
    // 裸 imei 字段（imei: ...）绝不允许出现在对外视图里
    expect(block).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);
  });

  it('B. service 暴露 listDevices()，store 端口带 list（注入单口，不散落 SQL）', () => {
    const src = readSrc('src/ec20/service.ts');
    expect(src).toMatch(/listDevices\s*\(\s*\)\s*:/);
    const port = /export\s+interface\s+Ec20DeviceStorePort\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(port, 'Ec20DeviceStorePort 缺失').not.toBe('');
    expect(port).toMatch(/\blist\s*\(\s*\)\s*:/);
  });

  it('C. main.js 注册三条 ec20 通道 + powerMonitor resume 唤醒', () => {
    const main = readSrc('src/main.js');
    for (const channel of ['ec20:status', 'ec20:reconnect', 'ec20:list']) {
      expect(main, `缺少 ipcMain.handle('${channel}')`).toContain(`ipcMain.handle('${channel}'`);
    }
    // P1-2：睡眠恢复必须主动重新枚举（COM 栈重建），且调用永不 throw 的服务方法
    expect(main).toContain("powerMonitor.on('resume'");
    expect(main).toMatch(/ec20Service\.wake\(\)/);
  });

  it('D. preload.js 三个桥各自指向对应通道', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(/ec20Status\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:status'\)/);
    expect(preload).toMatch(/ec20Reconnect\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:reconnect'\)/);
    expect(preload).toMatch(/ec20List\s*:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('ec20:list'\)/);
  });

  it('E. types.d.ts 三个成员齐备且 type-only 转发自 src/ec20/status.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20DeviceView\b[\s\S]*?\}\s*from\s*'\.\/ec20\/status'/,
    );
    expect(types).toMatch(/\bec20Status\s*:\s*\(\)\s*=>\s*Promise<_Ec20StatusEnvelope>/);
    expect(types).toMatch(/\bec20Reconnect\s*:\s*\(\)\s*=>\s*Promise<_Ec20ReconnectResult>/);
    expect(types).toMatch(/\bec20List\s*:\s*\(\)\s*=>\s*Promise<_Ec20DeviceListEnvelope>/);
    // 渲染层全局别名（U1 直接消费，不手抄字段）
    expect(types).toMatch(/type\s+Ec20DeviceView\s*=\s*_Ec20DeviceView/);
  });
});

/* ============================== P1-S2a P1-4：EC20 转发默认关闭红线 ============================== */

describe('EC20 转发默认关闭（lcm.npaicu.cn 代理待用户裁决）', () => {
  it('main.js 只在 ec20_forward_enabled 显式为 true 时启用 EC20 转发', () => {
    const main = readSrc('src/main.js');
    // 缺省 false；不得出现无条件 forwardEnabled: true
    expect(main).toMatch(
      /forwardEnabled\s*:\s*getSetting\(\s*'ec20_forward_enabled'\s*,\s*'false'\s*\)\s*===\s*'true'/,
    );
    expect(main).not.toMatch(/forwardEnabled\s*:\s*true\b/);
  });
});

/* ============================== 2026-11-25 SIM 身份 / 手工本机号码 IPC ============================== */

describe('EC20 SIM 身份 IPC（ec20:simPhoneSet）与脱敏形状守卫', () => {
  it('Ec20Status / Ec20DeviceView 只带 masked 身份 + phoneSource，不含完整 iccid/imsi/simKey', () => {
    const src = readSrc('src/ec20/status.ts');
    const statusBlock =
      /export\s+interface\s+Ec20Status\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(statusBlock, 'Ec20Status 缺失').not.toBe('');
    expect(statusBlock).toContain('phoneSource');
    expect(statusBlock).toContain('simIdentity');
    expect(statusBlock).not.toMatch(/\b(?:iccid|imsi|simKey|sim_key)\s*:/);

    const viewBlock =
      /export\s+interface\s+Ec20DeviceView\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(viewBlock, 'Ec20DeviceView 缺失').not.toBe('');
    expect(viewBlock).toContain('phoneSource');
    expect(viewBlock).toContain('simIdentity');
    expect(viewBlock).not.toMatch(/\b(?:iccid|imsi|simKey|sim_key)\s*:/);
  });

  it('main.js 注册 ec20:simPhoneSet（服务委派 + 信封兜底；不写 settings.ec20_phone_number）', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain("ipcMain.handle('ec20:simPhoneSet'");
    const code = main
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
    // 注释里可以提到该键（解释“不写”），但可执行代码绝不许出现
    expect(code).not.toContain('ec20_phone_number');
  });

  it('preload.js 暴露 ec20SimPhoneSet 桥并指向 ec20:simPhoneSet', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20SimPhoneSet\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:simPhoneSet',\s*input\)/,
    );
  });

  it('types.d.ts 声明 ec20SimPhoneSet 且信封 type-only 转发自 service.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?Ec20SimPhoneSetResult\s+as\s+_Ec20SimPhoneSetResult[\s\S]*?\}\s*from\s*'\.\/ec20\/service'/,
    );
    expect(types).toMatch(
      /ec20SimPhoneSet\s*:\s*\(input:\s*_Ec20SimPhoneSetInput\)\s*=>\s*Promise<_Ec20SimPhoneSetResult>/,
    );
  });
});

/* ============================== P1-S1 polish：服务缺席仍可列设备 ============================== */

const OFFLINE_IMEI = '861234567890123';
/** 持久化设备行（last_seen_ms 是历史值 ⇒ 当前离线；离线不是隐藏它的理由）。 */
const offlineRow: Ec20DeviceRow = {
  imei: OFFLINE_IMEI,
  display_name: 'EC20 尾号0123',
  phone_number: null,
  iccid: null,
  firmware: null,
  last_at_port: 'COM17',
  last_seen_ms: 111,
  created_ms: 1,
  updated_ms: 1,
  enabled: 1,
  record_enabled: 1,
};
/** 期望的脱敏视图（尾 4 位；完整 IMEI 绝不出现）。 */
const offlineView = {
  imeiMasked: '***********0123',
  displayName: 'EC20 尾号0123',
  phoneNumber: null,
  phoneSource: null,
  simIdentity: null,
  firmware: null,
  lastAtPort: 'COM17',
  lastSeenMs: 111,
  enabled: true,
  recordingEnabled: true,
} as const;

describe('ec20:list 服务缺席回退（P1-S1 polish）', () => {
  it('service=null（构造失败/已停止）仍返回持久化离线设备，且 JSON 无裸 IMEI', () => {
    let listCalls = 0;
    const store = {
      list: () => {
        listCalls += 1;
        return [offlineRow];
      },
    };
    const envelope = ec20DeviceListEnvelope(null, store);
    expect(listCalls).toBe(1);
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) throw new Error(`期望 ok:true，实际：${envelope.error}`);
    expect(envelope.devices).toEqual([offlineView]);
    const wire = JSON.stringify(envelope);
    expect(wire).not.toContain(OFFLINE_IMEI);
    expect(wire).toContain('***********0123');
  });

  it('service 在时沿用 service.listDevices（不读回退 store）', () => {
    const service = { listDevices: () => [offlineView] };
    const store = {
      list: () => {
        throw new Error('服务在时不得走回退 store');
      },
    };
    expect(ec20DeviceListEnvelope(service, store)).toEqual({ ok: true, devices: [offlineView] });
  });

  it('store 读取失败 → {ok:false,devices:[],error}（不回半份列表）', () => {
    const store = {
      list: () => {
        throw new Error('database is locked');
      },
    };
    expect(ec20DeviceListEnvelope(null, store)).toEqual({
      ok: false,
      devices: [],
      error: 'database is locked',
    });
  });

  it('main.js 的 ec20:list 经 ec20DeviceListEnvelope(ec20Service) 收敛（源码守卫）', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/import\s*\{[^}]*\bec20DeviceListEnvelope\b[^}]*\}\s*from\s*'\.\/ec20\/service'/);
    expect(main).toMatch(
      /ipcMain\.handle\('ec20:list',\s*async\s*\(\)\s*=>\s*ec20DeviceListEnvelope\(ec20Service\)\)/,
    );
  });
});
/* ============================== P1-S2c：全局新短信事件接线守卫 ============================== */

describe('EC20 ec20:sms-arrived 接线守卫（P1-S2c）', () => {
  it('A. main.js 装配 onNewInboundSms，只把 live 事件发到所有窗口（历史补收不推）', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain('onNewInboundSms');
    expect(main).toContain("webContents.send('ec20:sms-arrived'");
    // historical=true（CMGL 排空/重连补收）不得跨 IPC 触发全局横幅
    expect(main).toMatch(/historical/);
    // 载荷字段齐备（smsId/number/preview/time/displayName/deviceIdMasked）
    for (const key of ['smsId', 'number', 'preview', 'time', 'displayName', 'deviceIdMasked']) {
      expect(main, `ec20:sms-arrived 载荷缺少 ${key}`).toContain(`${key}:`);
    }
  });

  it('B. preload.js 暴露 onEc20SmsArrived，指向通道并返回反订阅函数', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(/onEc20SmsArrived\s*:\s*\(callback\)\s*=>\s*\{/);
    expect(preload).toContain("ipcRenderer.on('ec20:sms-arrived', listener)");
    expect(preload).toMatch(
      /return\s*\(\)\s*=>\s*ipcRenderer\.removeListener\('ec20:sms-arrived',\s*listener\)/,
    );
  });

  it('C. types.d.ts 声明 onEc20SmsArrived，形状 type-only 转发自 src/ec20/smsInbound.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20SmsArrivedPayload\b[\s\S]*?\}\s*from\s*'\.\/ec20\/smsInbound'/,
    );
    expect(types).toMatch(
      /onEc20SmsArrived\s*:\s*\(callback:\s*\(data:\s*_Ec20SmsArrivedPayload\)\s*=>\s*void\)\s*=>\s*\(\)\s*=>\s*void/,
    );
    // 渲染层全局别名（后续 U 卡直接消费，不手抄字段）
    expect(types).toMatch(/type\s+Ec20SmsArrivedPayload\s*=\s*_Ec20SmsArrivedPayload/);
  });
});

/* ==================== Windows 本地通知接线（来电 + 新短信） ==================== */

/**
 * 用户要求「来电/来短信时用 Windows 推送」。通知出口只有一个
 * pusher.showLocalNotification（内部已尊重 local_notification_enabled）：
 *  - 来电：控制器 onIncomingCall → 主进程装配处弹「来电」；
 *  - 新短信：既有 onNewInboundSms 的 live 分支弹通知（historical 仍早退）；
 *  - 点击通知聚焦主窗口；绝不自动接听。
 */
describe('EC20 Windows 本地通知接线守卫（来电 + 新短信）', () => {
  it('A. createCall 装配 onIncomingCall → showLocalNotification("来电") + 点击聚焦，且不自动接听', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('createCall:');
    const end = main.indexOf('onInboundError:', start);
    expect(start, '缺少 createCall 装配').toBeGreaterThanOrEqual(0);
    expect(end, '缺少 createCall 块结束锚点').toBeGreaterThan(start);
    const block = main.slice(start, end);

    expect(block).toMatch(/onIncomingCall\s*:/);
    expect(block, '来电通知必须走 showLocalNotification（统一尊重本地通知开关）').toContain(
      'showLocalNotification',
    );
    expect(block).toContain("'来电'");
    expect(block).toMatch(/displayName/);
    expect(block).toMatch(/number/);
    // P1-U2：聚焦逻辑收口到通知点击兜底 helper（Toast 不派发 action 时的 fallback），
    // 聚焦行为本身仍必须存在（helper 内断言）。
    expect(block).toMatch(/focusMainWindowForEc20NotificationClick\(\s*'call'/);
    const clickHelper = main.slice(
      main.indexOf('function focusMainWindowForEc20NotificationClick'),
      main.indexOf('\n}', main.indexOf('function focusMainWindowForEc20NotificationClick')),
    );
    expect(clickHelper).toMatch(/mainWindow\.show\(\)/);
    expect(clickHelper).toMatch(/mainWindow\.focus\(\)/);
    // 交互式通知（本卡）：接听/拒接两个按钮，动作只经 onAction 触发
    expect(block).toContain('actions');
    expect(block).toContain("'接听'");
    expect(block).toContain("'拒接'");
    expect(block).toMatch(/onAction\s*:/);
    expect(block).toMatch(/ec20Service\.answerCall\(\)/);
    expect(block).toMatch(/ec20Service\.rejectCall\(\)/);
    // 通知只是提醒：不得在回调里接听
    expect(block).not.toMatch(/\.answer\(\)/);
  });

  it('B. onNewInboundSms（live only）弹本地通知（设备/号码/预览），historical 仍早退且应用内事件保留', () => {
    const main = readSrc('src/main.js');
    const start = main.indexOf('onNewInboundSms:');
    const end = main.indexOf('emitError:', start);
    expect(start, '缺少 onNewInboundSms 装配').toBeGreaterThanOrEqual(0);
    expect(end, '缺少 onNewInboundSms 块结束锚点').toBeGreaterThan(start);
    const block = main.slice(start, end);

    // 历史补收（启动/重连排空）不得弹通知
    expect(block).toMatch(/if\s*\(!event\s*\|\|\s*event\.historical\)\s*return;/);
    expect(block).toContain('showLocalNotification');
    for (const key of ['displayName', 'number', 'preview']) {
      expect(block, `本地通知正文缺少 event.${key}`).toContain(`event.${key}`);
    }
    // P1-U2：点击兜底同样收口到 helper（聚焦+导航事件），并带发件号码/显示名。
    expect(block).toMatch(/focusMainWindowForEc20NotificationClick\(\s*'sms'/);
    const helperStart = main.indexOf('function focusMainWindowForEc20NotificationClick');
    const clickHelper = main.slice(helperStart, main.indexOf('\n}', helperStart));
    expect(clickHelper).toMatch(/mainWindow\.show\(\)/);
    expect(clickHelper).toMatch(/mainWindow\.focus\(\)/);
    // 交互式回复（本卡）：内联输入框，回复只经 onReply → sendSms 发出
    expect(block).toContain('hasReply');
    expect(block).toContain('replyPlaceholder');
    expect(block).toMatch(/onReply\s*:/);
    expect(block).toMatch(/ec20Service\.sendSms\(/);
    expect(block).toMatch(/destination:\s*event\.number/);
    // 既有应用内事件不得被通知替换
    expect(block).toContain("webContents.send('ec20:sms-arrived'");
  });

  it('C. 通知路径日志不含完整 IMEI / 短信正文（脱敏红线）', () => {
    const main = readSrc('src/main.js');
    for (const [startAnchor, endAnchor] of [
      ['onNewInboundSms:', 'emitError:'],
      ['createCall:', 'onInboundError:'],
    ] as const) {
      const start = main.indexOf(startAnchor);
      const end = main.indexOf(endAnchor, start);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      const block = main.slice(start, end);
      const logLines = block
        .split('\n')
        .filter((line) => /console\.(log|warn|error)/.test(line));
      for (const line of logLines) {
        expect(line, `通知路径日志泄露完整 IMEI：${line}`).not.toMatch(/ctx\.imei|\.imei\b/);
        expect(line, `通知路径日志泄露短信正文：${line}`).not.toMatch(/event\.(preview|content|text)\b/);
      }
    }
  });
});

/* ==================== showLocalNotification 交互扩展（单一通知出口） ==================== */

describe('showLocalNotification 交互 options 源码守卫', () => {
  it('pusher.js 接受 options（actions/hasReply/replyPlaceholder/onAction/onReply）并返回通知', () => {
    const pusher = readSrc('src/pusher.js');
    expect(pusher).toMatch(/function\s+showLocalNotification\s*\(\s*title\s*,\s*body\s*,\s*onClick\s*,\s*options/);
    for (const key of ['actions', 'hasReply', 'replyPlaceholder', 'onAction', 'onReply']) {
      expect(pusher, `pusher.js 缺少 options.${key}`).toContain(key);
    }
    // 既有开关与点击行为保留
    expect(pusher).toContain("getSetting('local_notification_enabled', 'true')");
    expect(pusher).toContain('Notification.isSupported()');
    expect(pusher).toMatch(/notif\.on\('click'/);
    expect(pusher).toMatch(/return\s+notif\b/);
  });

  it('pusher.d.ts 同步声明交互 options 与返回类型（不手抄 Electron 内部形状）', () => {
    const dts = readSrc('src/pusher.d.ts');
    expect(dts).toMatch(/interface\s+LocalNotificationOptions\b/);
    for (const key of ['actions', 'hasReply', 'replyPlaceholder', 'onAction', 'onReply']) {
      expect(dts, `pusher.d.ts 缺少 ${key}`).toContain(key);
    }
    expect(dts).toMatch(/showLocalNotification\s*\([\s\S]*?options\?:\s*LocalNotificationOptions[\s\S]*?\)\s*:/);
  });
});

/* ============================== P1-S2b：ec20:smsSend 接线守卫 ============================== */

describe('EC20 ec20:smsSend 接线守卫（P1-S2b）', () => {
  it('A. main.js 注册 ec20:smsSend，经服务收敛且 try/catch 绝不把异常抛进 IPC', () => {
    const main = readSrc('src/main.js');
    expect(main).toContain("ipcMain.handle('ec20:smsSend'");
    expect(main).toMatch(/ec20Service\.sendSms\(/);
    expect(main).toMatch(/createSmsSendFailureResult\(/);
    const start = main.indexOf("ipcMain.handle('ec20:smsSend'");
    const block = main.slice(start, start + 900);
    expect(block).toMatch(/try\s*\{/);
    expect(block).toMatch(/catch\s*\(/);
  });

  it('B. main.js 装配出站控制器：D1 store 适配 + addSms + pushNotification；不接转发/法院链', () => {
    const main = readSrc('src/main.js');
    expect(main).toMatch(/createOutboundSms\s*:/);
    expect(main).toMatch(/createSmsOutboundController\(/);
    expect(main).toMatch(/createEc20OutboxStoreAdapter\(\s*\)/);
    expect(main).toMatch(/insertSms\s*:\s*addSms/);
    const start = main.indexOf('createOutboundSms');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = main.indexOf('onOutboundError', start);
    expect(end).toBeGreaterThan(start);
    const block = main.slice(start, end);
    expect(block).toContain('pushNotification');
    // 出站短信只跑 push：转发（lcm.npaicu.cn 代理）与法院链均不得接线
    expect(block).not.toContain('forwardSmsViaRules');
    expect(block).not.toContain('processCourtLinks');
  });

  it('C. preload.js 暴露 ec20SmsSend 桥并指向 ec20:smsSend', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20SmsSend\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:smsSend',\s*input\)/,
    );
  });

  it('D. types.d.ts 声明 ec20SmsSend，形状 type-only 转发自 src/ec20/smsOutbound.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(
      /import\s+type\s*\{[\s\S]*?\bEc20SmsSendInput\b[\s\S]*?\bEc20SmsSendResult\b[\s\S]*?\}\s*from\s*'\.\/ec20\/smsOutbound'/,
    );
    expect(types).toMatch(
      /ec20SmsSend\s*:\s*\(input:\s*_Ec20SmsSendInput\)\s*=>\s*Promise<_Ec20SmsSendResult>/,
    );
    // 渲染层全局别名（U2 直接消费，不手抄字段）
    expect(types).toMatch(/type\s+Ec20SmsSendInput\s*=\s*_Ec20SmsSendInput/);
    expect(types).toMatch(/type\s+Ec20SmsSendResult\s*=\s*_Ec20SmsSendResult/);
  });
});
