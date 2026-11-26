/**
 * 通话录音持久化服务（2026-09 新增）。
 *
 * 职责边界：只做 call_recordings 的读写与统计，不碰采集/ASR 编排。
 * 所有查询都以 **device_serial** 为一等维度（多手机监控），
 * 任何"跨设备聚合"都必须显式传参，绝不默认合并，避免串号。
 *
 * 与 `src/database.js` 的约定一致：短连接（开→用→关）。
 * 这里直接执行 UPDATE calls 回填 recording_file，而不是反向 import
 * database.js —— 后者会形成 database.js ⇄ 本模块的循环依赖。
 */
import fs from 'node:fs';
import { openDb, type DB } from './connection';
import { resolveDeviceLabel } from '../deviceIdentity/deviceLabels';
// T10⑤：掩码口径单一出处（settingsService.maskSecretValue，零依赖纯函数，无循环）。
import { maskSecretValue } from '../settingsService';
import {
  CALL_RECORDINGS_ADD_COLUMNS,
  CREATE_CALL_RECORDINGS_INDEXES,
  CREATE_CALL_RECORDINGS_TABLE,
} from './schema';
import { DEFAULT_RATE_LIMITS } from '../callAudio/asrRateLimit';
// D7-3A：校对有效读 + asr_text 投影单点的唯一出处（dialogue.ts 零依赖，不构成循环）
import { applyCorrections, parseDialogue, segmentsToAsrText } from '../callAudio/dialogue';
// D-ASR：供应商→key 解析与写入门禁的单一出处（该模块零值依赖，不构成循环）
import { evaluateAsrSettingsGate, looksLikeDoubaoKey } from '../callAudio/asrProvider';
// P0-2（2026-11-26）：语种解析/校验/门禁文案的唯一出处（零依赖纯模块，不构成循环）。
// 本层只消费，不另写第二套 auto|zh|en 判定或「门禁未通过：…」拼接。
import {
  ASR_LANGUAGE_GATE_ERROR,
  isAsrLanguageSetting,
  parseAsrLanguageSetting,
} from '../callAudio/asrLanguage';
// D7-5：采集会话日志路径推导的单一出处（sessionLog.ts 零 IO 纯函数，不构成循环）——
// 日志与到期原始件**同批清理**，命名/位置判定不在本层另写第二遍字面量。
import { sessionLogPathNear } from '../callAudio/sessionLog';
// S23：MIC 伴生件命名推导的单一出处（paths.ts 零 IO 纯函数，不构成循环）——
// 封存/改名/删除三处共用一条式，本层不得再抄 `_我方MIC.wav` 字面量。
import { micPathOf } from '../callAudio/paths';
// P1 设备自适应：profile 形状归一与脏值收敛的单一出处（deviceProfile.ts 零 IO 纯函数，不构成循环）。
// 读写两侧共用同一道闸——本层不得另写第二套形状判定。
import { normalizeDeviceProfile, type DeviceRecordingProfile } from '../callAudio/deviceProfile';
import type {
  AsrStatus,
  CallAudioSettings,
  CallRecordingIntegrity,
  CallRecordingListOptions,
  CallRecordingListRow,
  CallRecordingRow,
  CallRecordingStats,
  CallRecordingStatus,
  CallAudioSettingsView,
  StorageStats,
} from './types';

/**
 * 建表语句（仅 CREATE TABLE，不含补列与索引）。
 *
 * 为什么不再把 `CREATE_CALL_RECORDINGS_INDEXES` 拼进来：D15-1 的
 * `idx_cr_court_phone` 索引列 `court_phone_id` **只由 ALTER 落地**（未写进 CREATE TABLE），
 * 索引必须先等补列完成。执行顺序的单一出处 = 下方 `ensureCallRecordingSchema`
 * （建表 → 补列 → 建索引），单独拿本函数的返回值去建索引会在任何库上抛
 * `no such column: court_phone_id`（该错误不属于可吞的 duplicate 类）。
 */
export function callRecordingDdl(): string[] {
  return [CREATE_CALL_RECORDINGS_TABLE];
}

/**
 * 幂等建表 + 存库补列 + 建索引（测试里直接对临时库调用）。
 * 老库上 CREATE TABLE IF NOT EXISTS 不会加新列，所以新列必须另走 ALTER；
 * 与 database.js 对 court_documents 的做法一致：只吞 duplicate column，
 * 其余错误（SQLITE_BUSY/磁盘满）必须冒出来，否则就静默进入半迁移状态。
 *
 * ⚠ 三步顺序即语义，勿重排：补列必须早于索引（新索引列可能只由 ALTER 存在）。
 */
export function ensureCallRecordingSchema(db: DB): void {
  for (const sql of callRecordingDdl()) db.exec(sql);
  for (const colDef of CALL_RECORDINGS_ADD_COLUMNS) {
    try {
      db.exec(`ALTER TABLE call_recordings ADD COLUMN ${colDef}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!/duplicate column name|already exists/i.test(msg)) throw e;
    }
  }
  // 索引置于补列之后（见函数头注释）：CREATE INDEX IF NOT EXISTS 本身幂等，
  // 不吞任何错误——列缺失/写失败都必须冒出来。
  for (const sql of CREATE_CALL_RECORDINGS_INDEXES) db.exec(sql);
  // 存量回填（F-2c）必须在补列之后——两条 UPDATE 都引用只由 ALTER 落地的
  // court_phone_id / court_match_reason，挪到 ALTER 前会直接 "no such column"。
  // 谓词天然幂等（执行后不再命中），每次 boot 重跑为 no-op，零命中不打日志。
  const backfill = backfillLegacyKeepSemantics(db);
  if (backfill.statusRestored > 0 || backfill.keepBackfilled > 0) {
    console.log(
      `[callAudio] 存量回填（2026-11-06 语义裁决）：恢复 finalized ${backfill.statusRestored} 行，补 keep 决策 ${backfill.keepBackfilled} 行`,
    );
  }
  // M2（2026-11-13）：MIUI 导入占位行（M1 的 skipped+固定文案）翻回 'none' 进自动转写窗。
  // 谓词执行后不再命中 ⇒ 幂等，boot 重跑 no-op；零命中不打日志（上方回填同纪律）。
  const miuiMigrated = migrateMiuiSkippedPlaceholders(db);
  if (miuiMigrated > 0) {
    console.log(`[callAudio] M2 存量迁移：MIUI 导入占位行翻回待转写 ${miuiMigrated} 行`);
  }
}

/**
 * 存量幂等回填（2026-11-06 F-2c，James 裁决「做」）：把旧语义版本遗留的矛盾行修到
 * 现行契约形状。两条 UPDATE 执行后各自谓词不再命中 ⇒ 天然幂等；**均不动 updated_at**
 * （这是维护性迁移、不是用户动作，保留原审计时间）。
 *
 * ① 旧两态写法（keep=1 不动 status）遗留 `keep=1 + status='discarded'` 矛盾行
 *   （生产实测 id=14，有主档）：用户确实保存过，按 F-1 恢复口径补翻 finalized。
 *   master 非空条件与 F-2a 恢复守卫同形：无主档的矛盾行（failed/aborted 被 keep=0 覆盖
 *   的遗留）**不**恢复——那正是守卫要挡的伪造封存。
 * ② 旧 assignCase 只写 case_id 遗留的人工归案行 `case_id 非空 + keep_decision NULL`
 *   （生产实测 id=22）：归案即人工确认保留（2026-11-06 裁决），补决策列。
 *
 * **②的安全判据（grep 实证，勿改回单谓词）**：全仓写 call_recordings.case_id 非空只有三处
 *  —— assignCase（现行同写 keep=1，不会落进本谓词）、confirmCallRecording（keep_decision=?
 *  恒写，同上）、applyCourtPhoneLink（关联引擎唯一写口）。applyCourtPhoneLink 落 case_id
 *  非空时 **court_phone_id 可以整体为空**，两条路径实测存在：
 *  - `confirmManualMatch`（courtPhoneMatcher.ts 第三层）传 `fields.court_phone_id ?? null`
 *    ——从未命中法院号的行被人工确认后就是 case_id 非空 + court_phone_id NULL + keep NULL；
 *  - `courtPhoneService.deleteCourtPhone` 把 court_phone_id 置 NULL（:255，解引用留痕），
 *    先前自动关联行随即变成同形。
 * 这两条路径都**同时写过 court_match_reason**（'manual_confirm' / 'single_case_auto' /
 *  'llm_judgment'；deleteCourtPhone 只清 court_phone_id 不动理由列＝留痕），而旧 assignCase
 *  从不碰 reason ⇒ 追加 `court_match_reason IS NULL` 能精确排除引擎行。剩余命中即旧人工
 *  归案行。附带效果符合「宁可少回填」：歧义行（court_phone_id 非空 + reason='ambiguous'）
 *  事后被旧版归案的，不被臆断为保留决策。
 */
export function backfillLegacyKeepSemantics(db: DB): {
  statusRestored: number;
  keepBackfilled: number;
} {
  const restored = db
    .prepare(
      `UPDATE call_recordings SET status = 'finalized'
        WHERE keep_decision = 1 AND status = 'discarded'
          AND master_path IS NOT NULL AND master_path <> ''`,
    )
    .run();
  const keeped = db
    .prepare(
      `UPDATE call_recordings SET keep_decision = 1
        WHERE case_id IS NOT NULL AND keep_decision IS NULL
          AND court_phone_id IS NULL AND court_match_reason IS NULL`,
    )
    .run();
  return { statusRestored: restored.changes, keepBackfilled: keeped.changes };
}

/** 与 database.js 的 getDb() 行为一致：每次操作独立连接 */
function withDb<T>(fn: (db: DB) => T, dbPath?: string): T {
  const db = openDb(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** 与 database.js 的 `datetime('now','localtime')` 默认值保持同一种本地时间字串 */
function NOW(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 默认删文件实现：静默容忍不存在 */
function removeFileQuiet(p: string): void {
  try {
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  } catch {
    /* 交给调用方计数 */
  }
}

export interface InsertCapturingInput {
  device_serial: string;
  device_name?: string | null;
  phone_number_owner?: string | null;
  sim_slot?: number | null;
  number?: string | null;
  contact_name?: string | null;
  direction?: string | null;
  call_start_ms: number;
  audio_source?: string | null;
  raw_path?: string | null;
  tmp_path?: string | null;
  integrity?: CallRecordingIntegrity | null;
}

/** 采集开始即落一行 `capturing`，让 UI 能立刻显示"正在录制" */
export function insertCapturing(
  input: InsertCapturingInput,
  dbPath?: string,
): number {
  return withDb((db) => {
    const info = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, device_name, phone_number_owner, sim_slot,
           number, contact_name, direction, call_start_ms,
           audio_source, raw_path, status, integrity_json, updated_at
         ) VALUES (?,?,?,?,?,?,?,?,?,?, 'capturing', ?, ?)`,
      )
      .run(
        input.device_serial,
        input.device_name ?? null,
        input.phone_number_owner ?? null,
        input.sim_slot ?? null,
        input.number ?? null,
        input.contact_name ?? null,
        input.direction ?? null,
        input.call_start_ms,
        input.audio_source ?? null,
        input.tmp_path ?? input.raw_path ?? null,
        input.integrity ? JSON.stringify(input.integrity) : null,
        NOW(),
      );
    return Number(info.lastInsertRowid);
  }, dbPath);
}

export interface FinalizeInput {
  status?: CallRecordingStatus;
  call_end_ms?: number | null;
  bill_duration_sec?: number | null;
  captured_sec?: number | null;
  raw_path?: string | null;
  raw_size?: number | null;
  raw_sha256?: string | null;
  master_path?: string | null;
  master_size?: number | null;
  master_sha256?: string | null;
  raw_expires_ms?: number | null;
  sample_rate?: number | null;
  channels?: number | null;
  truncated?: boolean;
  integrity?: CallRecordingIntegrity | null;
  /** 关联话单时同步回填 calls.recording_file */
  call_id?: number | null;
  android_call_id?: string | null;
  asr_status?: AsrStatus;
  /**
   * 2026-11-25 EC20：封存时才拿到的有效本机号码（SIM/CNUM 投影）。
   * 只补 NULL——起录时已快照的 owner 绝不被后到的值覆盖（不篡改历史归属）。
   */
  phone_number_owner?: string | null;
  /**
   * 号码/方向在起录时往往还拿不到（deviceMonitor 只在挂断那一次带 callData），
   * 故封存时补写，否则列表的号码列与号码检索永远是空。
   */
  number?: string | null;
  direction?: string | null;
  contact_name?: string | null;
  /**
   * 明确清空 raw_path/master_path（P1-2「无帧且无证据」）。
   * 其余字段仍走 COALESCE（已有值不被空值覆盖）；本标记只给「确认没有文件」的失败行用。
   */
  clear_paths?: boolean;
}

/** 合并写入 integrity_json（保留已有键，只覆盖传入的） */
function mergeIntegrity(existing: string | null, patch?: CallRecordingIntegrity | null): string | null {
  if (!patch) return existing ?? null;
  let base: CallRecordingIntegrity = {};
  try {
    base = existing ? (JSON.parse(existing) as CallRecordingIntegrity) : {};
  } catch {
    base = {};
  }
  return JSON.stringify({ ...base, ...patch });
}

/**
 * 封存一条录音。只有走到 `finalized`/`ready` 的记录才允许被播放。
 * 传入 call_id 时同步回填 calls.recording_file（通话记录页自然显示）。
 */
export function finalizeRecording(id: number, patch: FinalizeInput, dbPath?: string): void {
  withDb((db) => {
    const cur = db.prepare('SELECT integrity_json FROM call_recordings WHERE id = ?').get(id) as
      | { integrity_json: string | null }
      | undefined;
    if (!cur) return;
    db.prepare(
      `UPDATE call_recordings SET
         status = COALESCE(?, status),
         call_end_ms = COALESCE(?, call_end_ms),
         bill_duration_sec = COALESCE(?, bill_duration_sec),
         captured_sec = COALESCE(?, captured_sec),
         raw_path = CASE WHEN ? THEN NULL ELSE COALESCE(?, raw_path) END,
         raw_size = COALESCE(?, raw_size),
         raw_sha256 = COALESCE(?, raw_sha256),
         master_path = CASE WHEN ? THEN NULL ELSE COALESCE(?, master_path) END,
         master_size = COALESCE(?, master_size),
         master_sha256 = COALESCE(?, master_sha256),
         raw_expires_ms = COALESCE(?, raw_expires_ms),
         sample_rate = COALESCE(?, sample_rate),
         channels = COALESCE(?, channels),
         truncated = COALESCE(?, truncated),
         integrity_json = ?,
         call_id = COALESCE(?, call_id),
         android_call_id = COALESCE(?, android_call_id),
         phone_number_owner = COALESCE(phone_number_owner, ?),
         asr_status = COALESCE(?, asr_status),
         number = COALESCE(?, number),
         direction = COALESCE(?, direction),
         contact_name = COALESCE(?, contact_name),
         updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.status ?? null,
      patch.call_end_ms ?? null,
      patch.bill_duration_sec ?? null,
      patch.captured_sec ?? null,
      patch.clear_paths === true ? 1 : 0,
      patch.raw_path ?? null,
      patch.raw_size ?? null,
      patch.raw_sha256 ?? null,
      patch.clear_paths === true ? 1 : 0,
      patch.master_path ?? null,
      patch.master_size ?? null,
      patch.master_sha256 ?? null,
      patch.raw_expires_ms ?? null,
      patch.sample_rate ?? null,
      patch.channels ?? null,
      patch.truncated === undefined ? null : patch.truncated ? 1 : 0,
      mergeIntegrity(cur.integrity_json, patch.integrity),
      patch.call_id ?? null,
      patch.android_call_id ?? null,
      patch.phone_number_owner ?? null,
      patch.asr_status ?? null,
      patch.number ?? null,
      patch.direction ?? null,
      patch.contact_name ?? null,
      NOW(),
      id,
    );
    if (patch.call_id && patch.master_path) {
      // 绝不覆盖已有 recording_file：一行话单可能对应多次采集（重录/修复），
      // 无条件覆写会把先前有效证据的路径换成本次的。
      db
        .prepare(
          `UPDATE calls SET recording_file = ?
            WHERE id = ? AND (recording_file IS NULL OR recording_file = '')`,
        )
        .run(patch.master_path, patch.call_id);
    }
  }, dbPath);
}

export function getCallRecording(id: number, dbPath?: string): CallRecordingRow | null {
  return withDb(
    (db) =>
      (db.prepare('SELECT * FROM call_recordings WHERE id = ?').get(id) as
        CallRecordingRow | undefined) ?? null,
    dbPath,
  );
}

/* ==================== MIUI 系统录音导入（2026-11-12 老机型兼容 M1） ==================== */

/**
 * M1 时代（2026-11-12）导入行落库的固定 asr_error 文案。
 * ⚠ **M2（2026-11-13）起新行不再写它**（新行 `asr_status='none'`、`asr_error=NULL`，
 * 直接进自动转写取数窗；前端转写已解禁）。本常量**只剩一个用途**：
 *  1. 存量迁移的识别键——`migrateMiuiSkippedPlaceholders` 只把 asr_error **逐字等于**
 *     本串的旧占位行翻回 'none'（用户手动 skipped 的行 error 文案是门禁/无语音原因，
 *     不会误伤）。
 * （M1 时代的前端展示层 `deviceCompatDisplay.miuiTranscribeDisabledReason()` 逐字节
 *  等价钉已随 M2 转写解禁退役——见 deviceCompatDisplay.ts M2 退役说明与
 *  test/rendererUtil.deviceCompatDisplay.test.ts「不再镜像」翻案钉；文案值仍勿改，
 *  改一个字节存量迁移即空转。）
 */
export const MIUI_IMPORTED_ASR_NOTE = 'MIUI 系统录音（单声道 MP3）：自动转写待后续支持';

export interface InsertImportedInput {
  device_serial: string;
  device_name?: string | null;
  number?: string | null;
  direction?: string | null;
  call_start_ms: number;
  call_end_ms?: number | null;
  captured_sec?: number | null;
  master_path: string;
  master_size?: number | null;
  /** 已导入文件的 SHA-256（幂等键：同哈希行已存在则不再插入） */
  master_sha256: string;
  sample_rate?: number | null;
  channels?: number | null;
  /**
   * probeMp3 实测「末尾帧不完整」⇒ truncated 列写 1（评审 P2：INSERT 不再硬编码 0）。
   * 缺省/false ⇒ 0；probe 失败（无实测）⇒ 编排层传 false，不猜。
   */
  truncated?: boolean | null;
  integrity?: CallRecordingIntegrity | null;
  call_id?: number | null;
}

/**
 * 「同 sha 已导入」查询的**唯一 SQL 出处**：insertImportedRecording 的幂等闸与编排层的
 * 只读预检（findImportedIdBySha，用于把「跳过」如实计数并回收刚拉起的重复副本）共用这一条。
 */
const SHA_DUP_SQL = `SELECT id FROM call_recordings WHERE master_sha256 = ? AND master_sha256 <> '' ORDER BY id ASC LIMIT 1`;

function findIdBySha(db: DB, sha: string): number | null {
  const hit = db.prepare(SHA_DUP_SQL).get(sha) as { id: number } | undefined;
  return hit ? hit.id : null;
}

/**
 * sha 幂等闸只读预检：命中返回既有行 id，未命中 null。
 * ⚠ 编排层**不得**拿它替代 insert 内部幂等（两步之间有并发窗口），它只负责「跳过如实计数」。
 */
export function findImportedIdBySha(sha: string, dbPath?: string): number | null {
  if (!sha) return null;
  return withDb((db) => findIdBySha(db, sha), dbPath);
}

/**
 * 落一行 **MIUI 系统自动录音导入件**（`audio_source='miui-builtin'`）。
 *
 * 与 scrcpy 采集链的边界（红线）：导入行走**独立 INSERT**，不走 insertCapturing/finalizeRecording，
 * 不给 raw_path、不伪装成 scrcpy 录音；行形状固定：
 *  - 探测成功 ⇒ `status='ready'` + `master_path` 非空 ⇒ isPlayable 放行（MP3 Chromium 原生可播）；
 *  - `integrity.probeFailed===true` ⇒ `status='failed'`（评审 P1-3「假可播」修复）：
 *    probeMp3 数不出一个完整帧的文件不是 MP3（或已损坏），给 ready 会让列表出播放器、
 *    点击报「文件不可读或已移动」。判 failed 后 isPlayable/appmedia 门禁天然拒绝；
 *    但**行与 master_path/sha/尺寸保留**——设备端三元组仍进第一道闸（坏件不逐轮重拉
 *    重哈希）、sha 幂等闸仍生效、本地副本留作证据与 M2 手工排查线索。不选
 *    「不入库+删副本」：那会让每轮扫描对同一坏件重复 pull+读+哈希，且用户永远看不到
 *    「导入过但失败」的事实。
 *  - `keep_decision=NULL` ⇒ 进「待确认」回收流，由用户复核；
 *  - **M2（2026-11-13）起 `asr_status='none'` + `asr_error=NULL`** ⇒ 与 scrcpy 封存件
 *    同一自动转写取数窗（`pendingAsrIds`），由 asrQueue 的 MP3 帧切片路径转写。
 *    M1 时代的 `'skipped'` + MIUI_IMPORTED_ASR_NOTE 占位只存在于存量行，
 *    由 `migrateMiuiSkippedPlaceholders` 在启动时统一翻回本形状（幂等）。
 *
 * 幂等：同 master_sha256 已存在 ⇒ 直接返回已有 id（不抛、不重复插、不碰已有行）。
 * 传 call_id 时同 finalizeRecording 口径回填 calls.recording_file（已有值绝不覆盖）。
 */
export function insertImportedRecording(input: InsertImportedInput, dbPath?: string): number {
  return withDb((db) => {
    const hitId = findIdBySha(db, input.master_sha256);
    if (hitId !== null) return hitId;
    // 评审 P1-3：假可播门——判据单一出处＝编排层写进 integrity 的 probeFailed 旗标
    // （证据自描述，不另开第二个入参通道）。
    const probeFailed = input.integrity?.probeFailed === true;
    const info = db
      .prepare(
        `INSERT INTO call_recordings (
           device_serial, device_name, number, direction,
           call_start_ms, call_end_ms, captured_sec,
           master_path, master_size, master_sha256,
           sample_rate, channels, audio_source, status, truncated,
           integrity_json, asr_status, asr_error, keep_decision, call_id,
           created_at, updated_at
         ) VALUES (?,?,?,?,?,?, ?,?,?,?,?, ?,?,?,?,?, 'none', NULL, NULL, ?, ?, ?)`,
      )
      .run(
        input.device_serial,
        input.device_name ?? null,
        input.number ?? null,
        input.direction ?? null,
        input.call_start_ms,
        input.call_end_ms ?? null,
        input.captured_sec ?? null,
        input.master_path,
        input.master_size ?? null,
        input.master_sha256,
        input.sample_rate ?? null,
        input.channels ?? null,
        'miui-builtin',
        probeFailed ? 'failed' : 'ready',
        // 评审 P2（第 3 条后半）：probeMp3 实测截断标志透传（编排层给 bool），不再硬编码 0
        input.truncated ? 1 : 0,
        input.integrity ? JSON.stringify(input.integrity) : null,
        input.call_id ?? null,
        NOW(),
        NOW(),
      );
    const id = Number(info.lastInsertRowid);
    if (input.call_id && input.master_path) {
      // 与 finalizeRecording 同一条式：行可能已有别的录音证据，绝不覆盖
      db
        .prepare(
          `UPDATE calls SET recording_file = ?
            WHERE id = ? AND (recording_file IS NULL OR recording_file = '')`,
        )
        .run(input.master_path, input.call_id);
    }
    return id;
  }, dbPath);
}

/**
 * 存量迁移（M2，2026-11-13）：把 M1 时代落库的 MIUI 导入占位行翻回可自动转写形状。
 *
 * 射程（逐键精确，**只改这一批**）：
 *   `audio_source='miui-builtin' AND asr_status='skipped' AND asr_error=MIUI_IMPORTED_ASR_NOTE`
 *  - 用户/门禁造成的 skipped（asr_error＝门禁原因/无语音文案）**绝不命中**；
 *  - M1 的 probeFailed 坏件行（INSERT 恒写 'skipped'+固定文案、status='failed'）会被
 *    一并翻成 'none'，但 pendingAsrIds 只取 status ∈ (finalized,ready) ⇒ 不入自动窗，
 *    手动入口对其如实判 '音频不可解析或长度为 0'——无假可产。
 * 翻后形状与 insertImportedRecording 现行一致：`asr_status='none'`、`asr_error=NULL`。
 * 不动 updated_at（维护性迁移非用户动作，F-2c 先例同口径）；谓词执行后不再命中 ⇒
 * **天然幂等**，boot 重跑为 no-op（ensureCallRecordingSchema 每次 initDb 都执行）。
 */
export function migrateMiuiSkippedPlaceholders(db: DB): number {
  const info = db
    .prepare(
      `UPDATE call_recordings
          SET asr_status = 'none', asr_error = NULL
        WHERE audio_source = 'miui-builtin'
          AND asr_status = 'skipped'
          AND asr_error = ?`,
    )
    .run(MIUI_IMPORTED_ASR_NOTE);
  return info.changes;
}

/**
 * 「这台设备以前导入过哪些设备端文件」的廉价判定集（扫描跳过已导入的**第一道闸**，
 * 拉取之前先过，省掉每轮全量 pull 的哈希计算）。第二道闸＝insertImportedRecording
 * 的 sha 幂等（文件被改名/复制时兜底）。键 = integrity_json.remotePath|remoteSize|remoteMtime。
 */
export function listImportedRemoteKeys(deviceSerial: string, dbPath?: string): Set<string> {
  return withDb((db) => {
    const rows = db
      .prepare(
        `SELECT integrity_json FROM call_recordings
          WHERE device_serial = ? AND audio_source = 'miui-builtin'`,
      )
      .all(deviceSerial) as Array<{ integrity_json: string | null }>;
    const out = new Set<string>();
    for (const r of rows) {
      try {
        const ig = JSON.parse(r.integrity_json ?? '{}') as Record<string, unknown>;
        if (typeof ig.remotePath === 'string' && ig.remotePath) {
          out.add(`${ig.remotePath}|${String(ig.remoteSize ?? '')}|${String(ig.remoteMtimeMs ?? '')}`);
        }
      } catch {
        /* 脏 json 不炸扫描；sha 闸仍然兜底 */
      }
    }
    return out;
  }, dbPath);
}

/**
 * MIUI 导入总开关（**顶层裸键** `miuiImportEnabled`，M1；不是 callAudio.* 前缀键，
 * 所以不进 readCallAudioSettings 白名单——M3 设置页接线时再决定是否收编）。
 * 口径与 callAudio.* 布尔键**刻意相反**：缺省=开（老机型自动录音是默认收益路径），
 * 仅显式 `'false'`/`'0'` 视为关；读不到行/值空 ⇒ true。
 */
export const MIUI_IMPORT_ENABLED_KEY = 'miuiImportEnabled';

export function readMiuiImportEnabled(dbPath?: string): boolean {
  return withDb((db) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(MIUI_IMPORT_ENABLED_KEY) as
      | { value: string | null }
      | undefined;
    if (!row) return true;
    const v = (row.value ?? '').trim().toLowerCase();
    if (v === '') return true;
    return !(v === 'false' || v === '0');
  }, dbPath);
}

/**
 * MIUI 导入总开关写入（L-C 设置页开关的写接口，2026-11-13）。
 * 与 readMiuiImportEnabled 同一裸键单一出处（MIUI_IMPORT_ENABLED_KEY，非 callAudio.*
 * 前缀 ⇒ 不经 writeCallAudioSettings 白名单）；布尔落 '1'/'0'——读侧口径「仅
 * '0'/'false' 为关、缺省开」，'0' 是唯一的关形态。返回值 = 写后**回读**生效值
 * （让调用方拿到的永远是读面真相，而不是写入意图）。
 */
export function writeMiuiImportEnabled(enabled: boolean, dbPath?: string): boolean {
  withDb((db) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .run(MIUI_IMPORT_ENABLED_KEY, enabled ? '1' : '0');
  }, dbPath);
  return readMiuiImportEnabled(dbPath);
}


/** 录音大文本三列（`callAudio:getAsrText` 的出口形状；列表投影外按需读） */
export interface CallRecordingAsrTextRow {
  asr_text: string | null;
  asr_dialogue_json: string | null;
  summary_text: string | null;
  /** 校订旁路 JSON：有效读必须经 dialogue.applyCorrections，不得直接信 asr_text */
  corrections_json: string | null;
}

/**
 * 按 id 只取大文本三列（+ corrections_json）——列表已裁掉它们，需要全文的调用方走这里。
 *
 * 为什么连 corrections_json 一起给：D7-3A 契约规定**有效转写 = applyCorrections(dialogue, corrections)**，
 * 单独给 asr_text 会让调用方拿着未校订的整片文本出件（静默分叉）。四列同一次短连接读，
 * 不增加往返。
 */
export function getCallRecordingAsrText(
  id: number,
  dbPath?: string,
): CallRecordingAsrTextRow | null {
  if (!Number.isInteger(id)) return null;
  return withDb(
    (db) =>
      (db
        .prepare(
          `SELECT asr_text, asr_dialogue_json, summary_text, corrections_json
             FROM call_recordings WHERE id = ?`,
        )
        .get(id) as CallRecordingAsrTextRow | undefined) ?? null,
    dbPath,
  );
}

/**
 * 列表投影（任务 D：IPC 载荷裁剪）——排除三类大文本列：
 *   `asr_text`（整片转写）、`asr_dialogue_json`（分段 JSON，单条可达 94MB 级）、
 *   `summary_text`（AI 纪要全文）。
 *
 * 列表页只需要摘要位：`substr(asr_text,1,120) AS asr_brief`（列名独立，
 * 不会被误当成全文消费）。全文/分段/纪要走 `callAudio:get`（详情行，SELECT *）。
 *
 * ⚠ 本投影与 `CallRecordingRow` 类型的关系：列表行是**部分行**，返回类型因此是
 * `CallRecordingListRow`（= `CallRecordingRow` **去掉**上面三列 + `asr_brief`），
 * 运行期确实缺键。渲染层任何「列表行当详情行用」的读法都必须显式回落详情通道。
 * 新增列表消费的列 → 在此登记（列表不会自动带上新列）。
 */
export const CR_LIST_COLUMNS = `
    id, device_serial, device_name, phone_number_owner, sim_slot, call_id, android_call_id,
    number, contact_name, direction, call_start_ms, call_end_ms, bill_duration_sec, captured_sec,
    raw_path, raw_size, raw_sha256, master_path, master_size, master_sha256, raw_expires_ms,
    sample_rate, channels, audio_source, status, truncated, integrity_json,
    asr_status, asr_error, asr_provider, asr_model, asr_language, asr_chunks, asr_seconds,
    asr_tokens, asr_attempts, asr_next_retry_ms, asr_requested_at, asr_completed_at, asr_task_id,
    summary_status, summary_error, summary_requested_at, summary_completed_at,
    corrections_json, keep_decision, case_id, note,
    court_phone_id, court_match_confidence, court_match_reason,
    substr(IFNULL(asr_text, ''), 1, 120) AS asr_brief`;

/** 列表行形状：`CallRecordingRow` 去掉三列大文本，并加 `asr_brief` 摘要位（唯一出处 = ./types） */
export type { CallRecordingListRow } from './types';

/**
 * N1（2026-10-28）：`callIds` 反查维度的 id 数上限。
 * 话单页一屏最多几百通；超出的是调用方 bug（例如把整个 calls 表 id 灌进来），
 * 截断而不是让 SQL 生成上万占位符（SQLITE_MAX_VARIABLE_NUMBER 会直接抛）。
 * 与 `limit` 的 clamp（1..1000）同族形态：**不静默**——每次调用 console.warn 一次。
 */
const CALL_IDS_MAX = 500;

/** 列表查询：全部条件可选，默认按通话开始时间倒序 */
export function listCallRecordings(
  opts: CallRecordingListOptions = {},
  dbPath?: string,
): { rows: CallRecordingListRow[]; total: number } {
  const limit = Math.max(1, Math.min(1000, opts.limit ?? 200));
  const offset = Math.max(0, opts.offset ?? 0);
  const order = (opts.order ?? 'desc').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
  // N1：callIds 维度。空数组 = 空集（**不得**退化成「不过滤」：调用方明确说了
  // 「这些话单」，一条都没有时全库录音都不是答案）；去重后超 500 截断 + 警告一次。
  // 非数组/非 null 的脏入参同样 fail-closed 成空集（契约外形态绝不能滑成「全库」）。
  let callIds: number[] | null = null;
  if (opts.callIds != null) {
    if (!Array.isArray(opts.callIds)) {
      console.warn('[callAudio] listCallRecordings：callIds 不是数组，按空集处理（fail-closed）');
      return { rows: [], total: 0 };
    }
    const uniq = [...new Set(opts.callIds.filter((n) => Number.isInteger(n)))];
    if (uniq.length === 0) return { rows: [], total: 0 };
    if (uniq.length > CALL_IDS_MAX) {
      console.warn(
        `[callAudio] listCallRecordings：callIds ${uniq.length} 个超出上限 ${CALL_IDS_MAX}，已截断`,
      );
      callIds = uniq.slice(0, CALL_IDS_MAX);
    } else {
      callIds = uniq;
    }
  }
  return withDb((db) => {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.deviceSerial) {
      where.push('device_serial = ?');
      params.push(opts.deviceSerial);
    }
    if (opts.caseId !== undefined && opts.caseId !== null) {
      where.push('case_id = ?');
      params.push(opts.caseId);
    }
    // N1：call_id IN (…)——占位符参数化（不拼串）；命中 idx_cr_call；
    // 与既有条件 AND 叠加。空数组已在上方提前返回空集，此处 callIds 必非空。
    if (callIds) {
      where.push(`call_id IN (${callIds.map(() => '?').join(',')})`);
      params.push(...callIds);
    }
    if (opts.keepDecision === null) {
      where.push('keep_decision IS NULL');
    } else if (opts.keepDecision === 1 || opts.keepDecision === 0) {
      where.push('keep_decision = ?');
      params.push(opts.keepDecision);
    }
    // 回收箱分离（2026-11-06）：true ⇒ 只看未决策 + 已保存。与上面的精确过滤互不覆盖
    // （AND 叠加），total 也按最终 where 计，分页与计数天然一致。
    if (opts.excludeDiscarded) {
      where.push('(keep_decision IS NULL OR keep_decision = 1)');
    }
    if (opts.asrStatus) {
      where.push('asr_status = ?');
      params.push(opts.asrStatus);
    }
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.pendingOnly) {
      where.push('keep_decision IS NULL', "status IN ('finalized','ready')");
    }
    if (opts.fromMs) {
      where.push('call_start_ms >= ?');
      params.push(opts.fromMs);
    }
    if (opts.toMs) {
      where.push('call_start_ms <= ?');
      params.push(opts.toMs);
    }
    const q = (opts.q || '').trim();
    if (q) {
      where.push('(IFNULL(number,\'\') LIKE ? OR IFNULL(contact_name,\'\') LIKE ? OR IFNULL(asr_text,\'\') LIKE ?)');
      const like = `%${q}%`;
      params.push(like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (
      db.prepare(`SELECT COUNT(*) AS c FROM call_recordings ${whereSql}`).get(...params) as { c: number }
    ).c;
    const rows = db
      .prepare(
        // 任务 D：列表投影走 CR_LIST_COLUMNS（不含 asr_text/asr_dialogue_json/summary_text）。
        // 全文/分段/纪要走 callAudio:get 与 callAudio:getAsrText；禁止在本通道恢复 SELECT *。
        `SELECT ${CR_LIST_COLUMNS} FROM call_recordings ${whereSql} ORDER BY call_start_ms ${order}, id ${order} LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as CallRecordingListRow[];
    return { rows, total };
  }, dbPath);
}

/**
 * 人工确认：保存/丢弃 + 可同时写回归案与校订后的转写文本。
 *
 * **校对持久化优先级契约（D7-3A，唯一出处；修复「改整片 asr_text、导出/打印却没改」的静默分叉）**：
 *  1. `correctionsJson` 提供（非 null/undefined）**且**本行 `asr_dialogue_json` 能
 *     `parseDialogue` 出非空 segments ⇒ `asr_text` **恒**从校订重生成，重生成体走
 *     **channel 感知投影单点** `segmentsToAsrText(applyCorrections(segments, correctionsJson))`：
 *     channel 件=「我方/对方：」体，cluster 件=「说话人N：」体且**永不**含我方/对方
 *     （D-ASR 裁决 7 红线，修复轮 Y-F；曾误用无条件 dialogueToText 会毁 cluster 件）。
 *     即使同时传了 `asrText` 参数也**让位**——对话分段是权威，整片列只是投影视图
 *     （列表摘要 / LIKE 检索 / AI 纪要读的都会是校订后文本，纪要管线零改动）。
 *  2. 无 dialogue 结构（老录音/整片路径）⇒ `asrText` 参数路径不变（那是它唯一的校对面）；
 *     `correctionsJson` 照写，但读侧没有段可命中，不产生效果。
 *     **本条款同样覆盖「dialogue 存在 + asrText 独供（无 corrections）」**（F-3 显式声明）：
 *     此时仍可写任意整片文本——该列与 dialogue 投影**分叉是钉住的契约行为**（测试
 *     「asrText 独供⇒原参数路径不变」所钉），导出面从 segments 重建、不反映此手改。
 *     D7-3B「textarea 条件隐藏」将关闭分段件的这一 UI 写入口，届时勿把现存的这条
 *     旁路误判为漏网 bug 而「顺手修复」。
 *  3. `null`/`undefined` 一律 = 未提供 ⇒ COALESCE 保留存量（corrections 与 asr_text 同语义；
 *     真要清空请传 ''，空串是真实写入）。
 *  4. note 自动标记条件 = `textChanged || correctionsChanged`（任一校对面有实际变化
 *     即标「人工校订转写」，沿用既有拼合逻辑，不另起第二处 note 判定）。
 *  5. status 三态（2026-11-06 F-1；F-2a 评审 P2-1 补 master 守卫）：`keep=0` ⇒ 'discarded'（进回收箱）；
 *     `keep=1` 且当前 'discarded' **且确有主档** ⇒ **撤销丢弃 = 保存**，恢复为 'finalized'（离开回收箱、
 *     重新可播可转写）——**恢复可播/可转写的前提是确有主档**：failed/aborted 行被 keep=0 覆盖成
 *     'discarded' 后本就没有 master_path，无差别恢复会伪造封存成功并让行进入 ASR 取数窗，故这类行
 *     保持 discarded。未被丢弃的其余（'failed'/'aborted'/'capturing'）一律不动 status。恢复目标只可能是
 *     'finalized'——'ready' 自 M1 起由 insertImportedRecording 写入（探测成功的 MIUI 导入件），
 *     但本分支只处理 discarded 的恢复：ready→finalized 可播语义等价（可读面
 *     IN ('finalized','ready') 两者同集），统一归一仍安全（见 SQL 注释）。
 */
export function confirmCallRecording(
  id: number,
  patch: {
    keep: 0 | 1;
    caseId?: number | null;
    asrText?: string | null;
    note?: string | null;
    /** 逐句校订旁路 JSON（落库形状权威 = dialogue.ts parseCorrections JSDoc） */
    correctionsJson?: string | null;
  },
  dbPath?: string,
): void {
  withDb((db) => {
    const cur = db
      .prepare(
        'SELECT asr_text, asr_dialogue_json, corrections_json FROM call_recordings WHERE id = ?',
      )
      .get(id) as
      | { asr_text: string | null; asr_dialogue_json: string | null; corrections_json: string | null }
      | undefined;
    if (!cur) return;
    // `null` 与 `undefined` 一律视为“未提供”，不得覆盖存量（asr_text 与 corrections 同语义）。
    // 这层防护针对的事故：弹窗拿的是打开时的快照，后台转写完成后不会同步，
    // 无条件上传空文本会把刚跑完的转写静默销毁并误标「人工校订」。
    const correctionsProvided = patch.correctionsJson !== undefined && patch.correctionsJson !== null;
    const provided = patch.asrText !== undefined && patch.asrText !== null;
    const dialogue = parseDialogue(cur.asr_dialogue_json);
    // 优先级 1：corrections 提供 + 有分段 ⇒ asr_text 恒重生成，asrText 参数让位。
    // 投影用 segmentsToAsrText（channel 感知）而非 dialogueToText——cluster 件
    // 的 ch 无声道语义，直译「我方/对方」即违反 D-ASR 裁决 7（修复轮 Y-F）。
    const regenerated =
      correctionsProvided && dialogue
        ? segmentsToAsrText(applyCorrections(dialogue.segments, patch.correctionsJson))
        : null;
    const asrTextNext = regenerated !== null ? regenerated : provided ? (patch.asrText as string) : null;
    const textChanged = asrTextNext !== null && asrTextNext !== (cur.asr_text ?? '');
    const correctionsChanged =
      correctionsProvided && (patch.correctionsJson as string) !== (cur.corrections_json ?? '');
    const note = patch.note ?? (textChanged || correctionsChanged ? '人工校订转写' : null);
    db.prepare(
      `UPDATE call_recordings SET
         keep_decision = ?,
         case_id = COALESCE(?, case_id),
         asr_text = COALESCE(?, asr_text),
         corrections_json = COALESCE(?, corrections_json),
         -- note 也不能无条件覆盖：不改文本也不写备注地保存一次，
         -- 就会把已有备注清成 NULL（证据备注静默销毁）。要清空请传 ''。
         note = COALESCE(?, note),
         -- status 三态（2026-11-06 F-1 修复轮，同 assignCase 的恢复口径；F-2a 补 master 守卫）：
         --  keep=0 ⇒ 进回收箱（沿用旧行为，覆盖当时 status）；
         --  keep=1 且当前是 'discarded' **且有主档** ⇒ **撤销丢弃 = 保存**：离开回收箱并恢复可播/可转写。
         --    旧两态写法（keep=1 不动 status）留下 status='discarded' + keep=1 的矛盾行：
         --    isPlayable 判 false（不可播）、pendingAsrIds 不取（永不转写）、时间轴仍灰显。
         --  master 守卫（F-2a，评审 P2-1 回归修复）：failed/aborted 行被 keep=0 覆盖成 'discarded' 后，
         --    「捕获失败」这一 status 事实已被丢弃动作抹掉——恢复分支若仍无差别翻 'finalized'，等于替
         --    capture 层伪造封存成功，且该行随即进入 pendingAsrIds 取数窗（无音频可送）。恢复可播/可转写
         --    的前提是确有主档 ⇒ WHEN 要求 master_path 非空；无主档的丢弃行保持 discarded（留在回收箱，
         --    keep_decision 照常写 1：决策与 status 两本账正交，F-1 注释原意不变）。
         --  'ready' 的写点自 M1 起＝insertImportedRecording（探测成功的 MIUI 导入件）；
         --    本 CASE 只处理 discarded 的恢复，ready 行不经此分支（当前不是 'discarded'），
         --    被丢弃的导入件撤销丢弃时 ready→finalized 可播语义等价 ⇒ 统一恢复 'finalized' 安全。
         status = CASE
           WHEN ? = 0 THEN 'discarded'
           WHEN status = 'discarded' AND master_path IS NOT NULL AND master_path <> '' THEN 'finalized'
           ELSE status
         END,
         updated_at = ?
       WHERE id = ?`,
    ).run(
      patch.keep,
      patch.caseId ?? null,
      asrTextNext,
      patch.correctionsJson ?? null,
      note,
      // keep 绑两次：第一个 = keep_decision 落值，第二个 = 上面 CASE 的三态判定入参。
      patch.keep,
      NOW(),
      id,
    );
  }, dbPath);
}

/**
 * 手工「归案 / 移出案件」写路径（`callAudio:assignCase` 的唯一后端）。
 *
 * **归案即确认保留（2026-11-06 用户报修裁决）**：用户在列表（单条「归入案件」/批量归案）
 * 把录音手动挂到案件，本身就是一个**人工确认保留**的动作 ⇒ 同一 UPDATE 里写
 * `keep_decision = 1`，否则 case_id 已落库而决策列仍显示「待确认」（生产 id=22 实测）。
 * 语义与 `confirmCallRecording(id, { keep: 1 })` 的决策与 status 结果一致，但**本函数只做
 * 决策 + 归案 + 回收箱恢复**：不碰 asr_text / corrections_json / note，status 也只允许
 * 'discarded'→'finalized' 这一种恢复（见下），不复用 confirm 的校订优先级链
 * （归案对话框没有文本入参，走 confirm 会被迫带上「不改文本」的分支，反而多一个出处）。
 *
 * 三点刻意口径：
 *  - **原本 keep_decision = 0（已丢弃）的行被人工归案时同样置 1，并连带恢复
 *    status='discarded' → 'finalized'**（2026-11-06 F-1）——归案 = 人工确认保留，若该行
 *    原在回收箱则一并离开：恢复可播/可转写。旧写法只翻 keep 不翻 status，会留下
 *    `status='discarded' + keep=1` 矛盾行（isPlayable=false 不可播、pendingAsrIds 不取、
 *    时间轴仍灰显）。**恢复射程（F-2a，评审 P2-1 修正此处旧表述）**：只针对**有主档的
 *    'discarded' 行**——恢复可播/可转写的前提是确有主档。此前写的「failed/aborted 行被
 *    丢弃后再归案 status 原样保留」不准确：被 keep=0 覆盖后行已是 'discarded'，failed/aborted
 *    身份早已丢失；这类行通常无 master_path，若仍无差别恢复成 'finalized'，等于替采集层伪造
 *    封存成功并让行进入 ASR 取数窗。真实语义：未被丢弃的 'failed'/'aborted' 行走 ELSE 原样保留；
 *    已被覆盖成 discarded 且无主档的保持 discarded（keep=1 与 case_id 照常落——两本账正交）。
 *    与 `confirmCallRecording(keep=1)` 的 status 三态同口径。
 *  - **`caseId == null`（移出案件）不改 keep_decision、也不改 status**——用户此前对
 *    「保存/丢弃」的判断不该被一个「移出案件」的整理动作改写；移出只动 case_id（+ updated_at）。
 *  - **与 `applyCourtPhoneLink` 的区别保持**（courtPhoneMatcher.ts 同注释）：法院电话是
 *    **自动**关联，只写 case_id + 匹配元数据，**不写 keep**（机器没有资格代替人做保留决策）；
 *    本函数是**人工**动作，才写 keep。两条路径都保持「用户手工归案不被歧义判定抹掉」。
 */
export function assignCase(id: number, caseId: number | null, dbPath?: string): void {
  withDb((db) => {
    if (caseId != null) {
      db.prepare(
        `UPDATE call_recordings SET
           case_id = ?,
           keep_decision = 1,
           -- 三态见上方 JSDoc 第一条：只把**有主档**的回收箱行（'discarded'）捞回 'finalized'
           -- （F-2a master 守卫：无主档的 discarded 行——failed/aborted 被 keep=0 覆盖的遗留——
           -- 保持 discarded，恢复它们等于伪造封存成功并入 ASR 取数窗）；
           -- 'failed'/'aborted'/'capturing' 等其余 status 原样保留。
           status = CASE
             WHEN status = 'discarded' AND master_path IS NOT NULL AND master_path <> '' THEN 'finalized'
             ELSE status
           END,
           updated_at = ?
         WHERE id = ?`,
      ).run(caseId, NOW(), id);
      return;
    }
    db.prepare('UPDATE call_recordings SET case_id = ?, updated_at = ? WHERE id = ?').run(
      caseId,
      NOW(),
      id,
    );
  }, dbPath);
}

export function setAsrStatus(
  id: number,
  asrStatus: AsrStatus,
  dbPath?: string,
): void {
  withDb((db) => {
    db.prepare('UPDATE call_recordings SET asr_status = ?, updated_at = ? WHERE id = ?').run(
      asrStatus,
      NOW(),
      id,
    );
  }, dbPath);
}

export interface AsrPatch {
  asr_status?: AsrStatus;
  asr_text?: string | null;
  asr_error?: string | null;
  asr_provider?: string | null;
  asr_model?: string | null;
  asr_language?: string | null;
  asr_chunks?: number | null;
  asr_seconds?: number | null;
  asr_tokens?: number | null;
  asr_attempts?: number | null;
  asr_next_retry_ms?: number | null;
  asr_requested_at?: number | null;
  asr_completed_at?: number | null;
  /**
   * 对话式转写结果（JSON 串）；null = 清空（重新转写时先清，避免旧的对话结构挂着新文本）。
   * ⚠ 本列**每被写入一次**，updateAsr 就在同一 UPDATE 里清 corrections_json（见其注释）——
   * 这是「重新识别 ⇒ 校订清空」的全仓唯一执行点，勿在别处补第二刀。
   */
  asr_dialogue_json?: string | null;
  /** 豆包任务 UUID */
  asr_task_id?: string | null;
  integrity?: CallRecordingIntegrity | null;
}

const ASR_COLUMNS = [
  'asr_status',
  'asr_text',
  'asr_error',
  'asr_provider',
  'asr_model',
  'asr_language',
  'asr_chunks',
  'asr_seconds',
  'asr_tokens',
  'asr_attempts',
  'asr_next_retry_ms',
  'asr_requested_at',
  'asr_completed_at',
  'asr_dialogue_json',
  'asr_task_id',
] as const;

/** 局部更新 ASR 字段；只写传入的列，未传的保持原值 */
export function updateAsr(id: number, patch: AsrPatch, dbPath?: string): void {
  withDb((db) => {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const col of ASR_COLUMNS) {
      if (patch[col] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(patch[col]);
      }
    }
    if (patch.integrity) {
      const cur = db.prepare('SELECT integrity_json FROM call_recordings WHERE id = ?').get(id) as
        | { integrity_json: string | null }
        | undefined;
      sets.push('integrity_json = ?');
      params.push(mergeIntegrity(cur?.integrity_json ?? null, patch.integrity));
    }
    // 重新识别清空单点（用户 2026-09-23 拍板②）：本函数每写一次 asr_dialogue_json =
    // 段身份重产，旧校订（键=segmentKey 绑「该次识别」的段）随之全是失配死数据
    // ⇒ 同一 UPDATE 清 corrections_json。asrQueue 全部写点（done/persist/失败快照/
    // mono 标记/no-voice-skip）都经 ports.updateAsr 进本函数，零散落第二处清空；
    // 逐段 persist（断点续传中途落库）同样算「本次识别在重产」，一并清是刻意口径。
    if (patch.asr_dialogue_json !== undefined) {
      sets.push('corrections_json = NULL');
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    params.push(NOW(), id);
    db.prepare(`UPDATE call_recordings SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }, dbPath);
}

/**
 * 取待转写队列：已封存 + 未在跑 + 未成功，且退避时间已到。
 * 顺序稳定（先旧后新），避免长通话被反复插队饿死。
 *
 * **无音频绝不入队列（F-2a，2026-11-06 评审 P2-1）**：`master_path` 非空是取数硬前提。
 * 'finalized'/'ready' 状态面 ≠ 有主档（修复路径 promoteToFinalized 可无 master 写 finalized；
 * 旧恢复分支伪造的 status 也曾是来源之一，现已被恢复守卫堵住）。此类行入队后 asrQueue 对
 * 空主档判 "主档路径为空" failed 且不带退避 ⇒ 下一轮又被本查询捞回，空转烧 asr_attempts；
 * 取数侧守卫与写侧守卫互为纵深。
 */
/**
 * 自动转写取数窗。**M2（2026-11-13）撤销 M1 例外**：`audio_source='miui-builtin'` 的
 * 导入行**照常取**——asrQueue 已按 audio_source 分派 MP3 帧边界切片路径（不再拿
 * WAV 管线吃 MP3）。ready + 有主档 + 未丢弃 + asr_status ∈ (none/queued/failed/skipped)
 * 的 MIUI 行自动入队（skipped 保留在窗口内是既有语义：门禁未过/无语音行的补跑）。
 * scrcpy 采集链取数条件逐字节不变（红线：不改既有链路语义）。
 * 无音频绝不入队（F-2a）：master_path 非空硬前提对两条链同样成立。
 */
export function pendingAsrIds(limit = 20, dbPath?: string): number[] {
  return withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id FROM call_recordings
          WHERE status IN ('finalized','ready')
            AND master_path IS NOT NULL AND master_path <> ''
            AND keep_decision IS NOT 0
            AND asr_status IN ('none','queued','failed','skipped')
            AND (asr_next_retry_ms IS NULL OR asr_next_retry_ms <= ?)
          ORDER BY call_start_ms ASC, id ASC
          LIMIT ?`,
      )
      .all(Date.now(), limit) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }, dbPath);
}

/**
 * 顶部统计条。
 *
 * **「已丢弃 = 回收箱」口径（2026-11-06 需求）**：`total` / `today` / `asrFailed` 三个
 * 面向**活动视图**的计数一律排除 `keep_decision = 0`（写作 `IS NOT 0`，SQLite 三值逻辑下
 * NULL 不满足 `= 0`，故 `IS NOT 0` 恰好 = 「NULL 或 1」= 未决策 + 已保存，与
 * `listCallRecordings({ excludeDiscarded: true })` 同一谓词）。
 * 理由：丢弃件移进独立 tab 后，主页计数若仍把它们算进「总计」，数字会和列表可见行数对不上；
 * 失败数若把丢弃件也算进去，用户会去活动列表找一条根本不显示的失败行。
 * 丢弃件本身由 `discarded` 计数单独呈现（回收箱 tab 的角标），不丢信息。
 * 其余计数保持原定义：`pending`（IS NULL）/ `kept`（= 1）本就不含 0；
 * `asrRunning` / `asrQueued` 描述的是「此刻系统确实在跑/在排」的运行事实
 * （confirm 丢弃只改 status/keep，不改 asr_status，所以在跑的转写并不会因丢弃而消失），
 * 按卡片口径**刻意不随 total 收窄**。
 */
export function statsCallRecordings(dbPath?: string): CallRecordingStats {
  return withDb((db) => {
    const g = (sql: string, ...p: unknown[]) =>
      (db.prepare(sql).get(...p) as { c: number }).c;
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);
    return {
      total: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision IS NOT 0'),
      pending: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision IS NULL AND status IN (\'finalized\',\'ready\')'),
      kept: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision = 1'),
      discarded: g('SELECT COUNT(*) AS c FROM call_recordings WHERE keep_decision = 0'),
      today: g('SELECT COUNT(*) AS c FROM call_recordings WHERE call_start_ms >= ? AND keep_decision IS NOT 0', startOfToday.getTime()),
      asrRunning: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'running'"),
      asrFailed: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'failed' AND keep_decision IS NOT 0"),
      asrQueued: g("SELECT COUNT(*) AS c FROM call_recordings WHERE asr_status = 'queued'"),
    };
  }, dbPath);
}

/** 存储占用统计（按设备分列，用于设置页展示与清理决策） */
export function storageStats(dbPath?: string): StorageStats {
  return withDb((db) => {
    const sum = (col: string) =>
      (db
        .prepare(`SELECT IFNULL(SUM(${col}),0) AS s, COUNT(*) AS c FROM call_recordings WHERE ${col} > 0`)
        .get() as { s: number; c: number });
    const raw = sum('raw_size');
    const master = sum('master_size');
    const byDevice = db
      .prepare(
        `SELECT device_serial,
                COUNT(*) AS files,
                IFNULL(SUM(raw_size),0) + IFNULL(SUM(master_size),0) AS bytes
           FROM call_recordings
          GROUP BY device_serial
          ORDER BY bytes DESC`,
      )
      .all() as Array<{ device_serial: string; files: number; bytes: number }>;
    return {
      rawBytes: raw.s,
      masterBytes: master.s,
      rawFiles: raw.c,
      masterFiles: master.c,
      byDevice,
    };
  }, dbPath);
}

export interface PurgeResult {
  deletedFiles: number;
  freedBytes: number;
  /** 文件删了但 sha256/size 仍留在表里（证据链不丢） */
  clearedPaths: number;
  errors: string[];
}

/**
 * 清理到期原始件：删文件 + 清 raw_path/raw_size，**保留 raw_sha256**。
 * 由主进程定时调用（默认 7 天）。
 * D7-6：拼接行（断连重启）的**全部段文件**以 integrity.segments[].rawPath 为枚举真值一并清理
 * （raw_path 列只指向段 1；账本外没有第二份路径事实源）。任一文件删失败 ⇒ 本轮不清路径，
 * 下轮幂等重试——沿用 D7-5「日志不成孤儿」同一纪律。deletedFiles 逐文件计数；freedBytes
 * 只加 raw_size 一次（多段行封存时该列＝各段字节之和，逐段再加就是双记账）。
 */
export function purgeExpiredRaw(
  opts: { nowMs?: number; limit?: number; removeFile?: (p: string) => void } = {},
  dbPath?: string,
): PurgeResult {
  const now = opts.nowMs ?? Date.now();
  const removeFile = opts.removeFile ?? removeFileQuiet;
  const errors: string[] = [];
  let deletedFiles = 0;
  let freedBytes = 0;
  let clearedPaths = 0;
  withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id, raw_path, raw_size, integrity_json FROM call_recordings
          WHERE raw_path IS NOT NULL AND raw_path <> ''
            AND raw_expires_ms IS NOT NULL AND raw_expires_ms <= ?
          LIMIT ?`,
      )
      .all(now, opts.limit ?? 500) as Array<{
        id: number; raw_path: string; raw_size: number | null; integrity_json: string | null;
      }>;
    for (const r of rows) {
      // D7-6 拼接段文件（跳过与 raw_path 列同路径的段 1：它由下面主删那一发处理）
      let segFiles: string[] = [];
      try {
        const ig = JSON.parse(r.integrity_json ?? 'null') as { segments?: unknown } | null;
        if (ig && Array.isArray(ig.segments)) {
          for (const s of ig.segments as Array<{ rawPath?: string | null }>) {
            if (s && typeof s.rawPath === 'string' && s.rawPath && s.rawPath !== r.raw_path) {
              segFiles.push(s.rawPath);
            }
          }
        }
      } catch {
        segFiles = []; // 账本坏 = 按普通行处理（宁漏删不删错），错误由下面正常暴露
      }
      try {
        removeFile(r.raw_path);
        deletedFiles++;
        freedBytes += r.raw_size ?? 0;
        for (const p of segFiles) {
          removeFile(p);
          deletedFiles++;
        }
      } catch (e) {
        errors.push(`#${r.id}: ${e instanceof Error ? e.message : String(e)}`);
        continue; // 删不掉就不清路径，下次再试
      }
      // D7-5：会话日志与到期原始件**同批清理**（生命周期随录音，契约见 sessionLog.ts 头注）。
      // 日志删失败 ⇒ 本轮不清 raw_path（raw 已没了，下轮对不存在的路径幂等重删），
      // 保证日志不会成为无人认领的孤儿文件；deletedFiles/freedBytes 语义不变（只算 raw）。
      try {
        removeFile(sessionLogPathNear(r.raw_path as string, r.id));
      } catch (e) {
        errors.push(`#${r.id} 会话日志: ${e instanceof Error ? e.message : String(e)}`);
        continue;
      }
      db.prepare(
        `UPDATE call_recordings SET raw_path = NULL, raw_size = NULL, updated_at = ? WHERE id = ?`,
      ).run(NOW(), r.id);
      clearedPaths++;
    }
  }, dbPath);
  return { deletedFiles, freedBytes, clearedPaths, errors };
}

export interface BootRecoveryResult {
  markedAborted: number;
  ids: number[];
}

/**
 * App 启动恢复：上次崩溃/退出留下的 `capturing`/`captured` 行统一标 `aborted`。
 * 文件本身能否升级为可播，由 service 层尝试修复 WAV 头后另行决定。
 */
export function markAbortedOnBoot(dbPath?: string): BootRecoveryResult {
  return withDb((db) => {
    const rows = db
      .prepare("SELECT id FROM call_recordings WHERE status IN ('capturing','captured')")
      .all() as Array<{ id: number }>;
    for (const r of rows) {
      db.prepare("UPDATE call_recordings SET status = 'aborted', updated_at = ? WHERE id = ?").run(
        NOW(),
        r.id,
      );
    }
    return { markedAborted: rows.length, ids: rows.map((r) => r.id) };
  }, dbPath);
}

/** 手工修复成功后从 aborted 升级为可播 */
export function promoteToFinalized(id: number, patch: FinalizeInput, dbPath?: string): void {
  finalizeRecording(id, { ...patch, status: patch.status ?? 'finalized' }, dbPath);
}

/**
 * 启动恢复需要：“被标为 aborted 且文件可能还在”的行。
 *
 * **EC20 行绝不进入此列表**（P1-4）：EC20 录音走四路 UAC 桥 + 自管 WAV 封口，
 * `callAudioService.repairRow` 的 scrcpy 语义（.capturing.wav→.raw.wav、toMasterWav
 * 升 16k mono 等）不适用。EC20 capturing 行由
 * `reclaimEc20CapturingRecordings` 自行认领为 aborted 并保留原始路径。
 */
export function listAbortedForRepair(
  dbPath?: string,
): Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }> {
  return withDb(
    (db) =>
      db
        .prepare(
          `SELECT id, raw_path, device_serial, call_start_ms FROM call_recordings
            WHERE status = 'aborted'
              AND (audio_source IS NULL OR audio_source <> 'ec20-uac')
              AND (device_serial IS NULL OR device_serial NOT LIKE 'ec20:%')
            ORDER BY call_start_ms ASC LIMIT 200`,
        )
        .all() as Array<{ id: number; raw_path: string | null; device_serial: string; call_start_ms: number }>,
    dbPath,
  );
}

export interface Ec20RecordingReclaimResult {
  ids: number[];
}

/**
 * EC20 崩溃/退出遗留录音的启动认领（P1-4）：
 *  - 只取 EC20 的 `capturing`/`captured` 行（audio_source='ec20-uac' 或 device_serial='ec20:*'）；
 *  - 标 `aborted` 并写 `ec20Reclaimed:true` + 诚实错误文案；
 *  - raw_path 原样保留（证据可能还在盘上），**不删文件、不修复、不升级 finalized**；
 *  - 由 main 启动时调用，先于 callAudioService.boot 的 markAbortedOnBoot。
 * 幂等：第二次调用取不到 capturing 行。
 */
export function reclaimEc20CapturingRecordings(
  dbPath?: string,
): Ec20RecordingReclaimResult {
  return withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id, integrity_json FROM call_recordings
          WHERE status IN ('capturing','captured')
            AND (audio_source = 'ec20-uac' OR device_serial LIKE 'ec20:%')
          ORDER BY id ASC`,
      )
      .all() as Array<{ id: number; integrity_json: string | null }>;
    const ids: number[] = [];
    for (const row of rows) {
      const integrity = mergeIntegrity(row.integrity_json, {
        ec20Reclaimed: true,
        error: '应用退出/崩溃时 EC20 录音未封存（由 EC20 启动对账认领，不交给手机录音修复链）',
      });
      const res = db
        .prepare(
          `UPDATE call_recordings SET status = 'aborted', integrity_json = ?, updated_at = ?
            WHERE id = ? AND status IN ('capturing','captured')`,
        )
        .run(integrity, NOW(), row.id);
      if (res.changes > 0) ids.push(row.id);
    }
    return { ids };
  }, dbPath);
}

/**
 * 进程重启恢复：上一次进程死掉时，任务会永久停在 `running`，
 * 而 `pendingAsrIds` 不拉 running → 必须显式回到 queued，否则该录音再也不会被转写。
 * 只动“开始得早于 maxAgeMs 之前”的 running，避免抢掉当前进程正在跑的。
 */
export function requeueStaleAsr(maxAgeMs = 10 * 60_000, dbPath?: string): number {
  return withDb((db) => {
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const info = db
      .prepare(
        `UPDATE call_recordings
            SET asr_status = 'queued',
                asr_next_retry_ms = NULL,
                updated_at = ?
          WHERE asr_status = 'running'
            AND (asr_requested_at IS NULL OR asr_requested_at <= ?)`,
      )
      .run(NOW(), cutoff);
    return info.changes;
  }, dbPath);
}

/* ============================ 纪要 ============================ */

export interface SummaryPatch {
  summary_status?: 'none' | 'queued' | 'running' | 'done' | 'failed' | 'skipped';
  summary_text?: string | null;
  summary_error?: string | null;
  summary_requested_at?: number | null;
  summary_completed_at?: number | null;
}

const SUMMARY_COLUMNS = [
  'summary_status', 'summary_text', 'summary_error',
  'summary_requested_at', 'summary_completed_at',
] as const;

/** 局部更新纪要字段 */
export function updateSummary(id: number, patch: SummaryPatch, dbPath?: string): void {
  withDb((db) => {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const col of SUMMARY_COLUMNS) {
      if (patch[col] !== undefined) {
        sets.push(`${col} = ?`);
        params.push(patch[col]);
      }
    }
    if (!sets.length) return;
    sets.push('updated_at = ?');
    params.push(NOW(), id);
    db.prepare(`UPDATE call_recordings SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }, dbPath);
}

/**
 * D9-1：纪要**手动编辑**——不经 LLM 的纯持久化写，用户直接改文本、保存后立即生效。
 *
 * 与 `updateSummary` 的分工（一件事一个出处）：后者是纪要**生成链路**的列级白名单局部写
 * （多列、可空补丁、无成败语义）；本函数是**「用户手改纪要」这一条语义**的唯一出口
 * （trim → 空值拒绝 → 未知 id 拒绝 → 成败信封）。两条路径同表不同语义，故并列而互不转发。
 *
 * 契约（渲染层 `saveEdit` 直读，通道 `summary:update`）：
 *  - `{ok:true}`：`summary_text` 已写入 **trim 后**的文本（前后空白不落库，内部换行原样保留，
 *    无 200 字上限——任务书 §5.2 明确取消长度限制）；
 *  - `{ok:false, error:'纪要内容不能为空'}`：trim 后为空串；**非串入参**（undefined/null/数字/
 *    对象，即 textarea 之外的调用方）**一律按空拒绝**——宁可让非法入参看到明确失败，也不
 *    把 `String(obj)` 这类垃圾静默写进卷宗文本；不为这条不可达路径另造第四条错误串；
 *  - `{ok:false, error:'录音不存在'}`：id 无匹配行（`changes === 0`），非法/NaN id 同此路；
 *  - 其余异常（SQLITE_BUSY/磁盘满/表缺失）一律收敛为 `{ok:false, error:String(e)}`，
 *    **绝不向 IPC 抛**：渲染层只拿到可展示字符串，不会变成看不懂的 rejection
 *    （与 `callAudio:confirm` 同先例：服务自带错误信封，main.js 注册点零逻辑）。
 *
 * **只写 `summary_text` + `updated_at`**：不改 `summary_status`——用户手改不改变
 * 「这份纪要由 AI 生成/已生成」的事实，状态机仍归生成链路所有。
 * `updated_at` 与全表同口径用 `NOW()`（本地时间字串），**绝不写 `Date.now()`**：
 * 该列语义是 `datetime('now','localtime')` 文本，混 epoch 会毒化整列。
 *
 * 已知边界（本卡不处理，留档）：本函数不拦 `queued/running`——UI 只在
 * `summary_status === 'done'` 时开放编辑（Mary 侧 canEdit），但直连 IPC 可在生成途中写入，
 * 生成结果仍会覆盖手改（并发/乐观锁属后续版本，见任务书 §5.1/§6）。
 */
export function updateSummaryText(id: number, text: string, dbPath?: string): { ok: boolean; error?: string } {
  try {
    // 边界归一：非串/未传一律按空串走「不能为空」分支——既不炸出 TypeError，
    // 也不把 String(非串) 的垃圾静默写进卷宗文本
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) return { ok: false, error: '纪要内容不能为空' };
    return withDb((db) => {
      const info = db
        .prepare('UPDATE call_recordings SET summary_text = ?, updated_at = ? WHERE id = ?')
        .run(trimmed, NOW(), id);
      // SQLite 的 changes = 语句实际命中的行数：同文本重复保存照样算命中（幂等 ok:true）
      if (info.changes === 0) return { ok: false, error: '录音不存在' };
      return { ok: true };
    }, dbPath);
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

/**
 * 待纪要任务：ASR 完成（done）、有文本、未丢弃、纪要状态为 **queued/failed**。
 *
 * **不区分 asr_provider**：两供应商的 done 行同权（D-SUM 卡要求 3——旧口径"MiMo
 * 行不可见"实为 done 钩子没挂（已由 AsrQueue.pump 单一出口修复），本查询从来不带
 * provider 过滤）。
 *
 * **`none` 不在射程（D-SUM 收口，评审 P1）**：历史「已转写无纪要」行**不再**被
 * boot 全量扫上传云端——自动补挂等于升级首启把所有存量转写文本静默 POST 给方舟。
 * `none` 行入队只经两径：新转写 done 钩子、用户手动 `callAudioRetrySummary`。
 * `skipped`（未配 key）与 `done` 同样不捡：不重试、不轰炸。
 */
export function pendingSummaryIds(limit = 20, dbPath?: string): number[] {
  return withDb((db) => {
    const rows = db
      .prepare(
        `SELECT id FROM call_recordings
          WHERE status IN ('finalized','ready')
            AND keep_decision IS NOT 0
            AND asr_status = 'done'
            AND TRIM(IFNULL(asr_text,'')) <> ''
            AND summary_status IN ('queued','failed')
          ORDER BY asr_completed_at ASC, id ASC
          LIMIT ?`,
      )
      .all(limit) as Array<{ id: number }>;
    return rows.map((r) => r.id);
  }, dbPath);
}

/** boot：崩溃遗留的纪要 running → queued */
export function requeueStaleSummary(maxAgeMs = 10 * 60_000, dbPath?: string): number {
  return withDb((db) => {
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    const info = db
      .prepare(
        `UPDATE call_recordings
            SET summary_status = 'queued'
          WHERE summary_status = 'running'
            AND (summary_requested_at IS NULL OR summary_requested_at <= ?)`,
      )
      .run(cutoff);
    return info.changes;
  }, dbPath);
}

/** 是否存在“退避等待中”的转写任务（供队列自驱动重泵） */
export function hasDeferredAsr(dbPath?: string): boolean {
  return withDb(
    (db) =>
      !!db
        .prepare(
          `SELECT 1 AS x FROM call_recordings
            WHERE asr_status = 'queued' AND asr_next_retry_ms IS NOT NULL AND asr_next_retry_ms > ?
            LIMIT 1`,
        )
        .get(Date.now()),
    dbPath,
  );
}

/** 物理删除一条记录及其文件族（raw/主档/MIC 伴生件/会话日志/拼接段；保留 sha256 于返回值，便于日志/审计） */
export function deleteCallRecording(
  id: number,
  removeFile?: (p: string) => void,
  dbPath?: string,
): { rawPath: string | null; masterPath: string | null } {
  return withDb((db) => {
    const row = db
      .prepare('SELECT raw_path, master_path, integrity_json FROM call_recordings WHERE id = ?')
      .get(id) as
      | { raw_path: string | null; master_path: string | null; integrity_json: string | null }
      | undefined;
    if (!row) return { rawPath: null, masterPath: null };
    const rm = removeFile ?? removeFileQuiet;
    // D7-5：会话日志随记录一起删（路径推导挂行 id，见 sessionLog.ts；存量无日志=空删）
    const logPath = row.master_path || row.raw_path
      ? sessionLogPathNear((row.master_path || row.raw_path) as string, id)
      : null;
    // D7-6：拼接行的全部段文件（枚举真值＝integrity.segments 账本，与 purge 同一纪律）
    const segFiles: string[] = [];
    // S23：MIC 兜底伴生件（`_我方MIC.wav`，**含我方人声**——用户点「丢弃」后不得留盘）。
    // 权威路径＝integrity.micFilePath（封存事务与文件同写）；账本坏/缺键时回退按主档名
    // 推导（micPathOf＝与封存点同一条式，单一出处）。派生名**无条件尝试**：rm 幂等，
    // 从未开过 mic 兜底的行＝空删（与上面 logPath 同一纪律）。隐私缺陷 fail-open 方向
    // 只能朝「多删」，不能朝「少删」。
    let micLedger: string | null = null;
    try {
      const ig = JSON.parse(row.integrity_json ?? 'null') as { segments?: unknown; micFilePath?: unknown } | null;
      if (ig && Array.isArray(ig.segments)) {
        for (const s of ig.segments as Array<{ rawPath?: string | null }>) {
          if (s && typeof s.rawPath === 'string' && s.rawPath && s.rawPath !== row.raw_path) {
            segFiles.push(s.rawPath);
          }
        }
      }
      if (typeof ig?.micFilePath === 'string' && ig.micFilePath) micLedger = ig.micFilePath;
    } catch {
      /* 账本坏：段文件按普通行删不猜；MIC 走下面的派生名兜底 */
    }
    const micFiles = [
      ...new Set(
        [micLedger, row.master_path ? micPathOf(row.master_path) : null].filter(
          (p): p is string => typeof p === 'string' && !!p,
        ),
      ),
    ];
    for (const p of [row.raw_path, row.master_path, ...micFiles, logPath, ...segFiles]) {
      if (p) {
        try {
          rm(p);
        } catch {
          /* 文件删不掉也不挡记录删除 */
        }
      }
    }
    db.prepare('DELETE FROM call_recordings WHERE id = ?').run(id);
    return { rawPath: row.raw_path, masterPath: row.master_path };
  }, dbPath);
}

/** 案件时间线用：某案件下的全部已保存录音（升序） */
export function callRecordingsForCase(caseId: number, dbPath?: string): CallRecordingRow[] {
  return withDb((db) => {
    return db
      .prepare(
        `SELECT * FROM call_recordings
          WHERE case_id = ? AND keep_decision = 1
          ORDER BY call_start_ms ASC`,
      )
      .all(caseId) as CallRecordingRow[];
  }, dbPath);
}

/** 找某设备某时刻附近的话单 id，用于把录音挂到正确的通话记录上 */
/**
 * 宽容解析 calls.time（历史数据是字符串列，格式不唯一）。
 * 支持：'2026/9/11 16:56:54' | '2026-09-11 16:56:54' | '2026-09-11T16:56:54' | 13 位毫秒 | 10 位秒。
 * 解析不了返回 null（呸绝猜默认值）。
 */
export function parseCallTimeToMs(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (Number.isFinite(n) && String(n) === String(raw).trim()) {
    if (n > 1e12) return n;              // 毫秒
    if (n > 1e9) return n * 1000;        // 秒
  }
  // 带时区标记的 ISO 串必须按绝对时刻解：生产里 calls.time 实际写的是
  // `2026-09-11T11:02:34.795Z`。旧实现只接 `YYYY-MM-DD HH:MM:SS`，碰到 `.795Z` 就返回 null，
  // 于是：pickNearestCall 拒它当候选（真机 id=3 永远关联不上），而 findCallIdNear 又跳过窗口
  // 检查（真机 id=2 抢走 7302 秒外的话单）。一个解析缺陷同时造成两个相反的症状。
  const zoned = String(raw).trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(zoned)) {
    const t = Date.parse(zoned.replace(' ', 'T'));
    return Number.isFinite(t) ? t : null;
  }
  const s = zoned.replace(/\//g, '-').replace('T', ' ').replace(/\.\d+$/, '');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ +](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
  if (!m) return null;
  // 必须拒约越界字段：Date 会把 2026-13-45 99:99:99 当成合法偏移量静默滚动，
  // 那样会凭空造出一个“时间”，把错行的话单当成匹配得上。
  const [, ys, mos, ds, hs = '0', mi = '0', ss = '0'] = m;
  const mo = Number(mos), da = Number(ds), ho = Number(hs), miu = Number(mi), su = Number(ss);
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || ho > 23 || miu > 59 || su > 59) return null;
  const d = new Date(Number(ys), mo - 1, da, ho, miu, su);
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
}

/** 方向归一：接受 in/out/missed 与中文写法；认不出返回 null（宁严松不错杀） */
export function normalizeDirection(raw: unknown): 'in' | 'out' | 'missed' | null {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return null;
  if (/^(in|incoming|呼入|来电|已接)$/.test(s)) return 'in';
  if (/^(out|outgoing|dial|呼出|去电|拨出)$/.test(s)) return 'out';
  if (/^(miss|missed|unanswered|未接)$/.test(s)) return 'missed';
  const t = Number(s);
  if (t === 1) return 'in';
  if (t === 2) return 'out';
  if (t === 3) return 'missed';
  return null;
}

export interface CallCandidate {
  id: number;
  time?: string | number | null;
  number?: string | null;
  direction?: string | number | null;
}

/** 号码末位比对（+86 / 区号 / 分机差异不应导致匹配失败，但不同号必须不匹配） */
function sameNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = String(a ?? '').replace(/[^\d]/g, '');
  const nb = String(b ?? '').replace(/[^\d]/g, '');
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = Math.min(na.length, nb.length);
  return shorter >= 7 && na.slice(-shorter) === nb.slice(-shorter);
}

export interface NearestCallWant {
  callStartMs: number;
  /** 容差：话单可能在采集开始前后落库，默认 2 分钟 */
  toleranceMs?: number;
  number?: string | null;
  direction?: string | null;
  excludeCallIds?: number[];
}

/**
 * 纯函数：从候选话单里挑「时间窗口内最近、方向一致、号码一致、未被别的采集行消费」的一条。
 * 没有任何候选合格就返回 null —— 绝不“拿最新一条”兑凑（多手机同号码时猜错会把证据挂到别人的案件上）。
 */
export function pickNearestCall(
  rows: CallCandidate[],
  want: NearestCallWant,
): { id: number; deltaMs: number } | null {
  const tol = Number.isFinite(want.toleranceMs) ? Number(want.toleranceMs) : LINK_TOLERANCE_MS;
  if (!Number.isFinite(want.callStartMs)) return null;              // 锚点不可用就一律不匹配
  const excl = new Set(want.excludeCallIds ?? []);
  const wantDir = normalizeDirection(want.direction);
  let best: { id: number; deltaMs: number; deltaSec: number; key: number } | null = null;
  for (const r of rows ?? []) {
    if (!r || typeof r.id !== 'number' || excl.has(r.id)) continue;
    const at = parseCallTimeToMs(r.time ?? null);
    if (at === null) continue;
    const delta = Math.abs(at - want.callStartMs);
    if (delta > tol) continue;
    const dir = normalizeDirection(r.direction ?? null);
    const dirOk = !wantDir || !dir || dir === wantDir;
    const numOk = !want.number || !r.number || sameNumber(want.number, r.number);
    // 号码/方向一律只作同分时的消歧加分，绝不当必要条件：去电起录时手里根本没有号码，
    // 把「号码一致」当硬过滤会永假 —— 这正是真机 id=3 的 number/call_id/bill 全 NULL 的根因。
    const key = (numOk ? 0 : 2) + (dirOk ? 0 : 1);
    // 评审 P1-2：比较必须 **Δ 优先**，key 只能在 Δ 同一秒量化后参与消歧。
    // 上一版的 key 字典序永远压过毫秒级 Δ，导致 60 秒窗口内的两通电话
    // （真机 18:00:00 / 18:00:05 同构）可以凭“号码对得上”抢走离自己更近的那条话单，
    // 违反 R1 字面契约（|Δ| 最小）。
    const deltaSec = Math.floor(delta / 1000);
    const better =
      !best ||
      deltaSec < best.deltaSec ||
      (deltaSec === best.deltaSec && (key < best.key || (key === best.key && delta < best.deltaMs)));
    if (better) {
      best = { id: r.id, deltaMs: delta, deltaSec, key };
    }
  }
  return best ? { id: best.id, deltaMs: best.deltaMs } : null;
}

/**
 * 采集行→话单行的关联窗口（毫秒）。取 60s 这个小值：去电时采集行起于拨号瞬间，
 * 接通与话单落库都在几秒到几十秒内；真机出现过 7302 秒的错挂，窗口再宽就是形同虚设。
 */
export const LINK_TOLERANCE_MS = 60_000;

/**
 * 把采集行匹到正确的话单行。**只允许“采集行挑话单”一个方向**。三级候选全部过同一道
 * fail-closed 门禁（未被占用 + 时间可解 + |Δ| ≤ 窗口），前两级命中不成会自动落到
 * 第 3 级做“|Δ| 最小”决断；号码/方向只是加分项，绝不做必要条件（见 pickNearestCall）。
 */
export function findCallIdNear(
  args: {
    device_id?: string | null;
    number?: string | null;
    timeLike: string;
    android_id?: string | null;
    call_start_ms?: number | null;
    direction?: string | null;
    exclude_call_ids?: number[];
    tolerance_ms?: number;
  },
  dbPath?: string,
): number | null {
  return withDb((db) => {
    // 三分支统一过一道 fail-closed 门禁：已被别的采集行占用的、与采集行起点超出时间窗的、
    // 以及时间根本解不出来的话单，一律不算命中（命中不成会自动落到下一道，最终到第 3 级最近决断）。
    // 此前优先级 1/2 命中即 return，既不看 exclude_call_ids 也不看时间窗，而生产几乎总走
    // 优先级 1（deviceMonitor 的 IDLE 事件带 android_id）⇒ 同一个 hint 把一条话单同时挂给
    // 多条采集行（真机 P0-1 行错位）。
    // 缺 device_id 一律不匹配：_id 与时间在多手机监控下可重复，宁可留 NULL 等重试也不能串号。
    if (!args.device_id) return null;
    const excl = new Set(args.exclude_call_ids ?? []);
    const anchor = Number.isFinite(args.call_start_ms ?? NaN) ? Number(args.call_start_ms) : null;
    const tol = Number.isFinite(args.tolerance_ms ?? NaN) ? Number(args.tolerance_ms) : LINK_TOLERANCE_MS;
    const accept = (r: { id: number; time: string | null } | undefined): number | null => {
      if (!r || excl.has(r.id)) return null;
      if (anchor !== null) {
        const at = parseCallTimeToMs(r.time);
        // fail-closed：时间解不出来就绝不算命中。旧写法在此跳过窗口检查，而 calls.time
        // 实际写的是 `2026-09-11T11:02:34.795Z`（带毫秒与 Z，旧解析器返回 null），
        // 于是 android_id 短路把 7302 秒外的话单挂给了采集行——真机 P0 行错位的主因。
        if (at === null) return null;
        if (Math.abs(at - anchor) > tol) return null;
      }
      return r.id;
    };
    if (args.android_id) {
      // 去重键是 (android_id, device_id)：_id 仅在单台手机内唯一，
      // 不加 device_id 约束会把录音挂到另一台手机的话单上（串号）。
      if (args.device_id) {
        const both = db
          .prepare('SELECT id, time FROM calls WHERE android_id = ? AND device_id = ? ORDER BY id DESC LIMIT 1')
          .get(args.android_id, args.device_id) as { id: number; time: string | null } | undefined;
        const hitBoth = accept(both);
        if (hitBoth) return hitBoth;
      } else {
        const byAndroid = db
          .prepare('SELECT id, time FROM calls WHERE android_id = ? ORDER BY id DESC LIMIT 1')
          .get(args.android_id) as { id: number; time: string | null } | undefined;
        const hitAndroid = accept(byAndroid);
        if (hitAndroid) return hitAndroid;
      }
    }
    if (args.number && args.device_id) {
      const row = db
        .prepare('SELECT id, time FROM calls WHERE number = ? AND device_id = ? AND time = ? LIMIT 1')
        .get(args.number, args.device_id, args.timeLike) as { id: number; time: string | null } | undefined;
      const hitRow = accept(row);
      if (hitRow) return hitRow;
    }
    // 3) 时间窗口。必须限定 device_id，否则多手机会串号；宁可返回 null 让后续重试。
    if (args.device_id && Number.isFinite(args.call_start_ms ?? NaN)) {
      const rows = db
        .prepare(
          'SELECT id, time, number, direction FROM calls WHERE device_id = ? ORDER BY id DESC LIMIT 200',
        )
        .all(args.device_id) as CallCandidate[];
      const pick = pickNearestCall(rows, {
        callStartMs: Number(args.call_start_ms),
        toleranceMs: args.tolerance_ms,
        number: args.number,
        direction: args.direction,
        excludeCallIds: args.exclude_call_ids,
      });
      if (pick) return pick.id;
    }
    return null;
  }, dbPath);
}

/** 已被其它采集行占用的话单 id（一条话单不得同时匹配给两条采集行） */
export function linkedCallIds(exceptRowId: number, dbPath?: string): number[] {
  return withDb((db) => {
    const rows = db
      .prepare('SELECT call_id FROM call_recordings WHERE call_id IS NOT NULL AND id <> ?')
      .all(exceptRowId) as Array<{ call_id: number }>;
    return rows.map((r) => r.call_id);
  }, dbPath) ?? [];
}

/** 匹配到的话单快照：回填字段只从这一行取，不接外部参数，结掉“从相邻行拿数据”的类别 */
export function getCallSnapshot(
  callId: number,
  dbPath?: string,
): { id: number; time: string | null; number: string | null; duration: string | null; direction: string | null; recording_file: string | null } | null {
  return withDb((db) => {
    const r = db
      .prepare('SELECT id, time, number, duration, direction, recording_file FROM calls WHERE id = ?')
      .get(callId) as { id: number; time: string | null; number: string | null; duration: string | null; direction: string | null; recording_file: string | null } | undefined;
    return r ?? null;
  }, dbPath);
}

/** 本设备上尚未关联话单的已封存录音（供会合重试） */
export function listUnlinkedForDevice(
  serial: string,
  limit = 5,
  dbPath?: string,
): Array<{ id: number; call_start_ms: number; direction: string | null; number: string | null; master_path: string | null; raw_path: string | null }> {
  return withDb((db) => {
    return db
      .prepare(
        `SELECT id, call_start_ms, direction, number, master_path, raw_path
           FROM call_recordings
          WHERE device_serial = ? AND call_id IS NULL AND status IN ('finalized','ready')
          ORDER BY call_start_ms DESC LIMIT ?`,
      )
      .all(serial, limit) as Array<{ id: number; call_start_ms: number; direction: string | null; number: string | null; master_path: string | null; raw_path: string | null }>;
  }, dbPath) ?? [];
}

/** 号码回填后改名：同步更新路径字段，并在 integrity 里留下原名（合并，不覆盖其它完整度信息） */
export function renameRecording(
  id: number,
  paths: { master_path: string; raw_path: string | null },
  integrity: CallRecordingIntegrity,
  dbPath?: string,
): void {
  withDb((db) => {
    const cur = db.prepare('SELECT integrity_json, master_path FROM call_recordings WHERE id = ?').get(id) as
      | { integrity_json: string | null; master_path: string | null }
      | undefined;
    db.prepare(
      `UPDATE call_recordings
          SET master_path = ?, raw_path = COALESCE(?, raw_path), integrity_json = ?,
              updated_at = datetime('now','localtime')
        WHERE id = ?`,
    ).run(paths.master_path, paths.raw_path ?? null, mergeIntegrity(cur?.integrity_json ?? null, integrity), id);
    // 证据链不能断：calls.recording_file 存的就是主档路径，改名必须同事务跟着改，
    // 否则通话记录页/案件时间线指向一个已不存在的「…_未知号码_….wav」（评审 P1-3）。
    // 必须取 UPDATE 之前的旧路径（先写后读会拿到新值，同步条件永远不成立）
    const prevMaster = cur?.master_path ?? null;
    if (prevMaster && prevMaster !== paths.master_path) {
      db.prepare('UPDATE calls SET recording_file = ? WHERE recording_file = ?').run(paths.master_path, prevMaster);
    }
  }, dbPath);
}

/** 设置快照的默认值填充（真正的 KV 读写见下方 readCallAudioSettings） */
export function applySettingsDefaults(s: Partial<CallAudioSettings>): CallAudioSettings {
  return {
    enabled: s.enabled ?? false,
    source: s.source || 'voice-call',
    dir: s.dir || '',
    rawKeepDays: Number.isFinite(s.rawKeepDays) ? Math.max(0, Number(s.rawKeepDays)) : 7,
    scrcpyPath: s.scrcpyPath || '',
    asrEnabled: s.asrEnabled ?? false,
    asrProvider: s.asrProvider === 'mimo' ? 'mimo' : 'doubao',
    asrApiKey: s.asrApiKey || '',
    asrApiKeyDoubao: s.asrApiKeyDoubao || '',
    asrBase: s.asrBase || '',
    asrModel: s.asrModel || '',
    asrSpeakerInfo: s.asrSpeakerInfo ?? true,
    asrEnablePunc: s.asrEnablePunc ?? true,
    asrEnableItn: s.asrEnableItn ?? true,
    asrEnableDdc: s.asrEnableDdc ?? false,
    summaryEnabled: s.summaryEnabled ?? true,
    // P0-2（2026-11-26 用户裁决）：默认从 zh 改为 auto；显式 zh/en 保持原值，
    // 未知/脏串解析为有效值 auto（原始串由 readCallAudioSettings / toSettingsView 保留，
    // 绝不写回 KV）。parse 唯一出处 = callAudio/asrLanguage。
    asrLanguage: parseAsrLanguageSetting(s.asrLanguage).value,
    /**
     * 上限 200 秒不是拍脑袋：16k 单声道 PCM16 分片后走 base64，
     * 200s ≈ 6.1MB → base64 ≈ 8.2MB，仍在 MiMo 的 10,000,000 字符上限内；
     * 不钗上界时用户填 3600 会先把 ~115MB WAV + ~154MB 字符串造出来再报错。
     */
    asrMaxSec: Number.isFinite(s.asrMaxSec) ? Math.min(200, Math.max(10, Number(s.asrMaxSec))) : 180,
    asrConsentAt: s.asrConsentAt || '',
    // 对话式转写默认开：只有“实测可分离双声道”的行才会真走分轨（见 planDialogue），
    // 所以默认开不会给普通件增加请求；关掉它只影响文字形态，不影响录音本身。
    asrDialogue: s.asrDialogue ?? true,
    // 限流参数：越界一律夹回安全区间（0/负数/NaN 会让等待时间算成 NaN 而永久挂住）
    asrRpm: Number.isFinite(s.asrRpm) ? Math.min(600, Math.max(1, Math.trunc(Number(s.asrRpm)))) : DEFAULT_RATE_LIMITS.rpm,
    asrTpm: Number.isFinite(s.asrTpm) ? Math.min(200_000, Math.max(500, Math.trunc(Number(s.asrTpm)))) : DEFAULT_RATE_LIMITS.tpm,
    warnOnConflict: s.warnOnConflict ?? true,
    pauseMirrorHint: s.pauseMirrorHint ?? true,
    // 默认不采我方：本机实测 MIC 并发被系统静音，双路混音只会多出一条死轨
    // 旧值兼容：'mix'（混音）与 'separate-file'（另存）都收敛成 'mic-fallback'（需要 MIC 兜底）。
    // 混音路径已删除——拿墙钟差补包序号轴会做出时间错位的假双轨。
    uplinkMode: normalizeUplinkMode(s.uplinkMode),
  };
}

/**
 * 设置项 `uplinkMode` 的历史值收敛（KV 里可能存着任意年代的字串，故入参按 string 处理）：
 *  - `mix`（旧「混成左声道」）与 `separate-file`（旧「另存独立文件」）
 *    都收敛成 `mic-fallback`：语义都是“需要 MIC 兜底”。
 *    混音路径本身已删除——上一版拿墙钟差去补包序号时间轴，60 秒通话能漂 89.7 秒，
 *    产出的立体声是假的（真机离线复算，见 docs/通话录音真机缺陷诊断）。
 *  - 其余（含空值/脏值）一律 `off`：本机 HAL 已在单条 voice-call 流内分好左右声道，
 *    默认不需要第二路。
 */
export function normalizeUplinkMode(v: unknown): 'off' | 'mic-fallback' {
  return v === 'mix' || v === 'separate-file' || v === 'mic-fallback' ? 'mic-fallback' : 'off';
}

/* ============================ 设置 KV（callAudio.* 前缀） ============================ */

/**
 * 设置的真正读写就在本模块直接走 `settings` 表，**不反向 import database.js**：
 * 1. `src/*.js` 不在 tsconfig.include 里，TS 引入拿不到类型；
 * 2. 与本文件已有约定一致（回填 calls.recording_file 也是直接写 SQL）；
 * 3. 避开 database.js ⇄ 本模块的循环依赖。
 * KV 统一用 `callAudio.` 前缀；布尔存 '1'/'0'，数字存字符串，读时逐键转型。
 */
export const SETTINGS_PREFIX = 'callAudio.';

const SETTINGS_BOOL_KEYS = [
  'enabled', 'asrEnabled', 'warnOnConflict', 'pauseMirrorHint', 'asrDialogue',
  'asrSpeakerInfo', 'asrEnablePunc', 'asrEnableItn', 'asrEnableDdc', 'summaryEnabled',
] as const;
const SETTINGS_NUM_KEYS = ['rawKeepDays', 'asrMaxSec', 'asrRpm', 'asrTpm'] as const;
const SETTINGS_STR_KEYS = [
  'source',
  'uplinkMode',
  'dir',
  'scrcpyPath',
  'asrApiKey',
  'asrApiKeyDoubao',
  'asrBase',
  'asrModel',
  'asrProvider',
  'asrLanguage',
  'asrConsentAt',
] as const;

/** 布尔 KV 值解析单一口径（'1'/'true' → true；其余一律 false，与历史读法逐字节一致） */
function parseBoolSetting(v: string | null | undefined): boolean {
  return v === '1' || v === 'true';
}

/** 读取全部 callAudio.* 设置（缺失的键不出现，交由 applySettingsDefaults 兜底） */
export function readCallAudioSettings(dbPath?: string): Partial<CallAudioSettings> {
  return withDb((db) => {
    const rows = db
      .prepare('SELECT key, value FROM settings WHERE key LIKE ?')
      .all(`${SETTINGS_PREFIX}%`) as Array<{ key: string; value: string | null }>;
    const out: Record<string, unknown> = {};
    for (const r of rows) {
      const k = r.key.slice(SETTINGS_PREFIX.length);
      const v = r.value ?? '';
      if ((SETTINGS_BOOL_KEYS as readonly string[]).includes(k)) out[k] = parseBoolSetting(v);
      else if ((SETTINGS_NUM_KEYS as readonly string[]).includes(k)) out[k] = Number(v);
      else if ((SETTINGS_STR_KEYS as readonly string[]).includes(k)) out[k] = v;
      // 未知键丢弃：宁可用默认值，也不让脏数据进类型化对象
    }
    return out as Partial<CallAudioSettings>;
  }, dbPath);
}

/** 写入设置（只接受已知键；undefined 跳过，空字符串照写以便“清空”） */
export function writeCallAudioSettings(patch: Partial<CallAudioSettings>, dbPath?: string): Partial<CallAudioSettings> {
  withDb((db) => {
    const upsert = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      const known =
        (SETTINGS_BOOL_KEYS as readonly string[]).includes(k) ||
        (SETTINGS_NUM_KEYS as readonly string[]).includes(k) ||
        (SETTINGS_STR_KEYS as readonly string[]).includes(k);
      if (!known) continue;
      const stored = typeof v === 'boolean' ? (v ? '1' : '0') : String(v ?? '');
      upsert.run(`${SETTINGS_PREFIX}${k}`, stored);
    }
  }, dbPath);
  return readCallAudioSettings(dbPath);
}

/** 设置写入补丁：持久化字段 + 视图派生字段（后者只用于透传，绝不落库）。 */
export type CallAudioSettingsPatch = Partial<CallAudioSettings> & {
  asrLanguageStatus?: string;
  asrLanguageRaw?: string;
};

/** guarded 写入结果：clearedTaskIds 只在「语种实际变化且写库成功」时出现。 */
export interface CallAudioSettingsWriteResult {
  ok: boolean;
  error: string | null;
  /** 被清除 task_id 的 queued 行 id（无表/无行 = []；未变语种 = 字段不出现） */
  clearedTaskIds?: number[];
}

/**
 * 带守卫的设置写入（D-ASR 裁决 3，判定唯一出处 `asrProvider.evaluateAsrSettingsGate`）：
 * 合并补丁得到**生效态**后先过门禁——云端转写开着而所选供应商 key 为空（或未勾合规确认）
 * ⇒ 拒绝，**失败路径零触库**（连 dir 这类无关键也不写，保证一次保存要么全生效要么全无）。
 * dir 清空回默认等展示层语义仍由调用方（bootstrap）处理后再进本函数。
 *
 * P0-2（2026-11-26）新增两道：
 *  1. 入口校验 `asrLanguage`（运行时可能被视图/旧前端塞脏值）：只允许精确 auto|zh|en，
 *     非法直接拒绝且零触库；错误串与队列共用 `ASR_LANGUAGE_GATE_ERROR`。
 *  2. 语种**实际变化**（按有效值比较，invalid 有效值即 auto）且写库成功 ⇒ 清
 *     `asr_status='queued'` 且 task_id 非空的旧任务号，返回 clearedTaskIds；
 *     不碰 running/done（不自动重提正在跑的任务）。
 * 派生字段 `asrLanguageStatus`/`asrLanguageRaw` 在合并与写库前显式剥离。
 */
export function writeCallAudioSettingsGuarded(
  patch: CallAudioSettingsPatch,
  dbPath?: string,
): CallAudioSettingsWriteResult {
  if (patch.asrLanguage !== undefined && !isAsrLanguageSetting(patch.asrLanguage)) {
    return { ok: false, error: ASR_LANGUAGE_GATE_ERROR };
  }
  // P2：派生字段用解构剥离（不再 {...patch} + delete + Record cast）。`_ignored*`
  // 只是占位未用变量，eslint 的 varsIgnorePattern '^_' 放行；两者绝不进 persisted。
  const {
    asrLanguageStatus: _ignoredStatus,
    asrLanguageRaw: _ignoredRaw,
    ...persisted
  } = patch;

  const before = readCallAudioSettings(dbPath);
  const gate = evaluateAsrSettingsGate(applySettingsDefaults({ ...before, ...persisted }));
  if (!gate.ok) return { ok: false, error: gate.error };
  writeCallAudioSettings(persisted, dbPath);

  if (persisted.asrLanguage === undefined) return { ok: true, error: null };
  const beforeLang = parseAsrLanguageSetting(before.asrLanguage).value;
  const afterLang = persisted.asrLanguage; // 已过精确校验 = 写库值
  if (afterLang === beforeLang) return { ok: true, error: null };
  return {
    ok: true,
    error: null,
    clearedTaskIds: clearQueuedAsrTaskIdsForLanguageChange(dbPath),
  };
}

/** 只有「call_recordings 表不存在」这一种错误被容错吞掉（settings-only 库/极端旧库）。 */
function isMissingCallRecordingsTable(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /no such table:\s*call_recordings/i.test(msg);
}

/**
 * 单行清 task_id（P0-4 的 loadJob/forceResubmit 复用；无新表/新列）。
 * 幂等：已是 NULL ⇒ changes=0 ⇒ false。表缺失（settings-only 库）⇒ false，不抛。
 */
export function clearAsrTaskId(id: number, dbPath?: string): boolean {
  try {
    return withDb((db) => {
      const info = db
        .prepare(
          `UPDATE call_recordings SET asr_task_id = NULL, updated_at = ?
            WHERE id = ? AND asr_task_id IS NOT NULL`,
        )
        .run(NOW(), id);
      return info.changes > 0;
    }, dbPath);
  } catch (e) {
    if (isMissingCallRecordingsTable(e)) return false;
    throw e;
  }
}

/**
 * 全局语种变更的批量清号：只清 `asr_status='queued'` 且 task_id 非空的行，
 * 返回被清行 id（升序）；running/done 一律不碰。无 call_recordings 表 ⇒ []，不抛。
 */
export function clearQueuedAsrTaskIdsForLanguageChange(dbPath?: string): number[] {
  try {
    return withDb((db) => {
      const rows = db
        .prepare(
          `SELECT id FROM call_recordings
            WHERE asr_status = 'queued' AND asr_task_id IS NOT NULL AND asr_task_id <> ''
            ORDER BY id ASC`,
        )
        .all() as Array<{ id: number }>;
      if (!rows.length) return [];
      db.prepare(
        `UPDATE call_recordings SET asr_task_id = NULL, updated_at = ?
          WHERE asr_status = 'queued' AND asr_task_id IS NOT NULL AND asr_task_id <> ''`,
      ).run(NOW());
      return rows.map((r) => r.id);
    }, dbPath);
  } catch (e) {
    if (isMissingCallRecordingsTable(e)) return [];
    throw e;
  }
}

/**
 * 存量回填（D-ASR 裁决 4 + 修复轮 Tom D1 形状嗅探，幂等）：
 * `callAudio.asrProvider` **无有效值**（行缺失或空串）时分三支——
 *  1. 旧 `callAudio.asrApiKey` 命中豆包 key 形状（36 位小写 hex UUID）⇒ 归向 'doubao'，
 *     且豆包字段为空时**把值迁移**过去、清空 `asrApiKey`（research 期文档旧口径
 *     让用户把火山语音 Key 填进了 MiMo 字段，不迁移则该批用户升级后永久 401）；
 *     豆包字段已有值则**不覆盖**（那是用户手动配好的，MiMo 字段留着由用户自清）。
 *  2. 旧 key 非空但未命中形状 ⇒ 'mimo'（原行为；调用方需打 [ASR] 提示可手动切换）。
 *  3. 无 key ⇒ 'doubao'（与现行默认一致）。
 * 已有非空 provider 一律不动（人工选过的供应商是决策）。
 * 首跑后 provider 键必然有值 ⇒ 重跑 no-op（迁移分支同理：provider 已是 doubao）。
 * 返回值 = 本次写入的供应商，null = 未动。
 */
export function backfillAsrProvider(dbPath?: string): 'doubao' | 'mimo' | null {
  return withDb((db) => {
    const read = (k: string): string => {
      const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(k) as
        | { value: string | null }
        | undefined;
      return (r?.value ?? '').trim();
    };
    if (read(`${SETTINGS_PREFIX}asrProvider`)) return null;
    const oldKey = read(`${SETTINGS_PREFIX}asrApiKey`);
    const up = db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
    let target: 'doubao' | 'mimo';
    if (looksLikeDoubaoKey(oldKey)) {
      // 命中形状 ⇒ 归向 doubao（即便豆包字段已有值：用户已在新 UI 配过 doubao，
      // 把 MiMo 字段判成"另一家备用 key"才是错的）；仅豆包字段为空时做值迁移。
      if (!read(`${SETTINGS_PREFIX}asrApiKeyDoubao`)) {
        up.run(`${SETTINGS_PREFIX}asrApiKeyDoubao`, oldKey);
        up.run(`${SETTINGS_PREFIX}asrApiKey`, '');
      }
      target = 'doubao';
    } else {
      target = oldKey ? 'mimo' : 'doubao';
    }
    up.run(`${SETTINGS_PREFIX}asrProvider`, target);
    return target;
  }, dbPath);
}

/* ===================== 每设备录音开关 KV（⑩-0A，R1 单一出处） ===================== */

/**
 * 键形态 `callAudio.enabled.<canonicalId>`（每设备一条，布尔存 '1'/'0'，与 SETTINGS_BOOL_KEYS 同形）。
 * **读法（口径唯一出处，服务侧兜底读与此一致）**：每设备键 ?? 旧全局键 `callAudio.enabled` ?? false。
 * 旧全局键自 ⑩-0 起降级为纯内部兜底：存量设备升级后不静默停录，新设备默认关（与现行默认一致）。
 * 注意：readCallAudioSettings 对本白名单外的键（含 `enabled.<id>` 后缀形态）一律丢弃，
 * 每设备读**必须**走下面这组专用函数，不得硬复用通用读（任务书 R1 点名）。
 */
export function deviceEnabledKey(canonicalId: string): string {
  return `${SETTINGS_PREFIX}enabled.${canonicalId}`;
}

/** 单键写入（用户拨一次才写一次；无批量写） */
export function writeDeviceRecordingEnabled(
  canonicalId: string,
  enabled: boolean,
  dbPath?: string,
): void {
  withDb((db) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      deviceEnabledKey(canonicalId),
      enabled ? '1' : '0',
    );
  }, dbPath);
}

/** 显式层单独读：每设备键的值；**键不存在返回 null**（= 未显式设定，调用方回落旧全局键）。
 *  供 CallAudioService 运行时播种（trackDevice/boot）用——服务侧要区分“没键”与“键=false”。 */
export function readDeviceRecordingEnabledOverride(
  canonicalId: string,
  dbPath?: string,
): boolean | null {
  return withDb((db) => {
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(deviceEnabledKey(canonicalId)) as { value: string | null } | undefined;
    return row ? parseBoolSetting(row.value) : null;
  }, dbPath);
}

/**
 * R1 读法内核（**口径唯一出处**，收口 T-2：单读与批量回显共用，杜绝 precedence 两处各写一遍）：
 * 每设备键行存在 → 其值（行在但 value 为 NULL 按 false，与 parseBoolSetting 既有语义一致）；
 * 否则旧全局键行存在 → 其值；皆无 → false。`callAudioService.effectiveEnabled` 是同语义的
 * 内存版，因必须走端口（服务零 DB 依赖）而豁免，交叉一致由 test/callAudioDb.test.ts 钉哨。
 */
function resolveDeviceRecordingEnabled(
  explicitRow: { value: string | null } | undefined,
  globalRow: { value: string | null } | undefined,
): boolean {
  if (explicitRow) return parseBoolSetting(explicitRow.value);
  if (globalRow) return parseBoolSetting(globalRow.value);
  return false;
}

/** R1 生效值单读：每设备键 ?? 旧全局键 ?? false；canonicalId 传 null = 只读全局（无 canonical 可配每设备键） */
export function readDeviceRecordingEnabled(
  canonicalId: string | null,
  dbPath?: string,
): boolean {
  return withDb((db) => {
    const explicit = canonicalId === null
      ? undefined
      : db.prepare('SELECT value FROM settings WHERE key = ?').get(deviceEnabledKey(canonicalId)) as
          | { value: string | null }
          | undefined;
    const g = db.prepare('SELECT value FROM settings WHERE key = ?').get(`${SETTINGS_PREFIX}enabled`) as
      | { value: string | null }
      | undefined;
    return resolveDeviceRecordingEnabled(explicit, g);
  }, dbPath);
}

/** 批量生效值读（getState 回显投影专用，单连接；“无批量写”不限制读）。ids 为空不连库。 */
export function readDeviceRecordingEnabledMap(
  canonicalIds: readonly string[],
  dbPath?: string,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!canonicalIds.length) return out;
  withDb((db) => {
    const explicit = new Map<string, { value: string | null }>();
    const rows = db
      .prepare('SELECT key, value FROM settings WHERE key LIKE ?')
      .all(`${SETTINGS_PREFIX}enabled.%`) as Array<{ key: string; value: string | null }>;
    for (const r of rows) {
      // JS 严格前缀复筛（收口 T-8 校准）：当前 pattern 不含 LIKE 通配符（`callAudio` 的 `_`
      // 在此字面为下划线本身、pattern 亦无 `%`），并无实际多捞；保留复筛是对「日后键名
      // 改动引入 `_`」的防御性双保险，按 canonicalId 原文入表。
      if (!r.key.startsWith(`${SETTINGS_PREFIX}enabled.`)) continue;
      const id = r.key.slice(`${SETTINGS_PREFIX}enabled.`.length);
      if (id) explicit.set(id, { value: r.value });
    }
    const g = db.prepare('SELECT value FROM settings WHERE key = ?').get(`${SETTINGS_PREFIX}enabled`) as
      | { value: string | null }
      | undefined;
    // 回落段走 R1 内核（与单读同一出处，收口 T-2）
    for (const id of canonicalIds) out[id] = resolveDeviceRecordingEnabled(explicit.get(id), g);
  }, dbPath);
  return out;
}

/* ============ 每设备录音档案 KV（P1 设备自适应；⑩-0A 同族纪律：专用读写，不进通用白名单） ============ */

/**
 * 键形态 `callAudio.profile.<canonicalId>`（每设备一条 JSON 单键写，⑩-0A enabled 族同款）。
 * **不进 readCallAudioSettings 白名单**（R1 同款纪律）：通用读对 `profile.<id>` 后缀键一律丢弃，
 * 每设备档案读写**必须**走本组专用函数。
 * 形状判定单一出处 = deviceProfile.normalizeDeviceProfile（读写两侧同一道闸）：
 *  - 写侧先归一（脏形状拒之，返回 false，**失败路径零触库**），落库值=归一后对象；
 *  - 读侧再归一（防任何其他路径写入的脏行；坏 JSON/未知版本→null），语义=fail-safe 回落全局配置。
 */
export function deviceProfileKey(canonicalId: string): string {
  return `${SETTINGS_PREFIX}profile.${canonicalId}`;
}

/** profile 值读内核：空值/坏 JSON/脏形状 → null（失败语义单点） */
function parseDeviceProfileValue(value: string | null | undefined): DeviceRecordingProfile | null {
  if (!value) return null;
  try {
    return normalizeDeviceProfile(JSON.parse(value));
  } catch {
    return null;
  }
}

/** 单键读：键不存在/读失败一律 null = 无档案（调用方回落全局；与 readDeviceRecordingEnabledOverride 同形态） */
export function readDeviceProfile(canonicalId: string, dbPath?: string): DeviceRecordingProfile | null {
  if (!canonicalId) return null;
  return withDb((db) => {
    const row = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(deviceProfileKey(canonicalId)) as { value: string | null } | undefined;
    return parseDeviceProfileValue(row?.value);
  }, dbPath) ?? null;
}

/** 单键写（过归一闸；脏形状返回 false 且不触库）。落库值 = 归一后对象的 JSON（键序稳定，重写幂等） */
export function writeDeviceProfile(profile: DeviceRecordingProfile, dbPath?: string): boolean {
  const normalized = normalizeDeviceProfile(profile);
  if (!normalized) return false;
  withDb((db) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(
      deviceProfileKey(normalized.canonicalId),
      JSON.stringify(normalized),
    );
  }, dbPath);
  return true;
}

/** 全列读（回显/概览用）：脏行逐条丢弃不连坐；LIKE 命中后再做 JS 严格前缀复筛（T-8 双保险同款） */
export function listDeviceProfiles(dbPath?: string): DeviceRecordingProfile[] {
  const prefix = `${SETTINGS_PREFIX}profile.`;
  const rows = withDb((db) => db
    .prepare('SELECT key, value FROM settings WHERE key LIKE ?')
    .all(`${prefix}%`) as Array<{ key: string; value: string | null }>, dbPath);
  const out: DeviceRecordingProfile[] = [];
  for (const r of rows ?? []) {
    if (!r.key.startsWith(prefix)) continue;
    const p = parseDeviceProfileValue(r.value);
    if (p) out.push(p);
  }
  return out;
}

/**
 * 投影读（`callAudio:getState` 的 `deviceProfiles` 回显专用，单连接）：键 = canonicalId。
 * 与 deviceEnabled 投影的**有意差异**：不铺全设备表——档案只在已校准/手动设定的设备存在，
 * 无键 = 未校准 = 回落全局（UI 徽标据此区分「未校准」与「已校准」形态）。
 */
export function readDeviceProfileMap(dbPath?: string): Record<string, DeviceRecordingProfile> {
  const out: Record<string, DeviceRecordingProfile> = {};
  for (const p of listDeviceProfiles(dbPath)) out[p.canonicalId] = p;
  return out;
}

/**
 * 对外回显视图：**明文 key 不得穿过 IPC**，只回后 4 位与“是否已配”。
 * 这是架构宪法第 4 条（密钥只来自设置）在展示层的延伸约束。
 * T10⑤：掩码计算改调 settingsService.maskSecretValue（唯一口径）。
 * 行为变化（有意，安全修复）：≤4 位的 key 原实现会「••••+整值」明文回显，
 * 现收敛为常量 '••••'；>4 位区间逐字节不变（test/settingsService.test.ts 有等价断言）。
 */
export function toSettingsView(
  s: Partial<CallAudioSettings> & { asrLanguageRaw?: string },
): CallAudioSettingsView {
  const cfg = applySettingsDefaults(s);
  // P0-2：status/raw 从**原始 KV 值**计算（raw 优先；缺失回落到已解析值）。
  // invalid 时 asrLanguage 仍是有效值 auto，原始串单独带出供 UI 显示；
  // 这两个派生字段只在视图出现，绝不写回 settings 表。
  const language = parseAsrLanguageSetting(s.asrLanguageRaw ?? s.asrLanguage);
  const key = cfg.asrApiKey.trim();
  return {
    enabled: cfg.enabled,
    source: cfg.source,
    dir: cfg.dir,
    rawKeepDays: cfg.rawKeepDays,
    scrcpyPath: cfg.scrcpyPath,
    asrEnabled: cfg.asrEnabled,
    asrProvider: cfg.asrProvider,
    asrBase: cfg.asrBase,
    asrModel: cfg.asrModel,
    asrSpeakerInfo: cfg.asrSpeakerInfo,
    asrEnablePunc: cfg.asrEnablePunc,
    asrEnableItn: cfg.asrEnableItn,
    asrEnableDdc: cfg.asrEnableDdc,
    summaryEnabled: cfg.summaryEnabled,
    asrLanguage: language.value,
    asrLanguageStatus: language.status,
    ...(language.raw !== undefined ? { asrLanguageRaw: language.raw } : {}),
    asrMaxSec: cfg.asrMaxSec,
    asrConsentAt: cfg.asrConsentAt,
    asrDialogue: cfg.asrDialogue,
    asrRpm: cfg.asrRpm,
    asrTpm: cfg.asrTpm,
    warnOnConflict: cfg.warnOnConflict,
    pauseMirrorHint: cfg.pauseMirrorHint,
    uplinkMode: cfg.uplinkMode,
    // D-ASR 二选一：两把 key 各自掩码回显。旧两字段语义收窄为 MiMo 那把（名字不动，
    // 既有消费者不破）；豆包那把走新增的 Doubao 后缀字段。UI 按当前供应商取对应组。
    asrApiKeyMasked: maskSecretValue(key),
    asrKeyConfigured: key.length > 0,
    asrApiKeyDoubaoMasked: maskSecretValue(cfg.asrApiKeyDoubao || ''),
    asrDoubaoKeyConfigured: (cfg.asrApiKeyDoubao || '').trim().length > 0,
  };
}

/**
 * 设备展示信息（T11-D：改走 deviceLabels.resolveDeviceLabel 单一出处）。
 * 兜底链：devices.display_name → 型号名 → 旧 device_names 表（覆盖本函数旧行为，
 * 键 = 原入参 serial/udid）。call_recordings.device_name 快照与投影标题共用此口径。
 * 导出签名与 null 语义保持不变（解析不出 → null，调用方自己退 serial）。
 */
export function getDeviceDisplayName(serial: string): string | null {
  return resolveDeviceLabel(serial);
}

/**
 * R1：解除话单关联，供「重跑匹配」使用。只清关联与由话单派生的字段；
 * **保留 number**——手动补过的号不得被重跑洗掉，且它在下次匹配里只是加分项而非必要条件。
 *
 * 必须同步清掉 calls.recording_file 里指向**本行主档**的那条反向指针（评审 P1-1）。
 * 不清的后果：finalizeRecording 只在 recording_file 为空时才写，所以错挂的旧指针会一直赖在
 * calls 行上，并且之后本行改名时 renameRecording 会把这条**错误指针**一路同步到新文件名；
 * 等正确的采集行挂上来时 recording_file 已非空 ⇒ 真正那通的录音在通话记录页永远不出现，
 * 页面显示的却是另一通电话的音频。对律师取证是实质错误。
 * 条件里带上 recording_file = 本行路径，是为了绝不误清别人（同一话单的另一次采集）的指针。
 */
export function clearCallLink(id: number, dbPath?: string): boolean {
  return withDb((db) => {
    const cur = db
      .prepare('SELECT call_id, master_path FROM call_recordings WHERE id = ?')
      .get(id) as { call_id: number | null; master_path: string | null } | undefined;
    if (!cur) return false;
    if (cur.call_id != null && cur.master_path) {
      db.prepare('UPDATE calls SET recording_file = NULL WHERE id = ? AND recording_file = ?').run(
        cur.call_id,
        cur.master_path,
      );
    }
    const r = db
      .prepare(
        `UPDATE call_recordings
            SET call_id = NULL, android_call_id = NULL, bill_duration_sec = NULL,
                updated_at = datetime('now','localtime')
          WHERE id = ?`,
      )
      .run(id);
    return r.changes > 0;
  }, dbPath ?? undefined);
}

/** R4：手动补号。只写 number，其余（含话单关联）不变。 */
export function patchRecordingNumber(id: number, number: string, dbPath?: string): boolean {
  return withDb((db) => {
    const r = db
      .prepare(
        `UPDATE call_recordings SET number = ?, updated_at = datetime('now','localtime') WHERE id = ?`,
      )
      .run(number, id);
    return r.changes > 0;
  }, dbPath ?? undefined);
}

/* ==========================================================================
 * D15-2（2026-10-22）关联引擎的录音侧读写口。
 *
 * 本文件是 `SELECT * FROM call_recordings` 的唯一出处（test/ipcGuards 白名单），
 * 也是 call_recordings 列写的唯一落点——关联引擎（callAudio/courtPhoneMatcher.ts）
 * 只做编排与判定，SQL 一律经下面三个函数。禁在引擎侧另写 call_recordings 语句。
 * ========================================================================== */

/** 关联引擎看到的录音投影（只含匹配所需列，避免把整行（含转写 94MB 级 JSON）搬进内存） */
export interface CourtPhoneMatchFields {
  id: number;
  /** 对方号码裸串（零归一，历史行可能带 +86/0086） */
  number: string | null;
  case_id: number | null;
  court_phone_id: number | null;
  court_match_confidence: number | null;
  court_match_reason: string | null;
}

/**
 * 第一层预筛：所有带号码的录音（**不含**归一判定，归一在引擎侧做）。
 *
 * 为什么**不用** `number IN (三形态窗)`（与 caseDomain comms 窗不同）：
 * `numberRawVariants` 只罩 +86/0086 前缀，而 `call_recordings.number` 是写路径直取的裸串，
 * 实测形态还可能是 `+86 138 0013 8000`（含空格/连字符/括号）。用 IN 窗预筛会把这些行
 * **静默漏掉**——SQL 只做窗、JS 做判定，窗漏了 JS 就永远看不到它们（D15-2 测试实锤）。
 * 该表在本工具的量级（设计 §四：~1000 行）下，拉 `id, number` 两列全扫的代价远低于
 * 「漏匹配一通法院电话」；判定仍走 normalizePhoneNumber 单一出处。
 *
 * @param opts.excludeLinked true ⇒ 跳过**已归案**的行（`case_id IS NOT NULL`），
 *        即 D15-2 的幂等口径。
 *        为什么以 case_id 而不是 court_phone_id 判「已关联」：歧义行也会写
 *        court_phone_id（记录依据哪个号命中），但 case_id 仍是 NULL。若按
 *        court_phone_id 跳过，这些行会被永久跳过——用户**事后**才配 AI key 时
 *        第二层就再也没机会判断它们。按 case_id 判，则：
 *          - 已自动/LLM/人工确认归案 ⇒ 跳过（幂等，不重复烧额度）；
 *          - 歧义 / no_match / 用户手工 assignCase 前 ⇒ 每轮重算（第一层零成本）。
 *
 * 显式列投影（不是 `SELECT *`）：本文件是 call_recordings 读写唯一出处，
 * 但引擎只需两列，避免把整行（含转写 JSON）搬进内存。
 *
 * @param opts.sinceMs D15-3 反向匹配的时间窗：只取 `call_start_ms >= sinceMs` 的行。
 *        缺省/undefined = 全量（D15-2 批量与存量口径不变）。注意**不**用 `created_at`：
 *        录音行可能在采集后很久才 finalize，业务时间轴一律以通话开始时刻为准
 *        （与列表排序、`getCaseComms` 录音窗同一列）。
 */
export function listCourtPhoneMatchCandidates(
  opts: { excludeLinked?: boolean; sinceMs?: number; dbPath?: string } = {},
): Array<{ id: number; number: string | null }> {
  return withDb((db) => {
    const linkedGuard = opts.excludeLinked ? 'AND case_id IS NULL' : '';
    const timeGuard = opts.sinceMs != null ? 'AND call_start_ms >= ?' : '';
    const params: unknown[] = [];
    if (opts.sinceMs != null) params.push(opts.sinceMs);
    return db
      .prepare(
        `SELECT id, number FROM call_recordings
          WHERE number IS NOT NULL ${linkedGuard} ${timeGuard}
          ORDER BY id ASC`,
      )
      .all(...params) as Array<{ id: number; number: string | null }>;
  }, opts.dbPath);
}

/**
 * 单条录音的关联现状 + 送 LLM 用的文本。
 *
 * 转写优先级：`summary_text`（人工/AI 纪要，浓缩且已校订）→ `asr_text`（整片转写）。
 * 二者都为空时 transcript 为空串，由引擎判定「无判断依据 → 不进 LLM」（不烧额度）。
 * 不读 asr_dialogue_json：那里是分轨结构，送模型还要再做一次投影，而 asr_text
 * 本就由 segmentsToAsrText 投影而来（D7-3A 单点），性价比不成立。
 */
export function getMatchFields(
  id: number,
  dbPath?: string,
): (CourtPhoneMatchFields & { summary_text: string | null; asr_text: string | null }) | null {
  return withDb((db) => {
    // 刻意**不** JOIN court_numbers：域表 SQL 的合法出处不包括本文件
    // （test/db/domainGrepGuard 钉死）。court_id 由调用方经
    // caseDomain.listCourtNumberMatchSources / 传参补齐。
    const row = db
      .prepare(
        `SELECT id, number, case_id, court_phone_id, court_match_confidence,
                court_match_reason, summary_text, asr_text
           FROM call_recordings
          WHERE id = ?`,
      )
      .get(id) as
      | (CourtPhoneMatchFields & { summary_text: string | null; asr_text: string | null })
      | undefined;
    return row ?? null;
  }, dbPath);
}

/**
 * 写入关联结论（引擎唯一写口）。
 *
 * 三列同写、不拆分：`court_phone_id`（依据哪个号）+ `court_match_confidence` + `court_match_reason`
 * 是同一判定结果的三个面，分开写会留下「有置信度没理由」这类不可解释的中间态
 * （D15-1 deleteCourtPhone 解引用时也只置 court_phone_id=NULL，理由列不动＝留痕，属既定口径）。
 *
 * `caseId` 传 null = 只写匹配元数据（ambiguous / no_match），**不动既有 case_id**：
 * 用户手工归案（callAudio:assignCase）不能被一次歧义判定抹掉。
 * 传数字 = 关联到该案（含自动关联与 LLM 建议）。
 *
 * @returns 受影响行数（0 = 录音不存在）
 */
export function applyCourtPhoneLink(
  input: {
    recordingId: number;
    caseId: number | null;
    courtPhoneId: number | null;
    confidence: number;
    reason: string;
  },
  dbPath?: string,
): number {
  return withDb((db) => {
    const info =
      input.caseId === null
        ? db
            .prepare(
              `UPDATE call_recordings
                  SET court_phone_id = ?, court_match_confidence = ?, court_match_reason = ?,
                      updated_at = ?
                WHERE id = ?`,
            )
            .run(input.courtPhoneId, input.confidence, input.reason, NOW(), input.recordingId)
        : db
            .prepare(
              `UPDATE call_recordings
                  SET case_id = ?, court_phone_id = ?, court_match_confidence = ?,
                      court_match_reason = ?, updated_at = ?
                WHERE id = ?`,
            )
            .run(
              input.caseId,
              input.courtPhoneId,
              input.confidence,
              input.reason,
              NOW(),
              input.recordingId,
            );
    return info.changes;
  }, dbPath);
}

/**
 * 已归案录音计数（`case_id IS NOT NULL`，与 listCourtPhoneMatchCandidates 的
 * excludeLinked 谓词**同一口径**）。
 *
 * 幂等汇报用：批量匹配默认跳过已归案行，`CourtPhoneMatchReport.skipped_linked`
 * 需要这个数（该 SQL 必须留本文件——call_recordings 读写唯一出处）。
 */
export function countCourtPhoneLinked(dbPath?: string): number {
  return withDb((db) => {
    const r = db
      .prepare('SELECT COUNT(*) AS c FROM call_recordings WHERE case_id IS NOT NULL')
      .get() as { c: number };
    return r.c;
  }, dbPath);
}

export type { AsrStatus, CallRecordingRow, CallRecordingStatus };
