/**
 * L-B（实时短信兜底）：liveSmsNotification 纯函数表驱动单测。
 * 合成 dump，无真实 PII（号码统一 13900000000 族）；零设备零网络。
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import {
  parseSmsNotifications,
  notificationFingerprint,
  pickLatest,
  smsNumberFromNotification,
  smsBodyFromNotification,
  notifAndroidId,
  unwrapCharSequence,
  looksLikePhoneNumber,
  SMS_NOTIFICATION_PACKAGES,
  type SmsNotificationItem,
} from '../src/liveSmsNotification';

/** 合成粘连形态样本（防御性兼容面：真实样本 key 尾段**未**粘连，粘连串也要能吃下——P2-8 措辞降级） */
const A9_DUMP = [
  'Current Notification List (1)',
  'NotificationRecord(0x0831219d: pkg=com.android.mms user=UserHandle{0} id=1295 tag=null importance=4 key=0|com.android.mms|1295|null|10048appImportanceLocked=false: Notification(channel=10001 shortcut=null contentView=null vibrate=null sound=null vis=PRIVATE))',
  '  uid=10048 pid=3271 userId=0',
  '  number=0 text=null',
  '  tickerText=13900000000: 收到了谢谢',
  '  when=+2026-11-12T16:00:00.000+08:00',
  '  extras= Bundle[{',
  '    android.title=String (13900000000)',
  '    android.text=String (收到了谢谢)',
  '    android.subText=null',
  '  }]',
].join('\n');

const OLD_SBN_DUMP = [
  'StatusBarNotification(pkg=com.android.mms user=UserHandle{0}, id=88, tag=null, key=0|com.android.mms|88|null|10052: Notification(messaging))',
  '  tickerText=13900000001: 旧格式短信',
  '  android.title=String (13900000001)',
  '  android.text=String (旧格式短信)',
].join('\n');

describe('parseSmsNotifications：分块与字段提取', () => {
  it('A9 NotificationRecord 真实形态：pkg/key/title/text/ticker 全解出，粘连 key 截到 5 段结构', () => {
    const items = parseSmsNotifications(A9_DUMP);
    expect(items).toHaveLength(1);
    expect(items[0]).toEqual({
      pkg: 'com.android.mms',
      key: '0|com.android.mms|1295|null|10048',
      title: '13900000000',
      text: '收到了谢谢',
      ticker: '13900000000: 收到了谢谢',
    });
  });

  it('旧 StatusBarNotification 形态（Android 7 回退样本）同样解析', () => {
    const items = parseSmsNotifications(OLD_SBN_DUMP);
    expect(items).toHaveLength(1);
    expect(items[0].pkg).toBe('com.android.mms');
    expect(items[0].key).toBe('0|com.android.mms|88|null|10052');
    expect(items[0].text).toBe('旧格式短信');
  });

  it('多块：两条 SMS + 一条微信 ⇒ 只留两条；无 key 回落 id= 形态', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=101 tag=null key=0|com.android.mms|101|null|10048: Notification(...))',
      '  android.text=String (第一条)',
      'NotificationRecord(0x2: pkg=com.tencent.mm user=UserHandle{0} id=7: Notification(...))',
      '  android.text=String (微信消息)',
      'StatusBarNotification(pkg=com.android.messaging user=UserHandle{0} id=202 tag=null: Notification(...))',
      '  android.text=String (第二条)',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items).toHaveLength(2);
    expect(items[0].key).toBe('0|com.android.mms|101|null|10048');
    expect(items[1].key).toBe('id:202'); // 无 key= ⇒ id 回落
    expect(items[1].pkg).toBe('com.android.messaging');
  });

  it('非短信包（含 chrome/systemui）绝不进结果；allowlist 恰好三包', () => {
    expect(SMS_NOTIFICATION_PACKAGES).toEqual(['com.android.mms', 'com.android.messaging', 'com.miui.mms']);
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.chrome id=5: Notification(...))',
      '  android.text=String (网页通知)',
      'NotificationRecord(0x2: pkg=com.miui.systemAdSolution id=6: Notification(...))',
      '  android.text=String (广告)',
    ].join('\n');
    expect(parseSmsNotifications(dump)).toEqual([]);
  });

  it('FLAG_GROUP_SUMMARY(0x200) 摘要块跳过；普通 flags / 无 flags 块照收（L-B 评审轮 P2-6）', () => {
    const dump = [
      // 分组摘要占位：正文是聚合文本「3 条消息」，不是短信本体 ⇒ 绝不落库
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=400 tag=null key=0|com.android.mms|400|null|10048: Notification(channel=x shortcut=null defaults=0x0 flags=0x200 vis=PRIVATE))',
      '  android.text=String (3 条消息)',
      // flags 在场但不含 0x200 位 ⇒ 普通短信块
      'NotificationRecord(0x2: pkg=com.android.mms user=UserHandle{0} id=401 tag=null key=0|com.android.mms|401|null|10048: Notification(channel=x defaults=0x0 flags=0x1000013 vis=PRIVATE))',
      '  android.text=String (普通块)',
      // 无 flags 字段 ⇒ fail-open 照收（旧 ROM/格式变体不许误杀）
      'NotificationRecord(0x3: pkg=com.android.mms user=UserHandle{0} id=402 tag=null key=0|com.android.mms|402|null|10048: Notification(channel=x vis=PRIVATE))',
      '  android.text=String (无flags块)',
      // flags 与其他位组合：0x10020 不含 0x200 ⇒ 保留；0x80200 含 ⇒ 跳过
      'NotificationRecord(0x4: pkg=com.android.mms user=UserHandle{0} id=403 tag=null key=0|com.android.mms|403|null|10048: Notification(flags=0x10020))',
      '  android.text=String (组合保留块)',
      'NotificationRecord(0x5: pkg=com.android.mms user=UserHandle{0} id=404 tag=null key=0|com.android.mms|404|null|10048: Notification(flags=0x80200))',
      '  android.text=String (组合摘要)',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items.map((i) => i.text)).toEqual(['普通块', '无flags块', '组合保留块']);
  });

  it('摘要块过滤只作用于 allowlist 包；脏 flags 串（非 hex）不表态照收（fail-open）', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=410 key=0|com.android.mms|410|null|10048: Notification(flags=0xZZZ))',
      '  android.text=String (脏flags照收)',
    ].join('\n');
    expect(parseSmsNotifications(dump).map((i) => i.text)).toEqual(['脏flags照收']);
  });

  it('text 与 ticker 全空 ⇒ 忽略；只 ticker 非空 ⇒ 保留（title/text 归一空串）', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=1 key=0|com.android.mms|1|null|10048: N())',
      '  android.title=null',
      '  android.text=null',
      '  tickerText=null',
      'NotificationRecord(0x2: pkg=com.android.mms id=2 key=0|com.android.mms|2|null|10048: N())',
      '  android.text=null',
      '  tickerText=只有ticker',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('');
    expect(items[0].text).toBe('');
    expect(items[0].ticker).toBe('只有ticker');
  });

  it('类型包装解套表驱动：String/SpannableString/CharSequence/裸串/null', () => {
    const cases: Array<[string, string]> = [
      ['String (收到了谢谢)', '收到了谢谢'],
      ['SpannableString (富文本)', '富文本'],
      ['CharSequence (纯字符)', '纯字符'],
      ['裸文本', '裸文本'],
      ['null', ''],
      ['', ''],
      ['   ', ''],
      ['String (含 (2026) 括号)', '含 (2026) 括号'], // 贪婪到最后一个 ')'，内层括号不受伤
    ];
    for (const [raw, want] of cases) {
      expect(unwrapCharSequence(raw)).toBe(want);
    }
    expect(unwrapCharSequence(null)).toBe('');
    expect(unwrapCharSequence(undefined)).toBe('');
  });

  it('中文/空格/半角括号正文原样保留；CRLF 行尾不残留 \\r', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=9 key=0|com.android.mms|9|null|10048: N())',
      '  android.text=String (【12368】案件已送达 (2026) 京0108民初12345号 )',
    ].join('\r\n');
    const items = parseSmsNotifications(dump);
    expect(items[0].text).toBe('【12368】案件已送达 (2026) 京0108民初12345号');
    expect(items[0].text).not.toContain('\r');
  });

  it('NotificationRecord 嵌套同内容 StatusBarNotification ⇒ 去重折叠为一条', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=1295 tag=null key=0|com.android.mms|1295|null|10048: Notification(...))',
      '  sbn=StatusBarNotification(pkg=com.android.mms user=UserHandle{0} id=1295 tag=null key=0|com.android.mms|1295|null|10048: Notification(...))',
      '  android.text=String (重复块测试)',
      '  tickerText=13900000000: 重复块测试',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe('重复块测试');
  });

  it('脏输入（null/非串/空串/无块头）⇒ 空数组，永不抛', () => {
    expect(parseSmsNotifications(null)).toEqual([]);
    expect(parseSmsNotifications(undefined)).toEqual([]);
    expect(parseSmsNotifications('')).toEqual([]);
    expect(parseSmsNotifications('mCallState=1\nPhone Id=0')).toEqual([]);
  });
});

describe('notificationFingerprint / pickLatest', () => {
  it('同列表同指纹（跨轮询稳定）；text 变化即变；空列表恒为空串', () => {
    const a = parseSmsNotifications(A9_DUMP);
    const b = parseSmsNotifications(A9_DUMP.replace('收到了谢谢', '收到哈哈哈'));
    expect(notificationFingerprint(a)).toBe(notificationFingerprint(a.slice()));
    expect(notificationFingerprint(a)).not.toBe(notificationFingerprint(b));
    expect(notificationFingerprint([])).toBe('');
  });

  it('pickLatest：数字 id 最大者胜出；无 id ⇒ 列表末位；空 ⇒ null', () => {
    const mk = (key: string | null, text: string): SmsNotificationItem => ({
      pkg: 'com.android.mms', key, title: '', text, ticker: '',
    });
    const old = mk('0|com.android.mms|101|null|10048', '旧');
    const fresh = mk('0|com.android.mms|205|null|10048', '新');
    expect(pickLatest([fresh, old])).toBe(fresh);
    expect(pickLatest([old, fresh])).toBe(fresh);
    const nine = mk('id:9', '九');
    const ten = mk('id:10', '十');
    expect(pickLatest([nine, ten])).toBe(ten);
    expect(pickLatest([mk(null, '无key甲'), mk(null, '无key乙')])?.text).toBe('无key乙');
    expect(pickLatest([])).toBeNull();
  });
});

describe('号码推断与正文（伪号码红线）', () => {
  it('looksLikePhoneNumber 表驱动（阈值单源 ≥4 位数字，L-B 评审轮 P2-10）', () => {
    const cases: Array<[string, boolean]> = [
      ['13900000000', true],
      ['+86 13900000000', true],
      ['010-12345678', true],
      ['10086', true],
      ['1234', true], // 4 位 ⇒ 阈值下沿，收
      ['110', false], // 3 位服务号 ⇒ 不再当号码（旧谓词 ≥3 误收）
      ['123', false], // 3 位
      ['12', false], // 2 位
      ['12 3', false], // 4 字符但只 3 位数字 ⇒ 拒（阈值按**数字位数**数，不按字符数）
      ['张三', false],
      ['张三丰', false],
      ['12:30', false],
      ['2', false],
      ['【12368】', false],
      ['', false],
      ['  139 0000 0000  ', true],
    ];
    for (const [raw, want] of cases) {
      expect(looksLikePhoneNumber(raw)).toBe(want);
    }
    expect(looksLikePhoneNumber(null)).toBe(false);
  });

  const mk = (over: Partial<SmsNotificationItem>): SmsNotificationItem => ({
    pkg: 'com.android.mms', key: null, title: '', text: '', ticker: '', ...over,
  });

  it('title 像号码 ⇒ 用 title；否则 ticker「号码: 」前缀（全角冒号/带+）；都不中 ⇒ null', () => {
    expect(smsNumberFromNotification(mk({ title: '13900000000', ticker: '13900000000: 收到' }))).toBe('13900000000');
    expect(smsNumberFromNotification(mk({ title: '张三', ticker: '13900000001: 你好' }))).toBe('13900000001');
    expect(smsNumberFromNotification(mk({ title: '', ticker: '10086：您好' }))).toBe('10086');
    expect(smsNumberFromNotification(mk({ title: '', ticker: '+86 13900000002: 您好' }))).toBe('+86 13900000002');
    // 红线：联系人名绝不伪造成号码
    expect(smsNumberFromNotification(mk({ title: '张三', text: '在吗' }))).toBeNull();
    expect(smsNumberFromNotification(mk({ title: '短信', ticker: '张三: 在吗' }))).toBeNull();
    expect(smsNumberFromNotification(mk({ title: '未读消息', text: '内容' }))).toBeNull();
  });

  it('正文：text 优先；空 text 才取 ticker 并剥「号码: 」前缀；人名前缀不剥', () => {
    expect(smsBodyFromNotification(mk({ text: '正文', ticker: '13900000000: 正文' }))).toBe('正文');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '13900000000: 只有ticker' }))).toBe('只有ticker');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '张三: 人名开头' }))).toBe('张三: 人名开头');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '13900000000: ' }))).toBe('');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '' }))).toBe('');
  });

  it('阈值单源（P2-10）：号码推断与正文剥离共用 ≥4 位判定，同一前缀同进同退', () => {
    // 4 位数字前缀：认号码 ⇒ 也剥正文（两侧一致）
    expect(smsNumberFromNotification(mk({ ticker: '1234: 四位号' }))).toBe('1234');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '1234: 四位号' }))).toBe('四位号');
    // 3 位短号：不认号码 ⇒ **也不剥正文**（旧写法谓词与正则两套阈值，会认成 4 字符前缀剥掉）
    expect(smsNumberFromNotification(mk({ ticker: '110: 服务台留言' }))).toBeNull();
    expect(smsBodyFromNotification(mk({ text: '', ticker: '110: 服务台留言' }))).toBe('110: 服务台留言');
    expect(smsNumberFromNotification(mk({ ticker: '123: 三位号' }))).toBeNull();
    // 分隔符凑字符数：位数不足照样拒（旧 ticker 正则按「≥4 字符」会放行 "12 3"）
    expect(smsNumberFromNotification(mk({ ticker: '12 3: 凑数串' }))).toBeNull();
    expect(smsBodyFromNotification(mk({ text: '', ticker: '12 3: 凑数串' }))).toBe('12 3: 凑数串');
  });
});

describe('MIUI 聚合计数前缀剥离（用户报修② 2026-11-13：正文行首【2条】/【3条】不是短信内容）', () => {
  const mk = (over: Partial<SmsNotificationItem>): SmsNotificationItem => ({
    pkg: 'com.android.mms', key: null, title: '', text: '', ticker: '', ...over,
  });

  it('text 来源表驱动：全角/半角/空格/尾词变体剥；非计数【】不剥；剥尽⇒无正文', () => {
    const cases: Array<[string, string]> = [
      ['【2条】您好', '您好'],
      ['【3条】在吗', '在吗'],
      ['[2条] 半角形态', '半角形态'],
      ['【 2 条 】 空格变体', '空格变体'],
      ['【2条新消息】好的', '好的'], // 尾词变体（【N条…】任意尾词）
      ['【10条】多位数', '多位数'],
      ['【2条】 ', ''], // 剥尽只剩前缀与空白 ⇒ 无正文（调用方不写假短信）
      // —— 红线：真实短信以【】开头但**不是**「数字+条」计数形态，一字不动 ——
      ['【12368】案件已送达', '【12368】案件已送达'],
      ['【法院】开庭通知', '【法院】开庭通知'],
      ['【2026年度账单】', '【2026年度账单】'], // 数字起头但次字非「条」
      ['【2 小时后见】', '【2 小时后见】'], // 数字+空格后是「小」非「条」 ⇒ 不剥
      ['收到【2条】引用', '收到【2条】引用'], // 非行首不剥（^ 锚定只剥一次行首）
      ['您好【2条】', '您好【2条】'],
      ['普通正文原样', '普通正文原样'],
    ];
    for (const [text, want] of cases) {
      expect(smsBodyFromNotification(mk({ text }))).toBe(want);
    }
  });

  it('ticker 来源：先剥「号码: 」再剥计数前缀；计数在人名/无号码形态下只在行首时剥', () => {
    expect(smsBodyFromNotification(mk({ text: '', ticker: '13900000000: 【2条】您好' }))).toBe('您好');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '【2条】只有计数无号码前缀' }))).toBe('只有计数无号码前缀');
    expect(smsBodyFromNotification(mk({ text: '', ticker: '13900000000: 【2条】' }))).toBe(''); // 剥尽⇒无正文
    // 已知边界（如实钉）：计数整体在号码之前 ⇒ split 不命中（行首非号码形态），
    // 只剥计数，「号码: 」留正文；号码推断走 title 面不受影响
    expect(smsBodyFromNotification(mk({ text: '', ticker: '【2条】13900000000: 夹心' }))).toBe('13900000000: 夹心');
    // 人名前缀（红线不剥号码）：计数不在行首 ⇒ 也不剥计数
    expect(smsBodyFromNotification(mk({ text: '', ticker: '张三: 【2条】你好' }))).toBe('张三: 【2条】你好');
  });

  it('计数前缀不进号码推断：title/ticker 带前缀时号码照常、text 原样进指纹不受影响', () => {
    expect(smsNumberFromNotification(mk({ title: '13900000000', text: '【2条】您好' }))).toBe('13900000000');
    expect(smsNumberFromNotification(mk({ title: '', ticker: '13900000001: 【3条】您好' }))).toBe('13900000001');
    // parse 层不动原文（fingerprint/android_id 继续吃含计数的 raw：聚合更新 2条→3条
    // 仍算「变化」且两行 android_id 不同，各落一条真实最新消息）
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=5 key=0|com.android.mms|5|null|10048: N())',
      '  android.text=String (【2条】您好)',
    ].join('\n');
    expect(parseSmsNotifications(dump)[0].text).toBe('【2条】您好');
  });
});

describe('前台服务占位通知过滤（假短信 2026-11-13 用户报修）', () => {
  // 生产库实证（A9/MIUI）：sms 39536 正文「点按即可了解详情或停止应用。」来自
  // com.android.mms 的 Mms_Default 前台服务通知（channel=Mms_Default，flags 0x40/0x62），
  // 被 parseSmsNotifications 当短信落库 ⇒ 两类判据各自独立跳过整块。
  it('A9 真机形态：channel=Mms_Default + flags=0x62（含 0x40）⇒ 正文再像短信也不落库', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms user=UserHandle{0} id=900 tag=null importance=4 key=0|com.android.mms|900|null|10048: Notification(channel=Mms_Default shortcut=null defaults=0x0 flags=0x62 vis=PRIVATE))',
      '  tickerText=点按即可了解详情或停止应用。',
      '  extras= Bundle[{',
      '    android.text=String (点按即可了解详情或停止应用。)',
      '  }]',
    ].join('\n');
    expect(parseSmsNotifications(dump)).toEqual([]);
  });

  it('flags 含 0x40（FLAG_FOREGROUND_SERVICE）即跳过，与频道名无关；0x40 单位也跳', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=901 key=0|com.android.mms|901|null|10048: Notification(channel=whatever flags=0x40))',
      '  android.text=String (服务占位另一变体)',
      'NotificationRecord(0x2: pkg=com.android.mms id=902 key=0|com.android.mms|902|null|10048: Notification(flags=0x62))',
      '  android.text=String (ONGOING|NO_CLEAR|FGS 组合)',
    ].join('\n');
    expect(parseSmsNotifications(dump)).toEqual([]);
  });

  it('channel=Mms_Default 但 flags 不含 0x40 ⇒ 同样跳过（两道防线彼此独立）', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=903 key=0|com.android.mms|903|null|10048: Notification(channel=Mms_Default flags=0x12))',
      '  android.text=String (MIUI 某轮 flags 变体)',
    ].join('\n');
    expect(parseSmsNotifications(dump)).toEqual([]);
  });

  it('不误杀正常接收：Channel_Msg_Default flags=0x1000013 照收；无 flags 照收；同形名 Mms_Default2 不命中', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=910 key=0|com.android.mms|910|null|10048: Notification(channel=Channel_Msg_Default defaults=0x0 flags=0x1000013 vis=PRIVATE))',
      '  android.title=String (13900000000)',
      '  android.text=String (正常接收)',
      'NotificationRecord(0x2: pkg=com.android.mms id=911 key=0|com.android.mms|911|null|10048: Notification(channel=Channel_Msg_Default))',
      '  android.text=String (无flags接收)',
      'NotificationRecord(0x3: pkg=com.android.mms id=912 key=0|com.android.mms|912|null|10048: Notification(channel=Mms_Default2 flags=0x12))',
      '  android.text=String (同形名不连坐)',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items.map((i) => i.text)).toEqual(['正常接收', '无flags接收', '同形名不连坐']);
  });

  it('fail-open 语义不变：title/ticker 都空、只有 text 的块仍收（本卡只加两类过滤，不收紧既有口径）', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=913 key=0|com.android.mms|913|null|10048: Notification(channel=Channel_Msg_Default flags=0x10))',
      '  android.title=null',
      '  android.text=String (只有text的接收块)',
      '  tickerText=null',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe('只有text的接收块');
  });

  it('混合 dump：假短信 + 分组摘要 + 正常短信同屏 ⇒ 只剩正常一条（三类过滤互不互踩）', () => {
    const dump = [
      'NotificationRecord(0x1: pkg=com.android.mms id=900 key=0|com.android.mms|900|null|10048: Notification(channel=Mms_Default flags=0x62))',
      '  android.text=String (点按即可了解详情或停止应用。)',
      'NotificationRecord(0x2: pkg=com.android.mms id=400 key=0|com.android.mms|400|null|10048: Notification(channel=x flags=0x200))',
      '  android.text=String (3 条消息)',
      'NotificationRecord(0x3: pkg=com.android.mms id=920 key=0|com.android.mms|920|null|10048: Notification(channel=Channel_Msg_Default flags=0x1000013))',
      '  android.title=String (13900000000)',
      '  android.text=String (收到了谢谢)',
    ].join('\n');
    const items = parseSmsNotifications(dump);
    expect(items).toHaveLength(1);
    expect(items[0].text).toBe('收到了谢谢');
  });
});

describe('notifAndroidId：notif: 前缀 + sha1 前 16 hex（兜底行可识别红线）', () => {
  const mk = (over: Partial<SmsNotificationItem>): SmsNotificationItem => ({
    pkg: 'com.android.mms', key: null, title: '', text: '', ticker: '', ...over,
  });

  it('key 在场走 [pkg,key,title,text]，缺 key 走 [pkg,title,text]；与本地 sha1 对账', () => {
    const item = mk({ key: '0|com.android.mms|1295|null|10048', title: '13900000000', text: '谢谢' });
    const expectHash = createHash('sha1')
      .update(JSON.stringify(['com.android.mms', item.key, '13900000000', '谢谢']), 'utf8')
      .digest('hex')
      .slice(0, 16);
    const id = notifAndroidId(item);
    expect(id).toBe(`notif:${expectHash}`);
    expect(id).toMatch(/^notif:[0-9a-f]{16}$/);

    const noKey = mk({ title: '13900000000', text: '谢谢' });
    const expectNoKey = createHash('sha1')
      .update(JSON.stringify(['com.android.mms', '13900000000', '谢谢']), 'utf8')
      .digest('hex')
      .slice(0, 16);
    expect(notifAndroidId(noKey)).toBe(`notif:${expectNoKey}`);
    // key 形态与缺 key 形态是两条独立结构串：同一 title/text 也不许互相冒充
    expect(notifAndroidId(noKey)).not.toBe(notifAndroidId(item));
  });

  it('同输入恒等（跨轮询稳定）；title/text/pkg 任一变化 ⇒ 新 id（不同通知不互相吞）', () => {
    const a = mk({ key: 'k1', text: '甲' });
    expect(notifAndroidId(a)).toBe(notifAndroidId(mk({ key: 'k1', text: '甲' })));
    expect(notifAndroidId(a)).not.toBe(notifAndroidId(mk({ key: 'k1', text: '乙' })));
    expect(notifAndroidId(a)).not.toBe(notifAndroidId(mk({ key: 'k2', text: '甲' })));
    expect(notifAndroidId(a)).not.toBe(
      notifAndroidId(mk({ key: 'k1', text: '甲', pkg: 'com.android.messaging' })),
    );
  });

  it('分隔符歧义对抗：title 含管道/引号也不撞（JSON 结构编码而非裸 | 拼接）', () => {
    const sneaky1 = mk({ key: 'a', title: 'x|y', text: 'z' });
    const sneaky2 = mk({ key: 'x|y', title: 'z', text: 'a' });
    expect(notifAndroidId(sneaky1)).not.toBe(notifAndroidId(sneaky2));
  });
});
