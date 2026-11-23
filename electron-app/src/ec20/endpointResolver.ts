/**
 * endpointResolver：EC20 音频端点四级解析（S1-4）。纯函数 + 注入快照，
 * 不读真实注册表——S3 真机枚举出的快照形状由本文件消费。
 *
 * 链路（Windows，Quectel EC20 复合设备）：
 *   AT 口 pnpId：  USB\VID_2C7C&PID_0125&MI_02\<inst>     （AT/PPP 命令口）
 *   同级音频口：    USB\VID_2C7C&PID_0125&MI_05\<inst>     （UAC 音频，固定 MI_05）
 *   → Enum\USB\<audioPnpId> 的 ContainerID
 *   → Enum\SWD\MMDEVAPI\<devId> 中 ContainerID 相同的 SWD 设备
 *   → WASAPI 端点列表中 containerId 相同且 state=active 的端点 GUID
 *
 * 纪律：歧义（同容器多个 active render）与幽灵（只有 unplugged/disabled）都
 * **拒绝并返回 typed 诊断**——绝不猜一个端点给上层（接错声卡的代价比没接上高）。
 */

/** 注入的注册表/端点快照（S3 真机或测试 fixture 产出） */
export interface RegistrySnapshot {
  /** Enum\USB 子键：pnpId（大写规范化）→ ContainerID GUID 字符串 */
  usbContainers: Record<string, string>;
  /** Enum\SWD\MMDEVAPI 子键：SWD 设备实例 id（大写规范化）→ ContainerID */
  swdContainers: Record<string, string>;
  /** WASAPI 端点枚举（含 render/capture 两向） */
  wasapiEndpoints: WasapiEndpoint[];
}

export interface WasapiEndpoint {
  guid: string;
  containerId: string;
  friendlyName: string;
  /** active=在用；unplugged/disabled/notpresent=幽灵（一律过滤） */
  state: 'active' | 'unplugged' | 'disabled' | 'notpresent';
  flow: 'render' | 'capture';
}

export type RejectReason =
  | 'bad-at-pnpid'
  | 'no-audio-interface'
  | 'no-mmdevapi'
  | 'no-render-endpoint'
  | 'ghost-only'
  | 'ambiguous';

export type EndpointResolution =
  | {
      status: 'resolved';
      audioPnpId: string;
      containerId: string;
      renderGuid: string;
      /** 有 capture 端点时给出（双向桥需要）；无则为 null 不阻塞 */
      captureGuid: string | null;
    }
  | {
      status: 'rejected';
      reason: RejectReason;
      /** 诊断信息：解析走到哪一步、各步拿到什么（上层展示/日志） */
      diagnostics: {
        atPnpId: string;
        audioPnpId?: string;
        containerId?: string;
        candidates?: number;
      };
    };

/** pnpId 规范化：正斜杠→反斜杠、统一大写（注册表快照查询口径） */
function normPnp(p: string): string {
  return p.replaceAll('/', '\\').toUpperCase();
}

/** EC20 的 UAC 音频接口号（Quectel 复合设备固定 MI_05） */
const AUDIO_MI = '05';

interface PnpIdParts {
  /** 最后一个 `\` 之前：`USB\VID_2C7C&PID_0125&MI_02` */
  interfaceKey: string;
  /** 最后一个 `\` 之后：`6&2F0C1ABC&0&0002`（设备实例路径） */
  instance: string;
}

function splitPnpId(pnpId: string): PnpIdParts | null {
  const i = pnpId.lastIndexOf('\\');
  if (i <= 0 || i === pnpId.length - 1) return null;
  return { interfaceKey: pnpId.slice(0, i), instance: pnpId.slice(i + 1) };
}

/**
 * 由 AT 口 pnpId 推导同级音频口（MI_05）的**接口键**（不含实例路径）。
 *
 * 为什么不能简单把 `&MI_02` 换成 `&MI_05` 再拼原实例：Windows 复合设备每个
 * 接口的实例路径不同（实测模板：AT 口 `6&2F0C1ABC&0&0002`，音频口
 * `6&2F0C1ABC&0&0005`），直接拼会永远查不到。正确做法的两步在
 * resolveEc20AudioEndpoint 里：接口键换 MI_05 + 父实例前缀（剥掉尾部 `&000N`）。
 * 无 `&MI_xx` 段 → null（不是复合设备形态，不可能有 UAC 接口）。
 */
export function deriveAudioInterfaceBase(atPnpId: string): string | null {
  const parts = splitPnpId(atPnpId.replaceAll('/', '\\'));
  if (!parts || !/&MI_\d{2}$/i.test(parts.interfaceKey)) return null;
  return parts.interfaceKey.replace(/&MI_\d{2}$/i, `&MI_${AUDIO_MI}`).toUpperCase();
}

/** 父实例前缀：剥掉 Windows 接口实例尾部的 `&000N`（接口序号），只留父设备 hash 段 */
function parentInstancePrefix(instance: string): string {
  return instance.replace(/&\d+$/, '').toUpperCase();
}

function normGuid(g: string): string {
  return g.trim().toUpperCase();
}

/** 解析主入口。 */
export function resolveEc20AudioEndpoint(input: {
  atPnpId: string;
  snapshot: RegistrySnapshot;
}): EndpointResolution {
  const { snapshot } = input;
  const atNorm = normPnp(input.atPnpId);
  const diag: { atPnpId: string; audioPnpId?: string; containerId?: string; candidates?: number } = {
    atPnpId: atNorm,
  };
  const reject = (reason: RejectReason): EndpointResolution => ({ status: 'rejected', reason, diagnostics: diag });

  // 1) AT pnpId 合法性 + 推导 MI_05 接口键
  const audioBase = deriveAudioInterfaceBase(atNorm);
  const atParts = splitPnpId(atNorm);
  if (!audioBase || !atParts) return reject('bad-at-pnpid');
  diag.audioPnpId = `${audioBase}\\*`;

  // 2) 枚举表里所有 MI_05 实例；优先同一父实例 hash（多台同型号模块时不误选/误拒）
  const underBase = Object.entries(snapshot.usbContainers)
    .map(([k, v]) => ({ key: normPnp(k), containerId: v }))
    .filter((e) => e.key.startsWith(`${audioBase}\\`));
  if (!underBase.length) return reject('no-audio-interface');
  const parentPrefix = parentInstancePrefix(atParts.instance);
  const sameParent = underBase.filter((e) =>
    e.key.slice(audioBase.length + 1).toUpperCase().startsWith(parentPrefix),
  );
  const candidates = sameParent.length ? sameParent : underBase;
  const distinctContainers = [...new Set(candidates.map((c) => normGuid(c.containerId)))];
  if (distinctContainers.length > 1) return reject('ambiguous');
  diag.audioPnpId = candidates[0].key;
  const containerId = distinctContainers[0];
  diag.containerId = containerId;

  // 3) 同 ContainerID 的 SWD MMDEVAPI 条目必须存在（音频链路真的挂上了）
  const swdHit = Object.entries(snapshot.swdContainers).some(
    ([, cid]) => normGuid(cid) === containerId,
  );
  if (!swdHit) return reject('no-mmdevapi');

  // 4) WASAPI 端点按 containerId 过滤；幽灵（非 active）先剔除
  const sameContainer = snapshot.wasapiEndpoints.filter(
    (e) => normGuid(e.containerId) === containerId,
  );
  const active = sameContainer.filter((e) => e.state === 'active');
  const render = active.filter((e) => e.flow === 'render');
  const capture = active.filter((e) => e.flow === 'capture');
  diag.candidates = render.length;

  if (!render.length) {
    // 区分「只有幽灵」与「连幽灵都没有/只有 capture」
    const ghostRender = sameContainer.some((e) => e.flow === 'render');
    return reject(ghostRender ? 'ghost-only' : 'no-render-endpoint');
  }
  if (render.length > 1) return reject('ambiguous');

  return {
    status: 'resolved',
    audioPnpId: candidates[0].key,
    containerId,
    renderGuid: render[0].guid,
    // capture 歧义同样不猜：宁可 null（上层明确知道 mic 缺失），不给错端点
    captureGuid: capture.length === 1 ? capture[0].guid : null,
  };
}
