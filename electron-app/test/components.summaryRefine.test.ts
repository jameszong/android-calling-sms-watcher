/**
 * D9-2 纪要按指令调整（LLM 校订）· 接线守卫（readSrc 静态模式，components.summaryEdit 先例；
 * 零 IO、不起组件——本仓无 jsdom/@vue/test-utils，组件级回归一律「读源码 + 钉结构/谓词/文案」）。
 *
 * 覆盖任务书 §4.3 八条验收标准，逐条落到可复核的代码事实上：
 *  ① 点击「调整纪要」显示对话框（入口钮判据 + openRefineDialog + 宿主 v-model 挂载）；
 *  ② 显示当前纪要预览（currentSummary 只读回显 + 空态实话）；
 *  ③ 可以输入调整指令（textarea 绑 instruction）；
 *  ④ 空指令无法提交（canSubmit 单谓词：禁用钮 + submit 前置同门）；
 *  ⑤ 提交后显示加载状态（isRefining 覆盖请求窗口；:loading 只挂提交钮）；
 *  ⑥ LLM 返回后更新纪要显示（**成功**才写库 ⇒ store 写后回读换行、宿主 props 随之更新；
 *     校订不发 summary-event，行真源＝回读那一行）；
 *  ⑦ 失败时显示错误信息（信封 error 原样上浮 + 抛错收敛成同一种提示，零静默吞错）；
 *  ⑦′ F-1 三态（成功 / 跳过{未配 key} / 失败）：跳过与失败**行状态零改动**（后端不写
 *     running/failed/skipped）⇒ store 不回读，对话框弹 warning/error 且**不关窗**；
 *  ⑧ 可以多次调整（每次开窗清空指令 + 每次成功都按库值重取，第二份指令基于最新版纪要）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setActivePinia, createPinia } from 'pinia';
import { useCallRecordingsStore } from '../src/stores/callRecordings';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 剥块注释与行注释（沿用 components.summaryEdit.test.ts 的 plain 口径） */
function plain(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}
/** 模板注释也剥（头注释里讲契约会提到 electronAPI/通道名等字样，不算元素/调用） */
function stripAll(src: string): string {
  return plain(src).replace(/<!--[\s\S]*?-->/g, ' ');
}
/** 取片段：从 start 标记到 end 标记（两标记都必须存在，缺一即索引 -1 ⇒ 断言自然变红） */
function slice(src: string, start: string, end: string): string {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a + 1);
  expect(a, `片段起点不存在：${start}`).toBeGreaterThan(-1);
  expect(b, `片段终点不存在：${end}`).toBeGreaterThan(a);
  return src.slice(a, b);
}
/** 空白归一后的语句（允许 JSDoc/折行变动，不允许条件增删） */
function stmt(src: string, re: RegExp): string {
  return (plain(src).match(re)?.[0] ?? '[未命中]').replace(/\s+/g, ' ');
}

const WS = readSrc('src/components/CallRecordingWorkspace.vue');
const DIALOG = readSrc('src/components/SummaryRefineDialog.vue');
const STORE = readSrc('src/stores/callRecordings.ts');
/** 纪要动作组（非编辑态那组）与提交函数体，多处复用 */
const ACTION_GROUP = slice(WS, 'crw-summary-head-actions', 'crw-summary-edit');
const SUBMIT_FN = slice(DIALOG, 'async function submit', '</script>');

describe('D9-2 · 入口钮的显示条件（判据单源，不给按下去必被拒的按钮）', () => {
  it('canRefineSummary＝已生成 ∧ 有正文 ∧ 无在途写/生成/转写；入口钮同挂这个谓词', () => {
    const s = stmt(WS, /const canRefineSummary = computed\([\s\S]*?\);/);
    expect(s).toBe(
      "const canRefineSummary = computed( () => row.value?.summary_status === 'done'"
        + ' && !!row.value?.summary_text && !busy.value'
        + ' && !summaryGenerating.value'
        + " && row.value?.asr_status !== 'queued' && row.value?.asr_status !== 'running', );",
    );
    // 入口钮走谓词，不就地重写一遍 done/正文判定
    expect(WS).toContain('v-if="canRefineSummary"');
    expect(WS).toContain('@click="openRefineDialog"');
    expect(WS).toContain('>调整纪要</el-button>');
  });

  it('三条在途判据各司其职（写活在飞 / 生成中 / 转写在途会重新生成纪要）', () => {
    const s = stmt(WS, /const canRefineSummary = computed\([\s\S]*?\);/);
    expect(s).toContain('!busy.value');
    expect(s).toContain('!summaryGenerating.value');
    // ASR 重跑会经 asrQueue 重新生成纪要：此刻发出的调整会被随后的新纪要覆盖（与 canEdit 同一条链）
    expect(s).toContain("row.value?.asr_status !== 'queued'");
    expect(s).toContain("row.value?.asr_status !== 'running'");
    // 本卡自己的调整在途由对话框 isRefining 承接（F-1：后端不再预写 running）——宿主判据里
    // 不另造一份「在途」口径（行上也不会出现校订留下的 running）
    expect(s).not.toContain('isRefining');
  });

  it('编辑态的排除归外层动作组（单一门，判据里不复读第二份 isEditing）', () => {
    expect(ACTION_GROUP).toContain('<template v-if="!isEditing">');
    expect(ACTION_GROUP).toContain('>调整纪要</el-button>');
    // 三条改纪要路径同组相邻：编辑（即时）/ 调整（一次 LLM）/ 复制（只读）
    expect(ACTION_GROUP).toContain('>编辑纪要</el-button>');
    expect(ACTION_GROUP.indexOf('>编辑纪要</el-button>')).toBeLessThan(ACTION_GROUP.indexOf('>调整纪要</el-button>'));
    expect(ACTION_GROUP).toContain('>复制纪要</el-button>');
    expect(stmt(WS, /const canRefineSummary = computed\([\s\S]*?\);/)).not.toContain('isEditing');
  });
});

describe('D9-2 · 打开对话框（验收标准 ①②）', () => {
  it('openRefineDialog 只置位可见性：宿主零预取数、零行写入、零 IPC', () => {
    const fn = slice(WS, 'function openRefineDialog', '通话纪要 · 人工编辑');
    expect(fn).toContain('showRefineDialog.value = true;');
    expect(fn).not.toContain('await');
    expect(fn).not.toContain('store.');
    expect(fn).not.toContain('.summary_text =');
    expect(WS).toContain('const showRefineDialog = ref(false);');
  });

  it('对话框挂载：v-model + 目标行 id + 当前正文（只读回显源＝行字段）', () => {
    expect(WS).toContain("import SummaryRefineDialog from './SummaryRefineDialog.vue';");
    expect(WS).toMatch(/<SummaryRefineDialog\b/);
    expect(WS).toContain('v-model="showRefineDialog"');
    expect(WS).toContain(':recording-id="row?.id ?? null"');
    expect(WS).toContain(':current-summary="row?.summary_text || \'\'"');
    // 宿主只持可见性一个机器态：指令/在途态不落在宿主（不留无人消费的转发态）
    expect(plain(WS)).not.toContain('refineInstruction');
    expect(plain(WS)).not.toContain('isRefining');
  });

  it('当前纪要预览只读回显 + 空态给一句实话（不渲染空白框）', () => {
    expect(DIALOG).toContain('title="调整纪要"');
    expect(DIALOG).toContain('<h4>当前纪要</h4>');
    expect(DIALOG).toContain('{{ currentSummary || \'（当前没有纪要正文）\' }}');
    // 预览面零写路径：不改行数据、不回写 props（props 只读）
    expect(plain(DIALOG)).not.toMatch(/currentSummary\s*=[^=]/);
  });
});

describe('D9-2 · 指令输入与成本提示（验收标准 ③ + 任务书 §5.2）', () => {
  it('指令 textarea：v-model 绑定 + 逐字 placeholder + 纵向拖拽（与侧栏文本面同族参数）', () => {
    expect(DIALOG).toContain('v-model="instruction"');
    expect(DIALOG).toContain('type="textarea"');
    expect(DIALOG).toContain(':rows="4"');
    expect(DIALOG).toContain('resize="vertical"');
    expect(DIALOG).toContain('placeholder="请输入调整指令，如：请强调法院开庭时间、补充对方态度描述..."');
  });

  it('指令长度上限 500 单点（常量只此一处）+ 字数提示 + 明说消耗一次 API 调用', () => {
    expect(DIALOG).toContain('const INSTRUCTION_MAX = 500;');
    expect(DIALOG).toContain(':maxlength="INSTRUCTION_MAX"');
    expect(DIALOG).toContain('show-word-limit');
    // 上限值不得在第二处硬写（改一处即全改，无第二份口径）
    expect(DIALOG.match(/500/g)?.length).toBe(1);
    expect(DIALOG).toContain('（消耗一次 API 调用）');
  });
});

describe('D9-2 · 空指令无法提交（验收标准 ④）', () => {
  it('canSubmit＝非空白指令 ∧ 非在途：禁用钮与 submit 前置共用一个谓词', () => {
    const s = stmt(DIALOG, /const canSubmit = computed\([\s\S]*?\);/);
    expect(s).toBe("const canSubmit = computed(() => instruction.value.trim().length > 0 && !isRefining.value);");
    expect(DIALOG).toContain(':disabled="!canSubmit"');
    expect(SUBMIT_FN).toContain('if (id == null || !canSubmit.value) return;');
    // 无指令时的死路也要有：id 为 null（无行）同样提交不出去
    expect(SUBMIT_FN).toContain('const id = props.recordingId;');
  });

  it('trim 只用于这道门：送后端的是指令原文（渲染层不改写用户输入）', () => {
    expect(DIALOG).toContain('instruction.value.trim().length > 0');
    expect(SUBMIT_FN).toContain('await store.refineSummary(id, instruction.value);');
    expect(SUBMIT_FN).not.toContain('instruction.value.trim()');
  });
});

describe('D9-2 · 提交（验收标准 ⑤⑥⑦；唯一写路径经 store）', () => {
  it('提交体：成功关窗 + 成功提示；失败 error 原样上浮；异常同一种提示；在途锁 finally 复位', () => {
    expect(SUBMIT_FN).toContain('isRefining.value = true;');
    expect(SUBMIT_FN).toContain('ElMessage.success(\'纪要调整成功\')');
    expect(SUBMIT_FN).toContain('ElMessage.error(res.error || \'调整失败\')');
    expect(SUBMIT_FN).toContain('ElMessage.error(`调整失败：${e instanceof Error ? e.message : String(e)}`)');
    expect(SUBMIT_FN).toContain('} finally {');
    expect(SUBMIT_FN).toContain('isRefining.value = false;');
    // 成功才关窗：失败留在窗内让用户改指令重试（错误信息看得见，不用重开）
    expect(SUBMIT_FN).toContain('close();');
    expect(SUBMIT_FN.indexOf('close();')).toBeGreaterThan(SUBMIT_FN.indexOf("ElMessage.success('纪要调整成功')"));
    expect(SUBMIT_FN.indexOf('close();')).toBeLessThan(SUBMIT_FN.indexOf('} catch (e)'));
    // 全函数**只有一处** close()：前两条分支各自 return，绝无「先报错再关窗」
    expect(SUBMIT_FN.match(/close\(\);/g)?.length).toBe(1);
  });

  it('F-1 三态判定顺序：先 !res.ok（失败）再 res.skipped（跳过），两条分支各自 return、都不关窗', () => {
    const failIdx = SUBMIT_FN.indexOf('if (!res.ok) {');
    const skipIdx = SUBMIT_FN.indexOf('if (res.skipped) {');
    const okIdx = SUBMIT_FN.indexOf("ElMessage.success('纪要调整成功')");
    expect(failIdx).toBeGreaterThan(-1);
    expect(skipIdx).toBeGreaterThan(failIdx);
    expect(okIdx).toBeGreaterThan(skipIdx);
    // 失败分支：error 提示后立即 return（不落到成功分支的 close）
    expect(SUBMIT_FN).toMatch(/if \(!res\.ok\) \{[\s\S]*?ElMessage\.error\(res\.error \|\| '调整失败'\);[\s\S]*?return;[\s\S]*?\}/);
    // 跳过分支：warning（文案单一出处＝后端 note）后 return —— 行状态零改动，关窗会让用户以为成了
    expect(SUBMIT_FN).toMatch(/if \(res\.skipped\) \{[\s\S]*?ElMessage\.warning\(res\.note \|\| '未配置 AI Key，纪要未调整'\);[\s\S]*?return;[\s\S]*?\}/);
  });

  it('加载态只挂提交钮：在途文案逐字 + 取消钮不设门（同一动作不许两种门）', () => {
    expect(DIALOG).toContain("{{ isRefining ? '正在调整...' : '提交调整' }}");
    expect(DIALOG).toContain(':loading="isRefining"');
    expect(DIALOG).toContain('@click="close"');
    // 取消钮不挂 loading：转圈只表示「这颗在跑」，挂到取消钮上就是冒充进度
    const footer = slice(DIALOG, '<template #footer>', '</template>');
    expect(footer.match(/:loading="isRefining"/g)?.length).toBe(1);
    // 取消钮也不禁用：关窗与右上 X / Esc / 点遮罩是同一动作，给同一动作留两种门＝自相矛盾
    expect(footer).toContain('<el-button @click="close">取消</el-button>');
    expect(footer).not.toContain(':disabled="isRefining"');
  });

  it('组件零 IPC 直调、零裸通道串；宿主也不直调该写路径（唯一消费者＝对话框）', () => {
    expect(stripAll(DIALOG)).not.toContain('electronAPI');
    expect(stripAll(DIALOG) + stripAll(WS) + stripAll(STORE)).not.toContain('summary:refine');
    expect(stripAll(WS)).not.toContain('store.refineSummary(');
    expect(DIALOG.match(/store\.refineSummary\(/g)?.length).toBe(1);
  });

  it('对话框不自改行数据（正文真源＝store 写后回读的行，宿主 props 随之更新）', () => {
    // 本组件零行写入（.summary_text = 形态）；回显只靠 currentSummary 这唯一只读入参
    expect(plain(DIALOG)).not.toMatch(/\.summary_text\s*=[^=]/);
    expect(plain(DIALOG)).not.toMatch(/\.summary_text\b/);
  });
});

describe('D9-2 · watch 纪律（开窗复位草稿；源不得返新建数组/对象）', () => {
  it('复位 watch 源是拼合出的原始字符串（打开态:目标 id），且只在打开时清指令', () => {
    const s = stmt(DIALOG, /watch\(\s*\(\)\s*=>\s*`[^`]*`[\s\S]*?\{ immediate: true \}/);
    expect(s).toContain('() => `${props.modelValue}:${props.recordingId ?? \'\'}`');
    expect(s).toContain('if (!props.modelValue) return;');
    expect(s).toContain("instruction.value = '';");
    expect(s).toContain('{ immediate: true }');
  });

  it('零 getter 返新数组的 watch 源；也不监听正文回写草稿（本仓「只有转圈」事故形态）', () => {
    const code = stripAll(DIALOG);
    expect(code).not.toMatch(/watch\(\s*\(\)\s*=>\s*\[/);
    expect(code).not.toMatch(/watch\s*\(\s*\(\)\s*=>\s*[^)]*currentSummary/);
    expect(code).not.toMatch(/watch\s*\(\s*\(\)\s*=>\s*[^)]*summary_text/);
  });

  it('验收标准 ⑧（可多次调整）：每次开窗指令清空 ⇒ 第二份指令是独立一次；回调里无反向依赖写入', () => {
    const cb = slice(DIALOG, 'watch(', '{ immediate: true }');
    // 回调只写指令草稿一个依赖（写 modelValue/recordingId 就成自触发）
    expect(cb).not.toContain('props.modelValue =');
    expect(cb).not.toContain('emit(');
    expect(cb.match(/\.value = /g)?.length).toBe(1);
  });
});

describe('D9-2 · store 出口（写后回读 + 失败不乐观回显）', () => {
  it('refineSummary＝store 里唯一 IPC 触点（typed 取用），并已挂到 store 返回面', () => {
    expect(STORE).toContain('const res = await window.electronAPI.refineSummary(id, instruction);');
    expect(STORE.match(/electronAPI\.refineSummary\(/g)?.length).toBe(1);
    expect(STORE).toContain('saveTranscript, retrySummary, updateSummaryText, refineSummary,');
  });

  it('成功才重取该行（界面真源＝库值）；跳过/失败零回读、零本地改写', () => {
    const fn = slice(STORE, 'async function refineSummary', 'getSettings');
    // 回读挂 `ok && !res.skipped`：跳过/失败行状态零改动（F-1），白跑一次 IPC 也没有新值可换
    expect(fn).toContain('if (ok && !res.skipped && current.value?.id === id) await openDetail(id);');
    // 信封三态原样透传（skipped/note 不在 store 层被抹掉，否则对话框无法区分「跳过」与「成功」）
    expect(fn).toContain('return { ok, error: res?.error ?? undefined, skipped: res?.skipped, note: res?.note };');
    expect(fn).not.toMatch(/current\.value\s*=[^=]/);
    // 前置门禁不在渲染层复读（无转写文本/无现有纪要由后端判）
    expect(fn).not.toContain('.asr_text');
    expect(fn).not.toContain('.summary_text');
  });

  it('渲染层唯一消费者：src/components + src/stores 内命中的文件恰为对话框 + store 两处', () => {
    const walk = (absDir: string): string[] => {
      const out: string[] = [];
      for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
        const p = path.join(absDir, ent.name);
        if (ent.isDirectory()) out.push(...walk(p));
        else if (/\.(ts|vue)$/.test(ent.name)) out.push(p);
      }
      return out;
    };
    const hits = [...walk(path.join(ROOT, 'src/components')), ...walk(path.join(ROOT, 'src/stores'))]
      .filter((f) => /refineSummary\s*\(/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
    expect(hits.sort()).toEqual(['src/components/SummaryRefineDialog.vue', 'src/stores/callRecordings.ts']);
  });
});

/* ============ 行为面：store 写路径走 mock bridge（真实调用链，零真实 IPC） ============
   沿用 components.summaryEdit.test.ts 的 harness 先例：environment=node，
   自己挂 globalThis.window.electronAPI。这里钉的是「写后回读 / 不惊动别的行 /
   失败不乐观回显 / 指令原样透传」四条会在真机上表现为「界面与库里不一致」的病理。 */
let prevWindow: unknown;

interface RefineHarness {
  store: ReturnType<typeof useCallRecordingsStore>;
  getCalls: number[];
  refineArgs: Array<[number, string]>;
}

function makeRefineHarness(opts: {
  currentId: number | null;
  refineResult: { ok: boolean; error?: string; skipped?: boolean; note?: string } | Error;
  rowAfterRefine?: Record<string, unknown>;
}): RefineHarness {
  const getCalls: number[] = [];
  const refineArgs: Array<[number, string]> = [];
  (globalThis as Record<string, unknown>).window = {
    electronAPI: {
      refineSummary: async (id: number, instruction: string) => {
        refineArgs.push([id, instruction]);
        if (opts.refineResult instanceof Error) throw opts.refineResult;
        return opts.refineResult;
      },
      // 写后回读的读路径（openDetail → callAudioGet）：返回**库值**形态的 row
      callAudioGet: async (id: number) => {
        getCalls.push(id);
        return { ok: true, row: opts.rowAfterRefine ?? { id, summary_text: '调整后纪要' }, playable: false };
      },
    },
  };
  setActivePinia(createPinia());
  const store = useCallRecordingsStore();
  store.current = opts.currentId != null ? ({ id: opts.currentId, summary_text: '调整前纪要' } as never) : null;
  // P2-1：写后回读受身份守卫（reviewId===id）约束。生产路径里 refineSummary 只能从该行的
  // 工作区（SummaryRefineDialog 宿主）触发——openReviewWorkspace(id) 已置 reviewId=id；
  // harness 同构补上这一步，否则模拟的是「工作区没开却提交了调整」这种不存在的调用。
  if (opts.currentId != null) store.openReviewWorkspace(opts.currentId);
  return { store, getCalls, refineArgs };
}

describe('D9-2 · store 写路径（行为面）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功且正是当前行：指令原样透传（渲染层不 trim），成功后按库值重取并替换 current', async () => {
    const h = makeRefineHarness({
      currentId: 7,
      refineResult: { ok: true },
      rowAfterRefine: { id: 7, summary_text: '强调开庭时间的新纪要', summary_status: 'done' },
    });
    const res = await h.store.refineSummary(7, '  请强调法院开庭时间  ');
    // 成功＝信封无 skipped/note；真成功才回读（下一行断言 getCalls）
    expect(res).toEqual({ ok: true, error: undefined, skipped: undefined, note: undefined });
    expect(h.refineArgs).toEqual([[7, '  请强调法院开庭时间  ']]);
    expect(h.getCalls).toEqual([7]);
    // 宿主 props 的真源就是这一行：第二份指令因此总是基于最新版纪要（验收标准 ⑧）
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('强调开庭时间的新纪要');
  });

  it('成功但当前打开的是别的行：不重取（不惊动已打开的工作区）', async () => {
    const h = makeRefineHarness({ currentId: 9, refineResult: { ok: true } });
    await h.store.refineSummary(7, '指令');
    expect(h.getCalls).toEqual([]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('调整前纪要');
  });

  it('失败信封：不重取、error 原样上浮、本地行不动（不乐观回显）', async () => {
    const h = makeRefineHarness({ currentId: 7, refineResult: { ok: false, error: '无现有纪要' } });
    const res = await h.store.refineSummary(7, '指令');
    expect(res).toEqual({ ok: false, error: '无现有纪要', skipped: undefined, note: undefined });
    expect(h.getCalls).toEqual([]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('调整前纪要');
  });

  it('F-1 跳过（未配 AI key）：ok:true + skipped/note 原样上浮，**不回读**（行状态零改动）', async () => {
    const h = makeRefineHarness({
      currentId: 7,
      refineResult: { ok: true, skipped: true, note: '未配置 AI Key，纪要未调整' },
    });
    const res = await h.store.refineSummary(7, '指令');
    // 跳过不是失败（ok 保 true），也不是成功（skipped 为真）⇒ 三态在信封里，不靠事件相位区分
    expect(res).toEqual({ ok: true, error: undefined, skipped: true, note: '未配置 AI Key，纪要未调整' });
    // 关键：行没变 ⇒ 一次 IPC 都不该白跑（旧实现按 ok 回读会读回同一个旧值）
    expect(h.getCalls).toEqual([]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('调整前纪要');
  });

  it('bridge 抛错：store 不吞（上浮给对话框的统一提示出口，不静默变成「已调整」）', async () => {
    const h = makeRefineHarness({ currentId: 7, refineResult: new Error('No handler registered') });
    await expect(h.store.refineSummary(7, '指令')).rejects.toThrow('No handler registered');
    expect(h.getCalls).toEqual([]);
  });
});