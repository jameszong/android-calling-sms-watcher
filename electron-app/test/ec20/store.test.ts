/**
 * EC20 P1-D1 数据层契约（严格 TDD：本文件先于实现编写并跑红）。
 *
 * 覆盖任务书 §2「TDD 验收（先红）」全部断言面：
 *  - 纯函数：ec20DeviceId / maskImei / ec20DisplayName / ec20AndroidId（形态与 fail-loud）；
 *  - ec20_devices：upsert 幂等、默认显示名绝不含完整 IMEI、号码归一、enabled/last_seen；
 *  - ec20_sms_outbox：pending→submitted→delivered、失败重试 attempts/error 保留、
 *    pending 列表排除 delivered/failed、outboxId 调用方给定或只生成一次（绝不来自 SCTS）；
 *  - calls：createEc20Call 幂等键、call_status 八态、updateCallOutcome 单口、
 *    findActiveEc20Call、旧 NULL 行兼容；
 *  - 出处守卫：ec20 表 SQL 只许出现在 store.ts / schema.ts。
 *
 * 隔离：vi.mock('electron') + 临时目录 + 真 initDb（建库形状=生产库形状）；
 * 绝不触碰生产库。零设备 / 零网络 / 零串口。
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  EC20_CALL_STATUSES,
  EC20_OUTBOX_STATUSES,
  Ec20StoreError,
  createEc20Call,
  createOutbox,
  ec20AndroidId,
  ec20DeviceId,
  ec20DisplayName,
  findActiveEc20Call,
  getEc20Device,
  getOutbox,
  listEc20Devices,
  listNonTerminalEc20Calls,
  listPendingOutbox,
  markEc20Seen,
  markOutboxDelivered,
  markOutboxFailed,
  markOutboxSubmitted,
  maskImei,
  setEc20Enabled,
  updateCallOutcome,
  upsertEc20Device,
} from '../../src/ec20/store';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-ec20-store-'));
vi.mock('electron', () => ({ app: { getPath: () => tmpDir } }));

const dbFile = path.join(tmpDir, 'android_monitor.db');

// @ts-expect-error TS7016 database.js 无类型声明（import 与注解同行，指令才能命中错误位置）
const dbMod: { initDb: () => void } = await import('../../src/database.js');

type SqliteDb = InstanceType<typeof Database>;

/** 15 位测试 IMEI（序号保证各用例互不共享设备行）。 */
function testImei(seq: number): string {
  return `86123456789${String(seq).padStart(4, '0')}`;
}

function openDb(): SqliteDb {
  return new Database(dbFile);
}

function countRows(table: string): number {
  const db = openDb();
  try {
    return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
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

/* ============================== 纯函数 ============================== */

describe('纯函数：设备 id / 掩码 / 显示名 / android_id', () => {
  const IMEI = '861234567890123';

  it('状态枚举与任务书闭集逐字一致（单一出处）', () => {
    expect([...EC20_CALL_STATUSES]).toEqual([
      'ringing',
      'active',
      'ended',
      'missed',
      'rejected',
      'failed',
      'busy',
      'no_answer',
    ]);
    expect([...EC20_OUTBOX_STATUSES]).toEqual(['pending', 'submitted', 'delivered', 'failed']);
  });

  it('ec20DeviceId 生成 ec20:<IMEI> 并去掉首尾空白', () => {
    expect(ec20DeviceId(IMEI)).toBe(`ec20:${IMEI}`);
    expect(ec20DeviceId(`  ${IMEI}  `)).toBe(`ec20:${IMEI}`);
  });

  it('ec20DeviceId 空 IMEI fail-loud；不接受已带 ec20: 前缀的串', () => {
    expect(() => ec20DeviceId('   ')).toThrow(Ec20StoreError);
    expect(() => ec20DeviceId(`ec20:${IMEI}`)).toThrow(Ec20StoreError);
  });

  it('maskImei 只保留尾 4 位，绝不产出完整 IMEI', () => {
    expect(maskImei(IMEI)).toBe('***********0123');
    expect(maskImei(IMEI)).not.toContain(IMEI);
    expect(maskImei(IMEI)).toHaveLength(IMEI.length);
    // 过短输入整体掩码，避免“尾 4 位=全串”泄漏
    expect(maskImei('1234')).toBe('****');
    expect(maskImei('')).toBe('');
  });

  it('ec20DisplayName 是确定性的尾号策略，且绝不含完整 IMEI', () => {
    expect(ec20DisplayName(IMEI)).toBe('EC20 尾号0123');
    expect(ec20DisplayName(IMEI)).toBe(ec20DisplayName(IMEI));
    expect(ec20DisplayName(IMEI)).not.toContain(IMEI);
    expect(ec20DisplayName('')).toBe('EC20');
    expect(ec20DisplayName('1234')).toBe('EC20');
  });

  it('ec20AndroidId 是幂等键形态（ec20:<IMEI>:<kind>:<seed>），不是 Android _id', () => {
    expect(ec20AndroidId(IMEI, 'call', 'seed-1')).toBe(`ec20:${IMEI}:call:seed-1`);
    expect(ec20AndroidId(IMEI, 'sms', 'seed-1')).toBe(`ec20:${IMEI}:sms:seed-1`);
    expect(ec20AndroidId(IMEI, 'call', 'seed-1')).not.toMatch(/^\d+$/);
    expect(() => ec20AndroidId(IMEI, 'call', '  ')).toThrow(Ec20StoreError);
  });
});

/* ============================== 设备表 ============================== */

describe('ec20_devices：upsert 幂等 / 显示名脱敏 / 归一号码', () => {
  it('upsert 新建：默认显示名脱敏、号码归一、默认值就位', () => {
    const imei = testImei(1);
    const row = upsertEc20Device(
      {
        imei,
        phoneNumber: '+86 138-0013-8000',
        iccid: '8986001234',
        firmware: 'EC20CEFAGR08A03M4G',
        lastAtPort: 'COM17',
      },
      dbFile,
    );
    expect(row.imei).toBe(imei);
    expect(row.display_name).toBe(ec20DisplayName(imei));
    expect(row.display_name).not.toContain(imei);
    expect(row.phone_number).toBe('13800138000');
    expect(row.iccid).toBe('8986001234');
    expect(row.firmware).toBe('EC20CEFAGR08A03M4G');
    expect(row.last_at_port).toBe('COM17');
    expect(row.last_seen_ms).toBe(0);
    expect(row.enabled).toBe(1);
    expect(row.created_ms).toBeGreaterThan(0);
    expect(row.updated_ms).toBeGreaterThanOrEqual(row.created_ms);
    expect(getEc20Device(imei, dbFile)).toEqual(row);
  });

  it('upsert 同 IMEI 幂等：只一行、created_ms 不变、省略字段不覆盖', () => {
    const imei = testImei(2);
    const first = upsertEc20Device({ imei, firmware: 'FW1' }, dbFile);
    const second = upsertEc20Device(
      { imei, firmware: 'FW2', lastSeenMs: 1_700_000_000_000 },
      dbFile,
    );
    expect(second.created_ms).toBe(first.created_ms);
    expect(second.firmware).toBe('FW2');
    expect(second.last_seen_ms).toBe(1_700_000_000_000);
    expect(second.display_name).toBe(first.display_name);
    expect(countRows('ec20_devices')).toBeGreaterThan(0);
    const db = openDb();
    try {
      const n = (
        db.prepare('SELECT COUNT(*) AS c FROM ec20_devices WHERE imei = ?').get(imei) as { c: number }
      ).c;
      expect(n).toBe(1);
    } finally {
      db.close();
    }
  });

  it('displayName 含完整 IMEI ⇒ fail-loud 且不落库', () => {
    const imei = testImei(3);
    expect(() => upsertEc20Device({ imei, displayName: `我的设备 ${imei}` }, dbFile)).toThrow(
      Ec20StoreError,
    );
    expect(getEc20Device(imei, dbFile)).toBeNull();
  });

  it('自定义显示名被保留：后续 upsert 省略 displayName 不覆盖用户命名', () => {
    const imei = testImei(4);
    const first = upsertEc20Device({ imei, displayName: '办公室 4G' }, dbFile);
    expect(first.display_name).toBe('办公室 4G');
    const second = upsertEc20Device({ imei, firmware: 'FW9' }, dbFile);
    expect(second.display_name).toBe('办公室 4G');
  });

  it('upsert 显式 null 清空可空列；归一后空号码落 NULL', () => {
    const imei = testImei(5);
    upsertEc20Device({ imei, iccid: 'ICCID-1', phoneNumber: '13800138000' }, dbFile);
    const cleared = upsertEc20Device({ imei, iccid: null, phoneNumber: '未知' }, dbFile);
    expect(cleared.iccid).toBeNull();
    expect(cleared.phone_number).toBeNull();
  });

  it('listEc20Devices 返回全部设备（按 created_ms, imei 稳定排序）', () => {
    const a = testImei(6);
    const b = testImei(7);
    upsertEc20Device({ imei: b }, dbFile);
    upsertEc20Device({ imei: a }, dbFile);
    const rows = listEc20Devices(dbFile);
    const ids = rows.map((r) => r.imei);
    expect(ids).toContain(a);
    expect(ids).toContain(b);
    for (let i = 1; i < rows.length; i += 1) {
      const prev = rows[i - 1];
      const cur = rows[i];
      expect(
        prev.created_ms < cur.created_ms ||
          (prev.created_ms === cur.created_ms && prev.imei <= cur.imei),
      ).toBe(true);
    }
  });

  it('markEc20Seen 更新 last_seen_ms/last_at_port；未知设备 fail-loud', () => {
    const imei = testImei(8);
    upsertEc20Device({ imei }, dbFile);
    const seen = markEc20Seen(imei, { lastSeenMs: 1_711_111_111_111, lastAtPort: 'COM99' }, dbFile);
    expect(seen.last_seen_ms).toBe(1_711_111_111_111);
    expect(seen.last_at_port).toBe('COM99');
    const seenNow = markEc20Seen(imei, {}, dbFile);
    expect(seenNow.last_seen_ms).toBeGreaterThanOrEqual(1_711_111_111_111);
    expect(() => markEc20Seen(testImei(8999), {}, dbFile)).toThrow(Ec20StoreError);
  });

  it('setEc20Enabled 开关持久化；未知设备 fail-loud', () => {
    const imei = testImei(9);
    upsertEc20Device({ imei }, dbFile);
    expect(setEc20Enabled(imei, false, dbFile).enabled).toBe(0);
    expect(getEc20Device(imei, dbFile)?.enabled).toBe(0);
    expect(setEc20Enabled(imei, true, dbFile).enabled).toBe(1);
    expect(() => setEc20Enabled(testImei(8998), true, dbFile)).toThrow(Ec20StoreError);
  });
});

/* ============================== 发件箱 ============================== */

describe('ec20_sms_outbox：状态机 / 重试 / pending 语义', () => {
  const DEV = testImei(10);

  it('createOutbox 默认 pending、目的地归一、device_id=ec20:<IMEI>、生成 UUID', () => {
    const row = createOutbox(
      { imei: DEV, destination: '+86 138-0013-8000', body: '你好，法院', encoding: 'ucs2' },
      dbFile,
    );
    expect(row.device_id).toBe(`ec20:${DEV}`);
    expect(row.destination).toBe('13800138000');
    expect(row.body).toBe('你好，法院');
    expect(row.encoding).toBe('ucs2');
    expect(row.parts).toBe(1);
    expect(row.status).toBe('pending');
    expect(row.attempts).toBe(0);
    expect(row.error).toBeNull();
    expect(row.sms_id).toBeNull();
    expect(row.mr).toBeNull();
    expect(row.boot_epoch).toBeNull();
    expect(row.submitted_ms).toBeNull();
    expect(row.delivered_ms).toBeNull();
    expect(row.outbox_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(getOutbox(row.outbox_id, dbFile)).toEqual(row);
  });

  it('outboxId 调用方给定则原样使用，重复 create 幂等且不重置状态', () => {
    const a = createOutbox(
      {
        imei: DEV,
        destination: '13800138000',
        body: 'A',
        encoding: 'ucs2',
        outboxId: 'fixed-outbox-1',
      },
      dbFile,
    );
    expect(a.outbox_id).toBe('fixed-outbox-1');
    markOutboxSubmitted('fixed-outbox-1', { mr: 3 }, dbFile);
    const again = createOutbox(
      {
        imei: DEV,
        destination: '13800138000',
        body: 'A',
        encoding: 'ucs2',
        outboxId: 'fixed-outbox-1',
      },
      dbFile,
    );
    expect(again.created_ms).toBe(a.created_ms);
    expect(again.status).toBe('submitted');
    expect(again.attempts).toBe(1);
  });

  it('outboxId 复用但内容不同 ⇒ fail-loud（不静默丢消息）', () => {
    createOutbox(
      { imei: DEV, destination: '13800138000', body: 'A', encoding: 'ucs2', outboxId: 'fixed-2' },
      dbFile,
    );
    expect(() =>
      createOutbox(
        { imei: DEV, destination: '13800138000', body: 'B', encoding: 'ucs2', outboxId: 'fixed-2' },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
  });

  it('outboxId 只生成一次、与 SCTS 无关：同内容两次生成不同 id', () => {
    const g1 = createOutbox(
      { imei: DEV, destination: '13800138000', body: 'same', encoding: 'ucs2' },
      dbFile,
    );
    const g2 = createOutbox(
      { imei: DEV, destination: '13800138000', body: 'same', encoding: 'ucs2' },
      dbFile,
    );
    expect(g1.outbox_id).not.toBe(g2.outbox_id);
    // 以 SCTS 形态的串并不会成为 id 来源：接口不接受 scts，id 为 UUID
    expect(g1.outbox_id).not.toMatch(/^\d{12,}/);
  });

  it('目的地归一后为空 / parts 非法 / body 为空 ⇒ fail-loud', () => {
    expect(() =>
      createOutbox({ imei: DEV, destination: '未知', body: 'x', encoding: 'ucs2' }, dbFile),
    ).toThrow(Ec20StoreError);
    expect(() =>
      createOutbox({ imei: DEV, destination: '13800138000', body: 'x', encoding: 'ucs2', parts: 0 }, dbFile),
    ).toThrow(Ec20StoreError);
    expect(() =>
      createOutbox({ imei: DEV, destination: '13800138000', body: '', encoding: 'ucs2' }, dbFile),
    ).toThrow(Ec20StoreError);
  });

  it('生命周期 pending→submitted→delivered；delivered 幂等不覆盖时间', () => {
    createOutbox(
      { imei: DEV, destination: '13800138000', body: 'life', encoding: 'ucs2', outboxId: 'life-1' },
      dbFile,
    );
    const submitted = markOutboxSubmitted(
      'life-1',
      { mr: 7, bootEpoch: 'boot-9', smsId: 42 },
      dbFile,
    );
    expect(submitted.status).toBe('submitted');
    expect(submitted.attempts).toBe(1);
    expect(submitted.submitted_ms).toBeGreaterThan(0);
    expect(submitted.mr).toBe(7);
    expect(submitted.boot_epoch).toBe('boot-9');
    expect(submitted.sms_id).toBe(42);

    const delivered = markOutboxDelivered('life-1', dbFile);
    expect(delivered.status).toBe('delivered');
    expect(delivered.delivered_ms).toBeGreaterThan(0);
    expect(delivered.attempts).toBe(1);

    const deliveredAgain = markOutboxDelivered('life-1', dbFile);
    expect(deliveredAgain.delivered_ms).toBe(delivered.delivered_ms);
  });

  it('失败可重试：attempts 累加、error 不被重试清空、最新失败原因覆盖旧值', () => {
    createOutbox(
      { imei: DEV, destination: '13800138000', body: 'retry', encoding: 'ucs2', outboxId: 'retry-1' },
      dbFile,
    );
    const f1 = markOutboxFailed('retry-1', 'CMS ERROR 500', dbFile);
    expect(f1.status).toBe('failed');
    expect(f1.attempts).toBe(1);
    expect(f1.error).toBe('CMS ERROR 500');

    const s1 = markOutboxSubmitted('retry-1', { mr: 11 }, dbFile);
    expect(s1.status).toBe('submitted');
    expect(s1.attempts).toBe(2);
    // 重试不得洗白上一次错误（attempts/error 都保留）
    expect(s1.error).toBe('CMS ERROR 500');

    const f2 = markOutboxFailed('retry-1', 'CMS ERROR 302', dbFile);
    expect(f2.status).toBe('failed');
    expect(f2.attempts).toBe(2); // 提交阶段已计过本次尝试
    expect(f2.error).toBe('CMS ERROR 302');

    const s2 = markOutboxSubmitted('retry-1', { mr: 12 }, dbFile);
    expect(s2.attempts).toBe(3);
  });

  it('listPendingOutbox 只返回 pending/submitted；delivered/failed 一律排除', () => {
    const imei = testImei(11);
    createOutbox(
      { imei, destination: '13800138000', body: 'p1', encoding: 'ucs2', outboxId: 'pend-1' },
      dbFile,
    );
    createOutbox(
      { imei, destination: '13800138000', body: 'p2', encoding: 'ucs2', outboxId: 'pend-2' },
      dbFile,
    );
    createOutbox(
      { imei, destination: '13800138000', body: 'p3', encoding: 'ucs2', outboxId: 'pend-3' },
      dbFile,
    );
    markOutboxSubmitted('pend-2', {}, dbFile);
    markOutboxDelivered('pend-2', dbFile);
    markOutboxFailed('pend-3', 'CMS ERROR 302', dbFile);

    const pending = listPendingOutbox(imei, dbFile);
    expect(pending.map((r) => r.outbox_id)).toEqual(['pend-1']);
    expect(pending.some((r) => r.status === 'delivered')).toBe(false);
    expect(pending.some((r) => r.status === 'failed')).toBe(false);

    markOutboxSubmitted('pend-1', {}, dbFile); // submitted 仍在 drain 窗口
    const still = listPendingOutbox(imei, dbFile);
    expect(still.map((r) => r.outbox_id)).toEqual(['pend-1']);
    expect(still[0].status).toBe('submitted');
  });

  it('listPendingOutbox 按设备过滤，不串设备', () => {
    const a = testImei(12);
    const b = testImei(13);
    createOutbox(
      { imei: a, destination: '13800138000', body: 'a', encoding: 'ucs2', outboxId: 'dev-a-1' },
      dbFile,
    );
    createOutbox(
      { imei: b, destination: '13800138001', body: 'b', encoding: 'ucs2', outboxId: 'dev-b-1' },
      dbFile,
    );
    expect(listPendingOutbox(a, dbFile).map((r) => r.outbox_id)).toEqual(['dev-a-1']);
    expect(listPendingOutbox(b, dbFile).map((r) => r.outbox_id)).toEqual(['dev-b-1']);
    const all = listPendingOutbox(null, dbFile).map((r) => r.outbox_id);
    expect(all).toContain('dev-a-1');
    expect(all).toContain('dev-b-1');
  });

  it('pending 直接 delivered、delivered 再 submit/fail、未知 id ⇒ fail-loud', () => {
    createOutbox(
      { imei: DEV, destination: '13800138000', body: 'z', encoding: 'ucs2', outboxId: 'trans-3' },
      dbFile,
    );
    expect(() => markOutboxDelivered('trans-3', dbFile)).toThrow(Ec20StoreError);

    markOutboxSubmitted('trans-3', {}, dbFile);
    markOutboxDelivered('trans-3', dbFile);
    expect(() => markOutboxSubmitted('trans-3', {}, dbFile)).toThrow(Ec20StoreError);
    expect(() => markOutboxFailed('trans-3', 'late error', dbFile)).toThrow(Ec20StoreError);

    expect(() => markOutboxSubmitted('no-such-outbox', {}, dbFile)).toThrow(Ec20StoreError);
    expect(() => markOutboxFailed('no-such-outbox', 'err', dbFile)).toThrow(Ec20StoreError);
    expect(() => markOutboxDelivered('no-such-outbox', dbFile)).toThrow(Ec20StoreError);
    expect(getOutbox('no-such-outbox', dbFile)).toBeNull();

    createOutbox(
      { imei: DEV, destination: '13800138000', body: 'e', encoding: 'ucs2', outboxId: 'trans-4' },
      dbFile,
    );
    expect(() => markOutboxFailed('trans-4', '   ', dbFile)).toThrow(Ec20StoreError);
  });
});

/* ============================== 通话行 ============================== */

describe('calls：EC20 通话行、状态单口、旧 NULL 兼容', () => {
  it('createEc20Call 写归一号码 / ec20 双 id / call_status；joined_mid_call 默认 0', () => {
    const imei = testImei(20);
    const row = createEc20Call(
      {
        imei,
        seed: 'call-seed-1',
        direction: '呼入',
        number: '+86 138-0013-8000',
        callStatus: 'ringing',
        time: '2026-11-23T12:00:00.000Z',
      },
      dbFile,
    );
    expect(row.device_id).toBe(`ec20:${imei}`);
    expect(row.android_id).toBe(`ec20:${imei}:call:call-seed-1`);
    expect(row.number).toBe('13800138000');
    expect(row.direction).toBe('呼入');
    expect(row.call_status).toBe('ringing');
    expect(row.call_end_ms).toBeNull();
    expect(row.joined_mid_call).toBe(0);
    expect(row.time).toBe('2026-11-23T12:00:00.000Z');
    expect(row.duration).toBe('0:00:00');
  });

  it('createEc20Call 按 (device_id, android_id) 幂等；不同 seed 是新行', () => {
    const imei = testImei(21);
    const base = {
      imei,
      direction: '呼出' as const,
      number: '13800138000',
      callStatus: 'ringing' as const,
    };
    const a = createEc20Call({ ...base, seed: 'dup' }, dbFile);
    const b = createEc20Call({ ...base, seed: 'dup', callStatus: 'active' }, dbFile);
    expect(b.id).toBe(a.id);
    expect(b.call_status).toBe('ringing'); // 幂等不覆盖既有状态；状态变更只能走 updateCallOutcome
    const c = createEc20Call({ ...base, seed: 'dup-2' }, dbFile);
    expect(c.id).not.toBe(a.id);
    const db = openDb();
    try {
      const n = (
        db
          .prepare('SELECT COUNT(*) AS c FROM calls WHERE device_id = ? AND android_id IN (?, ?)')
          .get(`ec20:${imei}`, `ec20:${imei}:call:dup`, `ec20:${imei}:call:dup-2`) as { c: number }
      ).c;
      expect(n).toBe(2);
    } finally {
      db.close();
    }
  });

  it('固话号码归一保留区号（去分隔符）', () => {
    const imei = testImei(22);
    const row = createEc20Call(
      {
        imei,
        seed: 'landline',
        direction: '呼出',
        number: ' 010-1234 5678 ',
        callStatus: 'ringing',
      },
      dbFile,
    );
    expect(row.number).toBe('01012345678');
  });

  it('updateCallOutcome 单口：结束/拒绝/未接/失败态/中途接入', () => {
    const imei = testImei(23);
    const create = (seed: string) =>
      createEc20Call(
        { imei, seed, direction: '呼入', number: '13800138000', callStatus: 'ringing' },
        dbFile,
      );

    const ended = create('end-1');
    const done = updateCallOutcome(ended.id, { callStatus: 'ended', callEndMs: 1_700_000_001_234 }, dbFile);
    expect(done.call_status).toBe('ended');
    expect(done.call_end_ms).toBe(1_700_000_001_234);

    expect(updateCallOutcome(create('rej-1').id, { callStatus: 'rejected', callEndMs: 123 }, dbFile).call_status).toBe('rejected');
    expect(updateCallOutcome(create('miss-1').id, { callStatus: 'missed' }, dbFile).call_status).toBe('missed');
    for (const s of ['failed', 'busy', 'no_answer'] as const) {
      expect(updateCallOutcome(create(`st-${s}`).id, { callStatus: s }, dbFile).call_status).toBe(s);
    }

    const joined = create('join-1');
    const joinedRow = updateCallOutcome(joined.id, { callStatus: 'active', joinedMidCall: true }, dbFile);
    expect(joinedRow.joined_mid_call).toBe(1);
    const unjoined = updateCallOutcome(joined.id, { callStatus: 'active', joinedMidCall: false }, dbFile);
    expect(unjoined.joined_mid_call).toBe(0);
  });

  it('findActiveEc20Call 只认 ringing/active，且按设备隔离', () => {
    const imei = testImei(24);
    const other = testImei(25);
    const a = createEc20Call(
      { imei, seed: 'act-1', direction: '呼出', number: '13800138000', callStatus: 'ringing' },
      dbFile,
    );
    expect(findActiveEc20Call(imei, dbFile)?.id).toBe(a.id);

    updateCallOutcome(a.id, { callStatus: 'active' }, dbFile);
    expect(findActiveEc20Call(imei, dbFile)?.id).toBe(a.id);

    const otherCall = createEc20Call(
      { imei: other, seed: 'act-2', direction: '呼入', number: '13900139000', callStatus: 'ringing' },
      dbFile,
    );
    expect(findActiveEc20Call(imei, dbFile)?.id).toBe(a.id); // 不串设备
    expect(findActiveEc20Call(other, dbFile)?.id).toBe(otherCall.id);

    updateCallOutcome(a.id, { callStatus: 'ended', callEndMs: 1 }, dbFile);
    expect(findActiveEc20Call(imei, dbFile)).toBeNull();

    const missed = createEc20Call(
      { imei, seed: 'act-3', direction: '呼入', number: '13700137000', callStatus: 'missed' },
      dbFile,
    );
    expect(findActiveEc20Call(imei, dbFile)).toBeNull();
    expect(missed.call_status).toBe('missed');
  });

  it('非法 call_status / 未知通话 id / 非法方向 ⇒ fail-loud', () => {
    const imei = testImei(26);
    expect(() =>
      createEc20Call(
        {
          imei,
          seed: 'bad-status',
          direction: '呼入',
          number: '13800138000',
          callStatus: 'talking' as never,
        },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
    expect(() => updateCallOutcome(99_999_999, { callStatus: 'ended' }, dbFile)).toThrow(
      Ec20StoreError,
    );
    expect(() =>
      createEc20Call(
        {
          imei,
          seed: 'bad-dir',
          direction: '乱七八糟' as never,
          number: '13800138000',
          callStatus: 'ringing',
        },
        dbFile,
      ),
    ).toThrow(Ec20StoreError);
  });

  it('旧 calls 行（新列 NULL/DEFAULT）保持兼容：不被回填、不参与活动查找', () => {
    const imei = testImei(27);
    const db = openDb();
    let legacyId = 0;
    try {
      const res = db
        .prepare(
          `INSERT INTO calls (time, direction, number, duration, device_id, recording_file)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('2026-01-02T03:04:05.000Z', '呼入', '13800138000', '0:00:05', 'LEGACY-SERIAL', '/tmp/x.wav');
      legacyId = Number(res.lastInsertRowid);
    } finally {
      db.close();
    }

    expect(findActiveEc20Call(imei, dbFile)).toBeNull();

    const db2 = openDb();
    try {
      const row = db2.prepare('SELECT * FROM calls WHERE id = ?').get(legacyId) as Record<
        string,
        unknown
      >;
      expect(row.call_status).toBeNull();
      expect(row.call_end_ms).toBeNull();
      expect(row.joined_mid_call).toBe(0);
      expect(row.direction).toBe('呼入');
      expect(row.number).toBe('13800138000');
    } finally {
      db2.close();
    }
  });

  it('updateCallOutcome 可写 duration（结束时刻按 H:MM:SS 落库）', () => {
    const imei = testImei(28);
    const row = createEc20Call(
      { imei, seed: 'dur-1', direction: '呼出', number: '13800138000', callStatus: 'ringing' },
      dbFile,
    );
    expect(row.duration).toBe('0:00:00');
    const ended = updateCallOutcome(
      row.id,
      { callStatus: 'ended', callEndMs: 1_700_000_065_000, duration: '0:01:05' },
      dbFile,
    );
    expect(ended.duration).toBe('0:01:05');
  });

  it('listNonTerminalEc20Calls 只取 EC20 的 ringing/active（跨设备、旧行不命中）', () => {
    const imeiA = testImei(29);
    const imeiB = testImei(30);
    const ringing = createEc20Call(
      { imei: imeiA, seed: 'recon-ring', direction: '呼入', number: '13800138000', callStatus: 'ringing' },
      dbFile,
    );
    const active = createEc20Call(
      { imei: imeiB, seed: 'recon-active', direction: '呼出', number: '13900139000', callStatus: 'ringing' },
      dbFile,
    );
    updateCallOutcome(active.id, { callStatus: 'active' }, dbFile);
    const ended = createEc20Call(
      { imei: imeiA, seed: 'recon-ended', direction: '呼入', number: '13700137000', callStatus: 'ringing' },
      dbFile,
    );
    updateCallOutcome(ended.id, { callStatus: 'ended', callEndMs: 1 }, dbFile);

    const db = openDb();
    let legacyId = 0;
    try {
      legacyId = Number(
        db
          .prepare(
            `INSERT INTO calls (time, direction, number, duration, device_id)
             VALUES (?, ?, ?, ?, ?)`,
          )
          .run('2026-01-02T03:04:05.000Z', '呼入', '13800138000', '0:00:00', 'LEGACY-SERIAL')
          .lastInsertRowid,
      );
      db.prepare('UPDATE calls SET call_status = ? WHERE id = ?').run('ringing', legacyId);
    } finally {
      db.close();
    }

    const all = listNonTerminalEc20Calls(dbFile);
    // 本测试文件的其他用例也会留下非终态 EC20 行（各用独立 IMEI），
    // 本断言只关心本用例的两台设备；同时确认非 EC20 旧行绝不入列。
    const rows = all.filter(
      (r) => r.device_id === `ec20:${imeiA}` || r.device_id === `ec20:${imeiB}`,
    );
    expect(rows.map((r) => r.id)).toEqual([ringing.id, active.id]);
    expect(rows.map((r) => r.call_status)).toEqual(['ringing', 'active']);
    expect(all.some((r) => r.id === legacyId)).toBe(false);
    expect(all.some((r) => r.device_id === 'LEGACY-SERIAL')).toBe(false);
  });
});

/* ============================== 出处守卫 ============================== */

/**
 * 「SQL 只在 store」是任务书 §2 的硬要求。本守卫把 ec20 表名的 SQL 用法
 * 限制在 store.ts / schema.ts 两处（database.js 只 import ensureEc20Schema，
 * 不出现表名 SQL）。任何 service/组件提前摸表 ⇒ 红。
 */
describe('SQL 出处守卫：ec20_* 表只许 store/schema 触碰', () => {
  const SRC_ROOT = path.resolve(__dirname, '../../src');
  // 与下方 rel（统一正斜杠）同口径——不能用 path.join（Windows 下是反斜杠）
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

  it('src 内没有 store/schema 之外的 ec20 表 SQL', () => {
    const offenders: string[] = [];
    const re = /\b(?:FROM|INTO|UPDATE|JOIN|TABLE|INDEX\s+ON)\s+(ec20_devices|ec20_sms_outbox|ec20_sim_profiles)\b/gi;
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      const text = stripComments(fs.readFileSync(file, 'utf8'));
      if (re.test(text)) offenders.push(rel);
      re.lastIndex = 0;
    }
    expect(offenders).toEqual([]);
  });
});