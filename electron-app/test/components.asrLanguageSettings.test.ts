/**
 * P0-5 设置页 · ASR 语种设置接线静态守卫（readSrc 模式，m2AsrCopyWiring 先例）。
 *
 * 钉死七件事：
 *  ① 选项表唯一出处 = ASR_GLOBAL_LANGUAGE_OPTIONS（删旧硬编码三项 option；
 *     不得出现「自动检测/中文/英文」字面量 option 行）。
 *  ② 表单默认 asrLanguage = DEFAULT_ASR_LANGUAGE（auto，不再是 'zh'）。
 *  ③ 语种提示经 asrLanguageHint(provider, setting) 单源（不写「明确语种可提升准确率」
 *     这类无官方依据的话）。
 *  ④ asrLanguageStatus==='invalid' 时显示 ASR_LANGUAGE_INVALID_MESSAGE + raw 原串；
 *     用户改选合法值后 status 复位（watcher 源必须原始值，禁新数组/对象）。
 *  ⑤ status/raw 是派生展示字段：不得进 KEYS 保存白名单、不得进 patch（防写回 settings 表）。
 *  ⑥ save() 失败提示走 asrErrorDisplay(res.error) || '保存失败'（未知错误原文透传）。
 *  ⑦ save() 成功后 clearedTaskIds 0/1/N 三态提示（0 不弹；N 带「可能产生额外费用」）。
 *  ⑧ P2-4：DDC 提示单源 asrDdcHint——豆包 + auto（含 invalid 有效 auto）开 DDC 时提示；
 *     组件不得手抄 ASR_DDC_DIALECT_HINT 原文。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const settings = readSrc('src/components/CallRecordingSettings.vue');

/* ==================== ① 选项表唯一出处 ==================== */

describe('P0-5 设置页 · 语种选项表唯一出处 = ASR_GLOBAL_LANGUAGE_OPTIONS', () => {
  it('引用 ASR_GLOBAL_LANGUAGE_OPTIONS / DEFAULT_ASR_LANGUAGE / asrLanguageHint（单源）', () => {
    expect(settings).toMatch(/ASR_GLOBAL_LANGUAGE_OPTIONS/);
    expect(settings).toMatch(/DEFAULT_ASR_LANGUAGE/);
    expect(settings).toMatch(/asrLanguageHint/);
  });
  it('v-for 渲染选项（非硬编码三项 el-option）', () => {
    // 不得再有本地硬编码 option 行
    expect(settings).not.toMatch(/<el-option\s+label="自动检测"/);
    expect(settings).not.toMatch(/<el-option\s+label="中文"\s+value="zh"/);
    expect(settings).not.toMatch(/<el-option\s+label="英文"\s+value="en"/);
    // 必须是 v-for 绑定
    expect(settings).toMatch(/v-for="[^"]*ASR_GLOBAL_LANGUAGE_OPTIONS[^"]*"|v-for="opt in ASR_GLOBAL_LANGUAGE_OPTIONS"/);
  });
});

/* ==================== ② 表单默认语种 = auto ==================== */

describe('P0-5 设置页 · 表单默认语种', () => {
  it('form.asrLanguage 初始值 = DEFAULT_ASR_LANGUAGE（不再是 zh）', () => {
    // asrLanguage: 'zh' 或 asrLanguage: 'auto' 字面量都不行——必须引用常量
    expect(settings).not.toMatch(/asrLanguage:\s*'zh'/);
    expect(settings).toMatch(/asrLanguage:\s*DEFAULT_ASR_LANGUAGE/);
  });
});

/* ==================== ③ 语种提示单源 ==================== */

describe('P0-5 设置页 · 语种提示经 asrLanguageHint 单源', () => {
  it('提示调用 asrLanguageHint(provider, language)', () => {
    expect(settings).toMatch(/asrLanguageHint\(/);
  });
  it('不出现「明确语种可提升准确率」无官方依据措辞', () => {
    expect(settings).not.toContain('明确语种可提升准确率');
  });
});

/* ==================== ④ invalid 状态提示 ==================== */

describe('P0-5 设置页 · invalid 语种状态提示', () => {
  it('引用 ASR_LANGUAGE_INVALID_MESSAGE', () => {
    expect(settings).toMatch(/ASR_LANGUAGE_INVALID_MESSAGE/);
  });
  it('显示 raw 原串（asrLanguageRaw）', () => {
    expect(settings).toMatch(/asrLanguageRaw/);
  });
  it('invalid 横幅无尾部重复（P2-9b：不出现「...请重新选择），请重新选择」拼接）', () => {
    // 横幅模板中 ASR_LANGUAGE_INVALID_MESSAGE 后紧跟 raw 括号，不得再拼「，请重新选择。」
    expect(settings).not.toMatch(/ASR_LANGUAGE_INVALID_MESSAGE[^}]*，请重新选择。/);
  });
  it('invalid 状态有 watcher 复位逻辑（源必须原始值 form.asrLanguage）', () => {
    // watch(() => form.asrLanguage, ...) 形态（允许空白）
    expect(settings).toMatch(/watch\(\s*\(\s*\)\s*=>\s*form\.asrLanguage/);
  });
  it('watcher 内复位 status=valid 且用 isAsrLanguageSetting 判定', () => {
    // watcher 回调体内必须同时存在 status 复位与合法值判定
    expect(settings).toMatch(/asrLanguageStatus\s*=\s*'valid'/);
    expect(settings).toMatch(/isAsrLanguageSetting\(/);
  });
});

/* ==================== ⑤ status/raw 不进 KEYS / patch ==================== */

describe('P0-5 设置页 · 派生字段不落库', () => {
  it('asrLanguageStatus / asrLanguageRaw 不在 KEYS 保存白名单', () => {
    const m = settings.match(/const KEYS = \[([\s\S]*?)\] as const/);
    expect(m).not.toBeNull();
    expect(m![1]).not.toContain('asrLanguageStatus');
    expect(m![1]).not.toContain('asrLanguageRaw');
  });
});

/* ==================== ⑤b P1：invalid 状态可保存（dirty 解锁 + patch 强制写入） ==================== */

describe('P1 设置页 · invalid 语种可保存修复', () => {
  it('dirty 计算含 asrLanguageStatus === "invalid" 分支（invalid 时允许保存）', () => {
    const m = settings.match(/const dirty = computed\(\(\) => \{([\s\S]*?)\}\);/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/asrLanguageStatus\s*===\s*'invalid'/);
  });
  it('save() 对 invalid 状态强制 patch.asrLanguage = form.asrLanguage', () => {
    // patch 构建后必须有 invalid 分支的强制写入（否则用户重选 auto 无法覆盖脏 KV）
    expect(settings).toMatch(/patch\.asrLanguage\s*=\s*form\.asrLanguage/);
  });
});

/* ==================== ⑥ save() 失败提示走 asrErrorDisplay ==================== */

describe('P0-5 设置页 · 保存失败提示单源', () => {
  it('save() 里 res.error 先过 asrErrorDisplay', () => {
    expect(settings).toMatch(/asrErrorDisplay\(res\.error\)/);
  });
  it('导入 asrErrorDisplay（format 单源，组件零本地拼门禁句）', () => {
    expect(settings).toMatch(/import.*asrErrorDisplay.*from.*rendererUtil\/format/);
  });
});

/* ==================== ⑦ clearedTaskIds 0/1/N 三态 ==================== */

describe('P0-5 设置页 · clearedTaskIds 提示三态', () => {
  it('N>1 时提示「按新语种重新提交，可能产生额外费用」', () => {
    expect(settings).toMatch(/clearedTaskIds/);
    expect(settings).toContain('可能产生额外费用');
  });
  it('不显示「已清除 0 条」（0 不弹）', () => {
    expect(settings).not.toContain('已清除 0 条');
  });
});

/* ==================== ⑧ P2-4：DDC 提示单源 asrDdcHint ==================== */

describe('P2-4 设置页 · DDC auto 提示接线', () => {
  it('import asrDdcHint（文案唯一出处，组件零手抄）', () => {
    expect(settings).toMatch(/import[^;]*asrDdcHint[^;]*from\s*['"][^'"]*callAudio\/asrLanguage['"]/);
  });
  it('存在 ddcHint computed（判定只在有效值上做）', () => {
    expect(settings).toMatch(/ddcHint\s*=\s*computed\(/);
    // P2-6（Tom）：provider 必须传真实表单值，不再硬编码字面量 'doubao'——
    // 即使未来 DDC 块被移出 doubao-only 模板分支也仍正确（mimo 时 helper 返回 null）。
    expect(settings).toMatch(/asrDdcHint\(\s*form\.asrProvider\s*,\s*form\.asrLanguage\s*\)/);
    expect(settings).not.toMatch(/asrDdcHint\(\s*['"]doubao['"]\s*,/);
  });
  it('模板在 DDC 开关处 v-if 含 form.asrEnableDdc 与 ddcHint', () => {
    // v-if 条件必须同时吃到「用户打开 DDC 开关」与「asrDdcHint 非 null」两个判据
    expect(settings).toMatch(/v-if="[^"]*form\.asrEnableDdc[^"]*ddcHint[^"]*"|v-if="[^"]*ddcHint[^"]*form\.asrEnableDdc[^"]*"/);
  });
  it('组件不得手抄 ASR_DDC_DIALECT_HINT 原文', () => {
    // 字面量文案唯一出处是 asrLanguage.ts 的常量；组件引用 asrDdcHint 返回值
    expect(settings).not.toContain('方言/自动场景官方未保证语义顺滑');
    expect(settings).not.toMatch(/ASR_DDC_DIALECT_HINT\s*=/);
  });
});
