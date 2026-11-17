/**
 * 设备能力缓存（老机型兼容 L-A，2026-11-12）——进程级单例 + 并发合流。
 *
 * 为什么需要：同一份能力结论有三个消费点（deviceMonitor 自动同步/轮询短路、
 * `device:capabilities` IPC、callAudio 直采闸），逐个各探一遍＝每台设备开机多跑
 * 七八条 adb、且三处结论可能互相打架。本模块让三个消费点共享一次探测：
 *  - 键＝ canonicalId 优先、legacy 回落裸 serial（与 syncProgressKey 同口径，两处
 *    接线都必须先解析 canonical 再进来，保证同机同键）；
 *  - TTL 默认 10 分钟（版本/权限清单重启也不会变，短 TTL 只为「插拔/刷机后尽快翻案」）；
 *  - 同一目标在途合流：并发 get 只发起一次探测；
 *  - **探测失败不落缓存**（假件抛错/超时同样），下一位调用方重新发起；
 *  - **全 unknown 不落缓存**（isAllUnknownCaps）：一次 adb 抖动不得被固化成十分钟
 *    的假化石（红线「unknown 不许永久化」）；
 *  - waitMs 有界等待：热路径（自动同步、直采闸）最多等这么久，超时先按 unknown
 *    走现行路径，探测本身继续完成并回填缓存（副作用不丢）。
 *
 * 判定/文案都不在这里（那是 deviceCompat.ts 的唯一出处）；本文件只管「何时重探」。
 */
import { isAllUnknownCaps, type DeviceCapabilities } from './deviceCompat';

/** 默认 TTL：10 分钟 */
export const COMPAT_CACHE_TTL_MS = 10 * 60_000;

/** 探测函数（生产＝deviceCompatProbe.probeDeviceCapabilities 的偏函数包装；假件随意） */
export type CompatProbeFn = (serial: string) => Promise<DeviceCapabilities | null | undefined>;

export interface CompatCacheGetOptions {
  /** 物理设备 canonical id（优先做键）；legacy 实例传 null */
  target?: string | null;
  /** 当前 transport serial；无 target 时做键，且是探测的实参 */
  serial?: string | null;
  /** true ⇒ 丢弃现有条目重新探测（手动「重新检测能力」入口用；仅在确实起探/合流时丢弃，见 get） */
  refresh?: boolean;
  /** 缓存缺失/需要探测时使用的探测函数；不传 ⇒ 只读缓存 */
  probe?: CompatProbeFn;
  /** 有界等待（ms）：>0 时最多等这么久，超时返回 null（在途探测不打断） */
  waitMs?: number;
}

export class DeviceCompatCache {
  private entries = new Map<string, { capabilities: DeviceCapabilities; atMs: number }>();
  private inflight = new Map<string, Promise<DeviceCapabilities | null>>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(ttlMs: number = COMPAT_CACHE_TTL_MS, now: () => number = () => Date.now()) {
    this.ttlMs = ttlMs;
    this.now = now;
  }

  /** 键：canonical target 优先，回落裸 serial；两者皆空 ⇒ null（无从缓存） */
  static keyOf(target?: string | null, serial?: string | null): string | null {
    const t = typeof target === 'string' ? target.trim() : '';
    if (t) return t;
    const s = typeof serial === 'string' ? serial.trim() : '';
    return s || null;
  }

  /** 同步窥视：仅当存在**新鲜**条目时返回（轮询热路径专用，零等待零 IO） */
  peek(target?: string | null, serial?: string | null): DeviceCapabilities | null {
    const key = DeviceCompatCache.keyOf(target, serial);
    if (!key) return null;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() - entry.atMs >= this.ttlMs) return null;
    return entry.capabilities;
  }

  /** 缓存里是否有在途探测（调用方日志/测试观察用） */
  hasInflight(target?: string | null, serial?: string | null): boolean {
    const key = DeviceCompatCache.keyOf(target, serial);
    return !!key && this.inflight.has(key);
  }

  /**
   * 取能力快照：新鲜缓存直接给；否则（有 probe 时）发起/合流一次探测。
   * refresh=true 丢弃既有条目重探——**仅在确实起探时**丢弃（评审轮 P2：无 serial/
   * 无 probe 时不删条目、回最后已知快照，保活态点「重新检测」不再销毁可用证据）；
   * 若恰有在途则合流到它——并发下宁可共享结果，同样不动既有条目。
   * 返回 null 的三种含义：没缓存又没法探（无 serial/无 probe）、探测失败、
   * waitMs 超时（在途会继续完成并回填）。调用方对 null 一律按 unknown fail-open。
   */
  async get(opts: CompatCacheGetOptions): Promise<DeviceCapabilities | null> {
    const key = DeviceCompatCache.keyOf(opts.target, opts.serial);
    if (!key) return null;

    if (!opts.refresh) {
      const fresh = this.peek(opts.target, opts.serial);
      if (fresh) return fresh;
    }

    let p = this.inflight.get(key);
    if (!p) {
      const serial = typeof opts.serial === 'string' ? opts.serial.trim() : '';
      // 探测必须有真实 transport serial 才能发 adb；没有（保活态）或没带 probe ⇒
      // 只回既有数据（refresh 也不删——删了也起不了探，纯属自毁证据），
      // 绝不拿 canonical 串当 serial。
      if (!serial || typeof opts.probe !== 'function') {
        return this.entries.get(key)?.capabilities ?? null;
      }
      if (opts.refresh) this.entries.delete(key);
      p = this.startProbe(key, serial, opts.probe);
    }

    if (typeof opts.waitMs === 'number' && opts.waitMs > 0) {
      const inFlight = p;
      return new Promise<DeviceCapabilities | null>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve(null); // 超时按 unknown；不取消在途（完成后照常回填）
        }, opts.waitMs);
        inFlight.then(
          (caps) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(caps);
          },
          () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(null);
          },
        );
      });
    }
    return p;
  }

  /**
   * **只读 + 只等**口（L-A 评审轮 P2：直采能力闸 arm 热路径专用）：本方法**绝不发起
   * 新探测**——探测发起权只属于 kick/自动同步/IPC 三个消费点（任务书只授权 arm
   * 「await 该 serial 的在途探针 ≤2s」）。三种返回：
   *  - 新鲜快照 ⇒ 立即给（零等待零 adb）；
   *  - 无快照但有在途 ⇒ 最多等 waitMs 吃它的结果（超时 null；不取消在途，照常回填）；
   *  - 无快照且无在途 ⇒ **立即 null**（unknown fail-open），绝不空等、绝不烧 adb。
   * 过期条目按「无快照」处理（宁吃 unknown 不吃旧化石，与 peek 同口径）。
   */
  async waitInflight(
    target?: string | null,
    serial?: string | null,
    waitMs: number = 2000,
  ): Promise<DeviceCapabilities | null> {
    const key = DeviceCompatCache.keyOf(target, serial);
    if (!key) return null;
    const fresh = this.peek(target, serial);
    if (fresh) return fresh;
    const p = this.inflight.get(key);
    if (!p) return null;
    return new Promise<DeviceCapabilities | null>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(null); // 超时按 unknown；在途不打断
      }, Math.max(0, waitMs));
      p.then(
        (caps) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(caps);
        },
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  /** 发起一次探测并登记在途；成功且非全 unknown 才落缓存（见文件头纪律） */
  private startProbe(key: string, serial: string, probe: CompatProbeFn): Promise<DeviceCapabilities | null> {
    // 自引用盒：finally 里要比对在途登记是否仍是「本路」（refresh 竞争下可能已被
    // 更新的一路替换）。用对象盒而非 let——异步体可能在赋值完成前同步进入 finally，
    // 直接引用未初始化局部会被 tsc 判「使用前未赋值」（真缺陷面：探针秒回时同样竞态）。
    const box: { promise: Promise<DeviceCapabilities | null> } = {
      promise: Promise.resolve(null),
    };
    box.promise = (async (): Promise<DeviceCapabilities | null> => {
      try {
        const caps = await probe(serial);
        if (!caps || typeof caps !== 'object') return null; // 探测失败：不落缓存，下轮重试
        if (isAllUnknownCaps(caps)) return null; // 全 unknown：不落，防假化石
        this.entries.set(key, { capabilities: caps, atMs: this.now() });
        return caps;
      } catch {
        return null; // 假件/适配器抛错同样视同探测失败
      } finally {
        // 只清自己这一路（refresh 竞争下可能已有更新的在途）
        if (this.inflight.get(key) === box.promise) this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, box.promise);
    return box.promise;
  }
}

/* ==================== 进程级单例 ==================== */

let shared: DeviceCompatCache | null = null;

/**
 * 生产唯一入口：deviceMonitor（经 main.js 接线）、device:capabilities IPC、
 * callAudio 直采闸共用这一个实例 ⇒ 同机一次探测。单测请 new 私有实例注入，
 * 绝不在测试里碰这里（跨例污染缓存＝时序炸弹）。
 */
export function getSharedCompatCache(): DeviceCompatCache {
  if (!shared) shared = new DeviceCompatCache();
  return shared;
}

/** 仅供排障/重连场景强制清空（当前零调用方；留最小口防“只能重启”） */
export function resetSharedCompatCache(): void {
  shared = null;
}
