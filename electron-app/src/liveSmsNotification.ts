/**
 * L-B（实时短信兜底，2026-11-12）——`dumpsys notification --noredact` 短信通知解析。
 *
 * 零 IO 纯函数：文本进、结构出，全部可表驱动单测；adb/落库/推送接线在
 * deviceMonitor.js（消费方），本模块不 import 任何其他 src 模块（node:crypto
 * 属进程内纯计算，不算 IO）。
 *
 * 真机事实（A9/MIUI，Jerry 取证 2026-11-12）：
 *  - 通知块头为 `NotificationRecord(0x…: pkg=com.android.mms user=UserHandle{0}
 *    id=1295 tag=null importance=4 key=0|com.android.mms|1295|null|10048: …)`；
 *    **防御性兼容**：真实样本的 key 尾段未与下一字段粘连（docs §9 取证记录），但粘连
 *    形态（`…|10048appImportanceLocked=false`）也兼容——所以 key 用「5 段管道结构」
 *    正则前缀匹配，不取 \S+ 整串（L-B 评审轮 P2-8：粘连措辞降级，不作真机已证事实）；
 *  - 正文字段：`android.title=String (13917196523)` / `android.text=String (收到了谢谢)` /
 *    `tickerText=13917196523: 收到了谢谢`，值带 `String (…)` / `SpannableString (…)` /
 *    `CharSequence (…)` 类型包装，null 要归一空串；
 *  - 历史 Android 7 回退时代的旧块头 `StatusBarNotification(pkg=com.android.mms …)`
 *    同样要认（旧真机/旧 ROM 取证样本）。
 *
 * 红线（本卡任务书）：
 *  - **不得把联系人名伪造成号码**：title 只在「像号码（数字/+/-/空格/括号）」时才用作
 *    number；ticker 只剥「`号码: `」前缀（前缀必须号码形态）；两者都不中 ⇒ null（由调用方落 '未知'）。
 *  - 兜底行必须可识别：android_id 以 `notif:` 前缀（notifAndroidId 唯一出处）。
 *  - 非 allowlist 包（微信/系统通知等）绝不进结果集。
 */

import { createHash } from 'node:crypto';

/* ==================== 类型与常量 ==================== */

export interface SmsNotificationItem {
  /** 包名（allowlist 内三者之一） */
  pkg: string;
  /** 通知 key（5 段管道串）；缺 key 时回落 `id:<通知id>`；两者都无 ⇒ null */
  key: string | null;
  /** android.title 解包后的值；缺省空串 */
  title: string;
  /** android.text 解包后的值；缺省空串 */
  text: string;
  /** tickerText 原值（未剥号码前缀）；缺省空串 */
  ticker: string;
}

/**
 * 短信类通知包 allowlist。com.android.mms 有 A9 真机证据；
 * com.android.messaging（AOSP Messages）与 com.miui.mms 无本机证据但属合理形态，
 * 容错纳入（任务书要求）；其余包一律丢弃。
 */
export const SMS_NOTIFICATION_PACKAGES: readonly string[] = [
  'com.android.mms',
  'com.android.messaging',
  'com.miui.mms',
];

/* ==================== 纯解析 ==================== */

/** 剥 `String (…)` / `SpannableString (…)` / `CharSequence (…)` 包装；null/'null'/空 ⇒ 空串。
 *  贪婪匹配到行尾最后一个 `)`，正文内含半角括号不受伤（`…(2026) …` 完整保留）。 */
export function unwrapCharSequence(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  const t = raw.trim();
  if (!t || t === 'null') return '';
  const m = t.match(/^(?:String|SpannableString|CharSequence)\s*\((.*)\)$/);
  return m ? m[1].trim() : t;
}

/** 取块内第一条命中 re 的行，返回捕获组 1（无命中 ⇒ null）。 */
function firstGroup(block: string[], re: RegExp): string | null {
  for (const line of block) {
    const m = line.match(re);
    if (m) return m[1];
  }
  return null;
}

/** 从块头提取通知 key：优先 5 段管道结构（前缀匹配，防御性兼容尾段粘连形态），回落 `id=`。 */
function extractKey(head: string): string | null {
  const keyMatch = head.match(/key[=:]\s*(\d+\|[^|\s]*\|\d+\|[^|\s]*\|\d+)/);
  if (keyMatch) return keyMatch[1];
  const idMatch = head.match(/(?:^|[\s,(])id=(\d+)/);
  return idMatch ? `id:${idMatch[1]}` : null;
}

/**
 * Android `Notification.FLAG_GROUP_SUMMARY` = 0x200（L-B 评审轮 P2-6）：分组摘要占位
 * 通知（Wearable/系统折叠桶「N 条消息」聚合文本），**本身不是短信**——落库会产出一条
 * 正文残缺的假短信。块内出现 `flags=0x…` 且该位非 0 ⇒ 跳过整块；
 * 块内**没有** flags 字段 ⇒ 不表态照收（fail-open：旧 ROM/格式变体不得被误杀）。
 *
 * Android `Notification.FLAG_FOREGROUND_SERVICE` = 0x40（2026-11-13 假短信任务）：
 * 前台服务常驻通知。A9/MIUI 生产库实证——com.android.mms 的 `Mms_Default` 前台服务
 * 通知（flags 0x40/0x62）正文「点按即可了解详情或停止应用。」被当短信落库。收到短信
 * 的正文通知**不会**带此位（0x40 只属于服务常驻通知）⇒ 命中即跳过整块；
 * 无 flags 字段同前 fail-open 照收。
 */
const FLAG_GROUP_SUMMARY = 0x200;
const FLAG_FOREGROUND_SERVICE = 0x40;

/**
 * MIUI com.android.mms 前台服务通知频道名（真机取证 2026-11-13）：`channel=Mms_Default`。
 * 该频道**整族**都是服务占位（与 flags 0x40 互为冗余防线，两类各挡一种 dump 变体）。
 * 精确词匹配：正常接收通知频道是 `Channel_Msg_Default`（不含 `Mms_Default` 子串）——
 * 绝不误杀；`Mms_Default2` 之类变体靠 `\b` 不命中（不表态照收，fail-open）。
 */
const MMS_SERVICE_CHANNEL_RE = /channel=Mms_Default\b/;

function blockHasFlag(block: string[], bit: number): boolean {
  for (const line of block) {
    const m = line.match(/flags=0x([0-9a-fA-F]+)\b/);
    if (m && (parseInt(m[1], 16) & bit) !== 0) return true;
  }
  return false;
}

function blockHasMmsServiceChannel(block: string[]): boolean {
  for (const line of block) {
    if (MMS_SERVICE_CHANNEL_RE.test(line)) return true;
  }
  return false;
}

/**
 * 解析 dumpsys notification 输出中的短信通知。
 *  - 按 `NotificationRecord(` / `StatusBarNotification(` 行切块（后者的嵌套行会再起
 *    一块，两块内容相同 ⇒ 末尾按整项 JSON 去重折叠成一条）；
 *  - pkg 不在 allowlist ⇒ 丢弃；块内 flags 命中 FLAG_GROUP_SUMMARY(0x200) ⇒ 丢弃
 *   （分组摘要占位不是短信本体；无 flags 字段 fail-open 照收）；
 *  - 块内 flags 命中 FLAG_FOREGROUND_SERVICE(0x40) **或** channel=Mms_Default ⇒ 丢弃
 *   （前台服务占位通知，2026-11-13 假短信「点按即可了解详情或停止应用。」根修；
 *   正常接收通知 Channel_Msg_Default 不含该词、不带 0x40 ⇒ 不误杀）；
 *  - text 与 ticker 都为空 ⇒ 丢弃（无名通知/已清除的残留块）；
 *  - 输出顺序 = dump 顺序（调用方用 pickLatest / 指纹自行消费，不依赖本函数排序）。
 * 脏输入（null/非串/无块）⇒ 空数组，永不抛。
 */
export function parseSmsNotifications(dump: string | null | undefined): SmsNotificationItem[] {
  if (typeof dump !== 'string' || !dump) return [];
  const lines = dump.split('\n');
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line.indexOf('NotificationRecord(') !== -1 || line.indexOf('StatusBarNotification(') !== -1) {
      current = [line];
      blocks.push(current);
    } else if (current) {
      current.push(line);
    }
  }

  const items: SmsNotificationItem[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    const head = block[0];
    const pkgMatch = head.match(/pkg=([^\s,;)]+)/);
    if (!pkgMatch) continue;
    const pkg = pkgMatch[1];
    if (SMS_NOTIFICATION_PACKAGES.indexOf(pkg) === -1) continue;
    if (blockHasFlag(block, FLAG_GROUP_SUMMARY)) continue;
    if (blockHasFlag(block, FLAG_FOREGROUND_SERVICE)) continue;
    if (blockHasMmsServiceChannel(block)) continue;

    const title = unwrapCharSequence(firstGroup(block, /^\s*(?:android\.)?title=(.*)$/));
    const text = unwrapCharSequence(firstGroup(block, /^\s*(?:android\.)?text=(.*)$/));
    const ticker = unwrapCharSequence(firstGroup(block, /^\s*tickerText=(.*)$/));
    if (!text && !ticker) continue;

    const item: SmsNotificationItem = { pkg, key: extractKey(head), title, text, ticker };
    const dedupKey = JSON.stringify(item);
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    items.push(item);
  }
  return items;
}

/* ==================== 变更指纹 / 选新 ==================== */

/**
 * 通知列表的变更指纹（deviceMonitor 去重双闸的第一闸：同一 dump 不重复处理）。
 * 只取稳定字段（pkg/key/title/text/ticker）——0x 指针、when 相对时长等易变文本
 * 绝不进指纹，否则每轮都「变化」。空列表 ⇒ 空串（可与 null 初值区分「首轮播种」）。
 */
export function notificationFingerprint(items: readonly SmsNotificationItem[]): string {
  if (!items || items.length === 0) return '';
  return items
    .map((it) => [it.pkg, it.key ?? '', it.title, it.text, it.ticker].join('\u0000'))
    .join('\u0001');
}

/** 从 key（5 段串的第三段 / `id:` 回落串）提取数字通知 id；提不出 ⇒ null。 */
function notifNumericId(item: SmsNotificationItem): number | null {
  if (!item.key) return null;
  const m = item.key.match(/^\d+\|[^|]*\|(\d+)\|/) || item.key.match(/^id:(\d+)$/);
  if (!m) return null;
  const v = parseInt(m[1], 10);
  return Number.isFinite(v) ? v : null;
}

/**
 * 选「最新」一条：数字 id 最大者胜出；全都提不出 id ⇒ 列表末位（dump 尾部）。
 * 空列表 ⇒ null。
 */
export function pickLatest(items: readonly SmsNotificationItem[]): SmsNotificationItem | null {
  if (!items || items.length === 0) return null;
  let best: SmsNotificationItem | null = null;
  let bestId: number | null = null;
  for (const item of items) {
    const id = notifNumericId(item);
    if (id !== null && (best === null || bestId === null || id > bestId)) {
      best = item;
      bestId = id;
    }
  }
  return best ?? items[items.length - 1];
}

/* ==================== 号码推断 / 正文（伪号码红线所在） ==================== */

/**
 * 「像号码」谓词阈值唯一出处（L-B 评审轮 P2-10）：至少这么多**数字位**才算号码形态。
 * 旧写法在 looksLikePhoneNumber 用 ≥3 位、ticker 前缀正则用「≥4 字符」两套各写一遍，
 * 已分叉（如 "12 3" 3 位数字旧谓词放行）。现两处共用本常量 ⇒ 不可能再对不上。
 * 定 4 位：既容纳 10086 类服务号（5 位）与 010-xxxx 市话，又挡掉 110 这类 3 位短号
 * （3 位短号不伪装成号码，也不从正文剥前缀——fail-open 保留原样）。
 */
export const MIN_PHONE_NUMBER_DIGITS = 4;

/**
 * 「像号码」谓词：可选 `+` 起头、仅由数字与空格/连字符/圆括号构成、数字位数
 * ≥ MIN_PHONE_NUMBER_DIGITS。中文联系人名、含冒号/日期的串都不命中 ⇒ 绝不进 number
 *（红线：不得把联系人名伪造成号码）。
 */
export function looksLikePhoneNumber(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const t = raw.trim();
  if (!t) return false;
  if (!/^\+?[0-9][0-9\s\-()]{1,}$/.test(t)) return false;
  return (t.match(/\d/g) ?? []).length >= MIN_PHONE_NUMBER_DIGITS;
}

/**
 * ticker 的「号码: 正文」前缀捕获（半角/全角冒号都认）。**阈值唯一在
 * looksLikePhoneNumber（MIN_PHONE_NUMBER_DIGITS）**，正则只做形态捕获不做位数下限，
 * 故此处用 `*`（首个 [0-9] 已保证至少 1 位数字，其余交谓词裁）——号码推断与正文
 * 剥离共用 splitTickerNumberPrefix，两处同进同退（L-B 评审轮 P2-10）。
 */
const TICKER_NUMBER_PREFIX = /^\s*(\+?[0-9][0-9\s\-()]*)\s*[:：]\s*/;

/**
 * 拆分 ticker 的「号码: 正文」——**唯一拆分出处**（smsNumberFromNotification 与
 * smsBodyFromNotification 共用）。前缀过 looksLikePhoneNumber ⇒ 号码取 trim 值、正文取
 * 冒号后余文；谓词不中（联系人名/位数不足）⇒ 号码 null 且正文保留原 ticker
 *（不剥、不伪造，fail-open）。
 */
function splitTickerNumberPrefix(
  ticker: string,
): { number: string | null; rest: string } {
  const m = ticker.match(TICKER_NUMBER_PREFIX);
  if (!m) return { number: null, rest: ticker };
  if (!looksLikePhoneNumber(m[1])) return { number: null, rest: ticker };
  return { number: m[1].trim(), rest: ticker.slice(m[0].length) };
}

/**
 * 号码推断（唯一出处）：title 像号码 ⇒ title；否则 splitTickerNumberPrefix 命中的
 * ticker 号码段；否则 null（由调用方落 '未知'，不许猜）。
 */
export function smsNumberFromNotification(item: SmsNotificationItem): string | null {
  if (item.title && looksLikePhoneNumber(item.title)) return item.title.trim();
  if (item.ticker) {
    const { number } = splitTickerNumberPrefix(item.ticker);
    if (number) return number;
  }
  return null;
}

/**
 * MIUI 聚合计数前缀（用户报修 2026-11-13）：多条短信折叠进同一通知时，MIUI 在
 * 正文行首加 `【N条】`/`[N条]`（含空格与尾词变体：`【 2 条 】`、`【3条新消息】`）。
 * 这是通知侧的聚合序号**不是短信正文**，原样落库用户会看到正文被加了序号。
 * 形态锚定「【 + 可选空格 + 纯数字 + 条…」：真实短信本身以【】开头但不是计数
 *（`【12368】`、`【法院】`、`【2026年度】`——数字后非「条」）一律不剥（红线）。
 * 只剥**行首一次**（^ 锚定、无 g 无 m）；多行正文只处理第一行。
 * 已知边界：真实正文恰好以「【<数字>条…】」形态开头（如「【2条款合同】…」）会被
 * 当计数剥掉——该形态与 MIUI 实证前缀同形，无法在零上下文下区分，如实记录。
 */
const MIUI_COUNT_PREFIX_RE = /^[【\[]\s*\d+\s*条[^】\]]*[】\]]\s*/;

/** 剥行首 MIUI 聚合计数前缀（正文归一唯一出处，smsBodyFromNotification 两条来源共用）。 */
export function stripMiuiCountPrefix(body: string): string {
  return body.replace(MIUI_COUNT_PREFIX_RE, '');
}

/**
 * 正文（唯一出处）：android.text 优先；为空才用 ticker **剥掉「号码: 」前缀**的余文。
 * 剥离与号码推断共用 splitTickerNumberPrefix ⇒ 同一前缀不可能一处认、另一处不认。
 * 两条来源最后统一过 stripMiuiCountPrefix（ticker 的顺序：先剥「号码: 」再剥计数前缀）。
 * 只有号码前缀没有正文（ticker=`13900000000: `）、或正文剥尽只剩计数前缀（text=`【2条】`）
 * ⇒ 空串（调用方据此跳过该行，不写「有号码没内容」的假短信）。
 * 已知边界：计数前缀**夹在号码与正文之间**走 ticker 兜底时两端都剥（`139xxx: 【2条】好` ⇒ `好`）；
 * 前缀整体在号码之前（`【2条】139xxx: 好`）时先 split 不命中（行首非号码形态）⇒ 剥完计数
 * 余 `139xxx: 好` 原样留正文（号码由 title 面推断，此形态未实证，不做二次 split，勿「顺手」加码）。
 */
export function smsBodyFromNotification(item: SmsNotificationItem): string {
  if (item.text) return stripMiuiCountPrefix(item.text);
  if (!item.ticker) return '';
  return stripMiuiCountPrefix(splitTickerNumberPrefix(item.ticker).rest).trim();
}

/* ==================== 兜底行 android_id 唯一出处 ==================== */

/**
 * 通知兜底短信行的 android_id：`notif:` + sha1(结构串) 前 16 hex。
 * 结构串 = key 存在取 [pkg,key,title,text]，缺 key 回落 [pkg,title,text]
 * （任务书「key 缺省用 pkg|title|text」；用 JSON.stringify 做无歧义连接，
 * 避免标题本身含 `|` 时手写分隔符拼接撞 hash）。
 * 同一通知跨轮询/跨 dump 结果字节稳定 ⇒ addSms 的 android_id 去重是第二道闸。
 * 前缀 `notif:` 让兜底行**可识别**（红线），与真实 provider `_id`（纯数字）永撞不上。
 */
export function notifAndroidId(item: SmsNotificationItem): string {
  const parts = item.key
    ? [item.pkg, item.key, item.title, item.text]
    : [item.pkg, item.title, item.text];
  return 'notif:' + createHash('sha1').update(JSON.stringify(parts), 'utf8').digest('hex').slice(0, 16);
}
