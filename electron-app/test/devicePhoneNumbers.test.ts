/**
 * 设备双卡号码纯函数（A1，2026-12-01 法院签收回执 v2）。
 *
 * 零 IO / 零设备：全部是字符串进出。三条能力各钉一组表驱动：
 *  1. parseIsubSubscriptions：只解析 dumpsys isub 的 ActiveSubInfoList，
 *     id（subId）与 simSlotIndex 配对，AllSubInfoList/脏输出一律忽略；
 *  2. decodeIphonesubinfoParcel：Android Parcel dump 的 UTF-16LE 解码
 *     （真实样例：+8615580082668），异常 Parcel / 截断 / 乱码 fail-closed null；
 *  3. collectOwnPhoneNumbers：normalizeOwnPhone 清洗 + 去重 + 最多 2 个，保序。
 */
import { describe, it, expect } from 'vitest';
import {
  parseIsubSubscriptions,
  decodeIphonesubinfoParcel,
  collectOwnPhoneNumbers,
} from '../src/devicePhoneNumbers';

/* ------------------------------------------------------------------ */
/* dumpsys isub 样例（真机 SM-G9880 / Android 13 取证形态）             */
/* ------------------------------------------------------------------ */

const ISUB_ONE_SIM = `SubscriptionController:
 mLastISubServiceRegTime=1773969104259
 defaultSubId=1
 sSlotIndexToSubId[0]: subIds=0=[1]
++++++++++++++++++++++++++++++++
 ActiveSubInfoList:
  {id=1 iccId=898601218[****] simSlotIndex=0 carrierId=1436 displayName=China Unicom carrierName=中国联通 nameSource=0 iconTint=-16746133 number=[****] dataRoaming=0 iconBitmap=android.graphics.Bitmap@cf37f3e mcc=460 mnc=01 countryIso=cn isEmbedded=false nativeAccessRules=null cardString=898601218[****] cardId=0 portIndex=0 isOpportunistic=false groupUUID=null isGroupDisabled=false profileClass=-1 ehplmns=[46001] hplmns=[46001, 46009, 46001, 46009] subscriptionType=0 groupOwner=null carrierConfigAccessRules=null areUiccApplicationsEnabled=true usageSetting=0} , getPhoneNumber: {uicc=[+8615[****]] carrier=[null] ims=[+8615[****]]}
++++++++++++++++++++++++++++++++
 AllSubInfoList:
  {id=7 iccId=898601219[****] simSlotIndex=1 carrierId=1436 displayName=China Mobile carrierName=中国移动 nameSource=0 iconTint=-16746133 number=[****] dataRoaming=0 iconBitmap=null mcc=460 mnc=00 countryIso=cn isEmbedded=false nativeAccessRules=null cardString=898601219[****] cardId=0 portIndex=0 isOpportunistic=false groupUUID=null isGroupDisabled=false profileClass=-1 ehplmns=[46000] hplmns=[46000] subscriptionType=0 groupOwner=null carrierConfigAccessRules=null areUiccApplicationsEnabled=true usageSetting=0}
++++++++++++++++++++++++++++++++
`;

const ISUB_DUAL_SIM = `SubscriptionController:
 defaultSubId=1
++++++++++++++++++++++++++++++++
 ActiveSubInfoList:
  {id=2 iccId=898601219[****] simSlotIndex=1 carrierName=中国移动 cardId=0}
  {id=1 iccId=898601218[****] simSlotIndex=0 carrierName=中国联通 cardId=0}
++++++++++++++++++++++++++++++++
 AllSubInfoList:
  {id=1 iccId=898601218[****] simSlotIndex=0}
  {id=2 iccId=898601219[****] simSlotIndex=1}
++++++++++++++++++++++++++++++++
`;

describe('parseIsubSubscriptions（dumpsys isub）', () => {
  it('单卡：只取 ActiveSubInfoList 的 id/simSlotIndex（不吞 AllSubInfoList 的 id=7）', () => {
    expect(parseIsubSubscriptions(ISUB_ONE_SIM)).toEqual([{ subId: 1, slotIndex: 0 }]);
  });

  it('双卡：按槽位升序返回，忽略 AllSubInfoList', () => {
    expect(parseIsubSubscriptions(ISUB_DUAL_SIM)).toEqual([
      { subId: 1, slotIndex: 0 },
      { subId: 2, slotIndex: 1 },
    ]);
  });

  it('ActiveSubInfoList 为空 → []', () => {
    const out = `dumpsys:
 ActiveSubInfoList:
++++++++++++++++++++++++++++++++
 AllSubInfoList:
  {id=3 iccId=xxxx simSlotIndex=0}
`;
    expect(parseIsubSubscriptions(out)).toEqual([]);
  });

  it('无 ActiveSubInfoList（老 ROM / 命令报错）→ []', () => {
    expect(parseIsubSubscriptions('Can\'t find service: isub\n')).toEqual([]);
    expect(parseIsubSubscriptions('')).toEqual([]);
    expect(parseIsubSubscriptions(null)).toEqual([]);
    expect(parseIsubSubscriptions(undefined)).toEqual([]);
  });

  it('脏条目：cardId 不冒充 id；同 subId 去重；无 simSlotIndex 不猜', () => {
    const out = `ActiveSubInfoList:
  {cardId=9 iccId=xxxx simSlotIndex=0}
  {id=4 iccId=xxxx simSlotIndex=1}
  {id=4 iccId=xxxx simSlotIndex=1}
  {id=5 iccId=xxxx}
++++++++++++++++++++++++++++++++
`;
    expect(parseIsubSubscriptions(out)).toEqual([{ subId: 4, slotIndex: 1 }]);
  });
});

/* ------------------------------------------------------------------ */
/* iphonesubinfo Parcel 样例（真机 dump 形态）                          */
/* ------------------------------------------------------------------ */

/** 把 UTF-16 串按 Android `service call` 的 Parcel dump 形态渲染（每行 4 个 32 位字） */
function parcelDump(text: string): string {
  const words: number[] = [0, text.length];
  for (let i = 0; i < text.length; i += 2) {
    const lo = text.charCodeAt(i) & 0xffff;
    const hi = i + 1 < text.length ? text.charCodeAt(i + 1) & 0xffff : 0;
    words.push(((hi << 16) >>> 0) + lo);
  }
  const lines: string[] = [];
  for (let i = 0; i < words.length; i += 4) {
    const chunk = words.slice(i, i + 4).map((w) => w.toString(16).padStart(8, '0'));
    const offset = (i * 4).toString(16).padStart(8, '0');
    lines.push(`  0x${offset}: ${chunk.join(' ')}`);
  }
  return `Result: Parcel(\n${lines.join('\n')}\n)`;
}

/** 真机 code16 取证片段（文件在长度 14、数据止于前 12 个 UTF-16 单元处被截断） */
const CODE16_REAL_FRAGMENT = `Result: Parcel(
  0x00000000: 00000000 0000000e 0038002b 00310036 '........+.8.6.1.'
  0x00000010: 00350035 00300038 00380030 00360032 '5.5.8.0.0.8.2.6.'
`;

/** 真机 code16 完整形态（片段补上尾字 68：'6.8.' 与收尾括号） */
const CODE16_REAL_FULL = `Result: Parcel(
  0x00000000: 00000000 0000000e 0038002b 00310036 '........+.8.6.1.'
  0x00000010: 00350035 00300038 00380030 00360032 '5.5.8.0.0.8.2.6.'
  0x00000020: 00380036 00000000                   '6.8.....'
)`;

/** 真机 code14：20 位 ICCID 数字串（无 +），证明解码不止手机号 */
const CODE14_REAL_FULL = `Result: Parcel(
  0x00000000: 00000000 00000014 00390038 00360038 '........8.9.8.6.'
  0x00000010: 00310030 00310032 00300038 00390031 '0.1.2.1.8.0.1.9.'
  0x00000020: 00320030 00300030 00300030 00300030 '0.2.0.0.0.0.0.0.'
)`;

/** 真机异常 Parcel（fffffffe = EX_*，正文 "Parcel data not fully consumed..."） */
const ERROR_PARCEL = `Result: Parcel(
  0x00000000: fffffffe 0000002f 00610050 00630072 '..../...P.a.r.c.'
  0x00000010: 006c0065 00640020 00740061 00200061 'e.l. .d.a.t.a. .'
  0x00000020: 006f006e 00200074 00750066 006c006c 'n.o.t. .f.u.l.l.'
  0x00000030: 00200079 006f0063 0073006e 006d0075 'y. .c.o.n.s.u.m.'
)`;

describe('decodeIphonesubinfoParcel（Android Parcel UTF-16）', () => {
  it('真机 code16 完整 dump → +8615580082668', () => {
    expect(decodeIphonesubinfoParcel(CODE16_REAL_FULL)).toBe('+8615580082668');
  });

  it('真机 code16 截断片段（声明 14 字只到 12 字）→ null（fail-closed，不返回半截号）', () => {
    expect(decodeIphonesubinfoParcel(CODE16_REAL_FRAGMENT)).toBeNull();
  });

  it('真机 code14 数字串 → 原样 20 位 ICCID（解码器不做号码合法性裁切）', () => {
    expect(decodeIphonesubinfoParcel(CODE14_REAL_FULL)).toBe('89860121801902000000');
  });

  it('异常 Parcel（首字负数 EX_*）→ null，不把错误文案当号码', () => {
    expect(decodeIphonesubinfoParcel(ERROR_PARCEL)).toBeNull();
  });

  it('单行 Parcel 错误形态（fffffffc ffffffff 00000000）→ null', () => {
    expect(
      decodeIphonesubinfoParcel("Result: Parcel(fffffffc ffffffff 00000000  '............')"),
    ).toBeNull();
  });

  it('无前置状态字的 Parcel 形态（首字即长度）也能解码', () => {
    const dump = `Result: Parcel(
  0x00000000: 0000000b 00330031 00300038 00310030 '....1.3.8.0.0.1.'
  0x00000010: 00380033 00300030 00000030 00000000 '3.8.0.0.0...'
)`;
    expect(decodeIphonesubinfoParcel(dump)).toBe('13800138000');
  });

  it('空 Parcel / 乱码 / 非字符串 → null', () => {
    expect(decodeIphonesubinfoParcel("Result: Parcel(00000000 00000000 00000000  '............')")).toBeNull();
    expect(decodeIphonesubinfoParcel('no parcel here')).toBeNull();
    expect(decodeIphonesubinfoParcel('')).toBeNull();
    expect(decodeIphonesubinfoParcel(null)).toBeNull();
    expect(decodeIphonesubinfoParcel(42)).toBeNull();
  });

  it('parcelDump 自测：任意串往返（防夹具与解码器一起退化成摆设）', () => {
    expect(decodeIphonesubinfoParcel(parcelDump('+8613800138000'))).toBe('+8613800138000');
    expect(decodeIphonesubinfoParcel(parcelDump('15580082668'))).toBe('15580082668');
  });
});

/* ------------------------------------------------------------------ */
/* 号码清洗 / 去重 / 上限 2                                             */
/* ------------------------------------------------------------------ */

describe('collectOwnPhoneNumbers（normalizeOwnPhone + 去重 + 上限 2）', () => {
  it('清洗 +86/横线/空格，拒绝 serial/空/乱码，去重保序，最多 2 个', () => {
    expect(
      collectOwnPhoneNumbers([
        '+86 155-8008-2668',
        '15580082668', // 与首项归一后重复
        'R5CN90784DH', // serial 形态：拒绝
        '',
        null,
        undefined,
        'abc123',
        '13800138000',
        '13900139000', // 超上限，丢弃
      ]),
    ).toEqual(['15580082668', '13800138000']);
  });

  it('不足 2 个/全脏 → 原样给出合法项或空数组', () => {
    expect(collectOwnPhoneNumbers(['+86 138-0013-8000'])).toEqual(['13800138000']);
    expect(collectOwnPhoneNumbers(['R5CN90784DH', 'null', '****'])).toEqual([]);
    expect(collectOwnPhoneNumbers([])).toEqual([]);
  });

  it('非数组/非字符串安全（默认参数容错）', () => {
    expect(collectOwnPhoneNumbers(null)).toEqual([]);
    expect(collectOwnPhoneNumbers(undefined)).toEqual([]);
  });
});