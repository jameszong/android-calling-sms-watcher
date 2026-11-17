/**
 * B3（2026-11-13，老机型兼容波次）：辅助 APK 历史导入后的一次性 / 幂等重复兜底行清理。
 *
 * 背景：L-B 时代系统短信/话单通道读不到，实时兜底把观测写成了**合成行**——
 *  - 短信：`android_id = 'notif:' + sha1(...)`（出处 liveSmsNotification.notifAndroidId）；
 *  - 通话：`android_id = 'live:' + startMs`（出处 deviceMonitor._finalizeLiveCall）。
 * B2 起历史改经辅助 APK，以 `android_id = 'helper:' + _id`（设备真实 _id = 权威）落库，
 * 同一批事件因此两条账。用户已授权辅助 APK ⇒ 这些合成行是纯重复，需要清掉。
 * 另有已知假短信：MIUI 前台服务通知正文「点按即可了解详情或停止应用。」被当短信落库
 * （M2 已在解析侧根修，本模块负责清掉**存量**）。
 *
 * 红线（每条都有对应测试，见 test/db/helperDedup.test.ts）：
 *  1. **只删合成来源**：删除谓词永远同时带 `android_id LIKE 'notif:%'|'live:%'` 与
 *     `device_id = 本机` 两道锁（id 列表也重新过一遍谓词，纵深防御）⇒ provider 纯数字
 *     _id 行、`helper:` 行、`ios:` 行、android_id 为 NULL 的行**不可能**被删。
 *  2. **必须有权威锚点**：兜底行只在存在配对的 `helper:` 行时才删；helper 行本身永不删。
 *     配对严格 **1:1 消费**（一条 helper 至多吸收一条兜底行）——防「两次真实事件、
 *     helper 只导入了一条」时把另一条兜底行也删掉（宁可留重复，绝不丢账）。
 *  3. **时间解不出来就不删**（fail-closed）：任一侧时间不可解析 ⇒ 不配对 ⇒ 不删。
 *     唯一例外是 `live:<startMs>` 自身携带起点（time 脏了仍可用同行 android_id 兜底），
 *     那是同一行自己写下的数字，不是猜的。
 *  4. 假短信按**精确等值**删且仅限 notif 行；正文带前后缀/不同标点一律不动。
 *  5. 不探测设备、不发 adb、不新增依赖；授权判定在调用方（deviceMonitor 走
 *     deviceCompat.historyReadViaHelper，该谓词蕴含 helper providerOk）。
 *  6. **引用完整性**：被删的兜底行若被 `court_documents.sms_id` /
 *     `court_hearings.source_sms_id` / `call_recordings.call_id` 软引用（schema.ts 里
 *     这三处**都没有 REFERENCES 约束** ⇒ 删了不抛错，只会**静默悬空**：文书丢
 *     「来源短信」分组与案号继承、录音丢话单关联），先把引用改挂到配对的 helper 行
 *     再删；helper 行的 `recording_file` 为空时还把 live 行的值搬过去（已有值绝不覆盖，
 *     与 callRecordingService.finalizeRecording 同纪律）。
 *     假短信没有 helper 配对 ⇒ 无法改挂，被引用时**跳过不删**（计入 fakeSkipped，
 *     如实呈现「没删干净」而不是谎报清理数）。
 *
 * 幂等与并发：读配对与写删除同在一个事务里（避免「读完再写」期间轮询新插入的行造成
 * 半清理）；本轮没配上的行不报错，下次触发（重启进程 / 再次 helper 全量）自然再试。
 *
 * 耗时实测（2026-11-13，本机临时库、真 initDb 形状、同步 SQL = 期间主进程 event loop 阻塞）：
 *   配对行数 1k ⇒ ≈130ms；5k ⇒ ≈490ms；20k ⇒ ≈1.4s；40k 短信 + 5k 通话（群发同号码极端形态）
 *   ⇒ ≈3.1s；第二遍（幂等空跑）40k 形态 ⇒ ≈500ms（只剩扫描）。
 *   ⇒ 单次同步 SQL 的相关子查询写法（EXISTS + strftime 窗口）在 4 万行同号码群发下是
 *     O(N×M)，实测把一次清理推到 8.7s，故改成「读出来在 JS 里按桶配」；若以后用户库
 *     规模再上一个量级，应按 T7b 纪律改成分批事务 + setImmediate 让出（本卡不动该口径）。
 */
import { openDb, type DB } from './connection';

/* ==================== 口径常量（唯一出处） ==================== */

/** helper ⇄ 兜底行的配对时间窗（±10 分钟）。 */
export const HELPER_DEDUPE_WINDOW_MS = 10 * 60 * 1000;

/**
 * MIUI com.android.mms 前台服务通知正文（假短信，A9/MIUI 生产库实证 2026-11-13）。
 * 精确等值匹配，绝不做包含/前缀判断（真实短信可能合法引用同句话，红线）。
 */
export const MIUI_FOREGROUND_SERVICE_BODY = '点按即可了解详情或停止应用。';

/** android_id 来源前缀（与写侧逐字同形；test/deviceIdentity/deviceMonitorHelperDedupe.test.ts 守卫钉住不漂移） */
export const SMS_NOTIF_PREFIX = 'notif:';
export const CALL_LIVE_PREFIX = 'live:';
export const HELPER_ID_PREFIX = 'helper:';

/** 号码缺失时各条链共同的占位值（deviceMonitor / syncManager / helperClient 同口径） */
const UNKNOWN_NUMBER = '未知';

/* ==================== 结果形状 ==================== */

export interface HelperDedupeResult {
  /** 与 helper 行配成对而删除的 notif 短信行数 */
  smsDeleted: number;
  /** 与 helper 行配成对而删除的 live 通话行数 */
  callsDeleted: number;
  /** 精确命中的 MIUI 假短信行数 */
  fakeDeleted: number;
  /**
   * 指针/引用改挂处数（删除前完成）：court_documents.sms_id +
   * court_hearings.source_sms_id + call_recordings.call_id +
   * calls.recording_file 搬运，四处之和。
   */
  referencesRepointed: number;
  /** 假短信里被文书/开庭引用、无法改挂因而**跳过未删**的行数（不谎报清理数） */
  fakeSkipped: number;
}

/** 一对配对：doomedId = 待删的合成兜底行，keeperId = 存活的 helper 权威行 */
export interface HelperDedupePair {
  doomedId: number;
  keeperId: number;
}

/** 配对用行形状（零 IO；测试可直接构造，见 test/db/helperDedup.test.ts 纯函数段） */
export interface DedupeRow {
  id: number;
  number: string | null;
  content: string | null;
  /** 解析出的 epoch ms；null = 解不出来（⇒ 该行不参与配对，红线 3） */
  ms: number | null;
}

/* ==================== 纯函数：时间解析（fail-closed） ==================== */

/**
 * 行 `time` 列 → epoch ms；解不出来 ⇒ null（调用方据此**不删**）。
 * 写侧实际全是 `toISOString()`（UTC 带 Z）：
 *  - ISO-8601（带/不带毫秒）：有时区标记照解析；无标记按 UTC 补 Z（与写侧同源，
 *    绝不按本地时区解释——那会把窗口整体平移 8 小时，配对永不成立）；
 *  - 裸数字串/数字：≥1e11 视为毫秒、≥1e8 视为秒（设备 date 列偶发直写），其余量级不表态；
 *  - `zh-CN` 本地化展示串（「2026/11/13 上午10:30:00」）⇒ null：这类行不在本次清理射程内，
 *    **宁可留重复也不猜时间**。
 */
export function parseTimeMs(raw: unknown): number | null {
  if (typeof raw === 'number') return normalizeEpoch(raw);
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  if (/^-?\d+$/.test(text)) return normalizeEpoch(Number(text));
  const iso = text.includes('T') ? text : text.replace(' ', 'T');
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(iso) ? iso : `${iso}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : null;
}

/** epoch 量级归一：≥1e11 视为 ms，≥1e8 视为秒，其余（0/负/年代异常）⇒ null 不表态 */
function normalizeEpoch(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 1e11) return value;
  if (value >= 1e8) return value * 1000;
  return null;
}

/**
 * `live:<startMs>` 自带通话起点 ⇒ time 不可解析时的同行兜底时间源。
 * 只认 live: 前缀：notif: 是内容哈希（无可还原时刻）、helper: 是短信 _id ⇒ 一律 null。
 */
export function parseAndroidIdEpochMs(androidId: unknown): number | null {
  if (typeof androidId !== 'string') return null;
  if (!androidId.startsWith(CALL_LIVE_PREFIX)) return null;
  const digits = androidId.slice(CALL_LIVE_PREFIX.length);
  if (!/^\d+$/.test(digits)) return null;
  return normalizeEpoch(Number(digits));
}

/* ==================== 纯函数：1:1 就近配对 ==================== */

/**
 * 时间窗内配对，**全局 Δ 升序贪心 + 严格 1:1**（一条锚点被消费后不再供第二个候选使用，
 * 一个候选也只认一条锚点）。
 *
 * 为什么按 Δ 升序全局排而不是按候选 id 顺序先到先得：本仓同一问题已有裁决先例
 *（callRecordingService.relink / pickNearestCall：「同样按 |Δ| 升序，不拿最早到达的
 * hint 先试」）。先到先得会让「离锚点 9 分钟的那条」抢走唯一锚点，把「离锚点 1 分钟
 * 的那条」留在库里；更坏的是那条“留下的兜底行”可能对应一次**没被 helper 导入**的真实
 * 事件，被误删就丢账。
 *
 * 复杂度：分桶 + 桶内按 ms 升序，候选用**二分**取窗口段，再在该段里挑「未被消费的
 * 最近锚点」。生产库实测过一条相关路径用相关子查询写 EXISTS 配对，4 万行同号码
 *（12368 群发）时是 O(N×M) 且会**卡死主进程 event loop**（同步 SQL 期间渲染层无响应），
 * 故这里走“读出来在 JS 里配”的形态；每候选的扫描量 = 窗内锚点数（个位数量级）。
 *
 * 确定性：候选排序键 = (首选锚点 Δ asc, doomedId asc)；同 Δ 取锚点时按「Δ asc, id asc」
 * ⇒ 同一份数据重复调用得到同一组配对（幂等的前提）；返回的 pairs 按 doomedId 升序。
 *
 * keysOf 返回多个键 = 该锚点可在多个桶里被配上（calls 的「未知」号码通配分支）；
 * 返回空数组 = 该行不参与配对。
 */
export function matchFallbackPairs(
  anchors: DedupeRow[],
  candidates: DedupeRow[],
  keysOf: (row: DedupeRow, role: 'anchor' | 'candidate') => string[],
  windowMs: number = HELPER_DEDUPE_WINDOW_MS,
): HelperDedupePair[] {
  // 桶内锚点按 (ms asc, id asc) 稳定排序 ⇒ 二分窗口 + 同 Δ 取先入表者
  const buckets = new Map<string, DedupeRow[]>();
  for (const anchor of anchors) {
    if (anchor.ms === null) continue;
    for (const key of keysOf(anchor, 'anchor')) {
      const bucket = buckets.get(key);
      if (bucket) bucket.push(anchor);
      else buckets.set(key, [anchor]);
    }
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => (a.ms as number) - (b.ms as number) || a.id - b.id);
  }

  /** 该桶内落在 [t-windowMs, t+windowMs] 的下标区间（lower/upper bound 手写，零依赖） */
  const windowRange = (bucket: DedupeRow[], t: number): [number, number] => {
    let lo = 0;
    let hi = bucket.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((bucket[mid].ms as number) < t - windowMs) lo = mid + 1;
      else hi = mid;
    }
    const from = lo;
    lo = 0;
    hi = bucket.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((bucket[mid].ms as number) <= t + windowMs) lo = mid + 1;
      else hi = mid;
    }
    return [from, lo];
  };

  /** 候选的「窗内最近未消费锚点」；跨键时取各键结果里 Δ 最小者（同 Δ 取 id 小者） */
  const pickNearest = (
    candidate: DedupeRow,
    exclude: Set<number>,
  ): { keeperId: number; delta: number } | null => {
    let best: { keeperId: number; delta: number } | null = null;
    for (const key of keysOf(candidate, 'candidate')) {
      const bucket = buckets.get(key);
      if (!bucket || bucket.length === 0) continue;
      const t = candidate.ms as number;
      const [from, to] = windowRange(bucket, t);
      // 窗口段通常只有个位数量级（同一号码 10 分钟内的条数）⇒ 线性扫该段
      for (let i = from; i < to; i += 1) {
        const anchor = bucket[i];
        if (exclude.has(anchor.id)) continue;
        const delta = Math.abs((anchor.ms as number) - t);
        if (!best || delta < best.delta || (delta === best.delta && anchor.id < best.keeperId)) {
          best = { keeperId: anchor.id, delta };
        }
      }
    }
    return best;
  };

  // 1) 先算每个候选的首选锚点与 Δ（此时还没有消费关系）
  const ordered: Array<{ candidate: DedupeRow; firstDelta: number }> = [];
  for (const candidate of candidates) {
    if (candidate.ms === null) continue;
    if (keysOf(candidate, 'candidate').length === 0) continue;
    const first = pickNearest(candidate, EMPTY_EXCLUDE);
    if (first) ordered.push({ candidate, firstDelta: first.delta });
  }
  // 2) 全局 Δ 升序贪心消费（同 Δ 按候选 id 升序 ⇒ 确定性）
  ordered.sort((a, b) => a.firstDelta - b.firstDelta || a.candidate.id - b.candidate.id);
  const usedKeepers = new Set<number>();
  const pairs: HelperDedupePair[] = [];
  for (const item of ordered) {
    const best = pickNearest(item.candidate, usedKeepers);
    if (!best) continue;
    usedKeepers.add(best.keeperId);
    pairs.push({ doomedId: item.candidate.id, keeperId: best.keeperId });
  }
  return pairs.sort((a, b) => a.doomedId - b.doomedId);
}

/** pickNearest 的「无排除集」哨兵（避免每次新建 Set） */
const EMPTY_EXCLUDE = new Set<number>();

/** 短信配对键：号码 + 正文精确等值（锚点与候选同键 ⇒ 同一条短信的两条账） */
export function smsPairKeys(row: DedupeRow): string[] {
  if (row.number === null) return [];
  return [`n${row.number}\u0000c${row.content ?? ''}`];
}

/**
 * 通话配对键（口径逐字照任务书：`number 相同` 或 `live number='未知'`）：
 *  - 候选号码已知 ⇒ 只进自己的号码桶；
 *  - 候选号码「未知」⇒ 进 '*' 通配桶（L-B 实况链拿不到号码是常态，任务书明令可放行）；
 *  - 锚点 ⇒ **一律进 '*' 桶**（否则「未知」候选配不上号码真实的权威行，重复行清不掉），
 *    号码已知时另附自己的号码桶；号码为空 ⇒ 不进任何桶（无信息量，不充当锚点）；
 *  - **方向不参与配对**：live: 行的方向是墙钟/telecom 估算（常为「未知/未接」），helper 行
 *    是设备真值，要求相等会把重复行留下（本卡要解决的正是这些重复）。1:1 消费已经把
 *    「一次误配带走两条账」的风险封住。
 */
export function callPairKeys(row: DedupeRow, role: 'anchor' | 'candidate'): string[] {
  const number = row.number ?? '';
  if (!number) return [];
  if (number === UNKNOWN_NUMBER) return ['*'];
  return role === 'anchor' ? ['*', `n${number}`] : [`n${number}`];
}

/* ==================== SQL 出处（唯一一组） ==================== */

const SMS_ANCHORS_SQL = `
  SELECT id, time, number, content, android_id
    FROM sms
   WHERE device_id = :serial AND android_id LIKE 'helper:%'
   ORDER BY id ASC`;

const SMS_CANDIDATES_SQL = `
  SELECT id, time, number, content, android_id
    FROM sms
   WHERE device_id = :serial AND android_id LIKE 'notif:%'
   ORDER BY id ASC`;

const CALLS_ANCHORS_SQL = `
  SELECT id, time, number, android_id
    FROM calls
   WHERE device_id = :serial AND android_id LIKE 'helper:%'
   ORDER BY id ASC`;

const CALLS_CANDIDATES_SQL = `
  SELECT id, time, number, android_id
    FROM calls
   WHERE device_id = :serial AND android_id LIKE 'live:%'
   ORDER BY id ASC`;

const FAKE_SMS_SELECT_SQL = `
  SELECT id
    FROM sms
   WHERE device_id = :serial AND android_id LIKE 'notif:%' AND content = :body
   ORDER BY id ASC`;

/**
 * 删除谓词：id 列表 + 两道红线锁（合成前缀 + 本机 device_id），永不裸删。
 * ⚠ 前缀常量**自带尾冒号**（'notif:' / 'live:'），这里只补 LIKE 的通配 `%`——
 * 多打一次冒号会让模式恒不命中，删除**静默归零**且不报错（本卡实测踩过一次，
 * 由 test/db/helperDedup.test.ts 的行为钉与源码守卫钉双重拦下）。
 */
function deleteSyntheticSql(table: 'sms' | 'calls', prefix: string, count: number): string {
  const placeholders = Array.from({ length: count }, (_, i) => `:id${i}`).join(',');
  return `DELETE FROM ${table}
           WHERE device_id = :serial
             AND android_id LIKE '${prefix}%'
             AND id IN (${placeholders})`;
}

/**
 * 软引用清单（唯一出处）：三处都是裸 INTEGER 软引用，schema.ts 里没有 REFERENCES 约束
 * ⇒ 删掉被指向的行不会抛 FK，只会静默悬空。列名一律走这张表，别处不得再抄。
 * ⚠ 只允许改挂**指向话单/短信的指针列**；call_recordings 的音频列（master_path /
 * raw_path / asr_* ）与 keep_decision 语义一律不碰（本卡红线「不涉及 call_recordings」）。
 */
const REFERENCE_TARGETS: ReadonlyArray<{ for: 'sms' | 'calls'; table: string; column: string }> = [
  { for: 'sms', table: 'court_documents', column: 'sms_id' },
  { for: 'sms', table: 'court_hearings', column: 'source_sms_id' },
  { for: 'calls', table: 'call_recordings', column: 'call_id' },
];

/* ==================== IO 编排 ==================== */

/** 分批占位符（变量上限保护；500/批远小于 SQLite 各代上限） */
const DELETE_CHUNK_SIZE = 500;

function chunkIds(ids: number[]): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < ids.length; i += DELETE_CHUNK_SIZE) out.push(ids.slice(i, i + DELETE_CHUNK_SIZE));
  return out;
}

/** 一组 id 的命名占位符与绑定对象（:ref0..:refN） */
function refPlaceholders(ids: number[]): { sql: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = {};
  const names = ids.map((id, index) => {
    params[`ref${index}`] = id;
    return `:ref${index}`;
  });
  return { sql: names.join(','), params };
}

/** 一次 SELECT 出配对所需全部字段并映射成 DedupeRow（time 脏 ⇒ live: 同行兜底） */
function selectPairRows(db: DB, sql: string, serial: string): DedupeRow[] {
  const raw = db.prepare(sql).all({ serial }) as Array<Record<string, unknown>>;
  return raw.map((row) => {
    const parsed = parseTimeMs(row.time);
    return {
      id: Number(row.id),
      number: row.number === null || row.number === undefined ? null : String(row.number),
      content: row.content === null || row.content === undefined ? null : String(row.content),
      ms: parsed === null ? parseAndroidIdEpochMs(row.android_id) : parsed,
    };
  });
}

/**
 * 把指向 doomed 行的软引用改挂到 keeper 行。
 *
 * 形态说明（性能红线）：**先 SELECT 出真正被引用的行，再逐行 UPDATE 主键**，
 * 不是「每个配对盲发两条 UPDATE」——40k 配对 × 2 语句 × 每轮重新 prepare 实测
 * 让单次清理在主进程里跑掉 8.7s（同步 SQL = 整段时间渲染层无响应，本仓 T7b 假死
 * 教训同族）。生产库里绝大多数短信/话单没有文书与录音 ⇒ 这里通常是零条 UPDATE。
 *
 * @returns 实际改挂处数
 */
function repointReferences(
  db: DB,
  pairs: HelperDedupePair[],
  spec: { table: string; column: string },
): number {
  if (pairs.length === 0) return 0;
  const keeperByDoomed = new Map<number, number>();
  for (const pair of pairs) keeperByDoomed.set(pair.doomedId, pair.keeperId);
  const update = db.prepare(`UPDATE ${spec.table} SET ${spec.column} = :keeperId WHERE id = :rowId`);
  let changed = 0;
  for (const group of chunkIds([...keeperByDoomed.keys()])) {
    const { sql, params } = refPlaceholders(group);
    const rows = db
      .prepare(`SELECT id, ${spec.column} AS refId FROM ${spec.table} WHERE ${spec.column} IN (${sql})`)
      .all(params) as Array<{ id: number; refId: number }>;
    for (const row of rows) {
      const keeperId = keeperByDoomed.get(Number(row.refId));
      if (keeperId === undefined) continue;
      changed += update.run({ rowId: row.id, keeperId }).changes;
    }
  }
  return changed;
}

/**
 * 话单行的录音指针搬运：keeper 已有值绝不覆盖（与 finalizeRecording 的「已有值绝不覆盖」
 * 同纪律）。只在 doomed 行真的带 recording_file 时才发 UPDATE。
 */
function carryRecordingFilePointer(db: DB, pairs: HelperDedupePair[]): number {
  if (pairs.length === 0) return 0;
  const keeperByDoomed = new Map<number, number>();
  for (const pair of pairs) keeperByDoomed.set(pair.doomedId, pair.keeperId);
  const update = db.prepare(
    `UPDATE calls SET recording_file = :file
      WHERE id = :keeperId AND (recording_file IS NULL OR recording_file = '')`,
  );
  let changed = 0;
  for (const group of chunkIds([...keeperByDoomed.keys()])) {
    const { sql, params } = refPlaceholders(group);
    const rows = db
      .prepare(`SELECT id, recording_file AS file FROM calls WHERE id IN (${sql}) AND recording_file IS NOT NULL AND recording_file <> ''`)
      .all(params) as Array<{ id: number; file: string }>;
    for (const row of rows) {
      const keeperId = keeperByDoomed.get(Number(row.id));
      if (keeperId === undefined) continue;
      changed += update.run({ file: row.file, keeperId }).changes;
    }
  }
  return changed;
}

function deleteByIds(db: DB, table: 'sms' | 'calls', prefix: string, serial: string, ids: number[]): number {
  let deleted = 0;
  for (const group of chunkIds(ids)) {
    const params: Record<string, unknown> = { serial };
    group.forEach((id, index) => {
      params[`id${index}`] = id;
    });
    deleted += db.prepare(deleteSyntheticSql(table, prefix, group.length)).run(params).changes;
  }
  return deleted;
}

/** 这批短信 id 里有哪些被文书/开庭软引用着（无 FK 约束 ⇒ 只能自己查） */
function referencedSmsIds(db: DB, ids: number[]): Set<number> {
  const found = new Set<number>();
  if (ids.length === 0) return found;
  for (const group of chunkIds(ids)) {
    const { sql, params } = refPlaceholders(group);
    const docs = db
      .prepare(`SELECT sms_id AS sid FROM court_documents WHERE sms_id IN (${sql})`)
      .all(params) as Array<{ sid: number }>;
    const hearings = db
      .prepare(`SELECT source_sms_id AS sid FROM court_hearings WHERE source_sms_id IN (${sql})`)
      .all(params) as Array<{ sid: number }>;
    for (const row of [...docs, ...hearings]) {
      if (typeof row.sid === 'number') found.add(row.sid);
    }
  }
  return found;
}

/**
 * 一次性清理辅助 APK 接入前留下的重复兜底行 + MIUI 假短信（幂等；第二遍三个删除计数恒 0）。
 *
 * **本函数不探测设备，也不做授权判定**：调用方必须先确认该类历史确经辅助 APK 读取
 *（谓词唯一出处 deviceCompat.historyReadViaHelper，蕴含 helper providerOk）——见
 * deviceMonitor._maybeDedupeHelperFallbacks 与 test/deviceIdentity/deviceMonitorHelperDedupe.test.ts。
 * 未授权机器上压根不会有 `helper:` 行 ⇒ 配对恒不成立 ⇒ 重复行删不到，而假短信行会被删掉：
 * 那确实是垃圾，但**未经授权就动用户的库**不属于本卡授权范围，故红线钉在接线侧。
 *
 * @param deviceSerial 本机 transport serial（与写入侧 device_id 同源）。空 / 非串 /
 *                     纯空白 ⇒ 抛错，绝不以空串匹配去删（跨设备误删红线）。
 * @param dbPath       缺省 = 生产库；测试注入临时库。
 * @throws 空 serial、库打不开、SQL 失败（事务整体回滚，库回到调用前形状）。
 */
export function dedupeHelperFallbacks(deviceSerial: string, dbPath?: string): HelperDedupeResult {
  const serial = typeof deviceSerial === 'string' ? deviceSerial.trim() : '';
  if (!serial) {
    throw new Error('dedupeHelperFallbacks：deviceSerial 为空——绝不以空串匹配删除，防跨设备误删');
  }

  const db = openDb(dbPath);
  try {
    const work = db.transaction((): HelperDedupeResult => {
      // ---- 1. 配对（notif/live ⇄ helper:）----
      const smsAnchors = selectPairRows(db, SMS_ANCHORS_SQL, serial);
      const smsCandidates = selectPairRows(db, SMS_CANDIDATES_SQL, serial);
      const smsPairs = matchFallbackPairs(smsAnchors, smsCandidates, (row) => smsPairKeys(row));

      const callAnchors = selectPairRows(db, CALLS_ANCHORS_SQL, serial);
      const callCandidates = selectPairRows(db, CALLS_CANDIDATES_SQL, serial);
      const callPairs = matchFallbackPairs(callAnchors, callCandidates, (row, role) => callPairKeys(row, role));

      // ---- 2. 引用改挂（**先挂后删**：悬空引用比留一行重复更难排查）----
      // 只改挂「真的被引用」的行，见 repointReferences 的形态说明（40k 配对盲发 UPDATE
      // 实测把单次清理推到 8.7s 主进程阻塞，不可接受）。清单唯一出处 = REFERENCE_TARGETS。
      const pairsBySide: Record<'sms' | 'calls', HelperDedupePair[]> = { sms: smsPairs, calls: callPairs };
      let referencesRepointed = 0;
      for (const target of REFERENCE_TARGETS) {
        referencesRepointed += repointReferences(db, pairsBySide[target.for], target);
      }
      referencesRepointed += carryRecordingFilePointer(db, callPairs);

      // ---- 3. 删除合成行（谓词重过两道锁）----
      const smsDeleted = deleteByIds(db, 'sms', SMS_NOTIF_PREFIX, serial, smsPairs.map((p) => p.doomedId));
      const callsDeleted = deleteByIds(db, 'calls', CALL_LIVE_PREFIX, serial, callPairs.map((p) => p.doomedId));

      // ---- 4. 假短信（独立一次性清理；被引用的行无法改挂 ⇒ 跳过不删）----
      const fakeRows = db.prepare(FAKE_SMS_SELECT_SQL).all({ serial, body: MIUI_FOREGROUND_SERVICE_BODY }) as Array<{
        id: number;
      }>;
      const fakeIds = fakeRows.map((row) => Number(row.id));
      const referenced = referencedSmsIds(db, fakeIds);
      const deletableFakeIds = fakeIds.filter((id) => !referenced.has(id));
      const fakeSkipped = fakeIds.length - deletableFakeIds.length;
      const fakeDeleted = deleteByIds(db, 'sms', SMS_NOTIF_PREFIX, serial, deletableFakeIds);

      return { smsDeleted, callsDeleted, fakeDeleted, referencesRepointed, fakeSkipped };
    });

    return work();
  } finally {
    db.close();
  }
}
