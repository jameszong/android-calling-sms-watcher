/**
 * 通话录音的路径与命名（纯函数，IO 判定通过注入的 `exists` 回调完成）。
 *
 * 两条硬规则：
 *  - 目录按 **设备名 / 日期** 分层：多手机场景下不同设备的录音不得混在同一层，
 *    否则同名文件互相覆盖、也无法按设备核对证据来源。
 *  - 文件名过 `sanitizePathSegment`（Windows 非法字符、长名截断），
 *    重名追加 `_2/_3`，沿用项目既有约定。
 */
import path from 'node:path';
import { sanitizePathSegment } from '../pathUtil';

/** scrcpy 可执行文件名（按平台） */
export function scrcpyBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'scrcpy.exe' : 'scrcpy';
}

export interface ScrcpyResolveInput {
  /** settings 里用户手填的绝对路径（最高优先） */
  configuredPath?: string;
  /** 打包态：process.resourcesPath */
  resourcesPath?: string;
  /** 开发态：应用根目录 */
  appRoot?: string;
  platform?: NodeJS.Platform;
  /** 注入存在性判定，便于单测 */
  exists?: (p: string) => boolean;
}

export type ScrcpySource = 'settings' | 'packaged' | 'repo' | 'none';

export interface ScrcpyResolution {
  exe: string | null;
  source: ScrcpySource;
  /** 找过的候选路径，错误提示要能告诉用户该把文件放哪 */
  tried: string[];
}

/**
 * 解析顺序：settings → 打包 resources/scrcpy → 仓库 resources/scrcpy → 无。
 * 找不到不是错误，而是 `unavailable` 状态（模块必须继续可运行、可自诊断）。
 */
export function resolveScrcpy(input: ScrcpyResolveInput): ScrcpyResolution {
  const { configuredPath, resourcesPath, appRoot, platform = process.platform } = input;
  const bin = scrcpyBinaryName(platform);
  const tried: string[] = [];
  const exists = input.exists ?? (() => false);
  const push = (p: string | undefined, source: ScrcpySource): ScrcpyResolution | null => {
    if (!p) return null;
    tried.push(p);
    return exists(p) ? { exe: p, source, tried } : null;
  };
  const candidates: Array<ScrcpyResolution | null> = [
    // 用户可以直接指向 exe，也可以指目录
    configuredPath
      ? (() => {
          const asDir = path.join(configuredPath, bin);
          tried.push(asDir);
          if (exists(asDir)) return { exe: asDir, source: 'settings' as const, tried };
          tried.push(configuredPath);
          return exists(configuredPath)
            ? { exe: configuredPath, source: 'settings' as const, tried }
            : null;
        })()
      : null,
    push(resourcesPath ? path.join(resourcesPath, 'scrcpy', bin) : undefined, 'packaged'),
    push(resourcesPath ? path.join(resourcesPath, bin) : undefined, 'packaged'),
    push(appRoot ? path.join(appRoot, 'resources', 'scrcpy', bin) : undefined, 'repo'),
    push(appRoot ? path.join(appRoot, 'resources', 'scrcpy', `scrcpy-win64-v4.1`, bin) : undefined, 'repo'),
  ];
  for (const c of candidates) if (c) return { ...c, tried };
  return { exe: null, source: 'none', tried };
}

/** 两位补零 */
function pad(n: number): string {
  return String(n).padStart(2, '0');
}

export interface LocalStamp {
  dateDir: string;
  timeStr: string;
}

/** 用本地时区生成目录名与时间串（跨零点的通话按开始时间归档，便于与话单对齐） */
export function localStamp(ms: number): LocalStamp {
  const d = new Date(ms);
  return {
    dateDir: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    timeStr: `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
  };
}

export interface NameInput {
  /** 话单号码；未知/隐藏号传 '' */
  number: string | null | undefined;
  /** in | out | missed */
  direction: string | null | undefined;
  startMs: number;
  /**
   * 录音覆盖范围标（写进文件名）。
   *
   * **新数据一律不传**：声道形态要等封存后实测才知道（本机 HAL 会在同一条 voice-call
   * 里分好 L=我方/R=对方，也可能两声道同源），采集起点就写“仅对端”是错的推定。
   * 覆盖范围的唯一事实源是 `integrity.coverage` + `integrity.selfBleedSuspected` 与 UI 徽标。
   * 保留本参数只为让**存量文件**（名字里带 `_仅对端` / `_双方混音未验证`）在号码回填改名时
   * 不把已有的覆盖标弄丢。
   */
  coverageTag?: string;
}

/** 不含扩展名的基名，例：`143012_02112368_in` */
export function baseFileName({ number, direction, startMs, coverageTag }: NameInput): string {
  const { timeStr } = localStamp(startMs);
  const num = sanitizePathSegment((number || '').replace(/[^\d+\-]/g, '') || '未知号码');
  const dir = ['in', 'out', 'missed'].includes(String(direction)) ? String(direction) : '未知';
  const tag = coverageTag ? `_${sanitizePathSegment(coverageTag)}` : '';
  return `${timeStr}_${num}_${dir}${tag}`;
}

export interface RecordingPaths {
  /** <root>/<设备名>/<日期>/ */
  dir: string;
  /** scrcpy 直写的原始件（采集完成后会被回填头并改名/保留） */
  rawPath: string;
  /** 16k 单声道主档 */
  masterPath: string;
  /** 采集途中的临时文件，进程被杀时数据仍在，封存后删除 */
  tmpPath: string;
}

/**
 * 生成一次采集的全部落盘路径。
 * @param exists 用于重名避让的判定（注入以便单测）
 */
export function buildRecordingPaths(
  rootDir: string,
  deviceName: string | null | undefined,
  info: NameInput,
  exists: (p: string) => boolean = () => false,
): RecordingPaths {
  const { dateDir } = localStamp(info.startMs);
  const device = sanitizePathSegment(deviceName || '未命名设备');
  const dir = path.join(rootDir, device, dateDir);
  let base = baseFileName(info);
  // 重名避让：同一秒内对同一号码重复触发时追加 _2/_3
  for (let n = 2; exists(path.join(dir, `${base}.wav`)); n++) {
    base = `${baseFileName(info)}_${n}`;
  }
  return {
    dir,
    rawPath: path.join(dir, `${base}.raw.wav`),
    masterPath: path.join(dir, `${base}.wav`),
    tmpPath: path.join(dir, `${base}.capturing.wav`),
  };
}

/* ==================== D7-6 断连重启的分段命名（纯函数） ====================
 * 编号约定：**段 1 永远占用既有基名**（`<base>.raw.wav` / `<base>.capturing.wav`），
 * 段 n≥2 才插 `.seg<n>` 中缀。这样单段录音（未发生重启）的路径与命名与 D7-6 之前
 * 逐字节一致，purge/改名/证据链的既有语义零变化；分段只在真实发生时才出现。
 */

/** 段 n（n≥2）的采集中临时件路径；n<2 直接返回原 tmpPath（段 1 语义） */
export function segmentTmpPath(baseTmpPath: string, n: number): string {
  if (n < 2) return baseTmpPath;
  return baseTmpPath.replace(/\.capturing\.wav$/, `.seg${n}.capturing.wav`);
}

/** 段 n（n≥2）的原始件路径；n<2 直接返回原 rawPath（段 1 语义） */
export function segmentRawPath(baseRawPath: string, n: number): string {
  if (n < 2) return baseRawPath;
  return baseRawPath.replace(/\.raw\.wav$/, `.seg${n}.raw.wav`);
}

/**
 * 由任一分段件路径反推主档路径（启动恢复面只有 raw_path 列可依据时用）：
 * 剥掉 `.segN` 中缀与 `.capturing/.raw` 尾缀，补 `.wav`。
 * 例：`x.seg3.capturing.wav` / `x.seg2.raw.wav` / `x.raw.wav` → `x.wav`。
 */
export function masterPathOfPiece(piecePath: string): string {
  const noInfix = piecePath.replace(/\.seg\d+(?=\.(?:capturing|raw)\.wav$)/, '');
  return noInfix.replace(/\.(?:capturing|raw)\.wav$/, '.wav');
}

/**
 * MIC 兜底伴生件路径：`uplinkMode='mic-fallback'` 时封存产出的独立我方声文件
 * （`<主档基名（剥旧覆盖标）>_我方MIC.wav`，命名规则与 S23 之前封存点逐字一致）。
 *
 * **单一出处**（CLAUDE.md 硬要求）：封存写盘点、号码回填改名点、物理删除点三处共用
 * 这一条式，不得在别处再抄字面量。改名/删除在账本（integrity.micFilePath）之外
 * 需要按主档名反推伴生名时，必须走本函数——旧主档名可能带覆盖标尾缀，
 * 直接用 `\.wav$` 替换会推出不存在的 `..._仅对端_我方MIC.wav`，等于没删。
 */
export function micPathOf(masterPath: string): string {
  return masterPath.replace(/(_仅对端|_双方混音未验证|_仅对端或我方)?\.wav$/, '_我方MIC.wav');
}
