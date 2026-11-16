/**
 * E3B（2026-11-16）· 同步对话框「能力跳过」接线静态守卫（readSrc 模式，lcCompatWiring 先例；
 * 零 IO、不起组件、不挂 electronAPI）。
 *
 * 钉的四件事（任务书 §5）：
 *  ① skip 行数据源唯一＝completed.skippedByCapability 经 display 纯函数族
 *    （syncSkippedCapabilityLines/Set/PhaseTag），组件零扫数组、零文案字面量；
 *  ② skip **不进** failures——syncFailureSummary 语义零变化（skippedByCapability 不参算）；
 *  ③ 绿/黄/红三态不变式：skip 只挂中性 info「跳过」tag，success/warning/danger 判定原样；
 *  ④ 相位行被跳过相位显示「跳过」中性 tag（0/0 计数保留），不冒充 ✓/⏳。
 * 动态行为面在 rendererUtil.deviceCompatDisplay.test.ts 的 E3B 块钉。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncSkippedCapabilityLine } from '../src/rendererUtil/deviceCompatDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const dialog = readSrc('src/components/SyncProgressDialog.vue');
const display = readSrc('src/rendererUtil/deviceCompatDisplay.ts');

describe('E3B · skip 数据源与单源判定（①）', () => {
  it('说明行数据源＝syncSkippedCapabilityLines(completed)，组件零 skippedByCapability 扫数组', () => {
    expect(dialog).toContain('syncSkippedCapabilityLines');
    expect(dialog).toContain('syncSkippedCapabilitySet');
    expect(dialog).toContain('syncSkippedPhaseTag');
    expect(dialog).toMatch(/skippedLines = computed\(\(\) => syncSkippedCapabilityLines\(props\.progress\?\.completed\)\)/);
    // 判定走集合查询（单源），组件不得自己 indexOf/includes 数组
    expect(dialog).toMatch(/skipped = computed\(\(\) => syncSkippedCapabilitySet\(props\.progress\?\.completed\)\)/);
    expect(dialog).not.toMatch(/skippedByCapability\.(includes|indexOf|filter|map)/);
  });
  it('相位 tag 判定＝skipped.has(type)（三类各一次）；tag 文案/配色走 skipTag 单源', () => {
    expect(dialog).toContain("skipped.has('calls')");
    expect(dialog).toContain("skipped.has('sms')");
    expect(dialog).toContain("skipped.has('mms')");
    expect((dialog.match(/:type="skipTag\.type"/g) ?? []).length).toBe(3);
    expect((dialog.match(/\{\{ skipTag\.text \}\}/g) ?? []).length).toBe(3);
    // 组件不得出现「跳过」字面量 tag（措辞唯一出处 display.syncSkippedPhaseTag）
    expect(dialog).not.toMatch(/<el-tag[^>]*>跳过<\/el-tag>/);
  });
  it('说明行渲染：v-for skippedLines，灰色小字（color #909399，与失败行同色但文案族永不相交）', () => {
    expect(dialog).toContain('v-for="(line, li) in skippedLines"');
    expect(dialog).toMatch(/v-if="skippedLines\.length > 0"/);
    const skipBlock = dialog.slice(dialog.indexOf('v-if="skippedLines.length > 0"'));
    expect(skipBlock).toContain('color: #909399');
  });
});

describe('E3B · skip 不进 failures（②）', () => {
  it('syncFailureSummary 只认 phase 键：源内零 skippedByCapability 参算（E3A 结构保证的前端镜像）', () => {
    // display 的 syncFailureSummary 函数体不得消费 skippedByCapability
    const fnStart = display.indexOf('export function syncFailureSummary');
    const fnEnd = display.indexOf('syncAllFailedTitle', fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    expect(display.slice(fnStart, fnEnd)).not.toContain('skippedByCapability');
  });
  it('对话框三态判定不变式：failures 仍唯一消费 syncFailureSummary；绿色门仍旧', () => {
    expect(dialog).toMatch(/const failures = computed\(\(\) => syncFailureSummary\(props\.progress\?\.completed\)\)/);
    expect(dialog).toMatch(/v-if="failures\.failedKeys\.length === 0"[\s\S]{0,80}:title="successTitle" type="success"/);
    expect(dialog).toContain('failures.allFailed ? syncAllFailedTitle() : syncPartialFailedTitle()');
    // skip 行不得污染失败行渲染面（failures.lines 仍 v-for failures.lines）
    expect(dialog).toContain('v-for="(line, li) in failures.lines"');
  });
});

describe('E3B · 三态不变式（③）', () => {
  it('skip tag 只挂 info 中性色：对话框不出现 success/warning/danger 的 skip 变体', () => {
    // skipTag 单源恒 info；组件只消费 :type="skipTag.type"，不得硬编码 type
    const tagMatches = dialog.match(/<el-tag v-if="skipped\.has\('[^']+'\)"[^>]*>/g) ?? [];
    expect(tagMatches).toHaveLength(3);
    for (const m of tagMatches) {
      expect(m).not.toMatch(/type="(success|warning|danger)"/);
      expect(m).toContain(':type="skipTag.type"');
    }
  });
  it('「跳过」tag 措辞与失败行「未读取」措辞不相交（禁词镜像）', () => {
    const line = syncSkippedCapabilityLine('mms');
    expect(line).not.toContain('未读取');
    expect(line).not.toContain('失败');
    expect(line).not.toContain('错误');
  });
});

describe('E3B · 相位行跳过 tag（④）', () => {
  it('被跳过相位 v-if="skipped.has(...)" 前置，原 ✓/⏳ 包进 v-else 分支（不冒充进度/完成）', () => {
    // 每个相位行：skip tag 的 v-if 与 ✓/⏳ 的 v-else template 成对出现；
    // 完成态 alert 区另有一处既有 <template v-else>（失败分支）⇒ 总数 4
    const skipIfs = (dialog.match(/<el-tag v-if="skipped\.has\('[^']+'\)"/g) ?? []).length;
    const elseTemplates = (dialog.match(/<template v-else>/g) ?? []).length;
    expect(skipIfs).toBe(3);
    expect(elseTemplates).toBe(4);
  });
  it('0/0 计数保留：skip 相位仍渲染 current/total（tag 只解释，不抹掉计数面）', () => {
    // 三个相位行的计数 span 原样保留（未因 skip 删除）
    expect(dialog).toContain("{{ progress.calls?.current || 0 }} / {{ progress.calls?.total || 0 }}");
    expect(dialog).toContain("{{ progress.sms?.current || 0 }} / {{ progress.sms?.total || 0 }}");
    expect(dialog).toContain("{{ progress.mms?.current || 0 }} / {{ progress.mms?.total || 0 }}");
  });
});

describe('E3B · mms 指引文案纠偏（⑤）', () => {
  it('彩信 unsupported 指引不再说「工具侧无法开通」（E3A 裁决：ADB 通道＋辅助 APK 双口径如实）', () => {
    const mmsGuidance = display.match(/mmsHistory:\s*\n\s*'[^']*彩信[^']*'/)?.[0] ?? '';
    expect(mmsGuidance).toContain('ADB 通道无法读取');
    expect(mmsGuidance).toContain('辅助 APK 当前未提供彩信通道');
    expect(mmsGuidance).not.toContain('工具侧无法开通');
  });
  it('彩信标签仍「不可读」（能力标签面不放宽；纠偏只在解释文案）', () => {
    expect(display).toContain("mmsHistory: { supported: '彩信可读', unsupported: '彩信不可读', unknown: '彩信未检测' }");
  });
});
