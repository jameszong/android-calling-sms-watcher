/**
 * T12 命名与出处守卫（防增量）—— 漂移守卫 + ESLint 规则负例测试。
 *
 * 四组守卫（沿用 T10 settingsService 白名单守卫模式：白名单↔事实源双向相等，漂移即红）：
 *  A. local/legacy-ipc-channel 规则：合成片段必报/必放行 + src/main.js 实文件 0 报告；
 *  B. LEGACY_WHITELIST ↔ main.js 现存旧通道 ↔ types.d.ts @deprecated 标注 三方一致性；
 *  C. local/no-handler-memory-query 规则：合成负例 + main.js 实文件 grandfather 计数精确相等
 *     （登记数 > 实际 → 陈旧红；实际 > 登记 → 规则 error 红；增量在任何时刻都被门禁拦）；
 *  D. 每表 `SELECT * FROM <表>` 出处文件白名单（新增出处文件即红）。
 *
 * 零 IO 副作用：只读源码文本 + Linter API（无网络/无设备/无 DB）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';
import ipcGuardsPlugin, {
  LEGACY_WHITELIST,
  MEMORY_QUERY_GRANDFATHER,
} from '../eslint-rules/ipcGuards.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/* ------------------------------------------------------------------ */
/* 事实源解析（与审计卡口径一致）                                      */
/* ------------------------------------------------------------------ */

/** main.js 全部 ipcMain.handle 通道名（grep 口径：字符串字面量第一参） */
function mainHandleChannels(): string[] {
  const main = readSrc('src/main.js');
  return [...main.matchAll(/ipcMain\.handle\(\s*'([^']*)'/g)].map((m) => m[1]);
}
function legacyChannelsFromMain(): string[] {
  return [...new Set(mainHandleChannels().filter((c) => !c.includes(':')))].sort();
}

/** types.d.ts 中全部 ElectronAPI 接口成员名（含 declaration merging 的多块） */
function electronApiMembers(typesSrc: string): string[] {
  const members: string[] = [];
  const re = /interface ElectronAPI \{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(typesSrc))) {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < typesSrc.length && depth > 0) {
      const c = typesSrc[i];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      i++;
    }
    const body = typesSrc.slice(m.index + m[0].length, i - 1);
    for (const mm of body.matchAll(/^ {2}([A-Za-z_][A-Za-z0-9_]*)[:(]/gm)) members.push(mm[1]);
  }
  return members;
}

/** `@deprecated` 是否作为 JSDoc 标签出现（不是正文提及） */
function isDeprecatedTagLine(line: string): boolean {
  const t = line.trim().replace(/^\/\*\*?\s*/, '').replace(/^\*+\s*/, '');
  return /^@deprecated\b/.test(t);
}

/** types.d.ts 中带 @deprecated 标签的 ElectronAPI 成员集合 */
function deprecatedMembersFromTypes(): Set<string> {
  const src = readSrc('src/types.d.ts');
  const marked = new Set<string>();
  const lines = src.split('\n');
  const bodyRanges: Array<[number, number]> = [];
  const re = /interface ElectronAPI \{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    const startLine = src.slice(0, m.index).split('\n').length - 1;
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < src.length && depth > 0) {
      const c = src[i];
      if (c === '{') depth++;
      else if (c === '}') depth--;
      i++;
    }
    const endLine = src.slice(0, i).split('\n').length - 1;
    bodyRanges.push([startLine, endLine]);
  }
  for (const [a, b] of bodyRanges) {
    for (let i = a; i <= b; i++) {
      const mm = lines[i].match(/^ {2}([A-Za-z_][A-Za-z0-9_]*)[:(]/);
      if (!mm) continue;
      for (let j = i - 1; j >= a; j--) {
        const l = lines[j].trim();
        if (!(l.startsWith('//') || l.startsWith('*') || l.startsWith('/*') || l.startsWith('*/'))) break;
        if (isDeprecatedTagLine(lines[j])) {
          marked.add(mm[1]);
          break;
        }
      }
    }
  }
  return marked;
}

/* ------------------------------------------------------------------ */
/* Linter 工具                                                         */
/* ------------------------------------------------------------------ */

type RuleName = 'local/legacy-ipc-channel' | 'local/no-handler-memory-query';

function lintCode(
  code: string,
  rules: Partial<Record<RuleName, 'error' | ['error', unknown]>>,
  filename = 'probe.js',
): Linter.LintMessage[] {
  const linter = new Linter({ configType: 'flat' });
  const config = {
    files: ['**/*.js'],
    languageOptions: { ecmaVersion: 2023 as const, sourceType: 'module' as const },
    plugins: { local: ipcGuardsPlugin as never },
    rules: { ...rules },
  };
  return linter.verify(code, config as never, { filename });
}
const onlyRule = (msgs: Linter.LintMessage[], rule: RuleName) =>
  msgs.filter((m) => m.ruleId === rule);

/* ================================================================== */
/* B. 白名单 ↔ main.js 现状 ↔ types.d.ts @deprecated 三方一致          */
/* ================================================================== */

/**
 * main.js 注册但 types.d.ts 无同名 ElectronAPI 成员的旧通道（T12 卡时点 23 条，
 * 按任务书「不标、报 James」处理）。新增/消失即红——逼后续卡片同步演进：
 * 给方法补 types.d.ts 声明（随后必须标 @deprecated）或随 handler 一起摘除。
 * 其中 testPush 连 preload 桥都没有（纯僵尸通道，已在完成报告列给 James）。
 * ⑤a（R 裁决，2026-09-19）：isMonitoring 死契约（无桥无声明无调用）随 handler 直删，
 * 从本清单摘除（9→8）。
 * T17③a：getCourtDocumentsCount / getSubpoenaDocumentsByCaseNumber 已按任务书 §4.3 补声明
 * （标 @deprecated），从本清单移出（23→21）。
 * T17③b：verifyCourtDocumentPaths / getAllCaseNumbers 因 DocumentsPage（校验文件位置/案号候选）
 * 消费而同口径补声明（标 @deprecated），移出（21→19，见 ③b 回报单偏差项）。
 * ③b parity 摘除：autoArchiveCourtDocument / getCourtDocumentGroups / getCourtDocumentsByCaseNumber /
 * searchCourtDocumentsByCaseNumber / updateCourtDocumentCaseNumber 五通道随 main.js handler
 * 一并删除（无 types 成员、渲染层零消费者），移出（19→14）。
 * ④a（T13 通信组，K 裁决）：getSmsGroups / getSmsGroupsCount / getSmsByNumber / searchSms /
 * pinSmsNumber / unpinSmsNumber 六桥按任务书 §4.2 补 types.d.ts 声明（标 @deprecated，
 * ④b SmsPage 仍消费、通道保留薄转发地位），移出（14→8）。
 * ④a parity：'getCourtDocCountsBySms' 死同名 handler 随 main.js 删除（通道不存在即不入本清单）。
 * ④ parity 收口（2026-09-19）：getCalls / getCallsCount / getMmsCount / getMmsAttachments
 * 四通道随 handler/preload 桥/types 声明整链删除（本清单四条均不含——四旧名皆有 types 成员，
 * 一致性由 @deprecated 双向守卫覆盖，删声明与删 handler 同步即绿）。
 * ⑤ parity 收口（2026-09-19）：pushAllHearingsToWecom 随 handler/preload 桥整链删除
 * （渲染层零消费，唯一出口 hearing:pushNow），本清单摘除。磁盘复数（④ parity 先例）：
 * 摘除前实数 7 条（⑤a 注记「9→8」为历史口算漂移，本条如实更正）→ 现值 6 条。
 * 其余 17 个被删旧名均有 types 成员（随 @deprecated 双向守卫同步删除，不入本清单）。
 */
const UNBOUND_LEGACY_CHANNELS: readonly string[] = [
  'getNtpTime',
  'pushCourtHearingToWecom',
  'testLocalNotification',
  'testPush', 'testTelegram', 'testWecomWebhook',
];

describe('T12-B · LEGACY_WHITELIST ↔ main.js 旧通道 ↔ types.d.ts @deprecated', () => {
  it('LEGACY_WHITELIST 与 main.js 现存不含冒号的通道集合双向相等（且无重复）', () => {
    expect(new Set(LEGACY_WHITELIST).size).toBe(LEGACY_WHITELIST.length);
    expect([...LEGACY_WHITELIST].sort()).toEqual(legacyChannelsFromMain());
  });

  it('LEGACY_WHITELIST 不含冒号通道名（白名单只许收旧名）', () => {
    for (const c of LEGACY_WHITELIST) expect(c).not.toContain(':');
  });

  it('types.d.ts @deprecated 标注集合 == 旧通道 ∩ ElectronAPI 成员（双向）', () => {
    const members = new Set(electronApiMembers(readSrc('src/types.d.ts')));
    const legacyInTypes = legacyChannelsFromMain().filter((c) => members.has(c)).sort();
    expect([...deprecatedMembersFromTypes()].sort()).toEqual(legacyInTypes);
  });

  it('旧通道中「types.d.ts 无方法」的差集 == 冻结的未标注清单（新增/补声明即红）', () => {
    const members = new Set(electronApiMembers(readSrc('src/types.d.ts')));
    const unbound = legacyChannelsFromMain().filter((c) => !members.has(c));
    expect(unbound.sort()).toEqual([...UNBOUND_LEGACY_CHANNELS].sort());
  });

  it('@deprecated 标注不得打在含冒号新通道的成员上（getSettings 类旧名成员才许）', () => {
    const marked = deprecatedMembersFromTypes();
    const legacy = new Set(legacyChannelsFromMain());
    for (const name of marked) expect(legacy.has(name)).toBe(true);
  });
});

/* ================================================================== */
/* A. local/legacy-ipc-channel 规则行为                                */
/* ================================================================== */

describe('T12-A · legacy-ipc-channel 规则', () => {
  const R: RuleName = 'local/legacy-ipc-channel';

  it('合成新通道不含冒号 → 必报', () => {
    const msgs = onlyRule(
      lintCode(`ipcMain.handle('doSomethingNew', async () => 1);`, { [R]: 'error' }), R,
    );
    expect(msgs.length).toBe(1);
    expect(msgs[0].message).toContain('doSomethingNew');
  });

  it('合成含冒号通道 → 放行', () => {
    expect(onlyRule(
      lintCode(`ipcMain.handle('case:doSomething', async () => 1);`, { [R]: 'error' }), R,
    ).length).toBe(0);
  });

  it('合成命中白名单的旧名（字符串与模板字面量两形态）→ 放行', () => {
    expect(onlyRule(
      // ④a 终裁（D-1）：样本原用 `getSms`（白名单已随通道删除摘除），换存活旧名 getSmsGroups。
      // ④ parity 收口（2026-09-19）：样本原用 'getCalls'（同随删除摘除），换永留旧名 getMms
      //（workbench.ts 消费，白名单常驻——两形态字符串/模板字面量各钉一个）。
      lintCode(`ipcMain.handle('getMms', async () => 1);\nipcMain.handle(\`getSmsGroups\`, async () => 1);`, { [R]: 'error' }), R,
    ).length).toBe(0);
  });

  it('非字面量通道名 → 拦（防绕道动态注册）', () => {
    expect(onlyRule(
      lintCode(`const name = 'x';\nipcMain.handle(name, async () => 1);`, { [R]: 'error' }), R,
    ).length).toBe(1);
  });

  it('src/main.js 实文件全量 lint：本规则 0 报告（白名单完备）', () => {
    const msgs = lintCode(readSrc('src/main.js'), { [R]: 'error' }, 'src/main.js');
    expect(onlyRule(msgs, R)).toEqual([]);
  });
});

/* ================================================================== */
/* C. local/no-handler-memory-query 规则行为 + grandfather 精确计数     */
/* ================================================================== */

describe('T12-C · no-handler-memory-query 规则', () => {
  const R: RuleName = 'local/no-handler-memory-query';

  it('非 grandfather 通道 handler 体内新增 .filter( → 必报', () => {
    const msgs = onlyRule(
      lintCode(`ipcMain.handle('case:list', async () => rows.filter(r => r.ok));`, { [R]: 'error' }), R,
    );
    expect(msgs.length).toBe(1);
    expect(msgs[0].message).toContain('case:list');
  });

  it('非 grandfather 通道 handler 体内 .map( / new Set( → 必报', () => {
    const msgs = onlyRule(
      lintCode(`ipcMain.handle('case:get', async () => { const s = new Set(); return arr.map(x => x); });`, { [R]: 'error' }), R,
    );
    expect(msgs.length).toBe(2);
  });

  it('命中 grandfather 的通道（登记数内）→ 必不报', () => {
    const msgs = onlyRule(
      lintCode(`ipcMain.handle('updateCourtHearing', async () => rows.filter(Boolean));`, { [R]: 'error' }), R,
    );
    expect(msgs.length).toBe(0);
  });

  it('grandfather 通道超过登记数 → exceeds 必报（防增量核心语义）', () => {
    // updateCourtHearing 登记 count=2；合成 4 个形态 → 第 3、4 个报 exceeds
    // （B 卡已把 batchDownloadCourtPdfs 的编排整体下沉 service，登记摘除。）
    const code = `ipcMain.handle('updateCourtHearing', async () => {
      const s = new Set();
      const a = x.map(f);
      const b = y.map(g);
      const c = z.map(h);
      return [s, a, b, c];
    });`;
    const msgs = onlyRule(lintCode(code, { [R]: 'error' }), R);
    expect(msgs.length).toBe(2); // 第 3、4 个形态各报一次 exceeds
    expect(msgs[0].messageId).toBe('exceeds');
  });

  it('handler 体外（模块级）的内存查询形态 → 不报（范围仅 handler 体）', () => {
    expect(onlyRule(
      lintCode(`const pre = TABLES.map(t => t.name);\nfunction helper() { return xs.filter(Boolean); }`, { [R]: 'error' }), R,
    ).length).toBe(0);
  });

  it('ipcMain.on / 其他函数首参的 handler → 不报（只认 ipcMain.handle）', () => {
    expect(onlyRule(
      lintCode(`ipcMain.on('some-event', () => rows.filter(Boolean));`, { [R]: 'error' }), R,
    ).length).toBe(0);
  });

  it('src/main.js 实文件全量 lint：本规则 0 报告（grandfather 完备）', () => {
    const msgs = onlyRule(lintCode(readSrc('src/main.js'), { [R]: 'error' }, 'src/main.js'), R);
    expect(msgs).toEqual([]);
  });

  it('grandfather 登记数 == main.js 实际出现数（陈旧登记/漏登记双向漂移即红）', () => {
    const msgs = onlyRule(
      lintCode(
        readSrc('src/main.js'),
        { [R]: ['error', { reportGrandfathered: true }] },
        'src/main.js',
      ), R,
    );
    const counted = new Map<string, number>();
    for (const m of msgs) {
      if (m.messageId !== 'tracked') continue;
      const ch = /通道 "([^"]+)"/.exec(m.message)?.[1];
      expect(ch, `无法从报告解析通道：${m.message}`).toBeTruthy();
      counted.set(ch!, (counted.get(ch!) || 0) + 1);
    }
    const byKey = (a: [string, number], b: [string, number]) => (a[0] < b[0] ? -1 : 1);
    expect([...counted.entries()].sort(byKey)).toEqual(
      Object.entries(MEMORY_QUERY_GRANDFATHER)
        .filter(([, v]) => v.count > 0)
        .map(([k, v]) => [k, v.count] as [string, number])
        .sort(byKey),
    );
  });

  it('grandfather 条目 removalCard 只能是 T17 或 待裁决（审计卡口径）', () => {
    for (const [ch, v] of Object.entries(MEMORY_QUERY_GRANDFATHER)) {
      expect(['T17', '待裁决'], ch).toContain(v.removalCard);
      expect(v.count).toBeGreaterThan(0);
    }
  });
});

/* ================================================================== */
/* D. 每表 SELECT * 出处文件白名单                                     */
/* ================================================================== */

/**
 * T12 卡时点由对 src/**（.js/.ts/.vue）的扫描生成（含 backtick 模板串；
 * 字符串拼接形态扫描时确认为零）。守卫：每张表 `SELECT * FROM <表>` 的出处
 * 文件集合 ⊆ 本表——新文件出现 SELECT * 即红（查询出处收敛，「一件事只允许一个出处」）。
 * dynamic:table = database.js findCanonicalLiveRow 的 `SELECT * FROM ${table}`
 * （表名仅由 kind ∈ {calls,sms,mms} 硬编码传入，不可注入）。
 */
const SELECT_STAR_SOURCE_WHITELIST: Readonly<Record<string, readonly string[]>> = Object.freeze({
  archive_rules: ['src/db/documentService.ts'],
  call_recordings: ['src/db/callRecordingService.ts'],
  calls: ['src/database.js'],
  cases: ['src/db/caseService.ts'],
  court_documents: ['src/database.js', 'src/db/documentService.ts'],
  court_hearings: ['src/database.js'],
  // 2026-12-01 法院签收回执卡：court_receipts 的 SELECT * 唯一出处（getReceiptBySdbh）
  court_receipts: ['src/db/courtReceiptService.ts'],
  device_sync_state: ['src/deviceIdentity/deviceRepository.ts'],
  device_transports: ['src/deviceIdentity/deviceRepository.ts'],
  devices: ['src/deviceIdentity/deviceRepository.ts'],
  // ${table} 动态表名（database.js findCanonicalLiveRow，kind 仅 calls/sms/mms 硬编码）
  'dynamic:table': ['src/database.js'],
  ios_devices: ['src/database.js'],
  mms: ['src/database.js'],
  mms_attachments: ['src/database.js'],
  sms: ['src/database.js'],
  sms_forward_rules: ['src/database.js'],
});

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkSourceFiles(p, out);
    else if (/\.(?:js|ts|vue)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('T12-D · 每表 SELECT * FROM 出处文件白名单', () => {
  const re = /SELECT\s+\*\s+FROM\s+(?:\$\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/gi;
  const actual = new Map<string, Set<string>>();
  for (const file of walkSourceFiles(path.join(ROOT, 'src')).sort()) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const txt = fs.readFileSync(file, 'utf8');
    for (const m of txt.matchAll(re)) {
      const table = m[1] ? `dynamic:${m[1]}` : m[2];
      if (!actual.has(table)) actual.set(table, new Set());
      actual.get(table)!.add(rel);
    }
  }

  it('每张表的出处文件集合 == 白名单（新增文件/新增表即红；摘除后忘删白名单也红）', () => {
    for (const [table, files] of actual) {
      const allowed = SELECT_STAR_SOURCE_WHITELIST[table];
      expect(allowed, `表 "${table}" 出现在 ${[...files]} 但不在白名单——SELECT * 出处需 James 复核`).toBeTruthy();
      expect([...files].sort()).toEqual([...allowed].sort());
    }
    expect([...actual.keys()].sort()).toEqual(Object.keys(SELECT_STAR_SOURCE_WHITELIST).sort());
  });

  it('白名单覆盖 ≥15 张表且 SELECT * 确有扫描结果（防空扫描假绿）', () => {
    expect(Object.keys(SELECT_STAR_SOURCE_WHITELIST).length).toBeGreaterThanOrEqual(15);
    let total = 0;
    for (const s of actual.values()) total += s.size;
    expect(total).toBeGreaterThanOrEqual(15);
  });
});
