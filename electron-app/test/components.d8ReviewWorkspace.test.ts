/**
 * D8-1 复核全页工作区 · 接线守卫（readSrc 静态模式，components.caseAssignI10a 先例；零 IO、不起组件）
 *
 * 背景（用户真机反馈①③④）：复核从 el-dialog 弹窗改为全页三段式工作区（设计图
 * docs/设计原型-录音转写时间轴-2026-09-22.html 为验收基准），「试听」并入复核、
 * 列表行操作区精简（转写钮冗余收工作区侧栏）。本文件钉的是**迁移不丢、退役不复苏、
 * 载体状态单源**三类回归：
 *  ① 退役钉：CallRecordingReviewDialog 文件删除 + 全 src 零 import/挂载（第二入口不许留）；
 *  ② 合并钉：列表页零 audio、零「试听」、零行内展开播放器、零行内「转写」钮；
 *  ③ 载体单源钉：可见性/目标行只活在 store（reviewVisible/reviewId），openDetail 不再翻可见性
 *     （「事件偷开窗」与「组件各持一份开关」两头都拦）；
 *  ④ 零丢失钉：工作区侧栏/顶栏逐项承接旧弹窗能力（导出双钮 F-3′ gate／纪要五态+复制／
 *     逐句校对载荷上收下转／归案 CasePickerField／决策面 confirm 四条款入参）；
 *  ⑤ 打印宿主块随迁（T2-1「谁持布局类谁管打印块」）：crw-* 出件显隐 + ttl-tomb 排除归工作区，
 *     Timeline 不再点名任何宿主类；
 *  ⑥ watch 原始值源（「只有转圈」事故红线）：新组件不得出现 getter 返新数组的 watch 源。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 剥块注释与行注释（沿用 callAudioSpliceDisplay.test.ts 的 plain 口径） */
function plain(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}
/** 模板注释也剥（头注释里讲契约会提到 audio/弹窗字样，不算元素/入口） */
function stripAll(src: string): string {
  return plain(src).replace(/<!--[\s\S]*?-->/g, ' ');
}

const WS = readSrc('src/components/CallRecordingWorkspace.vue');
const PAGE = readSrc('src/components/CallRecordingsPage.vue');
const TIMELINE = readSrc('src/components/CallTranscriptTimeline.vue');
const STORE = readSrc('src/stores/callRecordings.ts');

describe('D8-1 · 复核弹窗退役（第二入口不许留）', () => {
  it('CallRecordingReviewDialog.vue 文件已删除（删除前全仓 grep 活消费者已随本卡迁移）', () => {
    expect(fs.existsSync(path.join(ROOT, 'src/components/CallRecordingReviewDialog.vue'))).toBe(false);
  });

  it('src 目录零 import/挂载该组件（注释里的历史注记除外，用剥注释面判）', () => {
    const offenders: string[] = [];
    // walk 收绝对路径（path.join 遇第二参绝对路径不会重置，首参二拼即 ENOENT——施工期踩过一次）
    const walk = (absDir: string): string[] => {
      const out: string[] = [];
      for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
        const p = path.join(absDir, ent.name);
        if (ent.isDirectory()) out.push(...walk(p));
        else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
      }
      return out;
    };
    for (const file of walk(path.join(ROOT, 'src'))) {
      const code = stripAll(fs.readFileSync(file, 'utf8'));
      if (/CallRecordingReviewDialog/.test(code)) offenders.push(path.relative(ROOT, file));
    }
    expect(offenders).toEqual([]);
  });
});

describe('D8-1 · 试听并入 + 行操作区精简（列表页负向钉）', () => {
  it('列表页零 audio、零「试听」、零行内展开播放器机制（toggleExpand/audioFailed/展开行气泡组件）', () => {
    const code = stripAll(PAGE);
    expect(code).not.toMatch(/<audio\b/);
    expect(code).not.toContain('试听');
    expect(code).not.toContain('toggleExpand');
    expect(code).not.toContain('audioFailed');
    expect(code).not.toContain('type="expand"');
    expect(code).not.toContain('CallTranscriptDialogue');
    expect(code).not.toContain('seekFromRow');
  });

  it('行内「转写」钮收工作区：列表零转写动作钮（批量转写走 store.batchTranscribe 不许误删）', () => {
    const code = stripAll(PAGE);
    expect(code).not.toContain('重新转写');
    expect(code).not.toContain('async function doTranscribe');
    expect(code).toContain('store.batchTranscribe()');
  });

  it('行操作 = 复核 + 保存 + 丢弃 + 更多；复核走 store 单门（不再组件级弹窗开关）', () => {
    const code = stripAll(PAGE);
    expect(code).toContain('store.openReviewWorkspace(row.id)');
    expect(code).toContain('doKeep(row)');
    expect(code).toContain('doDiscard(row)');
    // R1/R4 回收动作归「更多」下拉（命令字 + 原函数存活）
    expect(code).toContain("command=\"relink\"");
    expect(code).toContain("command=\"setnumber\"");
    expect(code).toContain('async function onRelink');
    expect(code).toContain('async function onSetNumber');
    // 旧组件级开关双状态删净（消费 store.reviewVisible 合法，禁的是本地同名状态）
    expect(code).not.toContain('const reviewVisible');
    expect(code).not.toContain('const reviewId');
  });
});

describe('D8-1 · 载体状态单源（store 驱动，CasesPage→CaseWorkspace 同构）', () => {
  it('store：reviewVisible/reviewId + openReviewWorkspace/closeReviewWorkspace 为唯一开关面', () => {
    const code = plain(STORE);
    expect(code).toContain('const reviewVisible = ref(false)');
    expect(code).toContain('const reviewId = ref<number | null>(null)');
    expect(code).toContain('function openReviewWorkspace(id: number)');
    expect(code).toContain('function closeReviewWorkspace()');
    // 旧名彻底消失于代码面（名字不得比载体活得久；注释里的更名注记不算复苏）
    expect(plain(STORE)).not.toContain('dialogVisible');
  });

  it('openDetail 是纯读路径：不翻可见性（事件/取数不许偷开工作区）', () => {
    const fn = STORE.slice(STORE.indexOf('async function openDetail'), STORE.indexOf('function closeDetail'));
    // P2-1：在途态改为请求计数（detailLoading 是其 computed 投影），钉住「进入时计数 +1」这一实现事实
    expect(fn).toContain('detailInFlight.value += 1');
    expect(fn).not.toContain('reviewVisible.value = true');
    expect(fn).not.toContain('dialogVisible');
  });

  it('页面挂载钉 store.reviewVisible（v-if）+ 列表让位（v-show），单一可见性消费者', () => {
    expect(PAGE).toContain('<CallRecordingWorkspace v-if="store.reviewVisible" />');
    expect(PAGE).toContain('v-show="!store.reviewVisible"');
  });
});

describe('D8-1 · 能力零丢失（工作区逐项承接旧弹窗）', () => {
  it('时间轴 + 逐句校对载荷上收下转（corrections-payload → confirm 的 correctionsJson）', () => {
    expect(WS).toMatch(/<CallTranscriptTimeline\b/);
    expect(WS).toContain('@corrections-payload="correctionsPayload = $event"');
    expect(WS).toContain('correctionsJson: correctionsPayload.value');
    // 有效写路径谓词单一出处 parseDialogue（整片 textarea 只给无分段行）
    expect(WS).toContain('parseDialogue');
    expect(WS).toContain('v-if="!hasDialogue"');
  });

  it('导出双格式钮：F-3′ gate 两钮共用单源 + 在途互斥不冒充进度 + 指路文案逐字未漂移', () => {
    expect(WS).toContain("doExport('txt')");
    expect(WS).toContain("doExport('srt')");
    expect(WS).toContain(':disabled="exportDisabled"');
    expect(WS).toContain(':title="exportDirtyTitle"');
    expect(WS).toContain("exportingFormat.value = format");
    // D7-4B 冻结文案：跨载体迁移必须逐字节同一串（改字即红）
    expect(WS).toContain('当前有未保存的逐句校订：导出按已落库状态出件，请先「确认保存」再导出');
    // 导出 gate 的谓词不自造：hasDialogue/busy/summaryGenerating/correctionsPayload 四条件与
    const gate = WS.slice(WS.indexOf('const exportDisabled = computed'), WS.indexOf('const exportDirtyTitle'));
    expect(gate).toContain('!hasDialogue.value');
    expect(gate).toContain('summaryGenerating.value');
    expect(gate).toContain('correctionsPayload.value !== null');
  });

  it('纪要五态 + 重新生成/重试 + 复制纪要（done∧文本非空才渲染，无假按钮）', () => {
    expect(WS).toContain('canRegenerateSummary');
    expect(WS).toContain('v-if="row.summary_status === \'done\' && row.summary_text"');
    expect(WS).toContain('复制纪要');
    expect(WS).toContain('store.retrySummary(r.id)');
  });

  it('决策面 confirm 四条款入参齐备（keep/caseId/asrText/correctionsJson/note）+ 校订标记并注', () => {
    const save = WS.slice(WS.indexOf('async function save'), WS.indexOf('async function discard'));
    expect(save).toContain('keep: true');
    expect(save).toContain('caseId: caseId.value');
    expect(save).toContain('asrText: textDirty.value ? text.value : null');
    expect(save).toContain('correctionsJson: correctionsPayload.value');
    expect(save).toContain('note: finalNote()');
    expect(WS).toContain('｜人工校订转写');
  });

  it('转写状态智能单钮（三态文案，降位在侧栏；链路=store.transcribe 既有）', () => {
    expect(WS).toContain("row.asr_status === 'done' ? '重新转写' : row.asr_status === 'failed' ? '重试' : '转写'");
    expect(WS).toContain('store.transcribe(r.id, { now: true, forceResubmit: isLegacy })');
    expect(WS).toContain('canTranscribe');
  });

  it('归案 CasePickerField + 打开文件/目录（证据固定区）随迁', () => {
    expect(WS).toContain('<CasePickerField v-model="caseId" :current-row="pickerCurrentRow" />');
    // L-C 评审 P1-1：两钮收口 openEvidence(mode)，openFile 信封 await 且 !ok 必弹错（不得丢弃）
    expect(WS).toContain("openEvidence('file')");
    expect(WS).toContain("openEvidence('folder')");
    expect(WS).toContain('await store.openFile(r.id, mode)');
    expect(WS).toContain(`if (!res.ok) ElMessage.error(res.error || '打开失败');`);
    expect(WS).not.toMatch(/void store\.openFile\(/);
  });
});

describe('D8-1 · 打印宿主块随迁（T2-1 同门不同树）', () => {
  it('工作区持自己布局链的非 scoped 出件块：顶栏/侧栏不上纸、几何释放、占位行排除', () => {
    expect(WS).toContain('@media print');
    expect(WS).toContain('body.print-timeline .crw-top');
    expect(WS).toContain('body.print-timeline .crw-side');
    expect(WS).toContain('body.print-timeline .crw-timeline');
    // 全页载体的新病：App 布局链（100vh + overflow 滚动容器）必须释放，否则第一页后截断
    expect(WS).toContain('body.print-timeline .el-container');
    expect(WS).toContain('body.print-timeline .el-main');
    // 出件不藏洞：占位行排除随迁（ttl-tomb 归宿主块点名，与 D7-3B 修复轮 2 F-1 ⑥ 同门）
    expect(WS).toContain('body.print-timeline .ttl-tomb');
  });

  it('Timeline 不再点名任何宿主类（el-dialog 旧祖先规则随载体退役删净；也不许反向点名 crw-*）', () => {
    const printLayer = TIMELINE.slice(TIMELINE.indexOf('<style>'));
    expect(printLayer).not.toContain('.el-dialog');
    expect(printLayer).not.toContain('.el-overlay');
    expect(printLayer).not.toContain('crw-');
    // 自持层的钉不变
    expect(TIMELINE).toContain('body.print-timeline .ttl-gap');
  });
});

describe('D8-1 修复轮 · F-6/F-7（完整性原始账找回 + 折叠钮去 no-op）', () => {
  it('完整性原始账折叠块：单源=store.parseIntegrity、组件零第二份解析、无账不渲染空槽、打印点名不上纸', () => {
    expect(WS).toContain('v-if="integrityRaw"');
    expect(WS).toContain('<summary>完整性原始账</summary>');
    // 解析单源在 store（parseIntegrity 唯一出口），本组件只 stringify 排版；
    // JSON.parse 若在此代码面复苏＝第二份解析路径（旧弹窗原始账的病家法；注释里提这个病名合法）
    expect(plain(WS)).not.toMatch(/JSON\.parse/);
    expect(WS).toContain('store.parseIntegrity(row.value.integrity_json)');
    // N-5 出件纪律：原始账不上纸。侧栏整列已隐藏是兜底，块本身必须独立点名
    //（防未来把块挪出侧栏时悄悄上纸——同 ttl-tomb 显式点名的出处纪律）
    expect(WS).toContain('body.print-timeline .crw-integrity-raw');
  });

  it('F-7/N-6：row=null（空态/加载失败）不渲染「收起侧栏」钮（no-op 控件消除）', () => {
    expect(WS).toMatch(/<el-button v-if="row" size="small" @click="sideCollapsed = !sideCollapsed">/);
  });
});

describe('D8-1 · watch 原始值源（「只有转圈」事故红线）', () => {
  it('新组件零 getter 返新数组的 watch 源；旧弹窗那条审计点名 P1 源不得随迁移复活', () => {
    // 头注释里引用旧病写法作说明（合法注记），判据面必须连 HTML 注释一起剥
    const code = stripAll(WS);
    // 病形态：watch(() => [ … ], cb) —— getter 返回数组字面量
    expect(code).not.toMatch(/watch\(\s*\(\)\s*=>\s*\[/);
    // 合法多源形态必须逐项是原始值 getter（本卡实际写法）：至少存在四源同步 watcher 与分段复位 watcher
    expect(code).toMatch(/watch\(\s*\[\s*\(\)\s*=>\s*store\.current\?\.id/);
    expect(code).toContain("() => row.value?.asr_dialogue_json ?? ''");
  });
});
