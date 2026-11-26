/**
 * P0-5 工作区与时间轴 · ASR 语种呈现接线静态守卫（readSrc 模式）。
 *
 * 钉死五件事：
 *  ① 工作区 ASR 元数据区显示 row.asr_language（auto/zh/en → 对应 label，
 *     null/未知 → 「未记录」；label 查 ASR_GLOBAL_LANGUAGE_OPTIONS，不另写映射）。
 *  ② P2-6：「语种已变更」提示按当前设置比较——row.asr_language（isAsrLanguageSetting
 *     过滤 wire 串）与 store.state?.settings?.asrLanguage 都已知且不同 → 非阻断提示；
 *     不再用 asr_error.includes('旧任务号已清除') 中文子串耦合。
 *  ③ doTranscribe()：asr_task_id 非空且 asr_language 为 null/未知（legacy）时
 *     先 ElMessageBox.confirm，确认后 transcribe(id,{now:true,forceResubmit:true})；
 *     known mismatch 由后端 loadJob 自动清号重排，前端不额外确认。
 *  ④ 时间轴引用 parseDialogue + speakerAttributionNotice（dialogue 单源），
 *     组件零第二份 speaker 文案。
 *  ⑤ watch 源全部原始值（禁返回新数组/对象的 getter——死循环红线）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const workspace = readSrc('src/components/CallRecordingWorkspace.vue');
const timeline = readSrc('src/components/CallTranscriptTimeline.vue');

/* ==================== ① 工作区 ASR 元数据区显示语种 ==================== */

describe('P0-5 工作区 · ASR 元数据区显示实际语种', () => {
  it('引用 row.asr_language', () => {
    expect(workspace).toMatch(/row\.asr_language/);
  });
  it('label 唯一出处在 asrLanguage 模块（组件零本地映射/零硬编码措辞）', () => {
    // Tom P2-1：label 查表已收编进 asrLanguage.asrLanguageLabel，组件不再直接查 OPTIONS 表
    expect(workspace).not.toMatch(/ASR_GLOBAL_LANGUAGE_OPTIONS/);
    // 不得有本地「自动检测/中文/英文」硬编码映射
    expect(workspace).not.toContain('自动检测');
  });
  it('null/未知显示「未记录」', () => {
    expect(workspace).toContain('未记录');
  });
});

/* ==================== ② P2-6 语种已变更提示（按当前设置比较） ==================== */

describe('P2-6 工作区 · 语种已变更提示按当前设置比较', () => {
  it('不再用 asr_error.includes(「旧任务号已清除」) 作判据', () => {
    expect(workspace).not.toContain('旧任务号已清除');
    expect(workspace).not.toMatch(/asr_error[^)]*includes\(/);
  });
  it('settings 整体取自 store.state?.settings（不存在 ⇒ null，禁止 ?? \'auto\' 假提示）', () => {
    expect(workspace).toMatch(/store\.state\?\.settings/);
    // Tom P2-5：settings 未加载时不比较——不得出现 `?? 'auto'` / `?? "auto"` 兜底假语种
    expect(workspace).not.toMatch(/settings\?\.asrLanguage\s*\?\?\s*['"]auto['"]/);
    expect(workspace).not.toMatch(/asrLanguage\s*=\s*store\.state\?\.settings\?\.asrLanguage\s*\?\?/);
  });
  it('差异提示单源 = asrSettingsMismatchNotice（语种+供应商两维，组件零本地拼文案）', () => {
    // Tom P2-1/P2-3：import 并调用纯函数，行值与当前设置全部透传，比较/文案不在 SFC 内
    expect(workspace).toMatch(/import[^;]*asrSettingsMismatchNotice[^;]*from\s*['"][^'"]*callAudio\/asrLanguage['"]/);
    expect(workspace).toMatch(/asrSettingsMismatchNotice\(\s*\{/);
    expect(workspace).toMatch(/rowLanguage:\s*[^,}]*asr_language/);
    expect(workspace).toMatch(/rowProvider:\s*[^,}]*asr_provider/);
    expect(workspace).toMatch(/currentLanguage:\s*[^,}]*asrLanguage/);
    expect(workspace).toMatch(/currentProvider:\s*[^,}]*asrProvider/);
    // 组件不再自己拼「本条按…转写」类文案（唯一出处在 asrLanguage.ts）
    expect(workspace).not.toContain('本条按');
    expect(workspace).not.toContain('重新转写将按当前设置提交');
  });
  it('存在 languageMismatchNotice（或同义 computed）并在模板渲染', () => {
    // computed 可带显式泛型（computed<string | null>），正则允许 <...> 插入
    expect(workspace).toMatch(/languageMismatchNotice\s*=\s*computed(?:<[^>]*>)?\(/);
    // 模板里必须消费该 computed（v-if 或插值）
    expect(workspace).toMatch(/v-if="languageMismatchNotice"|\{\{\s*languageMismatchNotice\s*\}\}/);
  });
  it('行语种标签走 asrLanguage 模块 import 的 asrLanguageLabel（本地函数已删）', () => {
    // Tom P2-1：label 唯一出处在 asrLanguage.ts，组件 import 使用，零本地 function 重定义
    expect(workspace).toMatch(/import[^;]*asrLanguageLabel[^;]*from\s*['"][^'"]*callAudio\/asrLanguage['"]/);
    expect(workspace).toMatch(/asrLanguageLabel\(\s*row\.asr_language\s*\)/);
    expect(workspace).not.toMatch(/function\s+asrLanguageLabel/);
  });
});

/* ==================== ③ doTranscribe forceResubmit ==================== */

describe('P0-5 工作区 · doTranscribe legacy forceResubmit', () => {
  it('legacy 判据：asr_task_id 非空且 asr_language null/未知时 ElMessageBox.confirm', () => {
    expect(workspace).toMatch(/asr_task_id/);
    expect(workspace).toMatch(/ElMessageBox\.confirm/);
    // confirm 文案含「旧任务号」或「重新提交」+「额外费用」
    expect(workspace).toMatch(/重新提交|旧任务号/);
    expect(workspace).toMatch(/额外费用|重复计费/);
  });
  it('确认后 transcribe(id,{now:true,forceResubmit:true})', () => {
    expect(workspace).toMatch(/forceResubmit:\s*isLegacy/);
    expect(workspace).toMatch(/now:\s*true/);
  });
});

/* ==================== ④ 时间轴 speakerAttributionNotice ==================== */

describe('P0-5 时间轴 · 说话人诚实退化提示', () => {
  it('引用 parseDialogue + speakerAttributionNotice（dialogue 单源）', () => {
    expect(timeline).toMatch(/parseDialogue/);
    expect(timeline).toMatch(/speakerAttributionNotice/);
  });
  it('组件零第二份 speaker 文案（不写「占位」「说话人编号」字面量）', () => {
    // 提示文案唯一出处 = speakerAttributionNotice；组件不得复制粘贴
    expect(timeline).not.toContain('说话人标记仅为占位');
    expect(timeline).not.toContain('服务端未返回任何说话人编号');
  });
});

/* ==================== ⑤ watch 源原始值（死循环红线） ==================== */

describe('P0-5 · watch 源红线', () => {
  it('工作区新增 watch 源不得返回新数组/对象', () => {
    // 剥离注释后检查：不得存在 watch(() => [a, b, c], cb) 形态（getter 返回新数组）。
    // 允许 watch([()=>x, ()=>y], cb) — 多源数组每个元素都是原始值 getter。
    // 剥离三种注释：/* */（JS）、//（行注释）、<!-- -->（HTML/文件头注释）
    const codeOnly = workspace
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/\/[^\r\n]*/g, '');
    const bad = codeOnly.match(/watch\(\s*\(\)\s*=>\s*\[[^\]]*\]/g) ?? [];
    // 过滤：如果匹配内容里每个元素都是 ()=> 形式，那是合法的数组 watch
    const violations = bad.filter((w) => !/\(\)\s*=>/.test(w.slice(w.indexOf('['))));
    expect(violations).toEqual([]);
  });
});
