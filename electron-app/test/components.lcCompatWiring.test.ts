/**
 * L-C 老机型兼容 · 组件接线/假元件静态守卫（readSrc 模式，deviceRecSwitchI10b 先例；零 IO、不起组件）。
 *
 * 三类钉：
 *  ① 判定/文案零双出处：组件不出现 capability 标签串、同步失败串、MIUI 后端同串、
 *     'miui-builtin' 裸字面量、'录音直采未检测' 兜底串——全部必须 import display；
 *  ② 组件零直调 IPC：MIUI 三面/capabilities 只经 store（红线）；
 *  ③ 假元件守卫：每个新增可点元素都能沿模板追到真实 handler；每个禁用态都挂
 *     title/tooltip 说明（点了没反应又不说为什么＝假元件）。
 * 动态行为面在 stores.*.LC / rendererUtil.deviceCompatDisplay 两份测试里钉。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  miuiRecordingSourceLabel,
  miuiRecordingSingleChannelNote,
  miuiNoDualTrackNote,
  syncAllFailedTitle,
  syncPartialFailedTitle,
  helperGrantPath,
  helperPendingGrantNote,
  helperInstallConfirmMessage,
  helperInstallDoneText,
  helperOpenSettingsDoneText,
  helperOfflineDisabledHint,
  helperStatusView,
} from '../src/rendererUtil/deviceCompatDisplay';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const dialog = readSrc('src/components/SyncProgressDialog.vue');
const panel = readSrc('src/components/DeviceListPanel.vue');
const settings = readSrc('src/components/CallRecordingSettings.vue');
const page = readSrc('src/components/CallRecordingsPage.vue');
const workspace = readSrc('src/components/CallRecordingWorkspace.vue');
const timeline = readSrc('src/components/CallTranscriptTimeline.vue');
const helperCard = readSrc('src/components/HelperApkCard.vue');
const devicePage = readSrc('src/components/DevicePage.vue');

/* ==================== ① 零双出处 ==================== */

describe('L-C · 判定/文案零双出处（负向钉）', () => {
  const components: Array<[string, string]> = [
    ['SyncProgressDialog.vue', dialog],
    ['DeviceListPanel.vue', panel],
    ['CallRecordingSettings.vue', settings],
    ['CallRecordingsPage.vue', page],
    ['CallRecordingWorkspace.vue', workspace],
    ['CallTranscriptTimeline.vue', timeline],
    ['HelperApkCard.vue', helperCard],
    ['DevicePage.vue', devicePage],
  ];
  const banned = [
    miuiRecordingSourceLabel(), // MIUI 系统录音（单声道）
    // M2 语义翻案：后端 MIUI_IMPORTED_ASR_NOTE 的展示措辞禁词（防「不可转写」假禁用复活；
    // 该串合法出处只剩 src/db/callRecordingService.ts 的存量迁移识别键）
    '自动转写待后续支持',
    miuiRecordingSingleChannelNote(), // 单声道系统录音，无法按声道区分说话人
    syncAllFailedTitle(),
    syncPartialFailedTitle(),
    '文件格式未识别，已保留证据',
    '录音直采未检测',
    '未读取（系统限制）',
    // L-C 评审 P2-3：queryFailed 无原文时的中性句同样只许住 display 模块
    '本轮未读到数据（连接中断或系统限制）',
    'miui-builtin',
    '按后端默认「开启」显示',
    // B2（辅助 APK，2026-11-13）：helper 呈现族唯一出处=deviceCompatDisplay（任务书①措辞逐字钉）
    helperGrantPath(),
    '短信历史（辅助 APK）',
    '通话记录（辅助 APK）',
    '辅助 APK 可读（授权后）',
    '辅助 APK 待授权',
    '辅助 APK：待授权',
    '辅助 APK：未安装',
    '辅助 APK：已授权',
    '辅助 APK：未检测',
    'APM 辅助读取器',
    'com.zongxin.androidphonemonitor.helper',
    // B5（辅助 APK 初始化引导，2026-11-13）：确认框/待授权指引/成功提示/离线禁用句
    // 与「无对轨」说明——文案族唯一出处仍是 deviceCompatDisplay
    helperPendingGrantNote(),
    helperInstallConfirmMessage(),
    helperInstallDoneText(),
    helperOpenSettingsDoneText(),
    helperOfflineDisabledHint(),
    miuiNoDualTrackNote(),
  ];
  for (const [name, src] of components) {
    for (const s of banned) {
      it(`${name} 不含裸串「${s}」（文案唯一出处=deviceCompatDisplay）`, () => {
        expect(src).not.toContain(s);
      });
    }
  }

  it('绿色成功标题在对话框里只有一处（successTitle computed），且与旧模板逐字同形', () => {
    // 报修主症状的回归门：完成态绿串不得在无失败门的情况下出现第二次
    expect(dialog.split('同步完成：').length - 1).toBe(1);
    expect(dialog).toContain('`同步完成：通话${props.progress?.completed?.calls?.inserted || 0}条，短信${');
    expect(dialog).toContain('}条，彩信${');
    expect(dialog).toContain('}条`');
  });
});

/* ==================== ② 组件零直调 IPC ==================== */

describe('L-C · MIUI/能力三面全部经 store（组件零 electronAPI 直调）', () => {
  for (const [name, src] of [
    ['SyncProgressDialog.vue', dialog],
    ['DeviceListPanel.vue', panel],
    ['CallRecordingSettings.vue', settings],
    ['CallRecordingsPage.vue', page],
    ['CallRecordingWorkspace.vue', workspace],
    ['CallTranscriptTimeline.vue', timeline],
    ['HelperApkCard.vue', helperCard],
    ['DevicePage.vue', devicePage],
  ] as Array<[string, string]>) {
    it(`${name} 无 window.electronAPI 直调、无 callAudioMiui/deviceCapabilities 裸调用`, () => {
      expect(src).not.toContain('window.electronAPI.');
      expect(src).not.toMatch(/electronAPI\s*\.\s*callAudioMiui/);
      expect(src).not.toMatch(/electronAPI\s*\.\s*deviceCapabilities/);
    });
  }
  it('store 侧才是 IPC 归属：devices store 调 deviceCapabilities，录音 store 调 MIUI 三面', () => {
    expect(readSrc('src/stores/devices.ts')).toContain('deviceCapabilities({ target, refresh })');
    const rec = readSrc('src/stores/callRecordings.ts');
    for (const fn of ['callAudioMiuiImportState({ serial })', 'callAudioMiuiScanNow({ serial })', 'callAudioMiuiSetEnabled({ enabled })']) {
      expect(rec).toContain(fn);
    }
  });
});

/* ==================== ③ SyncProgressDialog 三态接线 ==================== */

describe('L-C · 同步对话框三态（正向钉）', () => {
  it('三态判定唯一消费 syncFailureSummary；绿色 alert 被零失败门挡住', () => {
    expect(dialog).toContain('syncFailureSummary');
    expect(dialog).toMatch(/const failures = computed\(\(\) => syncFailureSummary\(props\.progress\?\.completed\)\)/);
    expect(dialog).toMatch(/v-if="failures\.failedKeys\.length === 0"[\s\S]{0,80}:title="successTitle" type="success"/);
  });
  it('失败态：标题按 allFailed 二选一、error/warning 分级、逐相位行 v-for 真实渲染、部分失败保留中性计数行', () => {
    expect(dialog).toContain('failures.allFailed ? syncAllFailedTitle() : syncPartialFailedTitle()');
    expect(dialog).toContain(`failures.allFailed ? 'error' : 'warning'`);
    expect(dialog).toContain('v-for="(line, li) in failures.lines"');
    expect(dialog).toContain('v-if="!failures.allFailed"');
    expect(dialog).toContain('已导入：通话');
  });
});

/* ==================== ④ DeviceListPanel：能力列/页头 alert/重新检测 ==================== */

describe('L-C · 设备面板接线', () => {
  it('页头 alert 只由 unsupportedNoticeLines 的行数门控（A13 支持机零噪音的结构保证）', () => {
    expect(panel).toContain('v-if="compatNoticeLines.length > 0"');
    expect(panel).toContain('unsupportedNoticeLines(');
    expect(panel).toContain('{{ unsupportedAlertText() }}');
    // 行渲染真实存在（不是只判空不显示）
    expect(panel).toMatch(/v-for="\(line, li\) in compatNoticeLines"/);
  });
  it('能力列消费 capabilityTags；caps 缺失 ⇒ 中性「未检测」，不凭空判可用', () => {
    expect(panel).toContain('capabilityTags(store.capabilities.get(capsKey(row))) ?? []');
    expect(panel).toMatch(/v-for="tag in capsTagsFor\(row\)"/);
    expect(panel).toContain('v-if="capsTagsFor(row).length === 0"');
    expect(panel).toContain('未检测');
  });
  it('「重新检测」按钮接 store.loadCapabilities(target, true)；离线禁用态有 tooltip 说明（非假元件）', () => {
    expect(panel).toContain('await store.loadCapabilities(target, true)');
    const reprobe = panel.slice(
      panel.indexOf('<el-table-column label="能力"'),
      panel.indexOf('</el-table-column>', panel.indexOf('重新检测')),
    );
    expect(reprobe).toContain('@click="reprobeRow(row)"');
    expect(reprobe).toContain(':loading="!!store.capabilitiesLoading[capsKey(row)]"');
    expect(reprobe).toContain('设备离线：通道恢复后可重新检测');
    expect(reprobe).toMatch(/<el-tooltip[^>]*>\s*<span>\s*<el-button link size="small" disabled>/);
  });
});

/* ==================== ⑤ CallRecordingSettings：MIUI 导入卡片 ==================== */

describe('L-C · 设置页 MIUI 卡片接线', () => {
  it('开关/扫描/回显三路全走 store 动作（含首挂载回显）', () => {
    expect(settings).toContain('store.setMiuiImportEnabled(');
    expect(settings).toContain('store.scanMiuiNow(');
    expect(settings).toContain('void store.loadMiuiImportState(');
    expect(settings).toMatch(/:loading="store\.miuiEnabledSaving"/);
  });
  it('能力标签兜底也走 display（callAudioCapabilityViewOrUnknown），组件零「未检测」字面量', () => {
    expect(settings).toContain('callAudioCapabilityViewOrUnknown(caps)');
    expect(settings).toContain('miuiCapsView.guidance');
  });
  it('立即扫描：无设备禁用态有 tooltip；有设备态 :title 说明 + @click 真 handler（两态都非假元件）', () => {
    const card = settings.slice(settings.indexOf('label="立即扫描"'), settings.indexOf('label="上次扫描结果"'));
    expect(card).toContain('没有可选设备：连接手机（USB 调试）后可扫描');
    expect(card).toMatch(/<el-tooltip[^>]*>\s*<span>\s*<el-button size="small" disabled>/);
    expect(card).toContain('@click="scanMiui"');
    expect(card).toContain(':disabled="!miuiSerial"');
    expect(card).toContain(':title="miuiSerial ?');
    expect(card).toContain('只复制，不移动不删除');
  });
  it('上次扫描结果区消费后端 state/lastSummary/scanError（数字零改写，措辞走 miuiScanSummaryText）', () => {
    expect(settings).toContain('miuiScanSummaryText(miuiEntry.lastSummary)');
    expect(settings).toContain('累计导入 {{ miuiEntry.state.importedCount }} 条');
    expect(settings).toContain('miuiEntry.state.lastError');
    expect(settings).toContain('miuiEntry.scanError');
  });
});

/* ==================== ⑥ 录音列表/工作区/时间轴 ==================== */

describe('L-C · 录音呈现三面接线', () => {
  it('列表页：unsupported 常驻 alert（台账驱动）+ 指针句走 display', () => {
    expect(page).toContain('v-if="unsupportedLines.length > 0"');
    expect(page).toContain('store.unsupportedSerials');
    expect(page).toContain('unsupportedPagePointer()');
  });
  it('列表页：批量转写对导入件不禁用、不混选计数（M2 翻案：与直采件同样真实转写，「必败请求不发」闸退役）仍恒可点+有 title', () => {
    expect(page).toContain('title="把选中录音提交云端转写"');
    expect(page).toContain('@click="doBatch(\'transcribe\')"');
    // 防复活：假禁用/计数态整套标识符不得再出现在列表页
    expect(page).not.toContain('batchTranscribeAllMiui');
    expect(page).not.toContain('selectedMiuiCount');
    expect(page).not.toContain('miuiBatchTranscribeNote');
    expect(page).not.toContain('miuiTranscribeDisabledReason');
  });
  it('列表页：失败导入件不冒充可播——「打开文件」仍走 canPlay，「打开所在目录」走 folderReachable（证据出口真实）', () => {
    expect(page).toContain('command="file" :disabled="!canPlay(row)"');
    expect(page).toContain('command="folder" :disabled="!folderReachable(row)"');
    expect(page).toMatch(/function folderReachable[\s\S]{0,220}isMiuiImportedRow\(row\)/);
  });
  it('工作区：canTranscribe 不再排除导入件（M2 翻案：转写照常成败，禁用闸随后端撤销）；title 只剩「纪要编辑中」一闸', () => {
    expect(workspace).toMatch(/const canTranscribe = computed\(\(\) => \{[\s\S]*?r\.asr_status !== 'queued'\s*\);/);
    // B5 收紧：守卫只看 canTranscribe **函数体本身**（旧无界正则会被文件后方
    // 新增的 isMiuiImportedRow 消费点误触发；切片后语义不变＝禁用闸里不得有导入件分支）
    const ctStart = workspace.indexOf('const canTranscribe = computed');
    expect(ctStart).toBeGreaterThan(-1);
    const ctEnd = workspace.indexOf('\n});', ctStart);
    expect(ctEnd).toBeGreaterThan(ctStart);
    expect(workspace.slice(ctStart, ctEnd)).not.toContain('isMiuiImportedRow');
    expect(workspace).not.toContain('miuiTranscribeDisabledReason');
    expect(workspace).not.toContain('miuiAsrNote');
    expect(workspace).toContain(':title="transcribeTitle"');
    expect(workspace).toContain('if (isEditing.value) return editingTranscribeTitle.value;');
  });
  it('工作区：「录到了谁」导入件分支（danger/info 徽标 + 单声道注句），非导入件落回 coverage 分支', () => {
    expect(workspace).toContain('<template v-if="miuiSrcView">');
    expect(workspace).toContain('miuiWorkspaceNote(row, rowProbeFailed)');
    expect(workspace).toContain('miuiRowSourceView(row.value, rowProbeFailed.value)');
  });
  it('时间轴：导入件有整片正文走 miuiTimelineMonoText（M2：空态不得盖住正文）、无正文才走空态句；失败件 noPlayText 前置诚实句（不出现播放器承诺）', () => {
    expect(timeline).toContain("? miuiTimelineMonoText() : miuiTimelineEmptyText();");
    expect(timeline).not.toMatch(/if \(isMiuiImportedRow\(r\)\) return miuiTimelineEmptyText\(\);/);
    expect(timeline).toContain('const ev = miuiFailedNoPlayText(props.row, rowProbeFailed.value);');
    expect(timeline).toMatch(/if \(ev\) return ev;[\s\S]{0,120}封存完成后此处才会出现播放器/);
  });
  it('probeFailed 读面统一走 store.parseIntegrity（D13-6 单源口径，不在组件重解 JSON）', () => {
    for (const src of [page, workspace, timeline]) {
      expect(src).toContain('parseIntegrity');
      expect(src).not.toMatch(/JSON\.parse\([^)]*integrity_json/);
    }
  });
});

/* ==================== ⑥′ B5 单声道「无对轨」三面对轨控件拦截（2026-11-13） ==================== */

describe('B5 · MIUI 导入件无对轨呈现（说明单源＋假控件拦截）', () => {
  it('工作区：导入件在时间轴上方挂 noDualTrackNote 横幅（判据=isMiuiImportedRow 单源，非导入件不渲染）', () => {
    expect(workspace).toContain('<div v-if="isMiuiRow" class="crw-nodual">{{ miuiNoDualTrackNote() }}</div>');
    expect(workspace).toMatch(/const isMiuiRow = computed\(\(\) => isMiuiImportedRow\(row\.value\)\);/);
    // 出件面不上纸（与完整性原始账同族点名）
    expect(workspace).toContain('body.print-timeline .crw-nodual,');
  });
  it('时间轴：对轨钮对导入件禁用＋tooltip 出说明；toggleDualMode 同谓词防程序性重入；筛选/声道选择族整组不渲染', () => {
    expect(timeline).toMatch(/:disabled="isMiuiRow"\s*:title="isMiuiRow \? miuiNoDualTrackNote\(\) : ''"\s*@click="toggleDualMode"/);
    expect(timeline).toContain('if (isMiuiRow.value) return;');
    expect(timeline).toMatch(/<span v-if="!isMiuiRow" class="ttl-fgroup"/);
    expect(timeline).toMatch(/const isMiuiRow = computed\(\(\) => isMiuiImportedRow\(props\.row\)\);/);
    // 转写区提示句分工不叠（择一展示：正文仍走 mono 提示/空态句，本卡未把 noDualTrack 塞进 ttl-body）
    expect(timeline).toContain("? miuiTimelineMonoText() : miuiTimelineEmptyText();");
    const ehStart = timeline.indexOf('const emptyHint');
    const ehEnd = timeline.indexOf('/* ---------- 音频属主');
    expect(ehStart).toBeGreaterThan(-1);
    expect(ehEnd).toBeGreaterThan(ehStart);
    expect(timeline.slice(ehStart, ehEnd)).not.toContain('miuiNoDualTrackNote');
  });
  it('防复活：工作区/时间轴零「空轨可点」形态——对轨区说明不得出现第二个措辞出处', () => {
    // 说明句全仓只住在 display（banned 负向钉已在①节跑过全部组件；此处再钉消费点计数=2）
    const consumers = [workspace, timeline].filter((s) => s.includes('miuiNoDualTrackNote()'));
    expect(consumers).toHaveLength(2); // 工作区横幅 + 时间轴 tooltip；第三处出现=双出处漂移前兆
  });
});

/* ==================== ⑧ B2 辅助 APK 前端接线（L-C 前端卡，2026-11-13） ==================== */
describe('B2 · 辅助 APK 呈现接线', () => {
  it('helper 状态行只经 capabilityTags 增发出（DeviceListPanel 模板零 helper 专属分支＝判定单源在 display）', () => {
    // 面板消费的是 capabilityTags(...) 全量数组；helper 键的标签在 display 里追加，
    // 面板源码不得出现 helperStatusView 或 helper 字样的独立判定路径。
    expect(panel).toContain('capabilityTags(store.capabilities.get(capsKey(row))) ?? []');
    expect(panel).not.toContain('helperStatusView');
  });
  it('页头 alert 仍只由 unsupportedNoticeLines 行数门控（helper 指引行也在该函数内追加，A13 零噪音的结构保证不变）', () => {
    expect(panel).toMatch(/v-if="compatNoticeLines\.length > 0"/);
    expect(panel).toContain('unsupportedNoticeLines(');
  });
  it('HelperApkCard：判据/措辞全 import display（helperStatusView/helperCountsText/helperPendingGrantNote/确认框文面），操作全经 store 零 electronAPI', () => {
    expect(helperCard).toContain('helperStatusView');
    expect(helperCard).toContain('helperCountsText');
    expect(helperCard).toContain('helperGrantPath');
    expect(helperCard).toContain('helperInstallNote');
    expect(helperCard).toContain('helperPendingGrantNote');
    expect(helperCard).toContain('helperInstallConfirmMessage');
    expect(helperCard).toContain('helperInstallDoneText');
    expect(helperCard).toContain('helperOpenSettingsDoneText');
    expect(helperCard).toContain('helperOfflineDisabledHint');
    expect(helperCard).toContain('helperApkInfoText');
    // 能力检测/安装/授权页/随包信息全部经 store（组件不碰 electronAPI＝②节通用钉再钉一次）
    expect(helperCard).toContain('store.loadCapabilities(');
    expect(helperCard).toContain('store.installHelper(');
    expect(helperCard).toContain('store.openHelperSettings(');
    expect(helperCard).toContain('store.loadHelperApkInfo(');
    expect(helperCard).toContain('store.helperApk');
    expect(helperCard).not.toMatch(/electronAPI\s*\.\s*(deviceCapabilities|helperInstall|helperOpenSettings|helperApkInfo)/);
    // store 侧才是 IPC 归属：B5 三调用点真实存在于 devices store
    const dev = readSrc('src/stores/devices.ts');
    expect(dev).toContain('api.helperApkInfo()');
    expect(dev).toContain('api.helperInstall({ target })');
    expect(dev).toContain('api.helperOpenSettings({ target })');
  });
  it('B5 假元件守卫（四态各给真出口）：安装钮**只**挂 absent 态、授权页钮**只**挂 pending 态、每态都有刷新；@click 集合封闭', () => {
    // 安装入口只在「证实未安装」态渲染（ready/pending/unknown 出现安装钮＝伪造状态或必败请求）
    expect(helperCard).toMatch(/v-if="row\.actionKey === 'absent'"[\s\S]{0,320}@click="onInstall/);
    // 授权页入口只在「装而未授权」态渲染（ready 再授权＝假按钮；unknown 无证据不给动作）
    expect(helperCard).toMatch(/v-if="row\.actionKey === 'pending'"[\s\S]{0,320}@click="onOpenAuth/);
    // 待授权行的指引文案真实渲染（不是只有按钮没有说明）
    expect(helperCard).toMatch(/row\.actionKey === 'pending'" class="muted helper-pending-note"[\s\S]{0,80}\{\{ helperPendingGrantNote\(\) \}\}/);
    // handler 全集封闭：所有 el-button 的 @click 只允许这四个真函数（新按钮必须先在守卫登记）
    expect(helperCard).not.toMatch(/<el-button[^>]*@click="(?!refreshAll|refreshRow|onInstall|onOpenAuth)/);
    expect((helperCard.match(/@click="onInstall/g) ?? []).length).toBe(1);
    expect((helperCard.match(/@click="onOpenAuth/g) ?? []).length).toBe(1);
    // 安装确认框先行（取消≠错误静默返回），成功⇒刷新能力+「已安装，请授权」，失败⇒原文上浮
    expect(helperCard).toContain('await ElMessageBox.confirm(helperInstallConfirmMessage()');
    expect(helperCard).toMatch(/if \(res\.ok\) \{[\s\S]{0,160}ElMessage\.success\(helperInstallDoneText\(\)\);[\s\S]{0,160}await store\.loadCapabilities\(row\.target, true\);/);
    expect(helperCard).toMatch(/} else \{\s*ElMessage\.error\(res\.error \|\| '安装失败'\);/);
    expect(helperCard).toMatch(/ElMessage\.error\(res\.error \|\| '打开授权页面失败'\);/);
    // 在途 loading 按 target 记账（store.helperBusy）＋离线禁用挂共用说明句（非假元件）
    expect(helperCard).toContain(':loading="row.busyAction"');
    expect(helperCard).toContain('store.helperBusy[target] === true');
    expect(helperCard).toMatch(/:disabled="!row\.online"\s*:title="row\.online \? '' : helperOfflineDisabledHint\(\)"/);
  });
  it('helperStatusView 四态出口形状稳定（ready/pending/absent/unknown ⇒ text/type/guidance，卡片行只消费不派生）', () => {
    const ready = helperStatusView({ available: true, installed: true, providerOk: true, state: 'supported' });
    const pending = helperStatusView({ available: true, installed: true, providerOk: false, state: 'unknown' });
    const absent = helperStatusView({ available: true, installed: false, providerOk: false, state: 'unsupported' });
    const unknown = helperStatusView({ available: false, installed: false, providerOk: false, state: 'unknown' });
    expect(ready?.type).toBe('success');
    expect(pending?.type).toBe('warning');
    expect(absent?.type).toBe('info');
    expect(unknown?.type).toBe('info');
    expect(unknown?.text).toBe('辅助 APK：未检测'); // 够不着设备 ≠ 未安装（不伪造红线）
    // B5 卡片按钮可见性唯一派生输入=key（不重算 installed/providerOk 组合＝判定单源纪律）
    expect([ready?.key, pending?.key, absent?.key, unknown?.key]).toEqual(['ready', 'pending', 'absent', 'unknown']);
  });
  it('DevicePage 挂载 HelperApkCard（信息卡住设备域，不塞 CallRecordingSettings 扩面）', () => {
    expect(devicePage).toContain("import HelperApkCard from './HelperApkCard.vue';");
    expect(devicePage).toContain('<HelperApkCard />');
  });
});


/* ==================== ⑦ L-C 评审修复轮（P1-1/P2-3/P2-5/P2-6/P2-8） ==================== */

const app = readSrc('src/App.vue');

describe('L-C 评审 · openFile 信封错误上浮（P1-1）', () => {
  it('列表页「更多」file/folder：await 信封、!ok 必弹错，禁止 void 丢弃返回值', () => {
    expect(page).toContain('const r = await store.openFile(row.id, cmd);');
    expect(page).toContain(`if (!r.ok) ElMessage.error(r.error || '打开失败');`);
    expect(page).not.toMatch(/void store\.openFile\(/);
  });
  it('工作区证据区：两钮收口 openEvidence(mode)，同口径兜错（failed 行放 folder 拒 file 的拒绝原因必须可见）', () => {
    expect(workspace).toContain("openEvidence('file')");
    expect(workspace).toContain("openEvidence('folder')");
    expect(workspace).toContain('const res = await store.openFile(r.id, mode);');
    expect(workspace).toContain(`if (!res.ok) ElMessage.error(res.error || '打开失败');`);
    expect(workspace).not.toMatch(/void store\.openFile\(/);
  });
});

describe('L-C 评审 · App.vue 事件流同步一行单源（P2-5）', () => {
  it('同步完成一行改走 syncCompletedEventParts，旧内联「通话${...} 短信${...}」拼装退役（queryFailed 不再谎报 0 完成）', () => {
    expect(app).toContain('syncCompletedEventParts');
    expect(app).toContain('const ev = syncCompletedEventParts(data)');
    expect(app).toContain('physicalDevices.addEvent(ev.type, key, ev.data)');
    expect(app).not.toMatch(/通话\$\{/);
    expect(app).not.toMatch(/addEvent\('同步完成'/);
  });
  it('App.vue 零相位文案裸串：完成/失败/未读取措辞唯一出处=deviceCompatDisplay', () => {
    for (const s of [
      syncAllFailedTitle(),
      syncPartialFailedTitle(),
      '未读取（系统限制）',
      '本轮未读到数据（连接中断或系统限制）',
      '通话未读取',
    ]) {
      expect(app).not.toContain(s);
    }
  });
});

describe('L-C 评审 · 导入件文案去重（P2-6）', () => {
  it('工作区主档标签：MIUI 分支零「单声道·」前置双写（来源标签自带「（单声道）」）', () => {
    expect(workspace).toMatch(/isMiuiImportedRow\(r\) \? miuiRecordingSourceLabel\(\) :/);
    expect(workspace).not.toMatch(/单声道'\}·\$\{isMiuiImportedRow/);
    // 注：不加 not.toContain('单声道·MIUI')——P2-6 修复注释里引用了该病串原文（静态读面无法区分注释）
  });
});

describe('L-C 评审 · 设置页按需补探能力（P2-8）', () => {
  it('watch 源=原始值键串（红线：不返回新对象），键迁移自动补发；探测经 store，组件零直调 IPC', () => {
    expect(settings).toMatch(/\(\) => \(miuiSerial\.value \? miuiCapsKey\(miuiSerial\.value\) : ''\)/);
    expect(settings).toContain('void devicesStore.loadCapabilities(key);');
    expect(settings).not.toMatch(/electronAPI\s*\.\s*deviceCapabilities/);
  });
});
