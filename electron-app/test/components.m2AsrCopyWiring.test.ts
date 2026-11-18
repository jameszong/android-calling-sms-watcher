/**
 * M2 文案批（2026-11-18，任务书 §5）· 组件接线静态守卫（readSrc 模式，lcCompatWiring 先例）。
 *
 * 钉死三件事：
 *  ① 门禁未通过（asrDisabled/noConsent/noApiKey）的 asr_error 一律经
 *     rendererUtil/format.asrErrorDisplay 友好化——组件不得本地拼「门禁未通过」中文，
 *     不得把 asr_error 原样透传给用户（后端写的是 '门禁未通过：asrDisabled' 机器串）。
 *  ② skipped 行显示友好原因、保留 ASR_SKIPPED_HINT 兜底——两者都经 format 单源。
 *  ③ 单声道不得被渲染成转写不了的原因（禁词钉，组件层零「无法转写/不支持转写」字面量）。
 *
 * 纯逻辑面（asrErrorDisplay 表驱动、miuiTimelineEmptyText 禁词）在
 *  rendererUtil.format.test.ts / rendererUtil.deviceCompatDisplay.test.ts 钉。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const workspace = readSrc('src/components/CallRecordingWorkspace.vue');
const timeline = readSrc('src/components/CallTranscriptTimeline.vue');
const page = readSrc('src/components/CallRecordingsPage.vue');
const fmt = readSrc('src/rendererUtil/format.ts');
const display = readSrc('src/rendererUtil/deviceCompatDisplay.ts');
const store = readSrc('src/stores/forwardRules.ts');

/* ==================== ① asr_error 门禁句友好化接线 ==================== */

describe('M2 文案批 · asr_error 一律经 asrErrorDisplay 友好化（单一出处）', () => {
  it('asrErrorDisplay 的唯一实现在 rendererUtil/format（不双出处）', () => {
    expect(fmt).toMatch(/export function asrErrorDisplay\(/);
    // 门禁原因→中文映射表只此一份（display/组件不得另写映射）
    expect(display).not.toMatch(/asrDisabled/);
    for (const src of [workspace, timeline, page]) {
      expect(src).not.toMatch(/noConsent|noApiKey/);
    }
  });
  it('工作区 skipped 行：asr_error 经 asrErrorDisplay 友好化（不原样透传机器串），空值落 ASR_SKIPPED_HINT 兜底', () => {
    expect(workspace).toMatch(/asr_status === 'skipped'[\s\S]{0,160}asrErrorDisplay\(row\.asr_error\)[\s\S]{0,80}ASR_SKIPPED_HINT/);
    // 兜底语义保留（format 里 ASR_SKIPPED_HINT 仍在）
    expect(workspace).toContain('ASR_SKIPPED_HINT');
  });
  it('列表页 skipped 行同口径：asrErrorDisplay(asr_error) 优先、ASR_SKIPPED_HINT 兜底（同一出口，不两种措辞）', () => {
    expect(page).toMatch(/asr_status === 'skipped'[\s\S]{0,160}asrErrorDisplay\(row\.asr_error\)[\s\S]{0,80}ASR_SKIPPED_HINT/);
  });
  it('组件零本地拼门禁句：不出现「门禁未通过」字面量（措辞唯一出处=format）', () => {
    for (const [name, src] of [
      ['CallRecordingWorkspace.vue', workspace],
      ['CallTranscriptTimeline.vue', timeline],
      ['CallRecordingsPage.vue', page],
    ] as const) {
      expect(src, name).not.toContain('门禁未通过');
    }
  });
});

/* ==================== ② 单声道不误归因（禁词钉） ==================== */

describe('M2 文案批 · 单声道不得被渲染成转写不了的原因', () => {
  it('时间轴/工作区/列表页零「无法转写」「不支持转写」字面量', () => {
    for (const [name, src] of [
      ['CallTranscriptTimeline.vue', timeline],
      ['CallRecordingWorkspace.vue', workspace],
      ['CallRecordingsPage.vue', page],
    ] as const) {
      expect(src, name).not.toContain('无法转写');
      expect(src, name).not.toContain('不支持转写');
    }
  });
  it('时间轴 MIUI 空态只引用 miuiTimelineEmptyText/miuiTimelineMonoText（display 单源），不本地拼', () => {
    expect(timeline).toContain('miuiTimelineEmptyText');
    expect(timeline).toContain('miuiTimelineMonoText');
    // 空态句本体不落在组件里（display 函数调用形态，不是字面量粘贴）
    expect(timeline).not.toContain('单声道不影响转写'); // 措辞在 display，组件不得复制粘贴
    expect(display).toContain('单声道不影响转写'); // 且 display 侧确实含澄清句（防「单源=空串」假接线）
  });
});

/* ==================== ③ M1：forwardRules 草稿 Proxy 不得直接过桥 ==================== */

describe('M1 · 转发规则草稿深层值不直接过桥（DataCloneError 回归守卫）', () => {
  it('draftToInput 的 wecom_users 必须拷贝（展开/toRaw），不得 `wecom_users: draft.wecom_users` 原样引用', () => {
    // 静态守卫：draftToInput 返回体里不得出现把 reactive 数组原样赋给载荷的形态
    const m = store.match(/function draftToInput[\s\S]*?wecom_users:\s*([^,\n]+)/);
    expect(m).not.toBeNull();
    // 载荷字段是拷贝表达式（展开/[...]/slice/toRaw/map），不是 `draft.wecom_users` 裸引用
    expect(m![1]).not.toMatch(/^\s*draft\.wecom_users\s*$/);
  });
});
