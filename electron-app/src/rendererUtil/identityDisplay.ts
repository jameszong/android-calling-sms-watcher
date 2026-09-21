/**
 * 号码身份卡文案唯一出口（N 裁决；零依赖纯函数、可单测；store/组件只转发）。
 *
 * 形状取全局别名 NumberIdentityRow（types.d.ts declare global 自 db/types.ts 纯转发，
 * 渲染层不 import `../db/*`）。查找按 row.rawNumbers 对回会话原始串——
 * **渲染层零归一逻辑**（归一唯一出处在后端，④a D-3）。
 *
 * D-4 消歧：binding.side 是「终态主体全部案件中 id 最小 membership」的 side，
 * 同主体跨案 side 可能不同于某一具体案件的观感；多案时完整案号列表进 tooltip。
 *
 * M 裁决的「号码 label（若有）」段：④a 契约 NumberIdentityBinding 未带 contact.label
 * （且 ④b 绑定不传 label），此处无可显示——偏差已报 James/Tom。
 */

/** 徽标优先级（James 终裁，⑩c-1B：显式绑定压过启发式）：party > court > service > unbound */
export type NumberIdentityBadge = 'party' | 'court' | 'unbound' | 'service';

export interface NumberIdentityDisplay {
  badge: NumberIdentityBadge;
  /** 左列徽标短文案 */
  text: string;
  /** 悬停明细（含全部案号，跨案消歧出口） */
  tooltip: string;
}

const SIDE_LABEL: Record<string, string> = {
  plaintiff: '原告',
  defendant: '被告',
  third_party: '第三人',
};

function sideLabel(side: string | null): string {
  if (!side) return '';
  return SIDE_LABEL[side] ?? side;
}

/** 案号短文案：首个案号，多案追加「等 N 案」 */
function caseNumbersShort(caseNumbers: string[]): string {
  if (caseNumbers.length === 0) return '';
  if (caseNumbers.length === 1) return caseNumbers[0];
  return `${caseNumbers[0]} 等${caseNumbers.length}案`;
}

function bindingLine(binding: NumberIdentityBinding): string {
  const side = sideLabel(binding.side);
  const who = side ? `${binding.partyName}（${side}）` : binding.partyName;
  const cases = binding.caseNumbers.join(' / ');
  return cases ? `${who}：${cases}` : who;
}

/**
 * 在身份卡 rows 中查找某号码的行：rawNumbers 命中（输入原始串，trim 后口径由后端保证）
 * 或 number 精确相等（归一后串直接出现在列表里）。纯串比较，无任何归一变形。
 * ④b 收口（T-5）：唯一谓词导出，store 合并语义 / NumberBindDialog / describeNumberIdentity
 * 共用此一处，禁第二份手抄。
 */
export function findIdentityRow(
  number: string,
  identities: readonly NumberIdentityRow[],
): NumberIdentityRow | undefined {
  return identities.find((row) => row.rawNumbers.includes(number) || row.number === number);
}

export function describeNumberIdentity(input: {
  number: string;
  identities: readonly NumberIdentityRow[];
}): NumberIdentityDisplay {
  const row = findIdentityRow(input.number, input.identities);

  if (row && row.bindings.length > 0) {
    const first = row.bindings[0];
    const side = sideLabel(first.side);
    const who = side ? `${first.partyName}（${side}）` : first.partyName;
    const short = row.bindings.length > 1
      ? `${row.bindings.length} 个当事人`
      : `${who} · ${caseNumbersShort(first.caseNumbers)}`;
    return {
      badge: 'party',
      text: short.trim(),
      tooltip: row.bindings.map(bindingLine).join('\n'),
    };
  }

  // 第四态「法院号（法院名）」（⑩c-1 态 2）：纯法院绑定行 bindings=[] 但 courtBindings 非空。
  // 行序按后端 courtId 升序，首个为展示主体，全量进 tooltip（caseCount=该法院当前归属案件数）。
  const courtBindings = row?.courtBindings ?? []; // 防御：旧形状行缺键按无法院绑定处理
  if (courtBindings.length > 0) {
    const first = courtBindings[0];
    const text = courtBindings.length > 1
      ? `法院号（${first.courtName}）等${courtBindings.length}法院`
      : `法院号（${first.courtName}）`;
    return {
      badge: 'court',
      text,
      tooltip: courtBindings.map((cb) => `${cb.courtName}：当前 ${cb.caseCount} 案`).join('\n'),
    };
  }

  if (row?.isService) {
    return { badge: 'service', text: '服务号', tooltip: '运营商/银行等公共服务号码，不参与归案绑定' };
  }
  // 后端契约 rows = 「有当事人绑定 ∪ 服务号 ∪ 有法院绑定（⑩c-1 行集扩展）」；
  // 不在 rows = 未绑定。防御：万一出现「零绑定、零法院绑定且非服务号」的畸形行（不该发生），
  // 按未绑定处理而非误标服务号。
  return { badge: 'unbound', text: '未绑定', tooltip: '该号码尚未绑定当事人，可通过「归案」绑定' };
}
