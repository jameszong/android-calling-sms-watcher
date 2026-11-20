/**
 * MIUI 自动录音导入编排（老机型兼容 M1，2026-11-12）。
 *
 * 一趟扫描的状态机：`ls` 列表 → 第一道闸（remotePath|size|mtime 已导入 ⇒ 跳过，不拉取）
 * → `adb pull` 到本机导入目录 → SHA-256 → 第二道闸（同 sha 已存在 ⇒ 跳过并**回收自己刚拉的副本**）
 * → `probeMp3` 实测元数据 → `findCallIdNear` 关联话单（可空）→ `insertImportedRecording` 落一行
 * `audio_source='miui-builtin'` 的独立记录。
 *
 * 纪律（与任务红线逐条对应）：
 *  - **只读设备**：全程只有 ls/stat/pull，不删/不移/不改设备文件，不碰 MIUI 设置，不 root；
 *  - **失败不上抛**：单文件失败记 errors 继续下一个；整轮异常收敛进 lastError——
 *    调用点在通话结束/设备接入的**热路径**上，绝不许把 rejection 抛回 main.js；
 *  - **并发去重**：同一 serial 的扫描 in-flight 合流（通话结束与接入回填同时触发只跑一趟）；
 *  - **本地文件**：导入目录在录音根之下；重名 `_2/_3` 避让，**永不覆盖**已有文件；
 *    只有本编排**刚拉起**的重复副本才删除（自己的临时件，非用户既有文件）；
 *  - 零出站网络、零第三方依赖（帧头探测＝miuiRecorder.probeMp3 纯函数）。
 *
 * 生产装配在 bootstrap.ts；本模块所有 IO 经 deps 注入，单测零真实设备/文件系统/DB。
 */
import path from 'node:path';
import { sanitizePathSegment } from '../pathUtil';
import {
  listMiuiRecordings,
  parseMiuiRecordingName,
  probeMp3,
  type MiuiRunAdb,
} from './miuiRecorder';
import type { CallRecordingIntegrity } from '../db/types';
import type { InsertImportedInput } from '../db/callRecordingService';

/** 通话结束后延迟扫描的缺省等待：MIUI 落盘有几秒延迟，立刻 ls 会扑空 */
export const MIUI_SCAN_DELAY_MS = 2000;
/**
 * 挂机后有界重试计划（N2，2026-11-18）：单次 2s 扫描覆盖不了 MIUI 落盘抖动——
 * 第一通录音实测要等到第二通挂机才入库（落盘晚于 2s 窗口即错过，旧代码无第二次机会）。
 * 五档约 5 分钟内共扫 5 次；**不是常驻轮询**（避免 adb 风暴），重试上限固定。
 */
export const MIUI_SCAN_RETRY_DELAYS_MS = [2000, 15000, 45000, 120000, 300000] as const;
/** 单轮摘要里 errors 的呈现上限（目录异常 huge 时防内存/IPC 载荷失控；计数不截断） */
export const MIUI_SCAN_ERROR_CAP = 20;

export interface MiuiScanSummary {
  /** ls 列出的 .mp3 总数（含跳过的） */
  scanned: number;
  imported: number;
  skipped: number;
  /** pull/解析/入库失败明细（≤MIUI_SCAN_ERROR_CAP 条） */
  errors: string[];
  /** 失败计数全量（errors 被截断时如实说明还有多少条没展示） */
  errorCount: number;
  /** 开关关闭：本轮零触设备 */
  disabled?: boolean;
  /** 设备端无 MIUI 录音目录（未开自动录音/非 MIUI 机型） */
  dirMissing?: boolean;
  /** adb 层不可达（没连上手机），与「无目录」分报 */
  deviceUnreachable?: boolean;
}

export interface MiuiImportStateView {
  lastScanAt: number | null;
  importedCount: number;
  lastError: string | null;
}

export interface MiuiImportDeps {
  /** 设备 shell 只读命令（ls/stat）；生产＝bootstrap 的 adbShell 适配器 */
  runAdb: MiuiRunAdb;
  /** adb pull（生产绑 spawn 参数数组直传，见 miuiRecorder.pullMiuiRecording） */
  pull(serial: string, remotePath: string, localPath: string): Promise<{ ok: boolean; error?: string }>;
  readFile(p: string): Promise<Buffer>;
  exists(p: string): boolean;
  mkdir(p: string): void;
  /** 删除**本编排刚拉起**的副本（幂等吞错）；设备端文件绝不经过这个口子 */
  rmQuiet(p: string): void;
  /** 导入根目录（生产＝录音根 + '/miui-import'，每轮现读以跟随设置变化） */
  importRoot(): string;
  /** 裸键 miuiImportEnabled 读法（缺省 true，'false'/'0' 关） */
  isEnabled(): boolean;
  /** 第一道闸：该设备已导入件的设备端三元组集合 */
  listImportedKeys(serial: string): Set<string>;
  /** 第二道闸只读预检：sha 已有行 ⇒ 返回既有 id（不为负，如实标 skipped） */
  findExistingIdBySha(sha: string): number | null;
  insert(input: InsertImportedInput): number;
  /**
   * N1（2026-11-18）：一件录音**真正插入**且 probe 非 null（可播、可转写）后回调。
   * 生产装配 = `queue?.enqueue(id)`：MIUI 导入行由此接入 ASR 自动转写链（此前
   * 导入成功后无人叫醒队列，新机首启后导入件只能等重启/手动转写）。
   * 可选：未注入 = 只导入不唤醒（向后兼容）。抛错由编排层吞掉记 log，不影响导入。
   */
  onImported?(id: number): void;
  findCallId(args: {
    device_id: string;
    number: string | null;
    timeLike: string;
    call_start_ms: number;
  }): number | null;
  sha256(buf: Buffer): string;
  deviceName(serial: string): string | null;
  now(): number;
  nowIso(): string;
  log(msg: string): void;
  /**
   * unref 定时器（生产注入见 bootstrap）：延迟扫描不得吊住退出。
   * N2 起允许返回取消函数（生产 = `() => clearTimeout(t)`）——scheduleScanPlan 靠它
   * 在同 serial 重排时取消旧 plan 未触发的档；不返回 = 该档不可取消（向后兼容旧假件）。
   */
  setTimer(ms: number, run: () => void): void | (() => void);
  /**
   * 音频源单源裁决（2026-11-20）：**每档触发前**问一次「这台设备此刻该不该扫文件源」。
   * 生产 = bootstrap 适配器（peek 能力缓存 → audioSourcePolicy.shouldUseFileSource）。
   * 未注入 = 逐档放行（向后兼容，与接策略前逐果等价）；判定自身抛错 ⇒ 该档跳过不扫
   * （宁可漏扫一趟也不许把异常炸回定时器回调栈——与 scan 的 .catch 兜底同一纪律）。
   * 只拦自动计划；手动 callAudioMiuiScanNow 走 scan() 不经本判定（用户显式入口）。
   */
  shouldUseFileSource?(serial: string, force: boolean): boolean;
}

const EMPTY_STATE: MiuiImportStateView = { lastScanAt: null, importedCount: 0, lastError: null };

export class MiuiImportService {
  private readonly inFlight = new Map<string, Promise<MiuiScanSummary>>();
  private readonly states = new Map<string, MiuiImportStateView>();
  /** N2：每 serial 在途重试计划的取消函数集（setTimer 不返回 cancel 的档记 null 占位） */
  private readonly scanPlans = new Map<string, Array<(() => void) | null>>();

  constructor(private readonly deps: MiuiImportDeps) {}

  /**
   * 延迟一趟扫描（通话结束/设备接入用）。不 await、不抛：热路径只负责“约一下”。
   * 同 serial 多次排队不去重——in-flight 合流会兜住重叠期，纯排队浪费的只是几次空 ls。
   */
  scheduleScan(serial: string, delayMs: number = MIUI_SCAN_DELAY_MS): void {
    if (!serial) return;
    try {
      this.deps.setTimer(delayMs, () => {
        // 评审 P1-2：scanOnce 外层 catch 之后仍剩一条能出栈的路径——记账 finally 自己抛
        // （deps.now 炸的极端场景）。这里曾是裸 `void` 前缀直调 scan（不挂 .catch），rejection
        // 无人认领＝主进程 unhandledRejection。补 .catch 兜底：只记 log，log 再抛也吞掉，
        // 绝不把异常送回定时器回调栈（热路径纪律的同一条红线）。
        this.scan(serial).catch((e) => {
          try {
            this.deps.log(`扫描兜底异常（${serial}）：${e instanceof Error ? e.message : String(e)}`);
          } catch {
            /* 吞错：兜底路径本身不得再抛 */
          }
        });
      });
    } catch (e) {
      this.deps.log(`延迟扫描排期失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * N2（2026-11-18）：挂机后有界重试——按 `MIUI_SCAN_RETRY_DELAYS_MS` 五档排期 scan。
   * 语义与 scheduleScan 同族（只约不跑、不抛、热路径纪律），差异只在排多档：
   *  - 同 serial 新 plan 先取消旧 plan 未触发的档（重挂/重连不叠扫）；
   *  - 各档独立触发，**不依赖前一档结果**（空目录也要继续等后面几档——落盘晚于 2s
   *    正是本计划要兜底的事故形态）；
   *  - 触发点复用 scheduleScan 的同一条「scan + .catch 兜底」路径，异常纪律不变。
   * 单源裁决（2026-11-20）：opts.force=true 表示「本次直采刚失败」的回落排期——
   * 逐档触发前把它透传给 deps.shouldUseFileSource 判定（无该端口 ⇒ 逐档放行）。
   */
  scheduleScanPlan(serial: string, opts?: { force?: boolean }): void {
    if (!serial) return;
    const force = opts?.force === true;
    // 取消旧 plan：拿得到 cancel 的档撤掉；拿不到 cancel 的旧假件档自然到时触发
    // （幂等闸与 in-flight 合流兜住重复扫描，代价只是几次空 ls）
    const old = this.scanPlans.get(serial);
    if (old) {
      for (const cancel of old) {
        try {
          cancel?.();
        } catch {
          /* 吞错：取消失败不许影响新 plan 排期 */
        }
      }
    }
    const cancels: Array<(() => void) | null> = [];
    for (const ms of MIUI_SCAN_RETRY_DELAYS_MS) {
      try {
        const cancel = this.deps.setTimer(ms, () => {
          // 单源裁决：每档触发时按**那一刻**的能力快照再问一次（5 分钟内设备
          // 可能换绑/重探，排期时的结论不能一路用到底）。未注入=放行（兼容）。
          if (this.deps.shouldUseFileSource) {
            let allow = false;
            try {
              allow = this.deps.shouldUseFileSource(serial, force) === true;
            } catch (e) {
              allow = false;
              try {
                this.deps.log(`音频源判定异常，跳过本档（${serial}，${ms}ms）：${e instanceof Error ? e.message : String(e)}`);
              } catch {
                /* 吞错：log 再抛也不许炸出栈 */
              }
            }
            if (!allow) return;
          }
          this.scan(serial).catch((e) => {
            try {
              this.deps.log(`重试扫描兜底异常（${serial}）：${e instanceof Error ? e.message : String(e)}`);
            } catch {
              /* 吞错：兜底路径本身不得再抛 */
            }
          });
        });
        cancels.push(typeof cancel === 'function' ? cancel : null);
      } catch (e) {
        cancels.push(null);
        this.deps.log(`重试扫描排期失败（${ms}ms 档）：${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.scanPlans.set(serial, cancels);
  }

  /** 同 serial 合流：在途扫描未结束时，第二调用方拿同一结果，绝不并发起两趟 pull */
  scan(serial: string): Promise<MiuiScanSummary> {
    if (!serial) {
      return Promise.resolve(this.blankSummary('serial 为空'));
    }
    const running = this.inFlight.get(serial);
    if (running) return running;
    const p = this.scanOnce(serial).finally(() => {
      this.inFlight.delete(serial);
    });
    this.inFlight.set(serial, p);
    return p;
  }

  stateOf(serial: string): MiuiImportStateView {
    const s = serial ? this.states.get(serial) : undefined;
    return s ? { ...s } : { ...EMPTY_STATE };
  }

  private blankSummary(note?: string): MiuiScanSummary {
    const errors = note ? [note] : [];
    return { scanned: 0, imported: 0, skipped: 0, errors, errorCount: errors.length };
  }

  private async scanOnce(serial: string): Promise<MiuiScanSummary> {
    const summary = this.blankSummary();
    const d = this.deps;
    const pushErr = (m: string): void => {
      summary.errorCount++;
      if (summary.errors.length < MIUI_SCAN_ERROR_CAP) summary.errors.push(m);
    };
    try {
      if (!d.isEnabled()) {
        summary.disabled = true;
        return summary;
      }
      let known: Set<string>;
      try {
        known = d.listImportedKeys(serial);
      } catch (e) {
        pushErr(`读取已导入清单失败：${e instanceof Error ? e.message : String(e)}`);
        return summary;
      }
      let list;
      try {
        list = await listMiuiRecordings(serial, d.runAdb);
      } catch (e) {
        pushErr(`列目录异常：${e instanceof Error ? e.message : String(e)}`);
        return summary;
      }
      for (const msg of list.errors) pushErr(msg);
      if (list.deviceUnreachable) {
        summary.deviceUnreachable = true;
        return summary;
      }
      if (list.dirMissing) {
        summary.dirMissing = true;
        return summary;
      }
      summary.scanned = list.files.length;
      if (!list.files.length) return summary;

      const importDir = d.importRoot();
      let dirEnsured = false;
      for (const f of list.files) {
        const name = path.posix.basename(f.remotePath);
        const tripleKey = `${f.remotePath}|${f.sizeBytes}|${f.mtimeMs}`;
        if (known.has(tripleKey)) {
          summary.skipped++;
          continue;
        }
        const info = parseMiuiRecordingName(name);
        if (!info) {
          summary.skipped++;
          pushErr(`文件名无法解析（跳过）：${name}`);
          continue;
        }
        // 评审 P2（第 7 条）：pull 成功后任何一步抛错（readFile/sha256/insert），本轮刚拉的
        // 本地副本必须回收——否则无主 _2/_3 孤儿每轮重扫再积一个。localPulled 只认
        // 「本轮自己拉下来的那个路径」，既有文件与上轮导入件绝不经过这个口子。
        let localPulled = false;
        let localPath = '';
        try {
          if (!dirEnsured) {
            d.mkdir(importDir);
            dirEnsured = true;
          }
          localPath = this.uniqueLocalPath(importDir, name);
          const pullRes = await d.pull(serial, f.remotePath, localPath);
          if (!pullRes.ok) {
            pushErr(`拉取失败（${name}）：${pullRes.error ?? '未知原因'}`);
            continue;
          }
          localPulled = true;
          const buf = await d.readFile(localPath);
          const sha = d.sha256(buf);
          const dupId = d.findExistingIdBySha(sha);
          if (dupId !== null) {
            // 同内容已入库（设备端改名/复制的兜底闸）：回收的只能是本轮刚拉的副本
            summary.skipped++;
            d.rmQuiet(localPath);
            continue;
          }
          const probe = probeMp3(buf);
          // 评审 P1-3：probe 不出 ⇒ insertImportedRecording 落 status='failed'（不可播），
          // 但行与本地副本保留——设备端三元组进第一道闸（坏件不逐轮重拉重算哈希）、
          // sha/尺寸/path 留作证据与 M2 手工排查线索。文案单一出处仍在本文件。
          if (!probe) pushErr(`MP3 帧头解析失败（status=failed 入库，不可播）：${name}`);
          let callId: number | null = null;
          try {
            callId = d.findCallId({
              device_id: serial,
              number: info.number,
              // 尽力给 ISO 串：calls.time 带毫秒+Z，秒级文件名串到不了等值分支，
              // 真判据是 call_start_ms 锚定的 ±60s 最近决断窗（findCallIdNear 第 3 级）
              timeLike: new Date(info.startMs).toISOString(),
              call_start_ms: info.startMs,
            });
          } catch (e) {
            pushErr(`话单关联异常（不阻断导入）：${name}：${e instanceof Error ? e.message : String(e)}`);
          }
          const integrity: CallRecordingIntegrity = {
            source: 'miui-builtin',
            remotePath: f.remotePath,
            remoteSize: f.sizeBytes,
            remoteMtimeMs: f.mtimeMs,
            contact: info.contact,
            format: 'mp3',
            bitrateKbps: probe?.bitrateKbps,
            durationSec: probe?.durationSec,
            importedAt: d.nowIso(),
            note: '单声道系统录音，无法按声道区分说话人',
            probeFailed: probe ? undefined : true,
          };
          const input: InsertImportedInput = {
            device_serial: serial,
            device_name: d.deviceName(serial),
            number: info.number,
            direction: null,
            call_start_ms: info.startMs,
            call_end_ms: probe ? info.startMs + Math.round(probe.durationSec * 1000) : null,
            captured_sec: probe?.durationSec ?? null,
            master_path: localPath,
            master_size: buf.length,
            master_sha256: sha,
            sample_rate: probe?.sampleRate ?? null,
            channels: probe?.channels ?? null,
            // 评审 P2（第 3 条后半）：probeMp3 实测的「末尾帧不完整」透传到 truncated 列，
            // 不再由 INSERT 硬编码 0（probe 不出时无实测可依 ⇒ false，不猜）
            truncated: probe?.truncated === true,
            integrity,
            call_id: callId,
          };
          const insertedId = d.insert(input);
          known.add(tripleKey);
          summary.imported++;
          // N1：真正插入且 probe 非 null（可播、送得动转写）才叫醒 ASR 链。
          // sha 命中/跳过路径根本到不了这里；probeFailed 坏件虽入库但不可播，
          // 唤醒来也只会落一条 failed 记录——不如不唤（判据单一出处＝probe 存在性）。
          if (probe && d.onImported) {
            try {
              d.onImported(insertedId);
            } catch (e) {
              // 吞错：唤醒失败（队列炸了）不许把已成型的导入结果炸回去
              this.deps.log(`导入后唤醒失败（不影响导入）：${e instanceof Error ? e.message : String(e)}`);
            }
          }
        } catch (e) {
          // 本轮已拉下副本后抛错 ⇒ 回收（见上方 localPulled 注）；回收失败不掩盖原始错误
          if (localPulled && localPath) d.rmQuiet(localPath);
          pushErr(`导入失败（${name}）：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return summary;
    } catch (e) {
      // 评审 P1-2：骨架此前只有分段 catch（isEnabled/listImportedKeys/list/importRoot 等
      // 未逐段包住的步一旦抛错就直接出栈），scheduleScan 的 void 调用会收到 rejection。
      // 外层统一收敛：pushErr 记账后 return summary——scanOnce 对「try 块内的抛错」
      // 永不 reject（记账 finally 自身抛出的极端情况由 scheduleScan 的 .catch 兜底）。
      pushErr(`扫描异常：${e instanceof Error ? e.message : String(e)}`);
      return summary;
    } finally {
      // 记账放 finally：异常出栈也要留下「这轮干了什么/错在哪」，供 IPC state 面回显
      const st = this.states.get(serial) ?? { ...EMPTY_STATE };
      st.lastScanAt = d.now();
      st.importedCount += summary.imported;
      st.lastError = summary.errors[0] ?? null;
      this.states.set(serial, st);
    }
  }

  /**
   * 重名避让 _2/_3：**只在不存在的路径上落文件**，绝不覆盖（含历史导入件与用户手放文件）。
   * 评审 P2（第 6 条）：旧实现在 _99 用尽后**裸返回** `${safe}_x.mp3` 不做 exists 检查——
   * 该文件若已存在就是覆盖，违反「永不覆盖」纪律。现在 `_x/_x2.._x50` 档同样逐档检查，
   * 全部撞满则显式抛错（由 per-file catch 收敛成一条导入失败记录）：宁可这一件不导入，
   * 也不许把一个可能已有内容的路径抢过来。
   */
  private uniqueLocalPath(dir: string, remoteName: string): string {
    const ext = path.extname(remoteName) || '.mp3';
    const stem = path.basename(remoteName, path.extname(remoteName));
    const safe = sanitizePathSegment(stem) || 'miui-rec';
    const cands: string[] = [path.join(dir, `${safe}${ext}`)];
    for (let i = 2; i < 100; i++) cands.push(path.join(dir, `${safe}_${i}${ext}`));
    for (let j = 1; j <= 50; j++) {
      cands.push(path.join(dir, j === 1 ? `${safe}_x${ext}` : `${safe}_x${j}${ext}`));
    }
    for (const cand of cands) {
      if (!this.deps.exists(cand)) return cand;
    }
    throw new Error(
      `导入目录重名溢出（${cands.length} 个候选槽全部已存在），拒绝覆盖：${remoteName}`,
    );
  }
}
