/**
 * L-A（老机型兼容，2026-11-12）：同步查询诚实性单测。
 *
 * 钉三层（全部假 exec，零真机零库）：
 *  1. runShellCommand 新增 stderr 通道 + 旧 output 口径逐字节不变；
 *  2. recognizeQueryFailure 命中（权限/provider）⇒ 该类 {queryFailed:true, queryError:首行≤200}，
 *     错误文本**绝不进解析**、不入库；
 *  3. 未命中 ⇒ 现行形状逐键不变（成功对象零新键——既有 toEqual 断言的兼容前提）；
 *     'unknown' 类杂音（无害 warning / 普通 adb 失败）不当错误也不洗白。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { promisify } from 'node:util';

const USB = 'R5CN90784DH';

interface ExecEntry {
  needle: string;
  stdout?: string;
  stderr?: string;
  reject?: Error;
}
const execState = vi.hoisted(() => ({
  table: [] as Array<{ needle: string; stdout?: string; stderr?: string; rejectMsg?: string; rejectStderr?: string }>,
  commands: [] as string[],
}));

vi.mock('child_process', () => {
  const settle = (cmd: string): Promise<{ stdout: string; stderr: string }> => {
    execState.commands.push(cmd);
    for (const e of execState.table) {
      if (!cmd.includes(e.needle)) continue;
      if (e.rejectMsg) {
        const err = new Error(e.rejectMsg) as Error & { stderr?: string };
        if (e.rejectStderr !== undefined) err.stderr = e.rejectStderr;
        return Promise.reject(err);
      }
      return Promise.resolve({ stdout: e.stdout ?? '', stderr: e.stderr ?? '' });
    }
    return Promise.resolve({ stdout: '', stderr: '' });
  };
  type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;
  const exec = vi.fn((cmd: string, optsOrCb: unknown, maybeCb?: ExecCallback) => {
    const callback = typeof optsOrCb === 'function' ? (optsOrCb as ExecCallback) : maybeCb;
    settle(cmd).then(
      ({ stdout, stderr }) => callback?.(null, stdout, stderr),
      (err) => callback?.(err),
    );
  });
  (exec as any)[promisify.custom] = (cmd: string) => settle(cmd);
  return { exec, execFile: vi.fn(), spawn: vi.fn() };
});

vi.mock('electron', () => ({ app: { getPath: () => '/tmp/unused' } }));

const dbSpy = vi.hoisted(() => ({
  addCallsBatch: vi.fn(() => ({ inserted: 1, skipped: 0 })),
  addSmsBatch: vi.fn(() => ({ inserted: 1, skipped: 0, newRecords: [] })),
  addMmsBatch: vi.fn(() => ({ inserted: 0, skipped: 0, newRecords: [] })),
  addMmsAttachment: vi.fn(() => 1),
  updateMmsAttachmentFilepath: vi.fn(),
  updateMmsDetails: vi.fn(),
}));
vi.mock('../../src/database.js', () => ({ ...dbSpy }));

const courtSpy = vi.hoisted(() => ({
  processSmsCourtLinks: vi.fn(async (..._args: unknown[]) => []),
}));
vi.mock('../../src/courtPdfDownloader.js', () => ({ ...courtSpy }));

const pushSpy = vi.hoisted(() => ({
  forwardSmsViaRules: vi.fn(async () => []),
}));
vi.mock('../../src/pusher.js', () => ({ ...pushSpy }));

vi.mock('../../src/adb.js', () => ({
  runAdbExecOut: vi.fn(async () => ({ success: false, data: null })),
  runAdbCommand: vi.fn(async () => ({ success: false, output: '' })),
}));

// @ts-expect-error TS7016 syncManager.js 无类型声明（src/*.js 不在 tsconfig.include 内）
const syncMod: { SyncManager: new (arg: unknown) => any } = await import('../../src/syncManager.js');

const A9_SMS_STDERR =
  'Error while accessing provider:sms\njava.lang.SecurityException: Permission Denial: opening provider com.android.providers.telephony.SmsProvider requires android.permission.READ_SMS';
const CALL_ROW = 'Row: 0 _id=42, date=1767323045000, type=1, number=13800000000, duration=12';

function mgr() {
  return new syncMod.SyncManager(USB);
}

beforeEach(() => {
  execState.table = [];
  execState.commands.length = 0;
  for (const fn of Object.values(dbSpy)) fn.mockClear?.();
});

describe('runShellCommand：stderr 通道新增、output 口径不变', () => {
  it('成功 ⇒ {success:true, output:stdout||stderr, stderr}', async () => {
    execState.table = [{ needle: 'content://sms', stdout: 'OUT', stderr: 'ERR' }];
    expect(await mgr().runShellCommand('adb -s S shell "content query --uri content://sms"'))
      .toEqual({ success: true, output: 'OUT', stderr: 'ERR' });
  });
  it('stdout 空 ⇒ output 回落 stderr（旧 `stdout || stderr` 口径逐字保留，消费方零破坏）', async () => {
    execState.table = [{ needle: 'content://sms', stdout: '', stderr: 'ERR-ONLY' }];
    expect(await mgr().runShellCommand('adb shell "content query --uri content://sms"'))
      .toEqual({ success: true, output: 'ERR-ONLY', stderr: 'ERR-ONLY' });
  });
  it('exec 抛错 ⇒ {success:false, output:message, stderr:error.stderr ?? message}', async () => {
    execState.table = [{ needle: 'content://mms', rejectMsg: 'Command failed: boom', rejectStderr: 'real stderr text' }];
    expect(await mgr().runShellCommand('adb shell "content query --uri content://mms"'))
      .toEqual({ success: false, output: 'Command failed: boom', stderr: 'real stderr text' });
    execState.table = [{ needle: 'content://mms', rejectMsg: 'plain failure' }];
    expect(await mgr().runShellCommand('adb shell "content query --uri content://mms"'))
      .toEqual({ success: false, output: 'plain failure', stderr: 'plain failure' });
  });
});

describe('sms 阶段：A9 吞异常 exit 0 必须如实判失败', () => {
  it('success=true + stderr 权限/provider 特征 + stdout 空 ⇒ queryFailed+queryError，一条不插', async () => {
    execState.table = [{ needle: 'content://sms', stdout: '', stderr: A9_SMS_STDERR }];
    const summary = await mgr().syncSms();
    expect(summary).toEqual({
      inserted: 0,
      skipped: 0,
      pdfCount: 0,
      queryFailed: true,
      maxDate: null,
      queryError: 'Error while accessing provider:sms', // 首行摘录（分类仍按权限成因）
    });
    expect(dbSpy.addSmsBatch).not.toHaveBeenCalled();
    expect(courtSpy.processSmsCourtLinks).not.toHaveBeenCalled();
  });

  it('queryError ≤200 字符且无换行（首行截断，超长单行也钳住）', async () => {
    const longLine = 'Permission Denial: ' + 'x'.repeat(500);
    execState.table = [{ needle: 'content://sms', stdout: '', stderr: longLine }];
    const summary = await mgr().syncSms();
    expect(summary.queryError).toHaveLength(200);
    expect(summary.queryError).not.toContain('\n');
    expect(summary.queryError).not.toContain('\r');
  });

  it('评审轮 P2：stderr 前导空行/空白 ⇒ queryError 摘首个「非空行」（空串不得顶掉真错误）', async () => {
    execState.table = [{
      needle: 'content://sms',
      stdout: '',
      stderr: '\n\r\n   Error while accessing provider:sms  \njava.lang.SecurityException: Permission Denial',
    }];
    const summary = await mgr().syncSms();
    expect(summary.queryFailed).toBe(true);
    expect(summary.queryError).toBe('Error while accessing provider:sms');
  });
});

describe('calls 阶段：现行形状零破坏', () => {
  it('行数据 + 无害 warning stderr ⇒ 正常解析入库，成功对象**不带** queryError 键（逐键钉）', async () => {
    execState.table = [{ needle: 'content://call_log', stdout: CALL_ROW, stderr: 'warning: skipped 1 entry\n' }];
    const summary = await mgr().syncCalls();
    expect(summary).toEqual({
      inserted: 1,
      skipped: 0,
      queryFailed: false,
      maxDate: 1767323045000,
    });
    expect(Object.keys(summary).sort()).toEqual(['inserted', 'maxDate', 'queryFailed', 'skipped']);
    expect(dbSpy.addCallsBatch).toHaveBeenCalledTimes(1);
  });

  it('普通 adb 失败（' + 'Command failed: boom' + '）⇒ 老形状逐键不变、无 queryError', async () => {
    execState.table = [{ needle: 'content://call_log', rejectMsg: 'Command failed: boom' }];
    const summary = await mgr().syncCalls();
    expect(summary).toEqual({ inserted: 0, skipped: 0, queryFailed: true, maxDate: null });
    expect('queryError' in summary).toBe(false);
  });

  it('exec 抛错且消息含 SecurityException ⇒ 如实带 queryError（错误文本不被当行数据）', async () => {
    execState.table = [{
      needle: 'content://call_log',
      rejectMsg: 'Command failed: java.lang.SecurityException: Permission Denial: reading call_log',
    }];
    const summary = await mgr().syncCalls();
    expect(summary.queryFailed).toBe(true);
    expect(summary.queryError).toContain('SecurityException');
    expect(dbSpy.addCallsBatch).not.toHaveBeenCalled();
  });

  it('0 行真没数据（exit 0 正常空返回）⇒ queryFailed:false 可写位（与失败严格区分）', async () => {
    execState.table = [{ needle: 'content://call_log', stdout: 'No result found.\n', stderr: '' }];
    const summary = await mgr().syncCalls();
    expect(summary).toEqual({ inserted: 0, skipped: 0, queryFailed: false, maxDate: null });
  });
});

describe('mms 阶段：同口径（无 pdfCount 键）', () => {
  it('provider 报错 ⇒ queryFailed+queryError，形状无 pdfCount', async () => {
    execState.table = [{
      needle: 'content://mms ',
      stdout: '',
      stderr: 'Error while accessing provider:mms\nandroid.database.SQLException: flaky',
    }];
    const summary = await mgr().syncMms();
    expect(summary).toEqual({
      inserted: 0,
      skipped: 0,
      queryFailed: true,
      maxDate: null,
      queryError: 'Error while accessing provider:mms',
    });
    expect(dbSpy.addMmsBatch).not.toHaveBeenCalled();
  });
});

describe('无通道守卫在能力归类之前（早退形状零新键）', () => {
  it('serial 空 ⇒ {queryFailed:true} 老形状，不发 exec、不带 queryError', async () => {
    const m = new syncMod.SyncManager({ serial: null, canonicalId: null, getSerial: () => null });
    const summary = await m.syncSms();
    expect(summary).toEqual({ inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null });
    expect(execState.commands.length).toBe(0);
  });
});
