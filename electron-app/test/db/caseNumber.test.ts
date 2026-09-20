/**
 * T18/M1 案号纯函数表驱动测试（任务书 §4 测试矩阵）。零 IO。
 */
import { describe, it, expect } from 'vitest';
import {
  CASE_TYPE_CODES,
  courtCodeFromCaseNumber,
  inferLegacyTypeAndStage,
  isSameProcedureChain,
  matchCaseNumberToCase,
  normalizeCaseNumber,
  parseCaseNumberParts,
  stageFromTypeCode,
  type CaseTypeCode,
} from '../../src/db/caseNumber';
import {
  inferCaseTypeAndStage,
  normalizeCaseNumber as normalizeViaCaseService,
} from '../../src/db/caseService';

describe('单一出处收编（任务书 §4）', () => {
  it('caseService 的 normalizeCaseNumber 就是 caseNumber.ts 的同一函数对象', () => {
    expect(normalizeViaCaseService).toBe(normalizeCaseNumber);
  });
  it('inferCaseTypeAndStage 转发与旧口径逐值一致', () => {
    for (const n of [
      '（2026）云2504民初1928号',
      '（2026）粤0605执保88号',
      '（2026）京0105民终1号',
      '（2026）沪0111民再2号',
      '（2026）川01执100号',
      '（2026）湘01行初9号',
      '（2026）黑01刑初3号',
      '（2026）鲁01破4号',
      '',
      '乱写的字符串',
    ]) {
      expect(inferCaseTypeAndStage(n)).toEqual(inferLegacyTypeAndStage(n));
    }
  });
});

describe('normalizeCaseNumber（迁移后行为不变钉桩）', () => {
  it.each([
    ['(2026)云2504民初1928号', '（2026）云2504民初1928号'],
    ['（2026） 云2504 民初1928号 ', '（2026）云2504民初1928号'],
    ['您好，关于（2025）京0105民初12345号案件的文书', '（2025）京0105民初12345号'],
    ['执 恢 一 号', '执恢一号'],
    ['', ''],
    [null, ''],
    [undefined, ''],
  ])('%s → %s', (raw, want) => {
    expect(normalizeCaseNumber(raw)).toBe(want);
  });

  it('多案号混排取第一个（既有行为，本卡未改；回归钉死防误扩）', () => {
    expect(normalizeCaseNumber('关于（2025）京0105民初12345号与（2026）云0111民初1号案件')).toBe(
      '（2025）京0105民初12345号',
    );
  });
});

describe('parseCaseNumberParts 四要素（≥12 样本）', () => {
  it('标准民初号：年/法院代字/类型代字/编号齐', () => {
    const p = parseCaseNumberParts('（2026）云0111民初2841号');
    expect(p).toMatchObject({
      year: 2026,
      courtCode: '云0111',
      typeCode: '民初',
      typeRaw: '民初',
      seqNo: '2841',
      matched: true,
    });
  });
  it('半角括号先归一再解析', () => {
    const p = parseCaseNumberParts('(2026)京0105民初12345号');
    expect(p.matched).toBe(true);
    expect(p.courtCode).toBe('京0105');
    expect(p.typeCode).toBe('民初');
  });
  it('内部空格先归一再解析', () => {
    const p = parseCaseNumberParts('（2026） 粤0605 执保88号');
    expect(p.matched).toBe(true);
    expect(p.seqNo).toBe('88');
  });
  it('编号保留前导零原文', () => {
    expect(parseCaseNumberParts('（2026）云0111民初0021号').seqNo).toBe('0021');
  });
  it('尾部带杂文可抽取（归一函数既有行为）', () => {
    const p = parseCaseNumberParts('（2026）云0111民初2841号 附件1');
    expect(p.matched).toBe(true);
    expect(p.normalized).toBe('（2026）云0111民初2841号');
  });
  it.each([
    ['（2026）云0111民初1号', '民初'],
    ['（2026）云0111财保2号', '财保'],
    ['（2026）云0111执保3号', '执保'],
    ['（2026）云0111民终4号', '民终'],
    ['（2026）云0111民申5号', '民申'],
    ['（2026）云0111民再6号', '民再'],
    ['（2026）云0111执7号', '执'],
    ['（2026）云0111执恢8号', '执恢'],
    ['（2026）云0111执异9号', '执异'],
    ['（2026）云0111立10号', '立'],
    ['（2026）云0111诉前调11号', '诉前调'],
  ] as Array<[string, CaseTypeCode]>)('代字样本 %s → %s', (raw, code) => {
    const p = parseCaseNumberParts(raw);
    expect(p.matched).toBe(true);
    expect(p.typeCode).toBe(code);
  });
  it('字典外代字（刑初）matched 但 typeCode=other，typeRaw 保留', () => {
    const p = parseCaseNumberParts('（2026）云0111刑初1号');
    expect(p.matched).toBe(true);
    expect(p.typeCode).toBe('other');
    expect(p.typeRaw).toBe('刑初');
  });
  it('缺括号/缺年度/缺号 → matched=false 全空', () => {
    for (const bad of ['2026云0111民初1号', '（26）云0111民初1号', '（2026）云0111民初1', '乱写']) {
      const p = parseCaseNumberParts(bad);
      expect(p.matched).toBe(false);
      expect(p.year).toBeNull();
      expect(p.typeCode).toBe('other');
    }
  });
  it('空/null 输入不抛', () => {
    expect(parseCaseNumberParts(null).normalized).toBe('');
    expect(parseCaseNumberParts('').matched).toBe(false);
  });
});

describe('stageFromTypeCode（PRD §2.2 枚举全覆盖）', () => {
  it.each([
    ['民初', 'first'],
    ['财保', 'preservation_review'],
    ['执保', 'preservation_exec'],
    ['民终', 'second'],
    ['民申', 'retrial'],
    ['民再', 'retrial'],
    ['执', 'enforcement'],
    ['执恢', 'enforcement_resume'],
    ['执异', 'enforcement_objection'],
    ['立', 'pre_litigation'],
    ['诉前调', 'pre_litigation'],
    ['other', 'other'],
  ] as Array<[CaseTypeCode, string]>)('%s → %s', (code, stage) => {
    expect(stageFromTypeCode(code)).toBe(stage);
  });
  it('字典完整性：stageFromTypeCode 对全字典都有定义', () => {
    for (const code of CASE_TYPE_CODES) {
      expect(typeof stageFromTypeCode(code)).toBe('string');
    }
  });
});

describe('isSameProcedureChain', () => {
  it('链内两两相关（民初↔财保/执保↔民终↔执/执恢/执异/民申/民再）', () => {
    expect(isSameProcedureChain('民初', '执保')).toBe(true);
    expect(isSameProcedureChain('民终', '执')).toBe(true);
    expect(isSameProcedureChain('执', '执恢')).toBe(true);
    expect(isSameProcedureChain('民初', '民再')).toBe(true);
  });
  it('立/诉前调/other 不参与链', () => {
    expect(isSameProcedureChain('立', '民初')).toBe(false);
    expect(isSameProcedureChain('诉前调', '民初')).toBe(false);
    expect(isSameProcedureChain('other', '民初')).toBe(false);
    expect(isSameProcedureChain('民初', 'other')).toBe(false);
  });
});

describe('courtCodeFromCaseNumber 三态判定（PRD §2.6 规则 3）', () => {
  const courts = [
    { id: 1, standard_code: '云0111' },
    { id: 2, standard_code: null },
    { id: 3, standard_code: '京0105' },
    { id: 4, standard_code: '京0105' }, // 歧义样本（合并未清理）
  ];
  it('known：恰一条命中', () => {
    expect(courtCodeFromCaseNumber('（2026）云0111民初1号', courts)).toEqual({
      status: 'known',
      courtCode: '云0111',
      courtIds: [1],
    });
  });
  it('unknown：零命中', () => {
    expect(courtCodeFromCaseNumber('（2026）川0101民初1号', courts)).toMatchObject({
      status: 'unknown',
      courtCode: '川0101',
      courtIds: [],
    });
  });
  it('ambiguous：≥2 条同代字', () => {
    expect(courtCodeFromCaseNumber('（2026）京0105民初1号', courts)).toMatchObject({
      status: 'ambiguous',
      courtIds: [3, 4],
    });
  });
  it('案号不可解析：unknown 且 courtCode=null', () => {
    expect(courtCodeFromCaseNumber('乱写', courts)).toEqual({
      status: 'unknown',
      courtCode: null,
      courtIds: [],
    });
  });
});

describe('matchCaseNumberToCase 四象限（PRD §5.1 ②）', () => {
  const base = { partyNames: ['张某', '某公司'] };
  it('象限 1 命中挂案：同年同代字 + 链内 + 有交集 → matched', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111执保66号', partyNames: ['某公司'] },
      [
        {
          caseId: 10,
          caseNumbers: ['（2026）云0111民初2841号'],
          partyNames: ['张某', '某公司', '李某'],
        },
      ],
    );
    expect(r.status).toBe('matched');
    expect(r.caseId).toBe(10);
    expect(r.candidates[0].overlap).toEqual(['某公司']);
    expect(r.candidates[0].viaCaseNumber).toBe('（2026）云0111民初2841号');
  });
  it('象限 2 建新：年代字链全对但无任何案件 → create_new', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111民初2841号', ...base },
      [],
    );
    expect(r.status).toBe('create_new');
    expect(r.caseId).toBeNull();
  });
  it('象限 3 多候选：两案都命中 → ambiguous（交人工/LLM，不自动拍板）', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111民终77号', partyNames: ['张某'] },
      [
        { caseId: 11, caseNumbers: ['（2026）云0111民初2841号'], partyNames: ['张某'] },
        { caseId: 12, caseNumbers: ['（2026）云0111财保5号'], partyNames: ['张某', '李某'] },
      ],
    );
    expect(r.status).toBe('ambiguous');
    expect(r.caseId).toBeNull();
    expect(r.candidates.map((c) => c.caseId).sort()).toEqual([11, 12]);
  });
  it('象限 4 无当事人交集：结构全对也拒（首要拒因 no_party_intersection）', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111执保66号', partyNames: ['陌生人'] },
      [{ caseId: 13, caseNumbers: ['（2026）云0111民初2841号'], partyNames: ['张某'] }],
    );
    expect(r.status).toBe('create_new');
    expect(r.rejected).toEqual([{ caseId: 13, reason: 'no_party_intersection' }]);
  });
  it('链外代字 → not_in_chain', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111诉前调1号', partyNames: ['张某'] },
      [{ caseId: 14, caseNumbers: ['（2026）云0111民初2号'], partyNames: ['张某'] }],
    );
    expect(r.rejected).toEqual([{ caseId: 14, reason: 'not_in_chain' }]);
  });
  it('年不同 → year_mismatch；代字不同 → court_code_mismatch', () => {
    const cases = [
      { caseId: 15, caseNumbers: ['（2025）云0111民初1号'], partyNames: ['张某'] },
      { caseId: 16, caseNumbers: ['（2026）京0105民初1号'], partyNames: ['张某'] },
    ];
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111民终2号', partyNames: ['张某'] },
      cases,
    );
    expect(r.rejected).toContainEqual({ caseId: 15, reason: 'year_mismatch' });
    expect(r.rejected).toContainEqual({ caseId: 16, reason: 'court_code_mismatch' });
    expect(r.status).toBe('create_new');
  });
  it('输入不可解析 → create_new，reasons 走空候选路径', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '这不是案号', partyNames: ['张某'] },
      [{ caseId: 17, caseNumbers: ['（2026）云0111民初1号'], partyNames: ['张某'] }],
    );
    expect(r.status).toBe('create_new');
    expect(r.input.matched).toBe(false);
  });
  it('候选多案号取交集最大的一条命中', () => {
    const r = matchCaseNumberToCase(
      { caseNumber: '（2026）云0111执3号', partyNames: ['张某', '李某', '王某'] },
      [
        {
          caseId: 18,
          caseNumbers: ['（2026）云0111民初1号', '（2026）云0111民终2号'],
          partyNames: ['张某', '李某', '赵某', '钱某'],
        },
      ],
    );
    expect(r.status).toBe('matched');
    expect(r.candidates[0].viaCaseNumber).toBe('（2026）云0111民初1号');
    expect(r.candidates[0].overlap.length).toBe(2);
  });
});
