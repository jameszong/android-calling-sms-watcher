/**
 * EC20 每设备录音开关（2026-11-25）。
 *
 * 用户要求：采集状态卡里 EC20 作为一台设备，除「连接开关」外再有一个真实可用的
 * 「录音开关」。录音关闭时通话/音频/短信照常，但不建 call_recordings / WAV / ASR。
 *
 * 本文件覆盖后端契约：
 *  A. 持久化：record_enabled 默认 1，可独立于 enabled 切换（连接停用也能切）；
 *  B. 掩码目标解析：只接受 imeiMasked，多台同掩码/完整 IMEI/未知一律 fail loud；
 *  C. IPC 信封：服务在/不在都能切（停用后服务为 null），永不 reject；
 *  D. 投影：Ec20DeviceView / Ec20Status 带 recordingEnabled 布尔，且仍无完整标识；
 *  E. 源码守卫：main.js / preload / types.d.ts 接线，不在开关路径启动/停止服务、
 *     不写 settings / ec20_devices.phone_number。
 */
import { describe, it, expect, afterAll, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureEc20Schema } from '../../src/ec20/schema';
import { openDb, type DB } from '../../src/db/connection';
import {
  getEc20Device,
  listEc20Devices,
  maskImei,
  setEc20Enabled,
  setEc20RecordingEnabled,
  upsertEc20Device,
} from '../../src/ec20/store';
import {
  createEc20Service,
  createEc20StoreAdapter,
  ec20SetRecordingEnabledEnvelope,
} from '../../src/ec20/service';
import {
  setEc20RecordingEnabledWithStore,
  type Ec20SetRecordingEnabledResult,
} from '../../src/ec20/recordingControl';
import { projectEc20DeviceView, projectEc20Status } from '../../src/ec20/status';
import { decideEc20ServiceBoot } from '../../src/ec20/bootPolicy';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-record-switch-'));
let seq = 0;

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 偶发句柄未放，忽略 */
  }
});

const IMEI_A = '861234567890123'; // 尾 4 = 0123
const IMEI_B = '869999999990123'; // 尾 4 = 0123（与 A 掩码相同）
const IMEI_C = '861111111110987'; // 尾 4 = 0987
const ICCID = '89860012345678901234';

/** 独立临时库（只建 EC20 schema）：绝不触碰生产库。 */
function freshDbPath(): string {
  seq += 1;
  const file = path.join(tmpDir, `ec20-recording-${seq}.db`);
  const db = openDb(file);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, time TEXT)');
    ensureEc20Schema(db);
  } finally {
    db.close();
  }
  return file;
}

function withDb<T>(file: string, fn: (db: DB) => T): T {
  const db = openDb(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function seed(file: string, imei = IMEI_A): void {
  upsertEc20Device({ imei, phoneNumber: '13800138000' }, file);
}

describe('A. record_enabled 持久化（与连接开关独立）', () => {
  it('新设备默认开启；切换 0/1 幂等落库且不动 enabled/号码', () => {
    const file = freshDbPath();
    seed(file);

    expect(getEc20Device(IMEI_A, file)?.record_enabled).toBe(1);

    setEc20RecordingEnabled(IMEI_A, false, file);
    let row = getEc20Device(IMEI_A, file)!;
    expect(row.record_enabled).toBe(0);
    expect(row.enabled).toBe(1); // 连接开关不被录音开关改写
    expect(row.phone_number).toBe('13800138000');

    setEc20RecordingEnabled(IMEI_A, true, file);
    row = getEc20Device(IMEI_A, file)!;
    expect(row.record_enabled).toBe(1);
  });

  it('连接已停用（enabled=0）仍可切换录音；重启判定不因此改变', () => {
    const file = freshDbPath();
    seed(file);
    setEc20Enabled(IMEI_A, false, file);

    const result = setEc20RecordingEnabled(IMEI_A, false, file);
    expect(result.record_enabled).toBe(0);
    expect(getEc20Device(IMEI_A, file)?.enabled).toBe(0);
    expect(decideEc20ServiceBoot(listEc20Devices(file))).toEqual({
      start: false,
      reason: 'all-disabled',
    });

    setEc20RecordingEnabled(IMEI_A, true, file);
    expect(getEc20Device(IMEI_A, file)?.record_enabled).toBe(1);
    expect(decideEc20ServiceBoot(listEc20Devices(file))).toEqual({
      start: false,
      reason: 'all-disabled',
    });
  });

  it('未知设备 fail loud（绝不静默吞掉）', () => {
    const file = freshDbPath();
    seed(file);
    expect(() => setEc20RecordingEnabled('860000000000000', false, file)).toThrow(/unknown/i);
  });
});

describe('B. 掩码目标解析（不通过 IPC 传完整 IMEI）', () => {
  it('显式唯一掩码命中并持久化', () => {
    const file = freshDbPath();
    seed(file, IMEI_A);
    seed(file, IMEI_C);

    const r = setEc20RecordingEnabledWithStore(
      { imeiMasked: maskImei(IMEI_C), enabled: false },
      createEc20StoreAdapter(file),
    );
    expect(r).toEqual({ ok: true, enabled: false });
    expect(getEc20Device(IMEI_C, file)?.record_enabled).toBe(0);
    expect(getEc20Device(IMEI_A, file)?.record_enabled).toBe(1);
  });

  it('同掩码多台 → 歧义 fail loud（不任选一台）', () => {
    const file = freshDbPath();
    seed(file, IMEI_A);
    seed(file, IMEI_B);

    const r = setEc20RecordingEnabledWithStore(
      { imeiMasked: maskImei(IMEI_A), enabled: false },
      createEc20StoreAdapter(file),
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('同掩码多台不得成功');
    expect(r.error).toContain('多台');
  });

  it('完整 IMEI → 明确拒绝；未知掩码 → fail loud', () => {
    const file = freshDbPath();
    seed(file, IMEI_A);

    const full = setEc20RecordingEnabledWithStore(
      { imeiMasked: IMEI_A, enabled: false },
      createEc20StoreAdapter(file),
    );
    expect(full.ok).toBe(false);
    if (full.ok) throw new Error('完整 IMEI 不得作为 IPC 标识');
    expect(full.error).toContain('脱敏');

    const unknown = setEc20RecordingEnabledWithStore(
      { imeiMasked: '***********9999', enabled: false },
      createEc20StoreAdapter(file),
    );
    expect(unknown.ok).toBe(false);
  });

  it('非法入参收敛为 {ok:false}，不抛异常', () => {
    const file = freshDbPath();
    seed(file);
    const store = createEc20StoreAdapter(file);
    for (const bad of [null, undefined, {}, { enabled: 'true' }, { enabled: 0 }]) {
      const r = setEc20RecordingEnabledWithStore(bad, store);
      expect(r.ok).toBe(false);
    }
  });
});

describe('C. IPC 信封：服务缺席（连接停用后）也能切', () => {
  it('service=null 走持久化 store，成功回 {ok,enabled}', () => {
    const file = freshDbPath();
    seed(file);
    setEc20Enabled(IMEI_A, false, file);

    const r = ec20SetRecordingEnabledEnvelope(
      null,
      { imeiMasked: maskImei(IMEI_A), enabled: false },
      createEc20StoreAdapter(file),
    );
    expect(r).toEqual({ ok: true, enabled: false });
    expect(getEc20Device(IMEI_A, file)?.record_enabled).toBe(0);
  });

  it('服务在（未连接）时经 service.setRecordingEnabled 解析并持久化', async () => {
    const file = freshDbPath();
    seed(file, IMEI_A);
    seed(file, IMEI_C);
    const service = createEc20Service({ store: createEc20StoreAdapter(file) });

    const r = await service.setRecordingEnabled({
      imeiMasked: maskImei(IMEI_C),
      enabled: false,
    });
    expect(r).toEqual({ ok: true, enabled: false });
    expect(getEc20Device(IMEI_C, file)?.record_enabled).toBe(0);

    // 省略掩码 + 两台设备 ⇒ 歧义 fail loud（与连接开关同口径）
    const ambiguous = await service.setRecordingEnabled({ enabled: true });
    expect(ambiguous.ok).toBe(false);
  });

  it('信封永不 reject（store 读取失败收敛为 {ok:false,error}）', () => {
    const failing = {
      list(): never {
        throw new Error('SQLITE_BUSY: database is locked');
      },
      setRecordingEnabled(): never {
        throw new Error('unreachable');
      },
    };
    const r: Ec20SetRecordingEnabledResult = ec20SetRecordingEnabledEnvelope(
      null,
      { imeiMasked: maskImei(IMEI_A), enabled: false },
      failing,
    );
    expect(r.ok).toBe(false);
    if (r.ok) throw new Error('读取失败不得成功');
    expect(r.error).toContain('SQLITE_BUSY');
  });
});

describe('D. 投影：recordingEnabled 布尔 + 无完整标识', () => {
  it('设备视图带 recordingEnabled；状态投影按设备行给出布尔值', () => {
    const file = freshDbPath();
    seed(file);
    setEc20RecordingEnabled(IMEI_A, false, file);
    const row = getEc20Device(IMEI_A, file)!;

    expect(projectEc20DeviceView(row).recordingEnabled).toBe(false);
    const status = projectEc20Status({ state: 'ready', imei: IMEI_A, device: row });
    expect(status.recordingEnabled).toBe(false);
    expect(typeof status.recordingEnabled).toBe('boolean');
  });

  it('无设备行时状态投影为默认开启（不伪造已关闭）', () => {
    const status = projectEc20Status({ state: 'absent', imei: null });
    expect(status.recordingEnabled).toBe(true);
  });

  it('JSON 化后不含完整 IMEI / ICCID / IMSI', () => {
    const file = freshDbPath();
    upsertEc20Device({ imei: IMEI_A, iccid: ICCID }, file);
    const row = getEc20Device(IMEI_A, file)!;
    const wire = JSON.stringify({
      view: projectEc20DeviceView(row),
      status: projectEc20Status({ state: 'ready', imei: IMEI_A, device: row }),
    });
    expect(wire).not.toContain(IMEI_A);
    expect(wire).not.toContain(ICCID);
    expect(wire).not.toContain('imsi');
  });
});

/* ============================== E. 源码守卫 ============================== */

function handlerBlock(main: string, channel: string): string {
  const start = main.indexOf(`ipcMain.handle('${channel}'`);
  expect(start, `缺少 ipcMain.handle('${channel}')`).toBeGreaterThanOrEqual(0);
  const next = main.indexOf('ipcMain.handle(', start + 1);
  return main.slice(start, next > -1 ? next : main.length);
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

describe('E. main.js / preload / types.d.ts 接线', () => {
  it('main.js 注册 ec20:setRecordingEnabled，委派信封，不启动/停止服务、不写 settings/号码', () => {
    const main = readSrc('src/main.js');
    const block = stripComments(handlerBlock(main, 'ec20:setRecordingEnabled'));
    expect(block).toContain('ec20SetRecordingEnabledEnvelope(');
    expect(block).toMatch(/try\s*\{/);
    expect(block).toMatch(/catch\s*\(/);
    expect(block).toMatch(/\{\s*ok:\s*false,\s*error:/);
    // 录音开关只写 ec20_devices.record_enabled：绝不启动/停止串口服务或关窗
    expect(block).not.toContain('startEc20Service(');
    expect(block).not.toContain('stopEc20Service(');
    expect(block).not.toContain('closeEc20Window(');
    expect(block).not.toContain('setSetting(');
    expect(block).not.toContain('ec20_phone_number');
    expect(block).not.toMatch(/phone_number\s*=/);
    // 完整 IMEI 字段绝不从 IPC 入参读取（imeiMasked 除外）
    expect(block).not.toMatch(/input\.imei(?!Masked)/);
  });

  it('preload 暴露 ec20SetRecordingEnabled 并指向 ec20:setRecordingEnabled', () => {
    const preload = readSrc('src/preload.js');
    expect(preload).toMatch(
      /ec20SetRecordingEnabled\s*:\s*\(input\)\s*=>\s*ipcRenderer\.invoke\('ec20:setRecordingEnabled',\s*input\)/,
    );
  });

  it('types.d.ts 声明 ec20SetRecordingEnabled，形状 type-only 转发自 recordingControl.ts', () => {
    const types = readSrc('src/types.d.ts');
    expect(types).toMatch(/from\s*'\.\/ec20\/recordingControl'/);
    expect(types).toMatch(
      /ec20SetRecordingEnabled\s*:\s*\(input:\s*_Ec20SetRecordingEnabledInput\)\s*=>\s*Promise<_Ec20SetRecordingEnabledResult>/,
    );
    expect(types).toMatch(
      /type\s+Ec20SetRecordingEnabledInput\s*=\s*_Ec20SetRecordingEnabledInput/,
    );
  });

  it('入参/成功信封不带完整 IMEI / ICCID / IMSI', () => {
    const src = readSrc('src/ec20/recordingControl.ts');
    const inputBlock =
      /export\s+interface\s+Ec20SetRecordingEnabledInput\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(inputBlock, 'Ec20SetRecordingEnabledInput 缺失').not.toBe('');
    expect(inputBlock).toContain('imeiMasked');
    expect(inputBlock).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);
    expect(inputBlock).not.toMatch(/\b(iccid|imsi|simKey|sim_key)\s*:/);

    const resultBlock =
      /export\s+type\s+Ec20SetRecordingEnabledResult\b([\s\S]*?);/.exec(src)?.[1] ?? '';
    expect(resultBlock, 'Ec20SetRecordingEnabledResult 缺失').not.toBe('');
    expect(resultBlock).not.toMatch(/\b(iccid|imsi|simKey|sim_key|imei)\s*:/);
  });

  it('状态/设备视图含 recordingEnabled，且仍无裸 imei/iccid/imsi', () => {
    const src = readSrc('src/ec20/status.ts');
    const statusBlock =
      /export\s+interface\s+Ec20Status\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(statusBlock).toContain('recordingEnabled');
    expect(statusBlock).not.toMatch(/\b(?:iccid|imsi|simKey|sim_key)\s*:/);
    expect(statusBlock).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);

    const viewBlock =
      /export\s+interface\s+Ec20DeviceView\b[^{]*\{([\s\S]*?)\n\}/.exec(src)?.[1] ?? '';
    expect(viewBlock).toContain('recordingEnabled');
    expect(viewBlock).not.toMatch(/(^|[^A-Za-z0-9_])imei\s*:/m);
    expect(viewBlock).not.toMatch(/\b(?:iccid|imsi|simKey|sim_key)\s*:/);
  });
});

describe('F. recordingControl 零副作用边界', () => {
  it('不 import ADB/手机采集链/数据库/设置，不碰第三方代理', () => {
    const src = readSrc('src/ec20/recordingControl.ts');
    const imports = [...src.matchAll(/(?:from\s+|require\()\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const target of imports) {
      expect(target, `recordingControl.ts 不得 import ${target}`).not.toMatch(
        /(^|\/)(adb|deviceMonitor|syncManager|callAudioService|scrcpyRunner|child_process|database)(\.js|\.ts|\/|$)/,
      );
    }
    expect(src).not.toContain('lcm.npaicu.cn');
  });
});