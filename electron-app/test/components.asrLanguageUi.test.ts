/**
 * P0-5 工作区与时间轴 · ASR 语种呈现接线静态守卫（readSrc 模式）。
 *
 * 钉死五件事：
 *  ① 工作区 ASR 元数据区显示 row.asr_language（auto/zh/en → 对应 label，
 *     null/未知 → 「未记录」；label 查 ASR_GLOBAL_LANGUAGE_OPTIONS，不另写映射）。
 *  ② row.asr_status==='queued' 且 asr_error 含「旧任务号已清除」时显示该中文原因
 *     （非阻断，不冒充 failed）。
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
  it('label 查 ASR_GLOBAL_LANGUAGE_OPTIONS（不另写映射）', () => {
    expect(workspace).toMatch(/ASR_GLOBAL_LANGUAGE_OPTIONS/);
    // 不得有本地「自动检测/中文/英文」硬编码映射
    expect(workspace).not.toContain('自动检测');
  });
  it('null/未知显示「未记录」', () => {
    expect(workspace).toContain('未记录');
  });
});

/* ==================== ② queued + 旧任务号已清除 ==================== */

describe('P0-5 工作区 · queued 行语种变更提示', () => {
  it('引用「旧任务号已清除」或对应判据', () => {
    expect(workspace).toMatch(/旧任务号已清除|asr_error.*清除/);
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
