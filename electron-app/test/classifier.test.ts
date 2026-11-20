import { describe, it, expect } from 'vitest';
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import {
  matchBuiltin,
  PRACTICAL_CHECKLIST,
  SKIP_KEYWORDS,
  shouldSkipImport,
  DOC_TYPE_TITLES,
  getChecklistItemName,
  PROGRAMMATIC_NOTICE_PATTERNS,
  isProgrammaticNoticeDoc,
} from '../src/classifier/rules';
import {
  classifyDocument,
  extractLearnableKeywords,
  detectLearningConflict,
  type ClassifyInput,
} from '../src/classifier/documentClassifier';
import type { ArchiveRuleRow } from '../src/db/types';

function rule(partial: Partial<ArchiveRuleRow> & { keyword: string; item_code: string }): ArchiveRuleRow {
  return {
    id: Math.floor(Math.random() * 1e6),
    scope: '*',
    hit_count: 1,
    source: 'learned',
    created_at: '',
    updated_at: '',
    ...partial,
  };
}

describe('rules.matchBuiltin — 法院常见文书归类', () => {
  const cases: Array<[string, string | undefined, string, string]> = [
    // [文件名, 相对路径, 期望 itemCode, 期望 docType/标题包含]
    ['传票.pdf', undefined, 'p02', '传票'],
    ['（2026）云0381民初3259号开庭传票.pdf', undefined, 'p02', '开庭传票'],
    ['出庭通知书.docx', undefined, 'p02', '出庭通知书'],
    ['受理案件通知书.pdf', undefined, 'p01', '受理'],
    ['诉讼费用交纳通知书.pdf', undefined, 'p01', '诉讼费用交纳通知书'],
    ['应诉通知书.pdf', undefined, 'p01', '应诉通知书'],
    ['民事判决书.pdf', undefined, 'p06', '民事判决书'],
    ['民事调解书.pdf', undefined, 'p06', '民事调解书'],
    ['裁判文书生效证明.pdf', undefined, 'p06', '裁判文书生效证明'],
    ['财产保全裁定书.pdf', undefined, 'p03', '财产保全裁定书'],
    ['民事裁定书.pdf', undefined, 'p06', '民事裁定书'],
    ['执行裁定书.pdf', undefined, 'p07', '执行裁定书'],
    ['终本裁定书.pdf', undefined, 'p07', '终本'],
    ['举证通知书.pdf', undefined, 'p04', '举证通知书'],
    ['证据清单(原告).pdf', undefined, 'p04', '证据清单'],
    ['庭审笔录.pdf', undefined, 'p05', '庭审笔录'],
    ['张三起诉状.pdf', undefined, 'p05', '起诉状'],
    ['民事答辩状.docx', undefined, 'p05', '答辩状'],
    ['代理词.pdf', undefined, 'p05', '代理词'],
    ['执行通知书.pdf', undefined, 'p07', '执行通知书'],
    ['诉讼费发票.pdf', undefined, 'p08', '发票'],
    ['诉讼权利义务告知书.pdf', undefined, 'p09', '告知书'],
    ['办案服务质量监督卡.pdf', undefined, 'p10', '监督卡'],
  ];

  it.each(cases)('%s → %s', (filename, relPath, itemCode) => {
    const m = matchBuiltin(filename, relPath);
    expect(m).not.toBeNull();
    expect(m!.itemCode).toBe(itemCode);
  });

  it('「裁判文书生效证明」不得被「调解书/证明」抢命中', () => {
    const m = matchBuiltin('裁判文书生效证明.pdf');
    expect(m!.title).toBe('裁判文书生效证明');
    expect(m!.itemCode).toBe('p06');
  });

  it('具体词优先于泛指词：财产保全裁定书 → p03 而非 p06', () => {
    expect(matchBuiltin('财产保全裁定书.pdf')!.itemCode).toBe('p03');
  });

  it('文件名未命中时回退相对路径目录关键词', () => {
    expect(matchBuiltin('扫描件001.pdf', '证据/一审/扫描件001.pdf')!.itemCode).toBe('p04');
  });

  it('2026-11-20 事故钉：目录兜底命中标记 fromPath（目录关键词不得当标题）', () => {
    const m = matchBuiltin('还款计划.pdf', '（2026）桂0124执异30号/07-执行文书/还款计划.pdf');
    expect(m).not.toBeNull();
    expect(m!.itemCode).toBe('p07');
    expect(m!.fromPath).toBe(true);
    expect(m!.title).toBe('执行'); // title 记命中关键词（目录词），docTitle 由 classifyDocument 另算
  });

  it('文件名命中不标 fromPath', () => {
    expect(matchBuiltin('执行通知书.pdf', '执行/执行通知书.pdf')!.fromPath).toBe(false);
  });

  it('无关文件返回 null', () => {
    expect(matchBuiltin('旅游照片.jpg')).toBeNull();
    expect(matchBuiltin('')).toBeNull();
  });

  it('跳过词：快递单/银行卡不导入', () => {
    expect(shouldSkipImport('顺丰快递单.pdf')).toBe(true);
    expect(shouldSkipImport('银行卡复印件.jpg')).toBe(true);
    expect(SKIP_KEYWORDS.length).toBeGreaterThan(10);
    expect(shouldSkipImport('传票.pdf')).toBe(false);
  });
});

describe('清单常量', () => {
  it('实用版清单恰为 10 项且编码 p01..p10', () => {
    expect(PRACTICAL_CHECKLIST).toHaveLength(10);
    expect(PRACTICAL_CHECKLIST.map((c) => c.code)).toEqual(
      Array.from({ length: 10 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`),
    );
  });

  it('本期不提供评查版清单（防止 ELv2 派生数据复活，见 checklist.ts 头部说明）', async () => {
    const mod = await import('../src/classifier/checklist');
    expect((mod as Record<string, unknown>).LITIGATION_CHECKLIST).toBeUndefined();
    expect((mod as Record<string, unknown>).CRIMINAL_CHECKLIST).toBeUndefined();
    expect((mod as Record<string, unknown>).NON_LITIGATION_CHECKLIST).toBeUndefined();
    expect((mod as Record<string, unknown>).REVIEW_CHECKLISTS).toBeUndefined();
    expect(Object.keys(mod).sort()).toEqual(
      ['PRACTICAL_CHECKLIST', 'getArchiveItemFolder', 'getChecklist', 'getChecklistItemName', 'isGeneratedItem'],
    );
  });

  it('归档模板仅允许 practical', async () => {
    const { getChecklist } = await import('../src/classifier/checklist');
    expect(getChecklist('practical')).toHaveLength(10);
  });

  it('清单编码唯一', () => {
    const codes = PRACTICAL_CHECKLIST.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('getChecklistItemName：实用版 code 可解析；评查版 code 已删除，回退返回原 code', () => {
    expect(getChecklistItemName('p02')).toBe('应诉通知与传票');
    // 评查版条目因 ELv2 派生问题已删除，未知 code 回退为原值（UI 不致于空白）
    expect(getChecklistItemName('lt_17')).toBe('lt_17');
  });

  it('DOC_TYPE_TITLES 覆盖全部种类键', () => {
    expect(Object.keys(DOC_TYPE_TITLES).length).toBe(15);
  });
});

describe('extractLearnableKeywords — 关键词学习', () => {
  it('「张三起诉状」脱壳为「起诉状」', () => {
    const kws = extractLearnableKeywords('张三起诉状.pdf');
    expect(kws).toContain('起诉状');
    expect(kws.some((k) => k.includes('张三'))).toBe(false);
  });

  it('去案号/括号/页码/数字后仍能提取白名单词', () => {
    const kws = extractLearnableKeywords('（2026）云0381民初3259号民事判决书(第1页).pdf');
    expect(kws).toContain('民事判决书');
    expect(kws.join('')).not.toContain('2026');
  });

  it('合法复合文书名保留（缴纳保全费通知书不被错误脱壳）', () => {
    const kws = extractLearnableKeywords('诉讼费用交纳通知书.pdf');
    expect(kws.length).toBeGreaterThan(0);
  });

  it('不含任何文书词的文件名返回空（不学习人名）', () => {
    expect(extractLearnableKeywords('李四与王五的合影.jpg')).toEqual([]);
  });
});

describe('detectLearningConflict — 冲突检测', () => {
  const rules = [
    rule({ id: 1, scope: '*', keyword: '传票', item_code: 'p02', hit_count: 3 }),
    rule({ id: 2, scope: 'civil', keyword: '通知书', item_code: 'p01' }),
  ];

  it('同关键词映射到不同归档项 → 冲突', () => {
    expect(detectLearningConflict('传票', 'p09', '*', rules)).toBe(true);
  });

  it('同关键词映射到相同归档项 → 非冲突（幂等强化）', () => {
    expect(detectLearningConflict('传票', 'p02', '*', rules)).toBe(false);
  });

  it('scope 不同（* 与 civil）视为不同规则，可按案件类型消歧', () => {
    expect(detectLearningConflict('通知书', 'p09', '*', rules)).toBe(false);
    expect(detectLearningConflict('通知书', 'p09', 'civil', rules)).toBe(true);
  });

  it('大小写/空白归一化', () => {
    expect(detectLearningConflict(' 传票 ', 'p09', '*', rules)).toBe(true);
  });
});

describe('classifyDocument — 综合优先级', () => {
  const rules = [
    // 学习规则：把「廉政监督卡」从默认 p09 纠正到 p10
    rule({ id: 1, scope: '*', keyword: '廉政监督卡', item_code: 'p10', hit_count: 5 }),
    // 等长冲突示例：hit_count 高者胜
    rule({ id: 2, scope: '*', keyword: '告知书', item_code: 'p09', hit_count: 2 }),
    rule({ id: 3, scope: '*', keyword: '风险告知书', item_code: 'p03', hit_count: 9 }),
  ];

  it('学习规则优先于内置规则', () => {
    const input: ClassifyInput = { filename: '某某案廉政监督卡.pdf' };
    const r = classifyDocument(input, rules)!;
    expect(r.itemCode).toBe('p10');
    expect(r.source).toBe('learned');
    expect(r.itemName).toBe('其他材料');
  });

  it('无学习命中时回退内置规则', () => {
    const r = classifyDocument({ filename: '传票.pdf' }, rules)!;
    expect(r.itemCode).toBe('p02');
    expect(r.source).toBe('builtin');
    expect(r.docType).toBe('summons');
  });

  it('内置未命中且无学习规则 → null（交人工/AI）', () => {
    expect(classifyDocument({ filename: '随手记.txt' }, rules)).toBeNull();
  });

  it('2026-11-20 事故钉：path-only 命中 → docTitle=文件名去扩展名（不得把目录「执行」当标题）', () => {
    const rel = '（2026）桂0124执异30号/07-执行文书';
    const r1 = classifyDocument({ filename: '还款计划.pdf', relativePath: `${rel}/还款计划.pdf` }, rules)!;
    expect(r1.itemCode).toBe('p07');
    expect(r1.docTitle).toBe('还款计划');
    const r2 = classifyDocument({ filename: '微信支付截图.pdf', relativePath: `${rel}/微信支付截图.pdf` }, rules)!;
    expect(r2.docTitle).toBe('微信支付截图');
  });

  it('具体词标题：执行异议申请书 → p07/execution 且 docTitle=具体词', () => {
    const r = classifyDocument({ filename: '执行异议申请书.pdf' }, rules)!;
    expect(r.itemCode).toBe('p07');
    expect(r.docType).toBe('execution');
    expect(r.docTitle).toBe('执行异议申请书');
  });

  it('学习规则取最长命中关键词（风险告知书 压过 告知书）', () => {
    const r = classifyDocument({ filename: '诉讼风险告知书.pdf' }, rules)!;
    expect(r.docTitle).toBe('风险告知书');
    expect(r.itemCode).toBe('p03');
  });

  it('scope 仅匹配当前案件类型', () => {
    const scoped = [rule({ scope: 'criminal', keyword: '通知书', item_code: 'p02' })];
    expect(classifyDocument({ filename: '开庭通知书.pdf', caseType: 'civil' }, scoped)?.source ?? 'builtin').toBe('builtin');
    const hit = classifyDocument({ filename: '开庭通知书.pdf', caseType: 'criminal' }, scoped);
    expect(hit!.source).toBe('learned');
    expect(hit!.itemCode).toBe('p02');
  });
});

describe('归档清单单一事实源（防漂移回归）', () => {
  it('classifier 与 archive 必须是同一份清单对象引用', async () => {
    const rules = await import('../src/classifier/rules');
    const archiveTypes = await import('../src/archive/archiveTypes');
    const checklist = await import('../src/classifier/checklist');
    expect(rules.PRACTICAL_CHECKLIST).toBe(checklist.PRACTICAL_CHECKLIST);
    expect(archiveTypes.PRACTICAL_CHECKLIST).toBe(checklist.PRACTICAL_CHECKLIST);
    // 评查版清单已删除（ELv2 派生），不应以任何形式复活
    expect((archiveTypes as Record<string, unknown>).LITIGATION_CHECKLIST).toBeUndefined();
  });

  it('同一 code 在分类器与卷宗侧解析出的名称完全一致', async () => {
    const { getChecklistItemName } = await import('../src/classifier/rules');
    const { getChecklist } = await import('../src/archive/archiveTypes');
    for (const item of getChecklist('practical')) {
      expect(getChecklistItemName(item.code)).toBe(item.name);
    }
  });

  it('清单中不得残留重复 code（重复定义会破坏页码顺序）', async () => {
    const { getChecklist } = await import('../src/archive/archiveTypes');
    const codes = getChecklist('practical').map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('docType 关键词级判定（防止同项内错标）', () => {
  // 同一个归档项（p06）内部包含判决书/裁定书/调解书/决定书，
  // 旧实现把 docType 挂在规则级，导致调解书被标成"判决书"。
  const docTypeCases: Array<[string, string, string]> = [
    ['民事判决书.pdf', 'p06', 'judgment'],
    ['民事裁定书.pdf', 'p06', 'ruling'],
    ['民事调解书.pdf', 'p06', 'mediation'],
    ['民事决定书.pdf', 'p06', 'decision'],
    ['支付令.pdf', 'p06', 'decision'],
    ['裁判文书生效证明.pdf', 'p06', 'judgment'],
    ['传票.pdf', 'p02', 'summons'],
    ['开庭通知书.pdf', 'p02', 'summons'],
    ['受理案件通知书.pdf', 'p01', 'acceptance'],
    ['诉讼费用交纳通知书.pdf', 'p01', 'fee_notice'],
    ['交费通知书.pdf', 'p01', 'fee_notice'],
    ['庭审笔录.pdf', 'p05', 'court_record'],
    ['调查笔录.pdf', 'p05', 'court_record'],
    ['证据清单.pdf', 'p04', 'evidence'],
    ['诉讼费发票.pdf', 'p08', 'payment'],
    ['执行通知书.pdf', 'p07', 'execution'],
    ['诉讼权利义务告知书.pdf', 'p09', 'notice'],
    ['廉政监督卡.pdf', 'p10', 'supervision_card'],
  ];

  it.each(docTypeCases)('%s → item %s / docType %s', (filename, itemCode, docType) => {
    const m = matchBuiltin(filename);
    expect(m, `未命中: ${filename}`).not.toBeNull();
    expect(m!.itemCode).toBe(itemCode);
    expect(m!.docType).toBe(docType);
  });

  it('五种 DocType 在生产路径可达（不是死枚举）', () => {
    const reachable = new Set(docTypeCases.map(([, , dt]) => dt));
    for (const dt of ['mediation', 'decision', 'ruling', 'fee_notice', 'court_record', 'supervision_card']) {
      expect(reachable.has(dt), `DocType ${dt} 不可达`).toBe(true);
    }
  });

  it('doc_type 标签经 decorateDocRow 输出正确中文', async () => {
    const { decorateDocRow } = await import('../src/db/documentService');
    const row = decorateDocRow({ doc_type: 'mediation', archive_item: 'p06', document_name: '民事调解书.pdf' });
    expect(row.doc_type_label).toBe('调解书');
    expect(row.archive_item_name).toBe('裁判文书');
    // 未知/空值不炸
    expect(decorateDocRow({ doc_type: null, archive_item: null }).doc_type_label).toBe('');
  });
});

describe('ELv2 派生清单的内容级防复活守卫（堵住"不导出地复活"）', () => {
  // 动态收集待扫文件：不写死清单，避免“把派生数组放进第 6 个文件”绕过；
  // 也避免从非项目根 cwd 运行时因文件不存在而静默全通过。
  const SCAN_DIRS = ['src/classifier', 'src/archive', 'src/db'];
  function collectSourceFiles(): string[] {
    const fsSync = nodeFs;
    const pathSync = nodePath;
    const root = process.cwd();
    const out: string[] = [];
    for (const dir of SCAN_DIRS) {
      const abs = pathSync.join(root, dir);
      if (!fsSync.existsSync(abs)) continue;
      for (const name of fsSync.readdirSync(abs)) {
        if (/\.(ts|js)$/.test(name) && !name.endsWith('.d.ts')) out.push(pathSync.join(dir, name));
      }
    }
    return out;
  }
  const SCANNED = collectSourceFiles();

  // 先确认确实扫到了文件，防止“扫描集为空 = 全绿”的假阴性
  it('守卫确实扫描到源文件（防空跑）', () => {
    expect(SCANNED.length, `未扫到任何文件，cwd=${process.cwd()}`).toBeGreaterThanOrEqual(6);
  });

  // 法穿 constants.py 中可识别的派生条目名与“尾部编号插第 5 位”的 code。
  // 单个通用档案术语（如“卷内目录”）不具独特性，名称类用“组合特征”：
  // 同一文件命中 ≥3 个即视为整份清单复活。
  const FORBIDDEN_NAMES = [
    '办案小结',
    '律师办案工作日记',
    '集体讨论记录',
    '办案服务质量监督卡',
    '案件其它关联材料',
    '授权委托证明材料',
    '委托人提供的案件材料',
    '结案归档登记表',
  ];
  const NAME_SIGNATURE_THRESHOLD = 3;
  // 覆盖单/双引号与反引号三种字面量写法（仅匹配单引号可被绕过）
  const FORBIDDEN_CODES = ['lt_1', 'lt_2', 'lt_3', 'lt_4', 'lt_7', 'lt_17', 'lt_20', 'cr_1', 'cr_14', 'cr_18', 'nl_1', 'nl_10', 'nl_12'];

  it.each(SCANNED.map((f) => [f] as const))('%s 不含派生 code，且派生条目名不超组合阈值', async (rel) => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(rel, 'utf8');
    // 允许出现在注释里（作为历史/禁止性说明），因此先剔除注释块再比对
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    for (const c of FORBIDDEN_CODES) {
      const re = new RegExp(`['\`"]${c}['\`"]`);
      expect(re.test(code), `${rel} 含派生编码「${c}」`).toBe(false);
    }
    const hits = FORBIDDEN_NAMES.filter((n) => code.includes(n));
    expect(
      hits.length,
      `${rel} 命中 ${hits.length} 个派生条目名（阈值 ${NAME_SIGNATURE_THRESHOLD}）：${hits.join('、')}`,
    ).toBeLessThan(NAME_SIGNATURE_THRESHOLD);
  });

  it('getChecklist 对任何入参都只返回实用版 p01..p10（无隐藏分支）', async () => {
    const { getChecklist } = await import('../src/classifier/checklist');
    const expected = Array.from({ length: 10 }, (_, i) => `p${String(i + 1).padStart(2, '0')}`);
    for (const bogus of ['practical', 'litigation', 'criminal', 'non_litigation', undefined, '', 'zzz'] as never[]) {
      expect(getChecklist(bogus).map((c) => c.code)).toEqual(expected);
    }
  });
});

describe('真实数据回灌发现的规则缺口（防回归）', () => {
  // 下列用例来自 250 份真实法院文书的错标/漏标样本
  const cases: Array<[string, string, string]> = [
    // 裸词「裁定」曾被回退成规则级 judgment
    ['民初3259号之一-撤诉裁定.pdf', 'p06', 'ruling'],
    ['民事裁定.pdf', 'p06', 'ruling'],
    ['转为普通程序独任审理裁定.pdf', 'p06', 'ruling'],
    ['一审判决如下.pdf', 'p06', 'judgment'],
    // 风险提示书/须知类此前完全无规则，25 份未分类的主力
    ['诉讼风险提示书.pdf', 'p09', 'notice'],
    ['人民法院民事诉讼风险提示书.pdf', 'p09', 'notice'],
    ['（黔）诚信诉讼提示书.pdf', 'p09', 'notice'],
    ['诉讼须知材料.pdf', 'p09', 'notice'],
  ];

  it.each(cases)('%s → %s / %s', (filename, itemCode, docType) => {
    const m = matchBuiltin(filename);
    expect(m, `未命中: ${filename}`).not.toBeNull();
    expect(m!.itemCode).toBe(itemCode);
    expect(m!.docType).toBe(docType);
  });

  it('免归档材料仍被黑名单拦住（不得因新增 p09 规则而放过）', () => {
    expect(shouldSkipImport('退费账户确认书.pdf')).toBe(true);
    expect(shouldSkipImport('诉讼风险提示书.pdf')).toBe(false);
  });
});

describe('卡⑧ 程序化告知书清单（裁决 D：仅待办豁免消费，不拦入库）', () => {
  it('种子清单命中（用户点名 3 项，子串匹配）', () => {
    expect([...PROGRAMMATIC_NOTICE_PATTERNS]).toEqual(['三个规定', '廉政监督', '虚假诉讼风险']);
    expect(isProgrammaticNoticeDoc('防止干预司法“三个规定”告知书.pdf')).toBe(true);
    expect(isProgrammaticNoticeDoc('廉政监督卡.pdf')).toBe(true);
    expect(isProgrammaticNoticeDoc('虚假诉讼风险告知书.pdf')).toBe(true);
  });
  it('清单外文书不命中（判决书 / 非清单内告知书）', () => {
    expect(isProgrammaticNoticeDoc('民事判决书.pdf')).toBe(false);
    expect(isProgrammaticNoticeDoc('举证告知书.pdf')).toBe(false);
    expect(isProgrammaticNoticeDoc('诉讼风险提示书.pdf')).toBe(false);
  });
  it('空串 / null 入参不命中（防御）', () => {
    expect(isProgrammaticNoticeDoc('')).toBe(false);
    expect(isProgrammaticNoticeDoc(null as unknown as string)).toBe(false);
    expect(isProgrammaticNoticeDoc(undefined as unknown as string)).toBe(false);
  });
});
