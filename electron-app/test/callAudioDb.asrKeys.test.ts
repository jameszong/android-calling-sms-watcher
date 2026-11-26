/**
 * D-ASR 数据层测试（临时 SQLite，零 electron/网络/设备）：
 *  - 两把 key 的 KV 登记（callAudio.asrApiKey / callAudio.asrApiKeyDoubao）读写回环；
 *  - writeCallAudioSettingsGuarded：生效态门禁 + **失败路径零触库**；
 *  - backfillAsrProvider 存量回填四分支、形状嗅探迁移（修复轮 Tom D1）与幂等两遍；
 *  - toSettingsView 两把 key 各自 masked/configured。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import {
  applySettingsDefaults,
  backfillAsrProvider,
  clearQueuedAsrTaskIdsForLanguageChange,
  readCallAudioSettings,
  toSettingsView,
  writeCallAudioSettings,
  writeCallAudioSettingsGuarded,
} from '../src/db/callRecordingService.js';
import type { CallAudioSettings } from '../src/db/types.js';

let tmpDir: string;
let dbFile: string;

/** 与 database.js:97 一致的 settings KV 最小形状（同 callAudioDb.test.ts 的建法） */
const CREATE_SETTINGS_MIN = `
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  )
`;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asrkeys-db-'));
  dbFile = path.join(tmpDir, 'test.db');
  const db = new Database(dbFile);
  db.exec(CREATE_SETTINGS_MIN);
  db.close();
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** 直接读 KV 原始行（绕过类型化读，钉“键名与存储形态”本身） */
function kv(key: string): string | null | undefined {
  const db = new Database(dbFile, { readonly: true });
  try {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined;
    return r ? r.value : undefined;
  } finally {
    db.close();
  }
}
function settingRows(): number {
  const db = new Database(dbFile, { readonly: true });
  try {
    return (db.prepare('SELECT COUNT(*) AS c FROM settings').get() as { c: number }).c;
  } finally {
    db.close();
  }
}

describe('两把 key 的 KV 登记', () => {
  it('asrApiKeyDoubao 读写回环，键名 = callAudio.asrApiKeyDoubao（既有 camelCase 风格）', () => {
    writeCallAudioSettings({ asrApiKey: 'mimo-k', asrApiKeyDoubao: 'doubao-k' }, dbFile);
    expect(kv('callAudio.asrApiKey')).toBe('mimo-k');
    expect(kv('callAudio.asrApiKeyDoubao')).toBe('doubao-k');
    const back = readCallAudioSettings(dbFile);
    expect(back.asrApiKey).toBe('mimo-k');
    expect(back.asrApiKeyDoubao).toBe('doubao-k');
  });
  it('空串照写（= 清空），与 asrApiKey 同纪律', () => {
    writeCallAudioSettings({ asrApiKeyDoubao: 'k' }, dbFile);
    writeCallAudioSettings({ asrApiKeyDoubao: '' }, dbFile);
    expect(kv('callAudio.asrApiKeyDoubao')).toBe('');
  });
});

describe('writeCallAudioSettingsGuarded（裁决 3：所选供应商 key 为空拒存）', () => {
  const consent = { asrEnabled: true, asrConsentAt: '2026-09-22 10:00:00' };
  it.each([
    ['开启 + doubao 无 key（只有 MiMo key）→ 拒', { ...consent, asrProvider: 'doubao', asrApiKey: 'm' }, false],
    ['开启 + doubao 本家 key → 放行', { ...consent, asrProvider: 'doubao', asrApiKeyDoubao: 'd' }, true],
    ['开启 + mimo 无 key（只有 doubao key）→ 拒', { ...consent, asrProvider: 'mimo', asrApiKeyDoubao: 'd' }, false],
    ['开启 + mimo 本家 key → 放行', { ...consent, asrProvider: 'mimo', asrApiKey: 'm' }, true],
    ['关闭态什么都没配 → 放行（不发送任何东西）', { asrEnabled: false, asrProvider: 'doubao' }, true],
    ['开启但缺合规确认 → 拒', { asrEnabled: true, asrProvider: 'doubao', asrApiKeyDoubao: 'd' }, false],
  ] as Array<[string, Partial<CallAudioSettings>, boolean]>)('%s → ok=%s', (_n, patch, wantOk) => {
    const r = writeCallAudioSettingsGuarded(patch, dbFile);
    expect(r.ok).toBe(wantOk);
    if (!wantOk) expect(r.error).toBeTruthy();
  });

  it('失败路径零触库：settings 表一行都不写（含补丁里的无关键 dir/enabled）', () => {
    const r = writeCallAudioSettingsGuarded(
      { asrEnabled: true, asrProvider: 'doubao', dir: 'D:/x', enabled: true },
      dbFile,
    );
    expect(r.ok).toBe(false);
    expect(settingRows()).toBe(0);
  });

  it('拒绝是整次保存原子失败：不清空既有可用配置（原 key 原样在库）', () => {
    writeCallAudioSettingsGuarded({ asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo', asrApiKey: 'm' }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrProvider: 'doubao' }, dbFile); // 切供应商但 doubao 无 key
    expect(r.ok).toBe(false);
    expect(kv('callAudio.asrProvider')).toBe('mimo'); // 供应商切换本身也被拒（合并态不过门禁 ⇒ 全拒）
  });

  it('清空已启用供应商的 key → 拒（防“保存后静默不可转写”）', () => {
    writeCallAudioSettingsGuarded({ asrEnabled: true, asrConsentAt: 't', asrProvider: 'mimo', asrApiKey: 'm' }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrApiKey: '' }, dbFile);
    expect(r.ok).toBe(false);
    expect(kv('callAudio.asrApiKey')).toBe('m');
  });
});

describe('backfillAsrProvider（裁决 4，幂等）', () => {
  it('无 provider + 旧 asrApiKey 非空 → mimo', () => {
    writeCallAudioSettings({ asrApiKey: 'old-mimo-k' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('mimo');
    expect(kv('callAudio.asrProvider')).toBe('mimo');
  });
  it('无 provider + 无 key → doubao（与现行默认一致）', () => {
    expect(backfillAsrProvider(dbFile)).toBe('doubao');
    expect(kv('callAudio.asrProvider')).toBe('doubao');
  });
  it('无 provider + 旧 key 是空白 → doubao（空白不算已配置）', () => {
    writeCallAudioSettings({ asrApiKey: '   ' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('doubao');
  });
  it('已有 provider 一律不动（即使与 key 形态“矛盾”，那是人工决策）', () => {
    writeCallAudioSettings({ asrProvider: 'doubao', asrApiKey: 'm' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBeNull();
    expect(kv('callAudio.asrProvider')).toBe('doubao');
  });
  it('provider 行存在但值为空串 → 视为未设定，回填（防历史脏行卡死回填）', () => {
    // 历史脏行：KV 里存过空串（绕过类型面的旧写入），回填必须能自愈
    writeCallAudioSettings({ asrProvider: '' as unknown as 'doubao', asrApiKey: 'm' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('mimo');
  });
  it('幂等两遍：第二遍 null 且值不变', () => {
    writeCallAudioSettings({ asrApiKey: 'm' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('mimo');
    expect(backfillAsrProvider(dbFile)).toBeNull();
    expect(kv('callAudio.asrProvider')).toBe('mimo');
  });
});

describe('backfillAsrProvider 形状嗅探（修复轮 Tom D1）', () => {
  // 中性样本：命中真实形状（36 位小写 hex UUID）但不是任何真 key
  const DSHAPE = 'deadbe00-1111-2222-3333-444455556666';
  it('旧 asrApiKey 命中豆包形状 → doubao + 值迁移到豆包字段 + MiMo 字段清空；幂等两遍不动', () => {
    writeCallAudioSettings({ asrApiKey: DSHAPE }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('doubao');
    expect(kv('callAudio.asrProvider')).toBe('doubao');
    expect(kv('callAudio.asrApiKeyDoubao')).toBe(DSHAPE);
    expect(kv('callAudio.asrApiKey')).toBe('');
    // 重跑：provider 已有值 ⇒ 整体 no-op，迁移结果纹丝不动
    expect(backfillAsrProvider(dbFile)).toBeNull();
    expect(kv('callAudio.asrApiKeyDoubao')).toBe(DSHAPE);
    expect(kv('callAudio.asrApiKey')).toBe('');
  });
  it('未命中形状（MiMo 常态 key）→ mimo，不做任何迁移', () => {
    writeCallAudioSettings({ asrApiKey: 'tp-c8my0kq7v2xxyz' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('mimo');
    expect(kv('callAudio.asrApiKey')).toBe('tp-c8my0kq7v2xxyz');
    expect(kv('callAudio.asrApiKeyDoubao')).toBeUndefined();
  });
  it('已迁移形态（doubao + 豆包字段有值 + MiMo 字段空）→ null，三键全不动', () => {
    writeCallAudioSettings({ asrProvider: 'doubao', asrApiKeyDoubao: DSHAPE, asrApiKey: '' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBeNull();
    expect(kv('callAudio.asrApiKeyDoubao')).toBe(DSHAPE);
    expect(kv('callAudio.asrApiKey')).toBe('');
  });
  it('形状命中但豆包字段已有用户值 → 归 doubao 且**不覆盖**（旧字段留给用户自清）', () => {
    writeCallAudioSettings({ asrApiKey: DSHAPE, asrApiKeyDoubao: 'user-pasted-key' }, dbFile);
    expect(backfillAsrProvider(dbFile)).toBe('doubao');
    expect(kv('callAudio.asrApiKeyDoubao')).toBe('user-pasted-key');
    expect(kv('callAudio.asrApiKey')).toBe(DSHAPE); // 不迁移也不清空：那可能正是 MiMo 之外的另一份人工输入
  });
});

describe('toSettingsView：两把 key 各自回显（D-UI 契约）', () => {
  it('doubao 那把：masked 后 4 位 + configured；MiMo 字段只反映 MiMo key', () => {
    const view = toSettingsView({ asrApiKeyDoubao: 'deadbeef-uuid-9abc' });
    expect(view.asrApiKeyDoubaoMasked).toBe('••••9abc');
    expect(view.asrDoubaoKeyConfigured).toBe(true);
    expect(view.asrKeyConfigured).toBe(false); // 二选一：另一把不算已配置
  });
  it('两把都空白 → 两个 configured 均 false', () => {
    const view = toSettingsView({ asrApiKey: '  ', asrApiKeyDoubao: '' });
    expect(view.asrKeyConfigured).toBe(false);
    expect(view.asrDoubaoKeyConfigured).toBe(false);
    expect(view.asrApiKeyDoubaoMasked).toBe('');
  });
});

/*
 * P0-2（2026-11-26）：语种默认 auto、校验与未知值策略。
 * 本文件是 settings-only 库（无 call_recordings 表）——正好钉「清任务号 no-op 不抛」。
 */
describe('P0-2 语种设置：默认 auto / 未知值保留 raw / 非法零触库 / 无表 no-op', () => {
  it('applySettingsDefaults：缺失/空 → auto；显式 zh/en 保持（老用户不静默迁移）', () => {
    expect(applySettingsDefaults({}).asrLanguage).toBe('auto');
    expect(applySettingsDefaults({ asrLanguage: '' as never }).asrLanguage).toBe('auto');
    expect(applySettingsDefaults({ asrLanguage: 'zh' }).asrLanguage).toBe('zh');
    expect(applySettingsDefaults({ asrLanguage: 'en' }).asrLanguage).toBe('en');
  });

  it('未知值：有效值解析为 auto，原始串保留给视图，且不写回 KV', () => {
    writeCallAudioSettings({ asrLanguage: 'zh-CN' as never }, dbFile);
    const raw = readCallAudioSettings(dbFile);
    expect(raw.asrLanguage).toBe('zh-CN'); // KV 原样（未被默认值写回）
    expect(applySettingsDefaults(raw).asrLanguage).toBe('auto');

    const view = toSettingsView({ ...raw, asrLanguageRaw: raw.asrLanguage as string });
    expect(view.asrLanguage).toBe('auto');
    expect(view.asrLanguageStatus).toBe('invalid');
    expect(view.asrLanguageRaw).toBe('zh-CN');
    expect(kv('callAudio.asrLanguage')).toBe('zh-CN');
    expect(kv('callAudio.asrLanguageRaw')).toBeUndefined();
    expect(kv('callAudio.asrLanguageStatus')).toBeUndefined();
  });

  it('toSettingsView：缺失 → default，显式 → valid，同时带出 status/raw', () => {
    const d = toSettingsView({});
    expect(d.asrLanguage).toBe('auto');
    expect(d.asrLanguageStatus).toBe('default');
    expect(d.asrLanguageRaw).toBeUndefined();

    const v = toSettingsView({ asrLanguage: 'en' });
    expect(v.asrLanguage).toBe('en');
    expect(v.asrLanguageStatus).toBe('valid');
    expect(v.asrLanguageRaw).toBeUndefined();

    const inv = toSettingsView({ asrLanguage: 'auto', asrLanguageRaw: 'yue-CN' });
    expect(inv.asrLanguage).toBe('auto');
    expect(inv.asrLanguageStatus).toBe('invalid');
    expect(inv.asrLanguageRaw).toBe('yue-CN');
  });

  it('patch 带 asrLanguageStatus/asrLanguageRaw：settings 表无这两个键（派生字段不落库）', () => {
    const r = writeCallAudioSettingsGuarded(
      {
        asrLanguage: 'zh',
        asrLanguageStatus: 'invalid',
        asrLanguageRaw: 'zh-CN',
      } as Partial<CallAudioSettings>,
      dbFile,
    );
    expect(r.ok).toBe(true);
    expect(kv('callAudio.asrLanguage')).toBe('zh');
    expect(kv('callAudio.asrLanguageStatus')).toBeUndefined();
    expect(kv('callAudio.asrLanguageRaw')).toBeUndefined();
  });

  it.each(['zh-CN', 'en-US', 'yue-CN', 'bogus', ''])(
    '非法语种 %j → 门禁未通过：invalidLanguageSetting，且失败路径零触库',
    (bad) => {
      writeCallAudioSettings({ rawKeepDays: 5 }, dbFile);
      const before = settingRows();
      const r = writeCallAudioSettingsGuarded({ asrLanguage: bad as never, dir: 'D:/x' }, dbFile);
      expect(r.ok).toBe(false);
      expect(r.error).toBe('门禁未通过：invalidLanguageSetting');
      expect(settingRows()).toBe(before);
      expect(kv('callAudio.rawKeepDays')).toBe('5');
    },
  );

  it('语种变更写库成功：无 call_recordings 表时批量清任务号 no-op（不抛）且返回空数组', () => {
    expect(() => clearQueuedAsrTaskIdsForLanguageChange(dbFile)).not.toThrow();
    expect(clearQueuedAsrTaskIdsForLanguageChange(dbFile)).toEqual([]);
    writeCallAudioSettings({ asrLanguage: 'zh' }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrLanguage: 'auto' }, dbFile);
    expect(r.ok).toBe(true);
    expect(r.clearedTaskIds).toEqual([]);
  });

  it('语种未实际变化（auto→auto）：不清任务、不返回 clearedTaskIds', () => {
    writeCallAudioSettings({ asrLanguage: 'auto' }, dbFile);
    const r = writeCallAudioSettingsGuarded({ asrLanguage: 'auto' }, dbFile);
    expect(r.ok).toBe(true);
    expect(r.clearedTaskIds).toBeUndefined();
  });

  it('未传 asrLanguage 的其它设置补丁不触发语种逻辑', () => {
    const r = writeCallAudioSettingsGuarded({ rawKeepDays: 3 }, dbFile);
    expect(r.ok).toBe(true);
    expect(r.clearedTaskIds).toBeUndefined();
    expect(kv('callAudio.rawKeepDays')).toBe('3');
  });
});
