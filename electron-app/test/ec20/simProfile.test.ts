/**
 * EC20 SIM 身份与「本机号码绑定 SIM」契约（2026-11-25，严格 TDD：本文件先于实现编写并跑红）。
 *
 * 覆盖用户要求：
 *  - ICCID/IMSI 解析（只认明确行；ERROR/空/长度不符 → null，绝不猜）；
 *  - SIM key 选择：ICCID（18–22 位）优先，IMSI（14–16 位）兜底，都不合法 → null（fail closed）；
 *  - 脱敏：status/list 只暴露 kind + 尾 4 位，完整 ICCID/IMSI 绝不跨 IPC；
 *  - 档案持久化：按 sim_key 幂等 upsert、换卡各用各的档案、清空保留身份行；
 *  - 手工本机号码校验：不是拨号目的地，不套紧急号码限制；
 *  - 不写 ec20_devices.phone_number / settings.ec20_phone_number；
 *  - SQL 出处守卫：ec20_sim_profiles 只许 store.ts / schema.ts。
 *
 * 隔离：vi.mock('electron') + 临时目录 + 真 initDb；零生产库/零设备/零网络。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  deriveSimIdentity,
  isPlausibleIccid,
  isPlausibleImsi,
  maskSimIdentity,
  normalizeOwnPhone,
  projectSimIdentity,
  resolveEffectivePhone,
  resolveSimIdentityTransition,
  validateOwnPhone,
} from '../../src/ec20/simIdentity';
import { parseCimi, parseQccid } from '../../src/ec20/status';
import {
  Ec20StoreError,
  getEc20Device,
  getEc20SimProfile,
  getEc20SimProfileByIccid,
  migrateEc20SimProfile,
  setEc20SimPhone,
  upsertEc20Device,
} from '../../src/ec20/store';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-sim-profile-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明
const dbMod: { initDb: () => void } = await import('../../src/database.js');

type SqliteDb = InstanceType<typeof Database>;

const ICCID_A = '89860012345678901234';
const ICCID_B = '89860012345678909999';
const IMSI_A = '460001234567890';
const IMSI_B = '460009876543210';
const IMEI = '861234567890123';

/* ============================== AT 行解析 ============================== */

describe('AT+QCCID / AT+CIMI 行解析（只认明确行，失败一律 null）', () => {
  it('QCCID：明确 +QCCID: 前缀，支持裸数字与引号包裹', () => {
    expect(parseQccid([`+QCCID: ${ICCID_A}`, 'OK'])).toBe(ICCID_A);
    expect(parseQccid([`+QCCID: "${ICCID_A}"`, 'OK'])).toBe(ICCID_A);
    expect(parseQccid([`  +QCCID:   ${ICCID_A}  `, 'OK'])).toBe(ICCID_A);
  });

  it('QCCID：ERROR / 空值 / 长度不符 / 非明确行 → null（不猜）', () => {
    expect(parseQccid(['ERROR'])).toBeNull();
    expect(parseQccid(['OK'])).toBeNull();
    expect(parseQccid(['+QCCID:', 'OK'])).toBeNull();
    expect(parseQccid(['+QCCID: 89860012345678901', 'OK'])).toBeNull(); // 17 位
    expect(parseQccid([`+QCCID: ${ICCID_A}ABC`, 'OK'])).toBeNull();
    expect(parseQccid([`raw ${ICCID_A}`, 'OK'])).toBeNull();
  });

  it('CIMI：裸数字行（EC20 实际形态）与 +CIMI: 前缀都支持，14–16 位', () => {
    expect(parseCimi([IMSI_A, 'OK'])).toBe(IMSI_A);
    expect(parseCimi([`+CIMI: ${IMSI_A}`, 'OK'])).toBe(IMSI_A);
    expect(parseCimi(['46000123456789', 'OK'])).toBe('46000123456789'); // 14 位
    expect(parseCimi(['4600012345678901', 'OK'])).toBe('4600012345678901'); // 16 位
  });

  it('CIMI：ERROR / 13 位 / 17 位 / 含字母 → null', () => {
    expect(parseCimi(['ERROR'])).toBeNull();
    expect(parseCimi(['4600012345678', 'OK'])).toBeNull();
    expect(parseCimi(['46000123456789012', 'OK'])).toBeNull();
    expect(parseCimi(['46000123456789A', 'OK'])).toBeNull();
    expect(parseCimi(['+CIMI: 123', 'OK'])).toBeNull();
  });
});

/* ============================== SIM key 选择 ============================== */

describe('SIM 身份：ICCID 优先 / IMSI 兜底 / 双缺失 fail closed', () => {
  it('plausible 判定：ICCID 18–22 位、IMSI 14–16 位（纯数字）', () => {
    expect(isPlausibleIccid(ICCID_A)).toBe(true);
    expect(isPlausibleIccid('898600123456789012')).toBe(true); // 18
    expect(isPlausibleIccid('8986001234567890123456')).toBe(true); // 22
    expect(isPlausibleIccid('89860012345678901')).toBe(false); // 17
    expect(isPlausibleIccid('89860012345678901234567')).toBe(false); // 23
    expect(isPlausibleIccid('8986001234567890123A')).toBe(false);
    expect(isPlausibleImsi(IMSI_A)).toBe(true);
    expect(isPlausibleImsi('46000123456789')).toBe(true);
    expect(isPlausibleImsi('4600012345678901')).toBe(true);
    expect(isPlausibleImsi('4600012345678')).toBe(false);
  });

  it('ICCID 合法时优先作 key；IMSI 仍作为辅助身份保存', () => {
    const id = deriveSimIdentity(ICCID_A, IMSI_A);
    expect(id).toEqual({
      simKey: ICCID_A,
      kind: 'iccid',
      iccid: ICCID_A,
      imsi: IMSI_A,
    });
  });

  it('ICCID 缺失/不合法时用 IMSI 兜底；两者都不合法 → null', () => {
    expect(deriveSimIdentity(null, IMSI_A)).toEqual({
      simKey: IMSI_A,
      kind: 'imsi',
      iccid: null,
      imsi: IMSI_A,
    });
    expect(deriveSimIdentity('89860012345678901', IMSI_A)?.kind).toBe('imsi');
    expect(deriveSimIdentity('89860012345678901', '4600012345678')).toBeNull();
    expect(deriveSimIdentity(null, null)).toBeNull();
    expect(deriveSimIdentity('', '')).toBeNull();
  });

  it('脱敏视图：只给 kind + 尾 4 位，完整值绝不出现', () => {
    expect(maskSimIdentity('iccid', ICCID_A)).toBe('ICCID ••••1234');
    expect(maskSimIdentity('imsi', IMSI_A)).toBe('IMSI ••••7890');

    const view = projectSimIdentity(deriveSimIdentity(ICCID_A, IMSI_A));
    expect(view).toEqual({ kind: 'iccid', masked: 'ICCID ••••1234' });
    const wire = JSON.stringify(view);
    expect(wire).not.toContain(ICCID_A);
    expect(wire).not.toContain(IMSI_A);
  });
});

/* ============================== SIM 身份变迁（成对比较） ============================== */

describe('SIM 身份变迁：ICCID/IMSI 成对比较，瞬态读失败不误判换卡', () => {
  const prev = deriveSimIdentity(ICCID_A, IMSI_A)!;

  it('ICCID 暂时读不到但 IMSI 匹配 ⇒ 同卡，保留上一 ICCID key/身份（ICCID 优先不回退）', () => {
    const r = resolveSimIdentityTransition(prev, null, IMSI_A);
    expect(r).toMatchObject({ relation: 'same', swapped: false, upgradedFrom: null });
    expect(r.identity).toEqual(prev);
  });

  it('ICCID 与 IMSI 都读不到 ⇒ 无结论（保留上一身份），绝不判换卡', () => {
    const r = resolveSimIdentityTransition(prev, null, null);
    expect(r).toMatchObject({ relation: 'unknown', swapped: false });
    expect(r.identity).toEqual(prev);
  });

  it('ICCID 匹配（IMSI 读不到）⇒ 同卡，沿用已知 IMSI，不丢身份', () => {
    const r = resolveSimIdentityTransition(prev, ICCID_A, null);
    expect(r.relation).toBe('same');
    expect(r.identity).toEqual(prev);
  });

  it('上一身份是 IMSI 兜底、ICCID 恢复且 IMSI 匹配 ⇒ 同卡并升级为 ICCID key', () => {
    const imsiOnly = deriveSimIdentity(null, IMSI_A)!;
    const r = resolveSimIdentityTransition(imsiOnly, ICCID_A, IMSI_A);
    expect(r).toMatchObject({ relation: 'same', swapped: false, upgradedFrom: IMSI_A });
    expect(r.identity).toEqual(prev);
  });

  it('ICCID 正读到且与已知 ICCID 不同、IMSI 也不匹配 ⇒ 换卡', () => {
    const r = resolveSimIdentityTransition(prev, ICCID_B, IMSI_B);
    expect(r).toMatchObject({ relation: 'swapped', swapped: true, upgradedFrom: null });
    expect(r.identity).toEqual(deriveSimIdentity(ICCID_B, IMSI_B));
  });

  it('ICCID 不可读但 IMSI 正读到不同值（且无 ICCID 匹配）⇒ 换卡', () => {
    const r = resolveSimIdentityTransition(prev, null, IMSI_B);
    expect(r).toMatchObject({ relation: 'swapped', swapped: true });
    expect(r.identity?.simKey).toBe(IMSI_B);
    expect(r.identity?.kind).toBe('imsi');
  });

  it('ICCID 单次读到不同值但 IMSI 匹配 ⇒ 仍同卡（保留已知 ICCID key，不因单次乱读翻转）', () => {
    const r = resolveSimIdentityTransition(prev, ICCID_B, IMSI_A);
    expect(r).toMatchObject({ relation: 'same', swapped: false });
    expect(r.identity?.simKey).toBe(ICCID_A);
  });

  it('首次识别：无上一身份 ⇒ initial；两者都不可读 ⇒ unknown/null', () => {
    expect(resolveSimIdentityTransition(null, ICCID_A, IMSI_A)).toMatchObject({
      relation: 'initial',
      swapped: false,
      upgradedFrom: null,
      identity: deriveSimIdentity(ICCID_A, IMSI_A),
    });
    expect(resolveSimIdentityTransition(null, null, null)).toMatchObject({
      relation: 'unknown',
      swapped: false,
      upgradedFrom: null,
      identity: null,
    });
  });

  it('无已知标识可比对的新读数（上一无 ICCID、本轮仅 ICCID）⇒ 无结论，保留上一身份', () => {
    const imsiOnly = deriveSimIdentity(null, IMSI_A)!;
    const r = resolveSimIdentityTransition(imsiOnly, ICCID_A, null);
    expect(r).toMatchObject({ relation: 'unknown', swapped: false });
    expect(r.identity).toEqual(imsiOnly);
  });
});

/* ============================== 有效本机号码 ============================== */

describe('有效本机号码：CNUM 优先，SIM 手工档案兜底', () => {
  it('CNUM 非空 ⇒ source=cnum（手工档案不覆盖）', () => {
    expect(resolveEffectivePhone({ cnumPhone: '13800138000', simPhone: '13900139000' })).toEqual({
      phone: '13800138000',
      source: 'cnum',
    });
  });

  it('CNUM 为空/缺失 ⇒ 手工档案 sim-manual；都无 ⇒ null', () => {
    expect(resolveEffectivePhone({ cnumPhone: null, simPhone: '13900139000' })).toEqual({
      phone: '13900139000',
      source: 'sim-manual',
    });
    expect(resolveEffectivePhone({ cnumPhone: '', simPhone: '13900139000' })).toEqual({
      phone: '13900139000',
      source: 'sim-manual',
    });
    expect(resolveEffectivePhone({ cnumPhone: null, simPhone: null })).toEqual({
      phone: null,
      source: null,
    });
  });
});

describe('手工本机号码校验（own number，不套紧急号码限制）', () => {
  it('接受常见写法并归一（+86/空格/横线/括号）', () => {
    expect(normalizeOwnPhone('+86 138-0013-8000')).toBe('13800138000');
    expect(normalizeOwnPhone('(010) 1234-5678')).toBe('01012345678');
    expect(normalizeOwnPhone('+14155552671')).toBe('+14155552671');
  });

  it('110/119/120 这类短号不因“紧急号码”被拒（本机号码不是拨号目的地）', () => {
    expect(validateOwnPhone('110')).toEqual({ ok: true, phone: '110' });
    expect(validateOwnPhone('119')).toEqual({ ok: true, phone: '119' });
  });

  it('字母/分号/过长/过短一律拒绝，错误信息可展示', () => {
    expect(validateOwnPhone('abc')).toEqual({ ok: false, error: expect.stringContaining('格式') });
    expect(validateOwnPhone('13800138000;')).toMatchObject({ ok: false });
    expect(validateOwnPhone('12')).toMatchObject({ ok: false });
    expect(validateOwnPhone('123456789012345678901')).toMatchObject({ ok: false });
    expect(normalizeOwnPhone('   ')).toBeNull();
  });
});

/* ============================== 档案持久化（临时库） ============================== */

function openDb(): SqliteDb {
  return new Database(dbFile);
}

function readSetting(key: string): string | null {
  const db = openDb();
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string | null }
      | undefined;
    return row?.value ?? null;
  } finally {
    db.close();
  }
}

beforeAll(() => {
  dbMod.initDb();
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* Windows 下偶发句柄未放，忽略 */
  }
});

describe('ec20_sim_profiles：按 sim_key 幂等持久化 / 换卡分离', () => {
  it('DDL 由 ensureEc20Schema 幂等建立（initDb 已接线）', () => {
    const db = openDb();
    try {
      const row = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ec20_sim_profiles'")
        .get() as { name: string } | undefined;
      expect(row?.name).toBe('ec20_sim_profiles');
    } finally {
      db.close();
    }
  });

  it('写入：号码归一、身份字段落库、时间戳成对', () => {
    const row = setEc20SimPhone(
      {
        simKey: ICCID_A,
        kind: 'iccid',
        iccid: ICCID_A,
        imsi: IMSI_A,
        phoneNumber: '+86 138-0013-8000',
      },
      dbFile,
    );
    expect(row.sim_key).toBe(ICCID_A);
    expect(row.sim_kind).toBe('iccid');
    expect(row.iccid).toBe(ICCID_A);
    expect(row.imsi).toBe(IMSI_A);
    expect(row.phone_number).toBe('13800138000');
    expect(row.created_ms).toBeGreaterThan(0);
    expect(row.updated_ms).toBeGreaterThanOrEqual(row.created_ms);
  });

  it('重复写入幂等：同 key 更新号码、保留 created_ms；空串清空保留身份行', () => {
    const first = getEc20SimProfile(ICCID_A, dbFile)!;
    const updated = setEc20SimPhone(
      { simKey: ICCID_A, kind: 'iccid', iccid: ICCID_A, imsi: IMSI_A, phoneNumber: '13900139000' },
      dbFile,
    );
    expect(updated.phone_number).toBe('13900139000');
    expect(updated.created_ms).toBe(first.created_ms);

    const cleared = setEc20SimPhone(
      { simKey: ICCID_A, kind: 'iccid', iccid: ICCID_A, imsi: IMSI_A, phoneNumber: null },
      dbFile,
    );
    expect(cleared.phone_number).toBeNull();
    expect(cleared.iccid).toBe(ICCID_A);
    expect(getEc20SimProfile(ICCID_A, dbFile)?.phone_number).toBeNull();
  });

  it('换卡：A/B 两个档案互不覆盖；按 ICCID 反查命中各自号码', () => {
    setEc20SimPhone(
      { simKey: ICCID_A, kind: 'iccid', iccid: ICCID_A, imsi: IMSI_A, phoneNumber: '13800138000' },
      dbFile,
    );
    setEc20SimPhone(
      { simKey: ICCID_B, kind: 'iccid', iccid: ICCID_B, imsi: IMSI_B, phoneNumber: '13700137000' },
      dbFile,
    );

    expect(getEc20SimProfile(ICCID_A, dbFile)?.phone_number).toBe('13800138000');
    expect(getEc20SimProfile(ICCID_B, dbFile)?.phone_number).toBe('13700137000');
    expect(getEc20SimProfileByIccid(ICCID_A, dbFile)?.sim_key).toBe(ICCID_A);
    expect(getEc20SimProfileByIccid(ICCID_B, dbFile)?.phone_number).toBe('13700137000');
    expect(getEc20SimProfileByIccid('89860000000000000000', dbFile)).toBeNull();
  });

  it('IMSI 兜底 key 独立成档；同 IMSI 与 ICCID 档互不串号', () => {
    setEc20SimPhone(
      { simKey: IMSI_B, kind: 'imsi', iccid: null, imsi: IMSI_B, phoneNumber: '13600136000' },
      dbFile,
    );
    expect(getEc20SimProfile(IMSI_B, dbFile)?.phone_number).toBe('13600136000');
    expect(getEc20SimProfile(IMSI_B, dbFile)?.sim_kind).toBe('imsi');
    expect(getEc20SimProfileByIccid(IMSI_B, dbFile)).toBeNull();
  });

  it('非法入参 fail-loud：空 key / 非法 kind / 空号码串', () => {
    expect(() =>
      setEc20SimPhone(
        { simKey: '  ', kind: 'iccid', iccid: null, imsi: null, phoneNumber: '13800138000' },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
    expect(() =>
      setEc20SimPhone(
        // @ts-expect-error 故意传非法 kind
        { simKey: ICCID_A, kind: 'imei', iccid: ICCID_A, imsi: null, phoneNumber: '13800138000' },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
    expect(() =>
      setEc20SimPhone(
        { simKey: ICCID_A, kind: 'iccid', iccid: ICCID_A, imsi: null, phoneNumber: '   ' },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
  });

  it('红线：绝不写 ec20_devices.phone_number 或 settings.ec20_phone_number', () => {
    upsertEc20Device({ imei: IMEI }, dbFile);
    const db = openDb();
    try {
      db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
        'ec20_phone_number',
        '不可被覆盖',
      );
    } finally {
      db.close();
    }

    setEc20SimPhone(
      {
        simKey: '89860099999999999999',
        kind: 'iccid',
        iccid: '89860099999999999999',
        imsi: null,
        phoneNumber: '13500135000',
      },
      dbFile,
    );

    expect(getEc20Device(IMEI, dbFile)?.phone_number).toBeNull();
    expect(readSetting('ec20_phone_number')).toBe('不可被覆盖');
  });
});

/* ============================== 档案 alias（IMSI 兜底 → ICCID 优先） ============================== */

describe('ec20_sim_profiles：IMSI 兜底档案 alias 到 ICCID（不重复/不孤儿）', () => {
  const ICCID_C = '89860012345678905555';
  const IMSI_C = '460001112223334';
  const ICCID_D = '89860012345678906666';
  const IMSI_D = '460001112223335';

  it('目标不存在：迁移号码与身份字段，保留 created_ms，旧 key 行删除', () => {
    const from = setEc20SimPhone(
      { simKey: IMSI_C, kind: 'imsi', iccid: null, imsi: IMSI_C, phoneNumber: '13600136000' },
      dbFile,
    );
    const row = migrateEc20SimProfile(
      { fromSimKey: IMSI_C, simKey: ICCID_C, kind: 'iccid', iccid: ICCID_C, imsi: IMSI_C },
      dbFile,
    )!;
    expect(row.sim_key).toBe(ICCID_C);
    expect(row.sim_kind).toBe('iccid');
    expect(row.iccid).toBe(ICCID_C);
    expect(row.imsi).toBe(IMSI_C);
    expect(row.phone_number).toBe('13600136000');
    expect(row.created_ms).toBe(from.created_ms);
    expect(getEc20SimProfile(IMSI_C, dbFile)).toBeNull();
    expect(getEc20SimProfileByIccid(ICCID_C, dbFile)?.sim_key).toBe(ICCID_C);
  });

  it('目标已存在：目标（ICCID key）号码优先不被覆盖；旧行仍删除', () => {
    setEc20SimPhone(
      { simKey: ICCID_D, kind: 'iccid', iccid: ICCID_D, imsi: IMSI_D, phoneNumber: '13700137000' },
      dbFile,
    );
    setEc20SimPhone(
      { simKey: IMSI_D, kind: 'imsi', iccid: null, imsi: IMSI_D, phoneNumber: '13600136000' },
      dbFile,
    );
    const row = migrateEc20SimProfile(
      { fromSimKey: IMSI_D, simKey: ICCID_D, kind: 'iccid', iccid: ICCID_D, imsi: IMSI_D },
      dbFile,
    )!;
    expect(row.phone_number).toBe('13700137000');
    expect(getEc20SimProfile(IMSI_D, dbFile)).toBeNull();
  });

  it('目标存在但号码为空 ⇒ 继承源号码（不丢用户输入）', () => {
    setEc20SimPhone(
      { simKey: ICCID_D, kind: 'iccid', iccid: ICCID_D, imsi: IMSI_D, phoneNumber: null },
      dbFile,
    );
    setEc20SimPhone(
      { simKey: IMSI_D, kind: 'imsi', iccid: null, imsi: IMSI_D, phoneNumber: '13600136000' },
      dbFile,
    );
    const row = migrateEc20SimProfile(
      { fromSimKey: IMSI_D, simKey: ICCID_D, kind: 'iccid', iccid: ICCID_D, imsi: IMSI_D },
      dbFile,
    )!;
    expect(row.phone_number).toBe('13600136000');
    expect(getEc20SimProfile(IMSI_D, dbFile)).toBeNull();
  });

  it('源不存在 ⇒ no-op（不凭空创建档案）；同 key ⇒ 原样返回', () => {
    expect(
      migrateEc20SimProfile(
        {
          fromSimKey: '89860000000000007777',
          simKey: '89860000000000008888',
          kind: 'iccid',
          iccid: '89860000000000008888',
          imsi: null,
        },
        dbFile,
      ),
    ).toBeNull();
    expect(getEc20SimProfile('89860000000000008888', dbFile)).toBeNull();

    const same = setEc20SimPhone(
      { simKey: ICCID_C, kind: 'iccid', iccid: ICCID_C, imsi: IMSI_C, phoneNumber: '13800138000' },
      dbFile,
    );
    expect(
      migrateEc20SimProfile(
        { fromSimKey: ICCID_C, simKey: ICCID_C, kind: 'iccid', iccid: ICCID_C, imsi: IMSI_C },
        dbFile,
      ),
    ).toEqual(same);
  });

  it('重复迁移幂等：第二次源已不在，目标原样返回且不重建源', () => {
    const second = migrateEc20SimProfile(
      { fromSimKey: IMSI_C, simKey: ICCID_C, kind: 'iccid', iccid: ICCID_C, imsi: IMSI_C },
      dbFile,
    )!;
    expect(second.sim_key).toBe(ICCID_C);
    expect(getEc20SimProfile(IMSI_C, dbFile)).toBeNull();
  });

  it('非法入参 fail-loud：空源 key / 非法目标身份', () => {
    expect(() =>
      migrateEc20SimProfile(
        { fromSimKey: '  ', simKey: ICCID_C, kind: 'iccid', iccid: ICCID_C, imsi: null },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
    expect(() =>
      migrateEc20SimProfile(
        { fromSimKey: IMSI_C, simKey: '123', kind: 'iccid', iccid: '123', imsi: null },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
  });
});

/* ============================== SQL 出处守卫 ============================== */

describe('SQL 出处守卫：ec20_sim_profiles 只许 store/schema 触碰', () => {
  const SRC_ROOT = path.resolve(__dirname, '../../src');
  const ALLOWED = new Set(['ec20/store.ts', 'ec20/schema.ts']);

  function walk(dir: string): string[] {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(p));
      else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
    }
    return out;
  }

  function stripComments(text: string): string {
    return text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
  }

  it('src 内没有 store/schema 之外的 ec20_sim_profiles SQL', () => {
    const offenders: string[] = [];
    const re = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE|INDEX\s+ON)\s+(ec20_sim_profiles)\b/gi;
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      if (re.test(stripComments(fs.readFileSync(file, 'utf8')))) offenders.push(rel);
      re.lastIndex = 0;
    }
    expect(offenders).toEqual([]);
  });

  it('服务层不读不写全局设置键 ec20_phone_number', () => {
    for (const rel of ['ec20/service.ts', 'ec20/store.ts', 'ec20/simIdentity.ts']) {
      const text = stripComments(fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8'));
      expect(text, rel).not.toContain('ec20_phone_number');
    }
  });
});