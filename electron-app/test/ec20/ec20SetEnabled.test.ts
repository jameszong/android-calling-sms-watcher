/**
 * EC20 设备管理「连接开关」后端契约（2026-11-25）。
 *
 * 用户要求：在设备管理里关闭 EC20 ⇒ 停服务/串口并关掉 EC20 窗口；重新打开 ⇒
 * 启动/重连。通话进行中必须 fail loud（绝不切断通话）。完整 IMEI 绝不跨 IPC：
 * 渲染层只传 imeiMasked，主进程内部解析到 D1 设备行后才落库。
 *
 * TDD 面：
 *  A. 纯函数：掩码目标解析（唯一/歧义/完整 IMEI 拒绝）与通话中停用闸门；
 *  B. 持久化：setEc20Enabled 后 boot 判定随之变化（停用后重启不启服务）；
 *  C. 源码守卫：main.js 的 setEnabled/reconnect 接线、preload 桥、types 声明；
 *  D. 边界：不 import ADB/外部运行时，不写 settings.ec20_phone_number / 设备号码。
 */
import { describe, it, expect, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkEc20DisableAllowed,
  checkEc20DisableTarget,
  resolveEc20EnableTarget,
} from '../../src/ec20/enableControl';
import { decideEc20ServiceBoot } from '../../src/ec20/bootPolicy';
import {
  listEc20Devices,
  maskImei,
  setEc20Enabled,
  upsertEc20Device,
} from '../../src/ec20/store';
import { ensureEc20Schema } from '../../src/ec20/schema';
import { openDb } from '../../src/db/connection';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-enable-'));
let dbSeq = 0;

/** 独立临时库（只建 EC20 schema）：绝不触碰生产库。 */
function freshDbPath(): string {
  dbSeq += 1;
  const file = path.join(tmpDir, `ec20-${dbSeq}.db`);
  const db = openDb(file);
  try {
    // ensureEc20Schema 对既有 calls 表做幂等 ALTER；测试库先放一个最小 calls 形状。
    db.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, time TEXT)');
    ensureEc20Schema(db);
  } finally {
    db.close();
  }
  return file;
}

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发句柄未放，忽略 */
  }
});

type TestRow = { imei: string; enabled: 0 | 1 };

const IMEI_A = '861234567890123'; // 尾 4 = 0123
const IMEI_B = '869999999990123'; // 尾 4 = 0123（与 A 掩码相同）
const IMEI_C = '861111111110987'; // 尾 4 = 0987

function rowsOf(...imeis: string[]): TestRow[] {
  return imeis.map((imei) => ({ imei, enabled: 1 }));
}

/* ============================== A. 纯函数 ============================== */

describe('ec20:setEnabled 目标解析（只认脱敏 IMEI）', () => {
  it('显式 imeiMasked 命中唯一设备', () => {
    const rows = rowsOf(IMEI_A, IMEI_C);
    const r = resolveEc20EnableTarget({ rows, imeiMasked: maskImei(IMEI_C) });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.row.imei).toBe(IMEI_C);
  });

  it('省略 imeiMasked 时用当前活动设备的脱敏标识', () => {
    const rows = rowsOf(IMEI_A, IMEI_C);
    const r = resolveEc20EnableTarget({
      rows,
      activeImeiMasked: maskImei(IMEI_C),
    });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.row.imei).toBe(IMEI_C);
  });

  it('省略 imeiMasked 且只有一台设备 → 唯一目标', () => {
    const r = resolveEc20EnableTarget({ rows: rowsOf(IMEI_A) });
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error(r.error);
    expect(r.row.imei).toBe(IMEI_A);
  });

  it('省略 imeiMasked 且多台设备 → 歧义 fail loud', () => {
    const r = resolveEc20EnableTarget({ rows: rowsOf(IMEI_A, IMEI_C) });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('多台设备不得默认选一台');
    expect(r.error).toContain('多台');
  });

  it('掩码命中多台 → 歧义 fail loud', () => {
    const r = resolveEc20EnableTarget({ rows: rowsOf(IMEI_A, IMEI_B), imeiMasked: maskImei(IMEI_A) });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('同掩码多台不得任选');
    expect(r.error).toContain('多台');
  });

  it('未知掩码 / 无设备 → fail loud（不伪造目标）', () => {
    const unknown = resolveEc20EnableTarget({
      rows: rowsOf(IMEI_A),
      imeiMasked: '***********9999',
    });
    expect(unknown.ok).toBe(false);

    const empty = resolveEc20EnableTarget({ rows: [] });
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error('无设备不得成功');
    expect(empty.error).toContain('未发现');
  });

  it('完整 IMEI 走 IPC → 明确拒绝（只收脱敏形态）', () => {
    const r = resolveEc20EnableTarget({ rows: rowsOf(IMEI_A), imeiMasked: IMEI_A });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('完整 IMEI 不得作为 IPC 标识');
    expect(r.error).toContain('脱敏');
  });

  it('活动设备标识在列表里找不到 → fail loud（不落到别的设备）', () => {
    const r = resolveEc20EnableTarget({
      rows: rowsOf(IMEI_A),
      activeImeiMasked: maskImei(IMEI_C),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('活动设备缺失不得改选历史设备');
    expect(r.error).toContain('当前');
  });
});

describe('通话中禁止停用（绝不切断通话）', () => {
  it('idle / 无服务 → 允许停用', () => {
    expect(checkEc20DisableAllowed({ phase: 'idle' })).toEqual({ ok: true });
    expect(checkEc20DisableAllowed(null)).toEqual({ ok: true });
  });

  it.each(['incoming', 'dialing', 'answering', 'active'] as const)(
    'phase=%s → fail loud',
    (phase) => {
      const r = checkEc20DisableAllowed({ phase });
      expect(r.ok).toBe(false);
      if (r.ok) throw new Error(`${phase} 期间不得停用`);
      expect(r.error).toContain('通话');
    },
  );
});

describe('停用目标必须是当前活动设备（不得误停另一台）', () => {
  it('目标与活动设备一致 → 允许停用', () => {
    const rows = rowsOf(IMEI_A, IMEI_C);
    expect(
      checkEc20DisableTarget({
        rows,
        targetImei: IMEI_A,
        requestedImeiMasked: maskImei(IMEI_A),
        activeImeiMasked: maskImei(IMEI_A),
      }),
    ).toEqual({ ok: true });

    // 省略掩码时解析器按活动设备给目标，同样允许
    expect(
      checkEc20DisableTarget({
        rows,
        targetImei: IMEI_A,
        activeImeiMasked: maskImei(IMEI_A),
      }),
    ).toEqual({ ok: true });
  });

  it('显式请求另一台设备的掩码 → fail loud（不停止活动设备的串口）', () => {
    const r = checkEc20DisableTarget({
      rows: rowsOf(IMEI_A, IMEI_C),
      targetImei: IMEI_C,
      requestedImeiMasked: maskImei(IMEI_C),
      activeImeiMasked: maskImei(IMEI_A),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('不得停用非活动设备');
    expect(r.error).toContain('不一致');
  });

  it('目标与活动标识不一致（防御：即使请求省略也拒绝）→ fail loud', () => {
    const r = checkEc20DisableTarget({
      rows: rowsOf(IMEI_A, IMEI_C),
      targetImei: IMEI_C,
      activeImeiMasked: maskImei(IMEI_A),
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('目标不是活动设备时不得停用');
    expect(r.error).toContain('活动');
  });

  it('无活动状态且只有唯一设备行 → 允许', () => {
    expect(
      checkEc20DisableTarget({
        rows: rowsOf(IMEI_A),
        targetImei: IMEI_A,
        activeImeiMasked: null,
      }),
    ).toEqual({ ok: true });
  });

  it('无活动状态且多台设备 → fail loud（只允许唯一行，防误停）', () => {
    const r = checkEc20DisableTarget({
      rows: rowsOf(IMEI_A, IMEI_C),
      targetImei: IMEI_C,
      requestedImeiMasked: maskImei(IMEI_C),
      activeImeiMasked: null,
    });
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('无活动设备时不得停用多设备中的一台');
    expect(r.error).toContain('多台');
  });

  it('无设备行 / 目标缺失 → fail loud（不伪造目标）', () => {
    const empty = checkEc20DisableTarget({
      rows: [],
      targetImei: IMEI_A,
      activeImeiMasked: null,
    });
    expect(empty.ok).toBe(false);
    if (empty.ok) throw new Error('无设备不得停用');
    expect(empty.error).toContain('未发现');

    const noTarget = checkEc20DisableTarget({
      rows: rowsOf(IMEI_A),
      targetImei: '',
      activeImeiMasked: maskImei(IMEI_A),
    });
    expect(noTarget.ok).toBe(false);
  });
});

/* ============================== B. 持久化 + 启动判定 ============================== */

describe('停用持久化与重启判定', () => {
  it('setEc20Enabled(false) 持久化；boot 判定从启动变跳过，再启用恢复', () => {
    const dbFile = freshDbPath();
    const imei = '861234567890555';
    upsertEc20Device({ imei }, dbFile);

    expect(decideEc20ServiceBoot(listEc20Devices(dbFile))).toEqual({
      start: true,
      reason: 'enabled-devices',
    });

    setEc20Enabled(imei, false, dbFile);
    const disabledRows = listEc20Devices(dbFile);
    expect(disabledRows.find((row) => row.imei === imei)?.enabled).toBe(0);
    expect(decideEc20ServiceBoot(disabledRows)).toEqual({
      start: false,
      reason: 'all-disabled',
    });

    setEc20Enabled(imei, true, dbFile);
    expect(decideEc20ServiceBoot(listEc20Devices(dbFile))).toEqual({
      start: true,
      reason: 'enabled-devices',
    });
  });
});

/* ============================== C. main.js 接线守卫 ============================== */

function handlerBlock(main: string, channel: string): string {
  const start = main.indexOf(`ipcMain.handle('${channel}'`);
  expect(start, `缺少 ipcMain.handle('${channel}')`).toBeGreaterThanOrEqual(0);
  const next = main.indexOf('ipcMain.handle(', start + 1);
  return main.slice(start, next > -1 ? next : main.length);
}

/** 注释里解释「不写某键」是允许的；红线只约束可执行代码（同 simPhoneSet 守卫口径）。 */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

describe('main.js ec20:setEnabled 接线', () => {
  const main = readSrc('src/main.js');
  const block = stripComments(handlerBlock(main, 'ec20:setEnabled'));

  it('校验入参、经掩码解析、try/catch 收敛（永不 reject）', () => {
    expect(block).toMatch(/typeof input\.enabled !== 'boolean'/);
    expect(block).toContain('resolveEc20EnableTarget(');
    expect(block).toMatch(/try\s*\{/);
    expect(block).toMatch(/catch\s*\(/);
    expect(block).toMatch(/\{\s*ok:\s*false,\s*error:/);
    // 完整 IMEI 字段绝不从 IPC 入参读取（imeiMasked 除外）
    expect(block).not.toMatch(/input\.imei(?!Masked)/);
  });

  it('停用：先过通话闸门，再持久化、停服务、关窗（顺序不可倒）', () => {
    const gateAt = block.indexOf('checkEc20DisableAllowed(');
    const persistAt = block.indexOf('setEc20Enabled(');
    const stopAt = block.indexOf('stopEc20Service(');
    const closeAt = block.indexOf('closeEc20Window()');
    expect(gateAt, '缺少通话中停用闸门').toBeGreaterThanOrEqual(0);
    expect(persistAt, '缺少 store.setEc20Enabled 持久化').toBeGreaterThan(gateAt);
    expect(stopAt, '停用后必须停服务/串口').toBeGreaterThan(persistAt);
    expect(closeAt, '停服务后关闭 EC20 窗口').toBeGreaterThan(stopAt);
    expect(block).toMatch(/if\s*\(!gate\.ok\)\s*return/);
  });

  it('启用：持久化后启动或重连服务', () => {
    expect(block).toContain('startEc20Service()');
    expect(block).toMatch(/ec20Service\.reconnect\(\)/);
  });

  it('不写 settings.ec20_phone_number / 设备号码字段', () => {
    expect(block).not.toContain('ec20_phone_number');
    expect(block).not.toMatch(/phone_number\s*=/);
    expect(block).not.toContain('setSetting(');
  });

  it('停用前校验目标＝当前活动设备，再持久化/停服务（顺序不可倒）', () => {
    const targetGateAt = block.indexOf('checkEc20DisableTarget(');
    const persistAt = block.indexOf('setEc20Enabled(');
    const stopAt = block.indexOf('stopEc20Service(');
    expect(targetGateAt, '缺少停用目标校验').toBeGreaterThanOrEqual(0);
    expect(persistAt, '缺少 store.setEc20Enabled 持久化').toBeGreaterThan(targetGateAt);
    expect(stopAt, '停用后必须停服务/串口').toBeGreaterThan(persistAt);
    expect(block).toMatch(/if\s*\(!targetGate\.ok\)\s*return/);
  });

  it('设备行只读一次并复用（解析与停用校验同一快照）', () => {
    const reads = block.match(/listEc20Devices\s*\(/g) ?? [];
    expect(reads.length).toBe(1);
    // 活动设备标识来自服务状态（脱敏），不在渲染层做内存过滤
    expect(block).toContain('getStatus().imeiMasked');
  });
});

describe('ec20:reconnect 尊重停用状态', () => {
  it('全部停用时拒绝自动启动并回 stopped 快照', () => {
    const main = readSrc('src/main.js');
    const block = handlerBlock(main, 'ec20:reconnect');
    expect(block).toContain('ec20BootDecision()');
    expect(block).toMatch(/if\s*\(!decision\.start\)/);
    expect(block).toContain('ec20StoppedStatus()');
    expect(block).toMatch(/ok:\s*false/);
  });
});

describe('preload / types.d.ts 契约', () => {
  it('preload 暴露 ec20SetEnabled 并指向 ec20:setEnabled', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20SetEnabled\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:setEnabled',\s*input\)/,
    );
  });

  it('types.d.ts 声明 ec20SetEnabled，信封 type-only 转发自 enableControl.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/from\s*'\.\/ec20\/enableControl'/);
    expect(types).toMatch(
      /ec20SetEnabled\s*:\s*\(input:\s*_Ec20SetEnabledInput\)\s*=>\s*Promise<_Ec20SetEnabledResult>/,
    );
  });

  it('入参/成功信封不带完整 IMEI / ICCID / IMSI', () => {
    const src = readSrc('src/ec20/enableControl.ts');
    const inputBlock =
      /export\s+interface\s+Ec20SetEnabledInput\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(inputBlock, 'Ec20SetEnabledInput 缺失').not.toBe('');
    expect(inputBlock).toContain('imeiMasked');
    expect(inputBlock).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);
    expect(inputBlock).not.toMatch(/\b(iccid|imsi|simKey|sim_key)\s*:/);

    const resultBlock =
      /export\s+type\s+Ec20SetEnabledResult\b([\s\S]*?);/.exec(src)?.[1] ?? '';
    expect(resultBlock, 'Ec20SetEnabledResult 缺失').not.toBe('');
    expect(resultBlock).not.toMatch(/\b(iccid|imsi|simKey|sim_key|imei)\s*:/);
  });
});

/* ============================== D. 边界 ============================== */

describe('enableControl 不 import ADB / 手机采集链 / 外部运行时', () => {
  it('imports 干净且无第三方代理', () => {
    const src = readSrc('src/ec20/enableControl.ts');
    const imports = [...src.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const target of imports) {
      expect(target, `enableControl.ts 不得 import ${target}`).not.toMatch(
        /(^|\/)(adb|deviceMonitor|syncManager|callAudioService|scrcpyRunner|child_process|database)(\.js|\.ts|\/|$)/,
      );
    }
    expect(src).not.toContain('lcm.npaicu.cn');
  });

  it('main.js 的 setEnabled 处理器不触发 ADB/设备监控', () => {
    const main = readSrc('src/main.js');
    const block = handlerBlock(main, 'ec20:setEnabled');
    expect(block).not.toContain('runAdbCommand');
    expect(block).not.toContain('monitorManager');
    expect(block).not.toContain('deviceMonitor');
  });
});