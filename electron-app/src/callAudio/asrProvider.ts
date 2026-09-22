/**
 * ASR 供应商→密钥解析的**单一出处**（D-ASR 裁决 2026-09-22）。
 *
 * 硬契约（三路评审 P0 收口，用户拍板）：
 *  - 两把独立 key 二选一：`asrApiKey`＝MiMo、`asrApiKeyDoubao`＝豆包语音（openspeech UUID）。
 *    **任何回退链都不存在**——openspeech key 与 MiMo key 与方舟 `ai_api_key` 互不通用
 *    （实测三种鉴权头全 401），旧回退链是把不相通的凭证当备用，纯粹制造假可配。
 *  - 本模块零 IO 纯函数：asrQueue 门禁、设置写入守卫、展示层回显共用同一判定；
 *    禁止在任何其它文件再写一遍 `cfg.asrApiKey || …` 的取键逻辑。
 */
import type { CallAudioSettings } from '../db/types';

export type AsrProvider = CallAudioSettings['asrProvider'];

/**
 * 所选供应商对应的那把 key（trim 后）。空串 = 该供应商未配置。
 * 无 provider 之外的第二来源：不读别的字段、不猜、不回退。
 */
export function resolveAsrKey(
  cfg: Pick<CallAudioSettings, 'asrProvider' | 'asrApiKey' | 'asrApiKeyDoubao'>,
): string {
  const raw = cfg.asrProvider === 'mimo' ? cfg.asrApiKey : cfg.asrApiKeyDoubao;
  return (raw || '').trim();
}

/** 各供应商 key 的获取路径提示（错误文案单一出处；改文案只改这里） */
export const ASR_KEY_HINT: Record<AsrProvider, string> = {
  doubao:
    '未配置豆包语音 API Key：请填 火山引擎控制台 → 豆包语音 → API Key（UUID 格式）；' +
    '与火山引擎 API Key、MiMo Key 均不通用',
  mimo: '未配置 MiMo API Key：请填 MiMo 语音识别服务的 API Key；与豆包(语音)、火山引擎 API Key 均不通用',
};

/** 「所选供应商 key 为空」的用户文案（写入守卫与门禁共用同一条出处） */
export function asrKeyMissingMessage(provider: AsrProvider): string {
  return ASR_KEY_HINT[provider];
}

/** 合规确认文案（自 bootstrap 迁入，保持逐字不变——已有用户认知与测试钉） */
export const ASR_CONSENT_REQUIRED =
  '开启云端转写前必须先勾选合规确认（通话录音属敏感个人信息，且本方式对方无提示音）';

/**
 * 火山豆包语音 key 的**形状嗅探**（修复轮 Tom D1，best-effort 零 IO 纯函数）。
 * 实取证形状（只读结构、不落内容）：36 字符小写十六进制 UUID，分段 8-4-4-4-12，
 * 文件仅含 key 本身一行——旧文案说的「UUID 格式」经实证为真。
 * 用途：一次性纠正 research 期存量行——当时文档旧口径让用户把火山语音 Key 填进了
 * MiMo 字段 `asrApiKey`，回填若无条件判 'mimo' 会让这批用户永久 401。
 * 判定刻意收窄（大小写敏感的完整 UUID 全匹配）：MiMo/方舟 key 均非此形态；
 * 误判两个方向都可救（设置页随时改供应商与键位），故 best-effort 成立。
 */
const DOUBAO_KEY_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function looksLikeDoubaoKey(value: string | null | undefined): boolean {
  return DOUBAO_KEY_SHAPE.test((value || '').trim());
}

/**
 * 设置写入守卫（纯函数，裁决 3）：**生效态**（合并补丁后的完整设置）下，
 * 云端转写开着就必须有合规确认 + 所选供应商那把 key；关闭态放行（不发送任何东西，
 * 允许先存参数后补 key）。返回 error = 调用方必须拒绝落库（零触库）。
 * 注意判定对象是 merged 之后的状态而非 patch：清空已启用供应商的 key、
 * 或把供应商切到没配 key 的那家，同样在拒绝范围内。
 */
export function evaluateAsrSettingsGate(cfg: CallAudioSettings): { ok: boolean; error: string | null } {
  if (!cfg.asrEnabled) return { ok: true, error: null };
  if (!cfg.asrConsentAt.trim()) return { ok: false, error: ASR_CONSENT_REQUIRED };
  if (!resolveAsrKey(cfg)) return { ok: false, error: asrKeyMissingMessage(cfg.asrProvider) };
  return { ok: true, error: null };
}
