/**
 * SyncManager - Historical data sync engine
 * Fetches ALL call/SMS/MMS records from Android device and batch-inserts
 * into local database with deduplication.
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
import { EventEmitter } from 'events';
import { addCallsBatch, addSmsBatch, addMmsBatch, addMmsAttachment, updateMmsAttachmentFilepath, updateMmsDetails } from './database.js';
import { processSmsCourtLinks } from './courtPdfDownloader.js';
import { forwardSmsViaRules } from './pusher.js';
import { planSmsIncrementTasks, planMmsIncrementTasks, dispatchIncrementTasks } from './syncIncrement';
import { runAdbExecOut } from './adb.js';
import { adbCommandHead } from './adbPath';
import { isCanonicalId } from './deviceIdentity/identity';
import { SYNC_DATA_TYPES, SYNC_CURSOR_OVERLAP_MS } from './deviceIdentity/syncWatermark';
import { classifyContentQueryFailure } from './deviceCompat';

const execAsync = promisify(exec);

/**
 * L-A（老机型兼容）：一次查询的失败归类（**是否算错**的编排口，特征词本身在
 * deviceCompat.classifyContentQueryFailure 唯一出处）。
 *
 * 规则：
 *  - 只看 stderr（成功态）或 stderr + 整体输出（失败态，error.message 也含特征时认）；
 *  - 命中 permission-denied / provider-error ⇒ 返回 { kind, queryError }，
 *    queryError = **首条非空行**摘录（逐行去 \r、trim、跳过空行、≤200 字符）——
 *    L-A 评审轮 P2：stderr 以空行开头时旧「首行」写法会摘出空串（classify 内部整串
 *    trim 照常命中），摘录必须与命中同源非空；
 *  - 'unknown' 类文本（adb 杂音、无害警告）**不算查询错误**：老 stderr 里常见
 *    无关痛痒的 warning 伴随正常 stdout，判错误会把好数据扔掉；
 *  - 空文本 / 没命中 ⇒ null（走现行分支，形状零变化）。
 * @returns {{kind: 'permission-denied'|'provider-error', queryError: string} | null}
 */
function recognizeQueryFailure(stderrText, outputText, success) {
  const candidates = [];
  if (stderrText && String(stderrText).trim()) candidates.push(String(stderrText));
  if (!success && outputText) candidates.push(String(outputText));
  for (const text of candidates) {
    const kind = classifyContentQueryFailure(text);
    if (kind === 'permission-denied' || kind === 'provider-error') {
      const firstMeaningful = text
        .split('\n')
        .map((line) => line.replace(/\r$/, '').trim())
        .find(Boolean);
      return { kind, queryError: (firstMeaningful ?? '').slice(0, 200) };
    }
  }
  return null;
}

/**
 * T7b-sync-yield：progress 事件限频窗口（ms，**单一出处**，只被 _emitThrottledProgress 引用）。
 * 大批量同步时逐批发射会把上千条 progress IPC 洪泛到渲染层；批/明细循环内的帧
 * 只在距上次发射 ≥ 该值时发。两类例外必发（force）：阶段首帧（total 首次已知，
 * UI 总进度依赖）与终帧（current=total 精确值，UI 进度到 100% 与完成判定依赖）。
 */
const PROGRESS_THROTTLE_MS = 250;

/**
 * SyncManager - 历史数据同步引擎（单台设备一轮全量）
 *
 * T5c-1：构造支持两种形态（与 DeviceMonitor 的 provider 风格一致）：
 *   new SyncManager(serial)                                      —— legacy：
 *     吃死一个裸 transport serial，写入不带 canonical 两列；
 *   new SyncManager({ getSerial, canonicalId, epoch, types? })    —— canonical：
 *     `getSerial()` 在**每个阶段开始时解析一次**（不是每条命令、更不是构造瞬间
 *     冻结），该阶段的所有 adb 命令与写入 device_id 共用这一个值；
 *     `canonicalId` + `epoch`（数字或 `() => number`）用于给每条记录盖
 *     physical_device_id / identity_epoch 两列（跨 transport 折叠去重）；
 *     `types`（'calls'|'sms'|'mms' 子集）只跑缺失的阶段，summary 里**只登记
 *     实际跑过的阶段**（未跑的阶段没有键 ⇒ 上层不会误写水位）。
 *
 * T7a-sync-cursor：构造 options 新增 `cursors?: { calls?, sms?, mms? }`——各类
 * **date 水位**（device_sync_state.last_max_date，epoch ms）。某类为 ≥0 整数 ⇒
 * 该类查询加 `--where 'date > 游标-SYNC_CURSOR_OVERLAP_MS'` 增量拉取；
 * null/缺省/非法 ⇒ 该类全量（首次 bootstrap，即旧行为）。legacy 形态不传 ⇒ 全量不变。
 *
 * 阶段结果除既有 {inserted,skipped}（+sms 的 pdfCount）外**新增 queryFailed 布尔**：
 * 无可用通道 / adb 失败 / 空响应 / 解析异常 ⇒ true（该类本轮不写水位，下次补）；
 * 「查到 0 行」⇒ false（设备确实没有该类历史）。
 * 并新增 `maxDate`：本阶段设备原始 date 的最大值（提取唯一出处
 * syncWatermark.phaseMaxDate；失败/0 行/全部缺 date ⇒ null）。
 *
 * 通道缺失时**绝不发不带 -s 的裸 adb**（旧代码的三元式裸 adb 分支已删除，
 * legacy 传空 serial 的旧行为一并收紧为“拒绝 + queryFailed”）。
 *
 * T7b-sync-yield：构造 options 新增 `now?: () => number`（progress 限频时间源，
 * 缺省 Date.now；测试注入假时钟以确定性走限频分支，不影响 _sleep）。循环行为：
 * calls/sms 批间 `_yieldToEventLoop()`（同步 SQLite 写之间让出事件循环，渲染层
 * 不假死；sms 的旧 `_sleep(100)` 因此移除），批/明细循环内的 progress 帧经
 * `_emitThrottledProgress` 限频（首帧/终帧 force 必发）；mms Phase 2 的
 * `_sleep(200)` **原样保留**（每轮 addr/parts/附件下载是真实设备 IO，全文件唯一
 * 保护设备的 sleep）。
 *
 * B2（老机型兼容，2026-11-13）：构造 options 新增 `helper?: { querySms?, queryCalls? }`
 * ——**按类**启用辅助 APK 通道（deviceMonitor 只在系统 provider 该类判 unsupported
 * 且 helper providerOk 时放入对应键；两个键都没有 ⇒ 逐字节现行行为）。
 *  - syncSms/syncCalls 见对应键 ⇒ 走 `_syncXxxViaHelper`：`_id > cursor` 分页拉全量
 *    （queryHelperSms/Calls 内部 200 行/页），每行 android_id = `'helper:' + _id`
 *    （来源可识别；与 `notif:`/`live:` 合成 id 永不撞，同 _id 空间跨轮幂等）；
 *  - 增量后处理（forward+法院文书）与 provider 链共用同一 chunk-insert/派发方法
 *    （_insertSmsRecords/_insertCallRecords 单源）；pushNotification 照旧不跑；
 *  - 分页 error（权限/超时/游标不前进/触顶）⇒ 已收行照常入库、**queryFailed=true**
 *    不写水位（下次续拉由 android_id 去重吸收）；「查通 0 行」⇒ queryFailed=false；
 *  - mms **恒走 provider 路径**（B1 辅助 APK 无彩信通道）；日期游标（T7a）在
 *    helper 分支不参与（分页键是 _id 而非 date，全量重拉幂等）。
 */
class SyncManager extends EventEmitter {
  constructor(serialOrOptions) {
    super();
    const options = serialOrOptions && typeof serialOrOptions === 'object'
      ? serialOrOptions
      : null;
    // legacy 形态：new SyncManager(serial) / new SyncManager()
    this.serial = options ? (options.serial ?? null) : (serialOrOptions ?? null);
    /** 阶段开始时解析当前可用 transport serial（null/空 ⇒ 本阶段判查询失败） */
    this.getSerial = options && typeof options.getSerial === 'function' ? options.getSerial : null;
    /** 物理设备 id；null = legacy（batch 不带 canonical 两列） */
    this.canonicalId = null;
    /** identity_epoch 快照来源：数字或 () => number，非法/异常按 0 */
    this._epochInput = null;
    /** 本轮要跑的阶段（null = 三类全跑） */
    this.types = null;
    /**
     * T7a-sync-cursor：各类 date 水位（last_max_date，epoch ms；缺省 {} = 全量）。
     * 值的合法性归一在 _queryExtra（非 ≥0 整数一律按无游标全量，fail-open 到旧行为）。
     */
    this.cursors = {};
    /**
     * T7b：progress 限频的时间源（options.now 可注入假时钟，缺省 Date.now）。
     * 只被 _emitThrottledProgress 使用，不影响 _sleep（那是真实设备 IO 节流）。
     */
    this._now = Date.now;
    /** T7b：批/明细循环内上次 progress 发射时刻；每阶段开始重置（各阶段窗口互不串扰） */
    this._progressLastEmit = null;
    /**
     * B2：辅助 APK 通道（形如 { querySms?, queryCalls? }，按类启用；见文件头说明）。
     * null / 缺键 ⇒ 对应类恒走现行 provider 路径（红线：A13 与未接线场景逐字节不变）。
     */
    this.helper = null;
    if (options) {
      const id = options.canonicalId == null ? null : String(options.canonicalId);
      // 与 DeviceMonitor 同口径：只认真合法形态，非法值退回 legacy 写入（fail-closed，
      // 绝不静默落脏 physical_device_id）。
      if (id && isCanonicalId(id)) {
        this.canonicalId = id;
      } else if (id) {
        console.error(`[Sync] 非法 canonicalId（${id}），退回 legacy 写入路径`);
      }
      this._epochInput = options.epoch === undefined ? null : options.epoch;
      if (Array.isArray(options.types)) {
        // 空数组也照实保留：含义是「本轮没有需要跑的阶段」，绝不能退回“全跑”。
        this.types = options.types.filter((type) => SYNC_DATA_TYPES.includes(type));
      }
      if (options.cursors && typeof options.cursors === 'object' && !Array.isArray(options.cursors)) {
        this.cursors = options.cursors;
      }
      if (typeof options.now === 'function') {
        this._now = options.now;
      }
      // B2：helper 通道注入（deviceMonitor._helperSyncOptions 组装，判定在 deviceCompat）
      if (options.helper && typeof options.helper === 'object' && !Array.isArray(options.helper)) {
        this.helper = options.helper;
      }
    }
    this.cancelled = false;
    this.running = false;
  }

  /** 日志/溯源标签：canonical 实例带物理 id，legacy 用裸 serial */
  get label() {
    if (this.canonicalId) return this.canonicalId;
    return this.serial === null || this.serial === undefined ? '?' : String(this.serial);
  }

  /**
   * 阶段开始时解析一次本轮使用的 transport serial。
   * 无 provider（legacy）时取构造值；null / undefined / 空串 / 纯空白一律归一为
   * null（= 无可用通道，判定口径同 DeviceMonitor._hasSerial，只是本类无实例方法）。
   * provider 抛异常按“无通道”保守处理（宁可这一轮不采，也不对死通道发命令）。
   */
  _resolveSerial() {
    let raw = this.serial;
    if (this.getSerial) {
      try {
        raw = this.getSerial();
      } catch (e) {
        console.error(`[Sync:${this.label}] getSerial 失败，本阶段按无通道处理:`, e && e.message);
        return null;
      }
    }
    if (raw === null || raw === undefined) return null;
    const text = String(raw).trim();
    return text === '' ? null : text;
  }

  /** identity_epoch（canonical 写入两列之一）；数字或取值函数，异常/非法按 0 */
  _resolveEpoch() {
    let value = this._epochInput;
    if (typeof value === 'function') {
      try {
        value = value();
      } catch (e) {
        console.error(`[Sync:${this.label}] epoch 取值失败，本轮按 0:`, e && e.message);
        return 0;
      }
    }
    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  /** canonical 写入两列；legacy（无 canonicalId）返回 null ⇒ 调用方走旧写入 */
  _canonicalColumns() {
    if (!this.canonicalId) return null;
    return { physical_device_id: this.canonicalId, identity_epoch: this._resolveEpoch() };
  }

  /** 本阶段是否需要跑（types 过滤；未给 types = 全跑） */
  _shouldRun(type) {
    return !Array.isArray(this.types) || this.types.includes(type);
  }

  /**
   * content query 命令串。**唯一出口**：serial 缺失时返回 null，调用方直接判
   * 该阶段失败，绝不拼出不带 -s 的裸 adb（旧三元式的裸 adb 分支即跨通道重复灌入的窗口）。
   */
  _contentQueryCommand(serial, uri, projection, extra = '') {
    if (!serial) return null;
    const tail = extra ? ` ${extra}` : '';
    const projectionPart = projection ? ` --projection ${projection}` : '';
    const inner = `content query --uri ${uri}${projectionPart}${tail}`;
    // adb 前缀唯一出处 = adbPath.adbCommandHead()（系统优先/自带兜底，含空格自动加引号）
    return `${adbCommandHead()} -s ${serial} shell "${inner}"`;
  }

  /**
   * 三阶段 content query 的 extra 片段**唯一出口**（T7a-sync-cursor）：
   * 该类游标为 ≥0 整数 ⇒ `--where 'date > 游标 - SYNC_CURSOR_OVERLAP_MS'`（增量）；
   * null / 缺省 / 非法 ⇒ 现状全量 `--sort 'date ASC'`（首次 bootstrap，旧行为不变）。
   * 重叠窗常量与游标语义的唯一出处在 syncWatermark；命令字符串拼装仍统一走
   * _contentQueryCommand（serial 同源与裸 adb 守卫不变）。
   */
  _queryExtra(type) {
    const cursor = this.cursors?.[type];
    if (!Number.isInteger(cursor) || cursor < 0) return "--sort 'date ASC'";
    return `--where 'date > ${cursor - SYNC_CURSOR_OVERLAP_MS}' --sort 'date ASC'`;
  }

  /**
   * 本阶段记录里非 null `_rawDate` 的最大值；0 行 / 全部缺 date ⇒ null。
   * （从阶段结果反向提取 maxDate 的出口是 syncWatermark.phaseMaxDate，各司其职不分叉）
   */
  _maxRawDate(items) {
    let max = null;
    for (const item of items || []) {
      const value = item ? item._rawDate : null;
      if (Number.isInteger(value) && (max === null || value > max)) max = value;
    }
    return max;
  }

  /**
   * Cancel an in-progress sync
   */
  cancel() {
    this.cancelled = true;
    console.log(`[Sync:${this.label}] Cancellation requested`);
  }

  /**
   * Run an adb shell command with proper quoting for content queries
   *
   * L-A（老机型兼容）：返回值新增 **stderr 原文**（成功时也可能非空——Android 的
   * `content` 命令会把 SecurityException 之类异常吞掉打到 stderr 却照常 exit 0，
   * 旧写法 `stdout || stderr` 把两种来源坍缩成一个串，错误文本被当成「0 行数据」
   * 落账）。`output` 的取值口径保持不变（stdout || stderr），消费方零破坏；
   * 新增的 stderr 只供 recognizeQueryFailure 归类用。
   */
  async runShellCommand(cmd) {
    try {
      const { stdout, stderr } = await execAsync(cmd, {
        timeout: 30000,
        maxBuffer: 50 * 1024 * 1024, // 50MB buffer for large content query outputs
        windowsHide: true,
        encoding: 'utf8',
      });
      return { success: true, output: stdout || stderr, stderr: stderr || '' };
    } catch (error) {
      // exec 失败时 error.stderr/error.stdout 由 Node 附带；缺失则回落异常消息
      const stderrText = error && typeof error.stderr === 'string'
        ? error.stderr
        : String((error && error.message) || '');
      return { success: false, output: error.message, stderr: stderrText };
    }
  }

  /**
   * Main entry point: sync all data types
   */
  async syncAll() {
    if (this.running) {
      throw new Error('Sync already in progress');
    }
    this.running = true;
    this.cancelled = false;

    // 只登记**实际跑过**的阶段：未跑（types 过滤）的阶段没有键，上层逐类写水位
    // 时不会把它们误认成“已完成”（旧形状默认给齐 {0,0} 与“查不到”不可区分）。
    const summary = {};
    const phases = [
      ['calls', () => this.syncCalls()],
      ['sms', () => this.syncSms()],
      ['mms', () => this.syncMms()],
    ].filter(([type]) => this._shouldRun(type));

    try {
      for (const [type, run] of phases) {
        console.log(`[Sync:${this.label}] Syncing ${type}...`);
        summary[type] = await run();
        if (this.cancelled) {
          summary.cancelled = true;
          return summary;
        }
      }

      console.log(`[Sync:${this.label}] Sync completed:`, summary);
    } catch (error) {
      console.error(`[Sync:${this.label}] Sync error:`, error);
      this.emit('error', error.message);
      summary.error = error.message;
    } finally {
      this.running = false;
    }

    this.emit('completed', summary);
    return summary;
  }

  /**
   * Sync all call logs from the device
   * @returns {Promise<{inserted:number,skipped:number,queryFailed:boolean,maxDate:number|null}>}
   */
  async syncCalls() {
    this._progressLastEmit = null; // T7b：阶段开始重置限频窗口
    // 阶段开始时解析一次（同阶段命令与写入 device_id 同源）
    const serial = this._resolveSerial();
    this.emit('progress', { phase: 'calls', current: 0, total: 0 });
    if (!serial) {
      console.log(`[Sync:${this.label}] calls 阶段无可用通道，跳过（不发裸 adb）`);
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }
    const columns = this._canonicalColumns();

    // B2：本类被判定走辅助 APK（系统 call_log 不可读且 helper providerOk）
    if (this.helper && typeof this.helper.queryCalls === 'function') {
      return await this._syncCallsViaHelper(serial, columns);
    }

    const cmd = this._contentQueryCommand(
      serial,
      'content://call_log/calls',
      '_id:date:type:number:duration',
      this._queryExtra('calls'),
    );

    const { success, output, stderr } = await this.runShellCommand(cmd);
    const queryFailure = recognizeQueryFailure(stderr, output, success);
    if (queryFailure) {
      // L-A：content 吞异常照常 exit 0 —— stderr 带真实报错特征时如实记查询失败，
      // 绝不把错误文本当行数据解析，也不写水位（isDataTypeCompleted 见 queryFailed 即跳过）。
      console.log(`[Sync:${this.label}] Call query reported an error (${queryFailure.kind}): ${queryFailure.queryError}`);
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null, queryError: queryFailure.queryError };
    }
    if (!success || !output || !output.trim()) {
      // adb 失败 / 空响应：分不清“真没数据”还是“没读到”，一律保守判失败（下次补）。
      console.log(`[Sync:${this.label}] Call query failed or empty response`);
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }

    let records;
    try {
      records = this.parseCallLogs(output, serial, columns);
    } catch (e) {
      console.error(`[Sync:${this.label}] Call parse error:`, e.message);
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }
    if (records.length === 0) {
      // 设备回包但无 Row: 行 ⇒ 确实没有话单历史（queryFailed=false ⇒ 可以写位）
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: false, maxDate: null };
    }

    // B2：chunk-insert 循环与 helper 分支共用唯一出处（行为与原 syncCalls 内联逐字等价）
    const totals = await this._insertCallRecords(records);
    console.log(`[Sync:${this.label}] Calls: ${totals.inserted} inserted, ${totals.skipped} skipped`);
    return { inserted: totals.inserted, skipped: totals.skipped, queryFailed: false, maxDate: this._maxRawDate(records) };
  }

  /**
   * calls 阶段分块入库（1000/块）——**唯一出处**（B2 从 syncCalls 原样搬出，
   * provider 与 helper 分支共用，防两处各抄一份必分叉）。
   * @returns {Promise<{inserted:number,skipped:number}>}
   */
  async _insertCallRecords(records) {
    this.emit('progress', { phase: 'calls', current: 0, total: records.length });

    const BATCH_SIZE = 1000;
    let totalInserted = 0;
    let totalSkipped = 0;

    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      if (this.cancelled) break;
      const batch = records.slice(i, i + BATCH_SIZE);
      const result = addCallsBatch(batch);
      totalInserted += result.inserted;
      totalSkipped += result.skipped;
      // 终帧必发（force）：current=total 的精确值，UI 进度到 100% 依赖它
      const isLastBatch = i + BATCH_SIZE >= records.length;
      this._emitThrottledProgress(
        { phase: 'calls', current: Math.min(i + BATCH_SIZE, records.length), total: records.length },
        isLastBatch,
      );
      // T7b：批间让出事件循环——10 万条连续同步插入会把主进程堵死数秒（假死主因）
      await this._yieldToEventLoop();
    }
    return { inserted: totalInserted, skipped: totalSkipped };
  }

  /**
   * B2：calls 阶段走辅助 APK（`_id > cursor` 分页全量拉取，页窗 200）。
   * 行形状复用 _insertCallRecords；android_id = 'helper:'+_id（来源可识别、跨轮幂等，
   * 与 notif:/live: 合成 id 永不撞）。
   * 分页早停（权限/超时/游标不前进/触顶/异常）⇒ 已收行照常入库但 **queryFailed=true**
   * 不写水位（与 provider 失败类同纪律；重跑由 helper: 去重吸收，零脏数据）。
   * 「查通 0 行」⇒ queryFailed=false（空库是事实，不是失败——红线：不伪造也不谎败）。
   * @returns {Promise<object>} 与 syncCalls 同形状
   */
  async _syncCallsViaHelper(serial, columns) {
    let r = null;
    try {
      r = await this.helper.queryCalls(serial, null, {
        shouldStop: () => this.cancelled,
        // 分页期 total=已拉取数（总量未知占位帧，限频走）；入库后终帧仍是精确值
        onPage: (totalRows) => this._emitThrottledProgress({ phase: 'calls', current: totalRows, total: totalRows }),
      });
    } catch (e) {
      console.error(`[Sync:${this.label}] helper calls 查询抛错:`, e && e.message);
    }
    if (!r || !Array.isArray(r.rows)) {
      this.emit('progress', { phase: 'calls', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null, queryError: '辅助 APK 查询未返回结果' };
    }

    const records = [];
    let dropped = 0;
    for (const row of r.rows) {
      // _id 提不出数字 ⇒ 无溯源无去重键的行，丢弃（红线：绝不写脏行）
      if (!row || !row._id) { dropped++; continue; }
      records.push({
        ...(columns || {}),
        time: row.formatted_time || new Date().toISOString(),
        direction: row.direction || '未知',
        number: row.number || '未知',
        duration: row.formatted_duration || '0:00:00',
        device_id: serial,
        recording_file: null,
        android_id: 'helper:' + row._id,
        _rawDate: row.rawDate,
      });
    }
    if (dropped > 0) console.log(`[Sync:${this.label}] helper calls 丢弃 ${dropped} 行脏数据（无数字 _id）`);

    const totals = records.length > 0 ? await this._insertCallRecords(records) : null;
    const inserted = totals ? totals.inserted : 0;
    const skipped = totals ? totals.skipped : 0;
    if (records.length === 0) this.emit('progress', { phase: 'calls', current: 0, total: 0 });

    if (r.error) {
      console.log(`[Sync:${this.label}] helper calls 分页早停（${r.error}）：入库 ${inserted} 行，本轮不写话单水位`);
      return {
        inserted, skipped, queryFailed: true, maxDate: this._maxRawDate(records),
        queryError: String(r.error).slice(0, 200),
      };
    }
    console.log(`[Sync:${this.label}] Calls(helper): ${inserted} inserted, ${skipped} skipped, pages=${r.pages}`);
    return { inserted, skipped, queryFailed: false, maxDate: this._maxRawDate(records) };
  }

  /**
   * Sync all SMS records from the device
   * @returns {Promise<{inserted:number,skipped:number,pdfCount:number,queryFailed:boolean,maxDate:number|null}>}
   */
  async syncSms() {
    this._progressLastEmit = null; // T7b：阶段开始重置限频窗口
    const serial = this._resolveSerial();
    this.emit('progress', { phase: 'sms', current: 0, total: 0 });
    if (!serial) {
      console.log(`[Sync:${this.label}] sms 阶段无可用通道，跳过（不发裸 adb）`);
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null };
    }
    const columns = this._canonicalColumns();

    // B2：本类被判定走辅助 APK（系统 sms provider 不可读且 helper providerOk）
    if (this.helper && typeof this.helper.querySms === 'function') {
      return await this._syncSmsViaHelper(serial, columns);
    }

    const cmd = this._contentQueryCommand(
      serial,
      'content://sms',
      '_id:date:type:address:body',
      this._queryExtra('sms'),
    );

    const { success, output, stderr } = await this.runShellCommand(cmd);
    const queryFailure = recognizeQueryFailure(stderr, output, success);
    if (queryFailure) {
      console.log(`[Sync:${this.label}] SMS query reported an error (${queryFailure.kind}): ${queryFailure.queryError}`);
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null, queryError: queryFailure.queryError };
    }
    if (!success || !output || !output.trim()) {
      console.log(`[Sync:${this.label}] SMS query failed or empty response`);
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null };
    }

    let records;
    try {
      records = this.parseSmsLogs(output, serial, columns);
    } catch (e) {
      console.error(`[Sync:${this.label}] SMS parse error:`, e.message);
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null };
    }
    if (records.length === 0) {
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: false, maxDate: null };
    }

    // B2：chunk-insert 循环与 helper 分支共用唯一出处（行为与原 syncSms 内联逐字等价）
    const totals = await this._insertSmsRecords(records, serial);
    console.log(`[Sync:${this.label}] SMS: ${totals.inserted} inserted, ${totals.skipped} skipped, ${totals.pdfCount} PDFs`);
    return { inserted: totals.inserted, skipped: totals.skipped, pdfCount: totals.pdfCount, queryFailed: false, maxDate: this._maxRawDate(records) };
  }

  /**
   * sms 阶段分块入库（500/块）+ 增量后处理派发——**唯一出处**（B2 从 syncSms 原样
   * 搬出，provider 与 helper 分支共用，防两处各抄一份必分叉）。
   * @returns {Promise<{inserted:number,skipped:number,pdfCount:number}>}
   */
  async _insertSmsRecords(records, serial) {
    this.emit('progress', { phase: 'sms', current: 0, total: records.length });

    const BATCH_SIZE = 500;
    let totalInserted = 0;
    let totalSkipped = 0;
    let totalPdfCount = 0;

    for (let i = 0; i < records.length; i += BATCH_SIZE) {
      if (this.cancelled) break;
      const batch = records.slice(i, i + BATCH_SIZE);
      const result = addSmsBatch(batch);
      totalInserted += result.inserted;
      totalSkipped += result.skipped;

      // T5-sync-relax：本轮**新入库**的 SMS（isNew 语义落在 addSmsBatch 去重层，
      // 同一条任何时刻只处理一次）过与实时路径同一条后处理管线：
      //   forwardSmsViaRules + processSmsCourtLinks（文书识别/下载对所有增量都跑）。
      // **pushNotification 不跑**（历史批量会给每条旧短信各发一条推送，必然刷屏）。
      // fire-and-forget 与实时同口径：不阻塞主循环，单条失败只 log 不中断其余。
      // 注：pdfCount 因此是「已落账」计数（异步完成，可能小于本轮实际下载数）。
      if (result.newRecords && result.newRecords.length > 0) {
        this._dispatchIncrementTasks(
          planSmsIncrementTasks(result.newRecords),
          serial,
          (evt) => {
            totalPdfCount += typeof evt?.count === 'number' ? evt.count : 0;
          },
        );
      }

      // 终帧必发（force）：current=total 精确值；pdfCount 为「已落账」口径，
      // 被限频吞掉的批次顺延到下一帧/终帧体现
      const isLastBatch = i + BATCH_SIZE >= records.length;
      this._emitThrottledProgress(
        {
          phase: 'sms',
          current: Math.min(i + BATCH_SIZE, records.length),
          total: records.length,
          pdfCount: totalPdfCount,
        },
        isLastBatch,
      );

      // T7b：原 `_sleep(100)`（注释声称“避免 hammering the device”）已移除——设备数据在
      // 本阶段开头一次性 content query 就全部取回，批插入是纯本地 SQLite 写，这个 sleep
      // 不保护任何设备，100% 是纯延迟（5 万条 = 100 批 = 白等 10 秒）。改为让出事件循环：
      // 渲染层 IPC 照常得到处理，且不再多花一秒。
      await this._yieldToEventLoop();
    }
    return { inserted: totalInserted, skipped: totalSkipped, pdfCount: totalPdfCount };
  }

  /**
   * B2：sms 阶段走辅助 APK（`_id > cursor` 分页全量拉取，页窗 200；含**发送的短信**
   * type=2——历史批量方向口径与 provider 链同源，后处理管线在 _insertSmsRecords
   * 内已按「历史不推送」纪律统一，不区分方向）。
   * android_id = 'helper:'+_id（来源可识别、跨轮幂等）。
   * 分页早停 ⇒ 已收行照常入库 + **queryFailed=true** 不写水位；查通 0 行 ⇒ false。
   * @returns {Promise<object>} 与 syncSms 同形状
   */
  async _syncSmsViaHelper(serial, columns) {
    let r = null;
    try {
      r = await this.helper.querySms(serial, null, {
        shouldStop: () => this.cancelled,
        onPage: (totalRows) => this._emitThrottledProgress({ phase: 'sms', current: totalRows, total: totalRows }),
      });
    } catch (e) {
      console.error(`[Sync:${this.label}] helper sms 查询抛错:`, e && e.message);
    }
    if (!r || !Array.isArray(r.rows)) {
      this.emit('progress', { phase: 'sms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, pdfCount: 0, queryFailed: true, maxDate: null, queryError: '辅助 APK 查询未返回结果' };
    }

    const records = [];
    let dropped = 0;
    for (const row of r.rows) {
      if (!row || !row._id) { dropped++; continue; } // 无数字 _id ⇒ 无溯源无去重键，丢弃脏行
      records.push({
        ...(columns || {}),
        time: row.formatted_time || new Date().toISOString(),
        direction: row.direction || '未知',
        number: row.number || '未知',
        content: row.body || '',
        device_id: serial,
        android_id: 'helper:' + row._id,
        _rawDate: row.rawDate,
      });
    }
    if (dropped > 0) console.log(`[Sync:${this.label}] helper sms 丢弃 ${dropped} 行脏数据（无数字 _id）`);

    const totals = records.length > 0 ? await this._insertSmsRecords(records, serial) : { inserted: 0, skipped: 0, pdfCount: 0 };
    if (records.length === 0) this.emit('progress', { phase: 'sms', current: 0, total: 0 });

    if (r.error) {
      console.log(`[Sync:${this.label}] helper sms 分页早停（${r.error}）：入库 ${totals.inserted} 行，本轮不写短信水位`);
      return {
        inserted: totals.inserted, skipped: totals.skipped, pdfCount: totals.pdfCount,
        queryFailed: true, maxDate: this._maxRawDate(records), queryError: String(r.error).slice(0, 200),
      };
    }
    console.log(`[Sync:${this.label}] SMS(helper): ${totals.inserted} inserted, ${totals.skipped} skipped, ${totals.pdfCount} PDFs, pages=${r.pages}`);
    return { inserted: totals.inserted, skipped: totals.skipped, pdfCount: totals.pdfCount, queryFailed: false, maxDate: this._maxRawDate(records) };
  }

  /**
   * Sync all MMS records from the device.
   * Phase 1: Batch fetch all MMS headers, batch insert.
   * Phase 2: For new MMS, fetch addr + parts + download attachments.
   *
   * 整个方法（含 Phase 2 与附件下载）**只用入口解析出的这一个 serial**（与
   * 写入 device_id 同源），中途通道切换也不会把 header 与 addr 拆到两台机上。
   * @returns {Promise<{inserted:number,skipped:number,queryFailed:boolean,maxDate:number|null}>}
   */
  async syncMms() {
    this._progressLastEmit = null; // T7b：阶段开始重置限频窗口
    const serial = this._resolveSerial();
    this.emit('progress', { phase: 'mms', current: 0, total: 0 });
    if (!serial) {
      console.log(`[Sync:${this.label}] mms 阶段无可用通道，跳过（不发裸 adb）`);
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }
    const columns = this._canonicalColumns();

    const cmd = this._contentQueryCommand(
      serial,
      'content://mms',
      '_id:sub:date:msg_box',
      this._queryExtra('mms'),
    );

    const { success, output, stderr } = await this.runShellCommand(cmd);
    const queryFailure = recognizeQueryFailure(stderr, output, success);
    if (queryFailure) {
      console.log(`[Sync:${this.label}] MMS query reported an error (${queryFailure.kind}): ${queryFailure.queryError}`);
      this.emit('progress', { phase: 'mms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null, queryError: queryFailure.queryError };
    }
    if (!success || !output || !output.trim()) {
      console.log(`[Sync:${this.label}] MMS query failed or empty response`);
      this.emit('progress', { phase: 'mms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }

    // Phase 1: Parse all headers and batch insert
    let headers;
    try {
      headers = this.parseMmsLogs(output);
    } catch (e) {
      console.error(`[Sync:${this.label}] MMS parse error:`, e.message);
      return { inserted: 0, skipped: 0, queryFailed: true, maxDate: null };
    }
    if (headers.length === 0) {
      this.emit('progress', { phase: 'mms', current: 0, total: 0 });
      return { inserted: 0, skipped: 0, queryFailed: false, maxDate: null };
    }

    this.emit('progress', { phase: 'mms', current: 0, total: headers.length });

    // Build records from headers (direction/number/attachment_count filled later)
    const mmsRecords = headers.map(h => ({
      ...(columns || {}),
      time: h.date || '',
      direction: '接收', // Will be updated after addr query
      number: '',        // Will be updated after addr query
      subject: h.subject || '',
      content: '',       // Will be updated after parts query
      attachment_count: 0, // Will be updated
      device_id: serial,
      android_id: h.android_id || null,
    }));

    const batchResult = addMmsBatch(mmsRecords);
    console.log(`[Sync:${this.label}] MMS headers: ${batchResult.inserted} inserted, ${batchResult.skipped} skipped`);

    // Phase 2: For new MMS records, fetch full details (addr + parts + attachments)
    if (batchResult.newRecords && batchResult.newRecords.length > 0) {
      const totalNew = batchResult.newRecords.length;
      for (let i = 0; i < totalNew; i++) {
        if (this.cancelled) break;

        const { id: dbId, androidId } = batchResult.newRecords[i];
        let details = null;
        try {
          details = await this.fetchAndUpdateMmsDetails(dbId, androidId, serial);
        } catch (e) {
          console.error(`[Sync:${this.label}] Error fetching MMS details for id=${androidId}:`, e.message);
        }

        // T5-sync-relax：新入库彩信镜像实时 MMS 路径口径 —— 只在拿到发件号码时
        // 过 forwardSmsViaRules（实时 MMS 不跑文书管线、不在此跑；pushNotification
        // 同样跳过，防历史批量刷屏）。fire-and-forget，不阻塞明细抓取主循环。
        if (details) {
          this._dispatchIncrementTasks(
            planMmsIncrementTasks([
              { id: dbId, number: details.number, textContent: details.textContent, attachmentCount: details.attachmentCount },
            ]),
            serial,
          );
        }

        // T7b：明细帧同样限频（大量新彩信时每轮一条会洪泛渲染层）；最后一条 force 必发
        const isLastDetail = i === totalNew - 1;
        this._emitThrottledProgress(
          { phase: 'mms', current: i + 1, total: totalNew, detailFetch: true },
          isLastDetail,
        );
        // Rate limit: delay between MMS detail fetches
        // T7b 明确保留：每轮 addr+parts+附件下载都是**真实设备 IO**（各一次 adb），
        // 这是全文件唯一保护设备的 sleep，不能换成零延时的 _yieldToEventLoop。
        await this._sleep(200);
      }
    }

    // 终帧必发（force）：current=total 精确值，UI 进度到 100% 与完成判定依赖
    this._emitThrottledProgress({ phase: 'mms', current: headers.length, total: headers.length }, true);
    return { inserted: batchResult.inserted, skipped: batchResult.skipped, queryFailed: false, maxDate: this._maxRawDate(headers) };
  }

  /**
   * Fetch full MMS details (addr, parts, attachments) and update the DB record.
   * This mirrors the logic in DeviceMonitor.fetchAndSaveMmsLog but is adapted for sync.
   * T5-sync-relax：返回解析出的明细（number/direction/textContent/attachmentCount），
   * 供调用方规划增量转发任务（与实时路径转发入参同源）。
   * @param {string|null} [serial] 调用阶段（syncMms）解析并沿用的同一 serial；
   *   缺省才在瞬间解析一次（单独调用时的兼容）。
   * @returns {Promise<{number:string,direction:string,textContent:string,attachmentCount:number}>}
   */
  async fetchAndUpdateMmsDetails(dbId, mmsId, serial = this._resolveSerial()) {
    const usedSerial = this._resolveSerialForPhase(serial);
    // Query address
    const addrRes = await this.queryMmsAddr(mmsId, usedSerial);
    let number = '';
    let direction = '接收';
    if (addrRes.success) {
      const addr = this.parseMmsAddr(addrRes.output);
      if (addr) {
        number = addr.number;
        direction = addr.direction;
      }
    }

    // Query parts
    const partsRes = await this.queryMmsParts(mmsId, usedSerial);
    let textContent = '';
    const attachments = [];
    if (partsRes.success) {
      const parsed = this.parseMmsParts(partsRes.output);
      textContent = parsed.textContent;
      attachments.push(...parsed.attachments);
    }

    // Update MMS record with full details
    updateMmsDetails(dbId, {
      direction,
      number,
      content: textContent,
      attachment_count: attachments.length,
    });

    // Save attachments and download files
    for (const att of attachments) {
      const attId = addMmsAttachment({
        mms_id: dbId,
        part_id: att.partId,
        content_type: att.contentType,
        filename: att.filename,
        filepath: null,
        file_size: 0,
      });

      // Download attachment
      try {
        const fileInfo = await this.downloadMmsAttachment(att.partId, att.contentType, att.filename, usedSerial);
        if (fileInfo) {
          updateMmsAttachmentFilepath(attId, fileInfo.filepath, fileInfo.fileSize);
        }
      } catch (e) {
        console.error(`[Sync:${this.label}] MMS attachment download error:`, e.message);
      }
    }

    return { number, direction, textContent, attachmentCount: attachments.length };
  }

  /**
   * 把显式传入的 serial 归一为可用值（空/空白 ⇒ null，宁可不发也绝不裸 adb）。
   */
  _resolveSerialForPhase(serial) {
    if (serial === null || serial === undefined) return null;
    const text = String(serial).trim();
    return text === '' ? null : text;
  }

  /**
   * Query MMS address
   */
  async queryMmsAddr(mmsId, serial = this._resolveSerial()) {
    const cmd = this._contentQueryCommand(this._resolveSerialForPhase(serial), `content://mms/${mmsId}/addr`, '');
    if (!cmd) return { success: false, output: '' };
    return await this.runShellCommand(cmd);
  }

  /**
   * Query MMS parts
   */
  async queryMmsParts(mmsId, serial = this._resolveSerial()) {
    const cmd = this._contentQueryCommand(
      this._resolveSerialForPhase(serial),
      'content://mms/part',
      '_id:mid:ct:text:_data:fn',
      `--where 'mid=${mmsId}'`,
    );
    if (!cmd) return { success: false, output: '' };
    return await this.runShellCommand(cmd);
  }

  /**
   * Parse MMS address output
   */
  parseMmsAddr(output) {
    for (const line of output.split('\n')) {
      if (line.includes('address=')) {
        const addrMatch = line.match(/address=(\S+)/);
        const typeMatch = line.match(/type=(\d+)/);
        if (addrMatch) {
          const number = addrMatch[1].replace(/,/g, '');
          const addrType = typeMatch ? parseInt(typeMatch[1], 10) : 137;
          return {
            number,
            direction: addrType === 151 ? '发送' : '接收',
          };
        }
      }
    }
    return null;
  }

  /**
   * Parse MMS parts output
   */
  parseMmsParts(output) {
    let textContent = '';
    const attachments = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const data = {};
      const parts = line.replace(/^Row: \d+ /, '').split(', ');
      for (const p of parts) {
        const eqIdx = p.indexOf('=');
        if (eqIdx > 0) {
          data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
        }
      }

      const ct = (data.ct || '').toLowerCase();

      if (ct === 'text/plain' || ct === 'text/html') {
        if (data.text && data.text !== 'null') {
          if (textContent) textContent += '\n';
          textContent += data.text;
        }
        continue;
      }

      if (ct === 'application/smil') {
        continue;
      }

      const partId = data._id || '';
      const _data = (data._data || '').trim();
      const fn = (data.fn || '').trim() || `part_${partId}`;
      attachments.push({
        partId,
        contentType: ct || 'application/octet-stream',
        filename: fn,
        _dataPath: _data !== 'null' && _data !== '' ? _data : null,
      });
    }

    return { textContent, attachments };
  }

  /**
   * Download an MMS attachment
   * @param {string|null} [serial] 与本次采集阶段同源的 serial（syncMms 透传）；
   *   缺省才在瞬间解析一次。null ⇒ 直接跳过，**不发不带 -s 的裸 adb**。
   */
  async downloadMmsAttachment(partId, contentType, filename, serial = this._resolveSerial()) {
    const usedSerial = this._resolveSerialForPhase(serial);
    if (!usedSerial) {
      console.log(`[Sync:${this.label}] 无可用通道，跳过彩信附件 ${partId} 下载`);
      return null;
    }
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_') || `part_${partId}`;
    const ext = this._extFromMime(contentType);
    const fileName = `${partId}_${safeName}${ext}`;

    const mmsDir = path.join(app.getPath('userData'), 'mms_attachments');
    if (!fs.existsSync(mmsDir)) {
      fs.mkdirSync(mmsDir, { recursive: true });
    }
    const destPath = path.join(mmsDir, fileName);

    try {
      // Use binary-safe exec-out to avoid UTF-8 encoding corruption
      const { success, data } = await runAdbExecOut(usedSerial, [
        'content', 'read', '--uri', `content://mms/part/${partId}`,
      ]);
      if (!success || !data || data.length < 50) {
        console.log(`[Sync:${this.label}] MMS attachment ${partId}: empty or failed, skipped`);
        return null;
      }
      fs.writeFileSync(destPath, data);
      const stats = fs.statSync(destPath);
      console.log(`[Sync:${this.label}] MMS attachment saved: ${destPath} (${stats.size} bytes)`);
      return { filepath: destPath, fileSize: stats.size };
    } catch (e) {
      console.error(`[Sync:${this.label}] Download MMS attachment ${partId} failed:`, e.message);
      return null;
    }
  }

  /**
   * Guess file extension from MIME type
   */
  _extFromMime(ct) {
    const map = {
      'image/jpeg': '.jpg',
      'image/png': '.png',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'video/mp4': '.mp4',
      'video/3gpp': '.3gp',
      'audio/mp3': '.mp3',
      'audio/mpeg': '.mp3',
      'audio/ogg': '.ogg',
      'audio/amr': '.amr',
      'text/plain': '.txt',
      'text/html': '.html',
      'application/octet-stream': '.bin',
    };
    return map[ct] || '.bin';
  }

  /**
   * T5-sync-relax：把增量任务以 **fire-and-forget** 方式派发进实时同款后处理管线
   * （forwardSmsViaRules / processSmsCourtLinks，规划与逐任务失败隔离在
   * syncIncrement.ts 纯模块）。serial = 本阶段解析并沿用的 transport serial，
   * 与写入 device_id / 转发规则匹配键同源（红线：原样透传，不做归一）。
   * 文书到达事件沿既有链转发（syncManager → DeviceMonitor → manager → main.js：
   * 渲染层文书列表刷新与传票弹窗依赖它，与实时同口径）；逐条短信的
   * pushNotification 不在此链路，天然被跳过。
   * @param {import('./syncIncrement').IncrementTask[]} tasks
   * @param {string} serial
   * @param {(evt: import('./syncIncrement').CourtDocsEvent) => void} [onDocsArrived]
   *   额外回调（sms 阶段用它累计 pdfCount 落账）
   */
  _dispatchIncrementTasks(tasks, serial, onDocsArrived) {
    if (!tasks || tasks.length === 0) return;
    void dispatchIncrementTasks(tasks, {
      serial,
      forwardSmsViaRules: async (s, number, body) => forwardSmsViaRules(s, number, body),
      // P1-1（修复轮 2）：透传第 5 参 opts（notify/smsTime 门控由 syncIncrement 组装）
      processSmsCourtLinks: async (smsId, content, deviceId, onArrived, opts) =>
        processSmsCourtLinks(smsId, content, deviceId, onArrived, opts),
      onCourtDocsArrived: (evt) => {
        this.emit('courtDocsArrived', evt);
        if (onDocsArrived) onDocsArrived(evt);
      },
      logError: (msg) => console.error(`[Sync:${this.label}] ${msg}`),
    });
  }

  // ==================== Parsing Functions ====================

  /**
   * Parse ALL call log rows from content query output.
   * @param {string} output
   * @param {string|null} serial 本阶段解析出的 transport serial（写进 device_id 旧列，
   *   与查询命令同源；绝不再用构造期 this.serial——通道切换后那是死通道）。
   * @param {{physical_device_id:string,identity_epoch:number}|null} [canonical]
   *   canonical 两列（T5c-1：batch 走 idx_calls_phys_dedup 跨 transport 折叠）；
   *   legacy 传 null ⇒ 行内不带这两列，database.js 走旧逻辑。
   * @returns {Array<object>} 记录对象；含内部字段 `_rawDate`（设备原始 date epoch
   *   ms 整数，缺/非数字 ⇒ null）：仅供阶段 maxDate 计算，batch 显式列绑定不会入库。
   */
  parseCallLogs(output, serial = this._resolveSerial(), canonical = this._canonicalColumns()) {
    if (!output) return [];
    const records = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const dataStr = line.replace(/^Row: \d+ /, '');
      const parts = dataStr.split(',');
      const logData = {};

      for (const part of parts) {
        if (part.includes('=')) {
          const [k, v] = part.split('=', 2);
          logData[k.trim()] = v.trim();
        }
      }

      // Format time（T7a-sync-cursor：rawDate = 设备原始 date epoch ms，供阶段
      // maxDate 计算；内部字段 `_rawDate` 不入库——database.js 各 batch 显式列绑定）
      let formattedTime = '';
      let rawDate = null;
      if (logData.date) {
        const timestamp = parseInt(logData.date, 10);
        if (!isNaN(timestamp)) {
          rawDate = timestamp;
          formattedTime = new Date(timestamp).toISOString();
        }
      }

      // Format direction
      let direction = '未知';
      if (logData.type) {
        const typeMap = { '1': '呼入', '2': '呼出', '3': '未接', '5': '拒接' };
        direction = typeMap[logData.type] || `其他(${logData.type})`;
      }

      // Format duration
      let formattedDuration = '0:00:00';
      if (logData.duration) {
        const durSeconds = parseInt(logData.duration, 10);
        if (!isNaN(durSeconds)) {
          const m = Math.floor(durSeconds / 60);
          const s = durSeconds % 60;
          const h = Math.floor(m / 60);
          const min = m % 60;
          formattedDuration = `${h}:${min.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
        }
      }

      records.push({
        ...(canonical || {}),
        time: formattedTime || new Date().toISOString(),
        direction,
        number: logData.number || '未知',
        duration: formattedDuration,
        device_id: serial,
        recording_file: null,
        android_id: logData._id || null,
        _rawDate: rawDate,
      });
    }

    return records;
  }

  /**
   * Parse ALL SMS rows from content query output.
   * serial / canonical 含义同 parseCallLogs（同源写入）。
   */
  parseSmsLogs(output, serial = this._resolveSerial(), canonical = this._canonicalColumns()) {
    if (!output) return [];
    const records = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const dataStr = line.replace(/^Row: \d+ /, '');
      const match = dataStr.match(/date=(.*?), type=(.*?), address=(.*?), body=(.*)/);

      if (match) {
        const logData = {
          date: match[1].trim(),
          type: match[2].trim(),
          number: match[3].trim(),
          body: match[4].trim(),
        };

        // Also try to extract _id from the original data string
        const idMatch = dataStr.match(/_id=(\d+)/);
        logData._id = idMatch ? idMatch[1] : null;

        // Format time（_rawDate 语义同 parseCallLogs：内部字段，供阶段 maxDate）
        let formattedTime = '';
        let rawDate = null;
        const timestamp = parseInt(logData.date, 10);
        if (!isNaN(timestamp)) {
          rawDate = timestamp;
          formattedTime = new Date(timestamp).toISOString();
        }

        // Format direction
        const typeMap = { '1': '接收', '2': '发送' };
        const direction = typeMap[logData.type] || `其他(${logData.type})`;

        records.push({
          ...(canonical || {}),
          time: formattedTime || new Date().toISOString(),
          direction,
          number: logData.number || '未知',
          content: logData.body || '',
          device_id: serial,
          android_id: logData._id || null,
          _rawDate: rawDate,
        });
      } else {
        // Fallback: try to parse key=value pairs generically
        const data = {};
        const parts = dataStr.split(', ');
        for (const p of parts) {
          const eqIdx = p.indexOf('=');
          if (eqIdx > 0) {
            data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
          }
        }

        if (data.date && data.address) {
          let formattedTime = '';
          let rawDate = null;
          const timestamp = parseInt(data.date, 10);
          if (!isNaN(timestamp)) {
            rawDate = timestamp;
            formattedTime = new Date(timestamp).toISOString();
          }

          const typeMap = { '1': '接收', '2': '发送' };
          const direction = typeMap[data.type] || `其他(${data.type})`;

          records.push({
            ...(canonical || {}),
            time: formattedTime || new Date().toISOString(),
            direction,
            number: data.address || '未知',
            content: data.body || '',
            device_id: serial,
            android_id: data._id || null,
            _rawDate: rawDate,
          });
        }
      }
    }

    return records;
  }

  /**
   * Parse ALL MMS header rows from content query output.
   * Returns array of { android_id, date, subject, msg_box } objects.
   * （canonical / serial 在 syncMms 的记象构造处盖上，本函数保持纯解析）
   */
  parseMmsLogs(output) {
    if (!output) return [];
    const headers = [];

    for (const line of output.split('\n')) {
      if (!line.startsWith('Row:')) continue;

      const data = {};
      const parts = line.replace(/^Row: \d+ /, '').split(', ');
      for (const p of parts) {
        const eqIdx = p.indexOf('=');
        if (eqIdx > 0) {
          data[p.slice(0, eqIdx).trim()] = p.slice(eqIdx + 1).trim();
        }
      }

      // _rawDate 语义同 parseCallLogs（内部字段，供 syncMms 的阶段 maxDate；
      // 下游 mmsRecords 显式取 h.date 构造，_rawDate 不会进入 addMmsBatch）
      let formattedTime = '';
      let rawDate = null;
      if (data.date) {
        const ts = parseInt(data.date, 10);
        if (!isNaN(ts)) {
          rawDate = ts;
          formattedTime = new Date(ts).toISOString();
        }
      }

      headers.push({
        android_id: data._id || null,
        date: formattedTime,
        subject: data.sub || '',
        msg_box: parseInt(data.msg_box, 10) || 1,
        _rawDate: rawDate,
      });
    }

    return headers;
  }

  /**
   * Tiny async sleep helper
   */
  _sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * T7b-sync-yield：批间让出（**让出语义唯一出处**）。better-sqlite3 是同步 API，
   * 连续批插入之间让事件循环跨一个宏任务（setImmediate），IPC / 定时器得以处理——
   * 渲染层不再假死。纯让出，不引入任何额外延时。
   */
  _yieldToEventLoop() {
    return new Promise((resolve) => setImmediate(resolve));
  }

  /**
   * T7b-sync-yield：批 / 明细循环内 progress 发射的**唯一出口**（限频口径见
   * PROGRESS_THROTTLE_MS 常量，阶段开始处重置 _progressLastEmit）。
   * @param {object} payload 既有字段一个都不能少（phase/current/total/pdfCount/detailFetch）；
   *   被限频吞掉的批次，其 pdfCount 推进顺延到下一帧 / 终帧体现（本就是「已落账」口径）。
   * @param {boolean} [force] true 时无视窗口必发——阶段首帧（total 首次已知）与
   *   终帧（current=total 精确值）：UI 总进度、100% 与完成判定依赖它们。
   * @returns {boolean} 是否真的发出
   */
  _emitThrottledProgress(payload, force = false) {
    const now = this._now();
    if (!force && this._progressLastEmit !== null && now - this._progressLastEmit < PROGRESS_THROTTLE_MS) {
      return false;
    }
    this._progressLastEmit = now;
    this.emit('progress', payload);
    return true;
  }
}

export { SyncManager };
