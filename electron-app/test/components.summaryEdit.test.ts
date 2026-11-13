/**
 * D9-1 纪要人工编辑 · 接线守卫（readSrc 静态模式，components.d8ReviewWorkspace 先例；零 IO、不起组件）
 *
 * 本仓无 jsdom / @vue/test-utils（package.json 里没有，也不许为一张卡引入），组件级回归一律用
 * 「读源码 + 钉结构/谓词/文案」的静态口径（test/components.*.test.ts 一族）。本文件钉六类事实：
 *  ① 编辑入口的可见性判据单源（canEdit＝done ∧ ¬编辑中 ∧ 无在途写/生成/转写；非 done 行连按钮都不渲染）；
 *  ② 进入/退出编辑态的三条函数各自的动作（装草稿 / 退编辑 / 只弃草稿）；
 *  ③ 保存是**唯一写路径**且经 store（组件零 electronAPI 直调），口径（空内容/trim）不在渲染层复读；
 *  ④ 编辑中锁住另外三处出口（行级决策两钮会关载体弃草稿、重新转写会让新纪要撞旧草稿、
 *     两个 back 钮会关掉承载草稿的工作区）——修复轮 F-1 补上第三处；
 *  ⑤ 排面与文案：textarea 尺寸/纵向拖拽、提示句逐字、编辑态动作组只留保存/取消；
 *  ⑥ store 侧写后回读（界面真源=库值）+ 失败不乐观回显。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setActivePinia, createPinia } from 'pinia';
import { useCallRecordingsStore } from '../src/stores/callRecordings';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 剥块注释与行注释（沿用 callAudioSpliceDisplay.test.ts 的 plain 口径） */
function plain(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}
/** 模板注释也剥（头注释里讲契约会提到浏览器 API 等字样，不算元素/调用） */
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

const WS = readSrc('src/components/CallRecordingWorkspace.vue');
const STORE = readSrc('src/stores/callRecordings.ts');
/** 编辑态动作组（<template v-else>…</template>）与保存/取消函数体，供多处复用 */
const EDIT_GROUP = slice(WS, '<template v-else>', '</template>');
const SAVE_FN = slice(WS, 'async function saveEdit', 'function cancelEdit');
const CANCEL_FN = slice(WS, 'function cancelEdit', '决策');

describe('D9-1 · 编辑按钮的显示条件（判据单源，不给必被拒的入口）', () => {
  it('canEdit＝已生成 ∧ 非编辑中 ∧ 无在途写/生成/转写；编辑钮同挂这个谓词，非 done 行不渲染', () => {
    // 判据本体（空白归一后逐字比对，允许 JSDoc 与折行变动，不允许条件增删）
    const canEditStmt = plain(WS)
      .match(/const canEdit = computed\([\s\S]*?\);/)?.[0]
      .replace(/\s+/g, ' ');
    expect(canEditStmt).toBe(
      "const canEdit = computed( () => row.value?.summary_status === 'done' && !isEditing.value"
        + ' && !busy.value && !summaryGenerating.value'
        + " && row.value?.asr_status !== 'queued' && row.value?.asr_status !== 'running', );",
    );
    // 在途三条判据（F-2 两处写/生成 + F-2′ 转写在途）：转写在途时 summary_status 仍是 done
    // （生成链路还没落新状态），缺了它就会「ASR 完成⇒新纪要落到行上，手里还是旧文本⇒保存即覆盖新纪要」
    expect(canEditStmt).toContain('!busy.value');
    expect(canEditStmt).toContain('!summaryGenerating.value');
    expect(canEditStmt).toContain("row.value?.asr_status !== 'queued'");
    expect(canEditStmt).toContain("row.value?.asr_status !== 'running'");
    // 编辑钮在模板里必须用 canEdit（不是就地重写一遍 done 判定）
    expect(WS).toContain('v-if="canEdit"');
    expect(WS).toContain('@click="startEdit"');
    // 非编辑态动作组：编辑/重试/复制三颗同组（编辑态整组换掉，见下）
    const group = slice(WS, 'crw-summary-head-actions', 'crw-summary-edit');
    expect(group).toContain('<template v-if="!isEditing">');
    expect(group).toContain('>编辑纪要</el-button>');
    expect(group).toContain('>复制纪要</el-button>');
    // 正文显示面改 v-else-if：编辑面吃掉 done 分支的第一顺位（同一时刻只有一面）
    expect(WS).toContain('<div v-else-if="row.summary_status === \'done\'" class="crw-summary-text">');
  });
});

describe('D9-1 · 进入编辑模式', () => {
  it('startEdit 把行正文快照进草稿（缺文本给空串，不塞 null）', () => {
    const fn = slice(WS, 'function startEdit', 'async function saveEdit');
    expect(fn).toContain("editText.value = row.value?.summary_text || '';");
    expect(fn).toContain('isEditing.value = true;');
    // 草稿装载只读行，不写行
    expect(fn).not.toContain('.summary_text =');
  });

  it('编辑面 v-if="isEditing"：textarea 绑 editText + 提示句逐字 + 显示面让位', () => {
    const face = slice(WS, 'class="crw-summary-edit"', 'crw-summary-fail');
    expect(face).toContain('v-model="editText"');
    expect(face).toContain('type="textarea"');
    expect(face).toContain('resize="vertical"');
    expect(face).toContain('直接编辑纪要文本，保存后立即生效');
    expect(WS).toContain('<div v-if="isEditing" class="crw-summary-edit">');
  });

  it('编辑态只活在组件里：不新增 watch（草稿同步 watcher 是本仓死循环事故的形态）', () => {
    const code = stripAll(WS);
    // 新增的编辑面不得引入「监听 summary_text 回写草稿」这类反向同步（与行级回读单源冲突）
    expect(code).not.toMatch(/watch\s*\(\s*\(\)\s*=>\s*[^)]*summary_text/);
  });
});

describe('D9-1 · 保存（唯一写路径经 store，口径不在渲染层复读）', () => {
  it('saveEdit 调 store.updateSummaryText(id, 草稿原文)：组件零 electronAPI 直调', () => {
    expect(SAVE_FN).toContain('await store.updateSummaryText(r.id, editText.value);');
    // 直接传草稿：trim/空内容校验都在后端单点，组件不动手预处理
    expect(SAVE_FN).not.toContain('.trim()');
    expect(stripAll(WS)).not.toContain('electronAPI');
    expect(stripAll(WS)).not.toContain('纪要内容不能为空');
  });

  it('成功 ⇒ 退编辑态 + 清草稿 + ElMessage.success；失败/异常 ⇒ ElMessage.error 原样上浮；在途锁复位', () => {
    expect(SAVE_FN).toContain('isEditing.value = false;');
    expect(SAVE_FN).toContain("ElMessage.success('纪要已保存')");
    expect(SAVE_FN).toContain("ElMessage.error(res.error || '保存失败')");
    expect(SAVE_FN).toContain('ElMessage.error(`保存失败：${e instanceof Error ? e.message : String(e)}`)');
    expect(SAVE_FN).toContain('} finally {');
    expect(SAVE_FN).toContain('isSaving.value = false;');
    // 防连点：在途时不重入（保存中再点保存没有第二语义）
    expect(SAVE_FN).toContain('if (!r || isSaving.value) return;');
  });

  it('组件不手改行快照（正文真源＝store 写后回读的行）', () => {
    expect(plain(WS)).not.toMatch(/\.summary_text\s*=[^=]/);
  });
});

describe('D9-1 · 取消（只弃草稿）', () => {
  it('cancelEdit 仅复位编辑态与草稿：零 IPC、零 store、零行写入', () => {
    expect(CANCEL_FN).toContain('isEditing.value = false;');
    expect(CANCEL_FN).toContain("editText.value = '';");
    expect(CANCEL_FN).not.toContain('store.');
    expect(CANCEL_FN).not.toContain('await');
    expect(CANCEL_FN).not.toContain('.summary_text =');
  });
});

describe('D9-1 · 编辑中禁用其他操作', () => {
  it('编辑态动作组整组换：只有保存/取消（编辑/重试/复制不渲染，不是并存一排灰按钮）', () => {
    expect(EDIT_GROUP).toContain('@click="saveEdit"');
    expect(EDIT_GROUP).toContain('@click="cancelEdit"');
    expect(EDIT_GROUP).not.toContain('startEdit');
    expect(EDIT_GROUP).not.toContain('重试纪要');
    expect(EDIT_GROUP).not.toContain('复制纪要');
    // 保存中双钮都锁（在途写不能在界面已被取消后落库）
    expect(EDIT_GROUP).toContain(':loading="isSaving"');
    expect(EDIT_GROUP).toContain(':disabled="isSaving"');
  });

  it('行级决策两钮 + 重新转写钮在编辑中禁点，理由各走一个 computed（各说各的事）', () => {
    expect(WS).toContain(':disabled="!row || isEditing"');
    expect(WS).toContain('@click="discard"');
    expect(WS).toContain('@click="save"');
    // editingDecideTitle 四处同源：保存/丢弃两钮 + 顶栏两个 back 钮（F-1 补锁），不外扩
    expect(WS.match(/:title="editingDecideTitle"/g)?.length).toBe(4);
    expect(WS).toContain(':disabled="!canTranscribe || isEditing"');
    // L-C→M2（2026-11-13）：transcribeTitle 分层 computed 保留——编辑中仍原样落回
    // editingTranscribeTitle（本卡不变量）；非编辑期的 MIUI 导入件禁用原因已随 M2 转写解禁退役。
    expect(WS).toContain(':title="transcribeTitle"');
    expect(WS).toContain('if (isEditing.value) return editingTranscribeTitle.value;');
    // 两个理由都是编辑中才给的（非编辑态 title 为 null，属性不渲染）
    expect(WS).toContain('isEditing.value ? \'纪要正在编辑中：请先「保存」或「取消」，避免未保存的纪要编辑被丢弃\' : null');
    expect(WS).toContain('isEditing.value ? \'纪要正在编辑中：重新转写会重新生成纪要，可能覆盖你正在编辑的内容\' : null');
  });

  it('F-1：两个 back 钮同锁（编辑中关载体＝草稿静默消失，与保存/丢弃同一条理由）', () => {
    // 两处 back（顶栏左「← 通话录音列表」+ 右侧「关闭返回」）逐字同门：disabled + 同一指路 title
    expect(WS.match(/:disabled="isEditing" :title="editingDecideTitle" @click="back"/g)?.length).toBe(2);
    // 按钮文案原样（加锁不改措辞），且两处都还调 back（锁的是时机，不是入口本身）
    expect(WS).toContain('>← 通话录音列表</el-button>');
    expect(WS).toContain('>关闭返回</el-button>');
    expect(WS.match(/@click="back"/g)?.length).toBe(2);
  });
});

describe('D9-1 · store 出口（写后回读 + 失败不乐观回显）', () => {
  it('updateSummaryText＝store 里唯一 IPC 触点（typed window.electronAPI），并已挂到 store 返回面', () => {
    expect(STORE).toContain('const res = await window.electronAPI.updateSummaryText(id, text);');
    expect(STORE.match(/electronAPI\.updateSummaryText\(/g)?.length).toBe(1);
    expect(STORE).toContain('saveTranscript, retrySummary, updateSummaryText,');
    // 通道名只活在 preload 侧；渲染层不许出现裸通道串（绕过 bridge 的第二条路径）
    expect(stripAll(WS) + stripAll(STORE)).not.toContain('summary:update');
  });

  it('成功后重取该行（界面真源＝库值，trim 归一不在渲染层复读）；失败不动本地', () => {
    const fn = slice(STORE, 'async function updateSummaryText', 'getSettings');
    expect(fn).toContain('if (ok && current.value?.id === id) await openDetail(id);');
    expect(fn).toContain('return { ok, error: res?.error ?? undefined };');
    // 失败路径没有任何本地改写（不乐观回显：行快照只在 openDetail 里被换）
    expect(fn).not.toMatch(/current\.value\s*=[^=]/);
  });

  it('渲染层唯一消费者：src/components + src/stores 内仅工作区组件与 store 两处提到该符号', () => {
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
      .filter((f) => fs.readFileSync(f, 'utf8').includes('updateSummaryText'))
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/'));
    expect(hits.sort()).toEqual(['src/components/CallRecordingWorkspace.vue', 'src/stores/callRecordings.ts']);
  });
});

describe('D9-1 · 文本域排面（矮可读、高不失控、可纵向拖拽）', () => {
  it('min-height 100px / max-height 300px 落在 el-input 内层（scoped 样式穿透 single 处）', () => {
    const css = slice(WS, '.crw-summary-edit {', '.crw-summary-hint {');
    expect(css).toContain(':deep(.el-textarea__inner)');
    expect(css).toContain('min-height: 100px;');
    expect(css).toContain('max-height: 300px;');
    // 排版与正文同族，不新造字号/字体
    expect(css).toContain('font-size: 13px;');
  });
});

/* ============ 行为面：store 写路径走 mock bridge（真实调用链，零真实 IPC） ============
   沿用 stores.callRecordings.summaryEvent.test.ts 的 harness 先例：environment=node，
   自己挂 globalThis.window.electronAPI。这里钉的是「写后回读 / 不惊动别的行 / 失败不乐观回显」
   三条会在真机上表现为「界面与库里不一致」的病理。 */
let prevWindow: unknown;

interface WriteHarness {
  store: ReturnType<typeof useCallRecordingsStore>;
  getCalls: number[];
  updateArgs: Array<[number, string]>;
}

function makeWriteHarness(opts: {
  currentId: number | null;
  updateResult: { ok: boolean; error?: string } | Error;
  rowAfterWrite?: Record<string, unknown>;
}): WriteHarness {
  const getCalls: number[] = [];
  const updateArgs: Array<[number, string]> = [];
  (globalThis as Record<string, unknown>).window = {
    electronAPI: {
      updateSummaryText: async (id: number, text: string) => {
        updateArgs.push([id, text]);
        if (opts.updateResult instanceof Error) throw opts.updateResult;
        return opts.updateResult;
      },
      // 写后回读的读路径（openDetail → callAudioGet）：返回**库值**形态的 row
      callAudioGet: async (id: number) => {
        getCalls.push(id);
        return { ok: true, row: opts.rowAfterWrite ?? { id, summary_text: '库值' }, playable: false };
      },
    },
  };
  setActivePinia(createPinia());
  const store = useCallRecordingsStore();
  store.current = opts.currentId != null ? ({ id: opts.currentId, summary_text: '旧值' } as never) : null;
  // P2-1：写后回读受身份守卫（reviewId===id）约束。生产路径里两个写方法只能从该行的工作区
  // 触发——openReviewWorkspace(id) 已置 reviewId=id 才挂载组件；harness 同构补上这一步，
  // 否则模拟的是「工作区没开却点了保存」这种不存在的调用。
  if (opts.currentId != null) store.openReviewWorkspace(opts.currentId);
  return { store, getCalls, updateArgs };
}

describe('D9-1 · store 写路径（行为面）', () => {
  beforeEach(() => {
    prevWindow = (globalThis as Record<string, unknown>).window;
  });
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = prevWindow;
  });

  it('成功且正是当前行：草稿原样透传（渲染层不 trim），成功后按库值重取并替换 current', async () => {
    const h = makeWriteHarness({
      currentId: 7,
      updateResult: { ok: true },
      // 服务端 trim 后的库值：界面必须回显这一串，而不是用户草稿里的带空白串
      rowAfterWrite: { id: 7, summary_text: '新纪要', summary_status: 'done' },
    });
    const res = await h.store.updateSummaryText(7, '  新纪要  ');
    expect(res).toEqual({ ok: true, error: undefined });
    expect(h.updateArgs).toEqual([[7, '  新纪要  ']]);
    expect(h.getCalls).toEqual([7]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('新纪要');
  });

  it('成功但当前打开的是别的行：不重取（不惊动已打开的工作区）', async () => {
    const h = makeWriteHarness({ currentId: 9, updateResult: { ok: true } });
    await h.store.updateSummaryText(7, '内容');
    expect(h.getCalls).toEqual([]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('旧值');
  });

  it('失败信封：不重取、error 原样上浮、本地行不动（不乐观回显）', async () => {
    const h = makeWriteHarness({ currentId: 7, updateResult: { ok: false, error: '纪要内容不能为空' } });
    const res = await h.store.updateSummaryText(7, '   ');
    expect(res).toEqual({ ok: false, error: '纪要内容不能为空' });
    expect(h.getCalls).toEqual([]);
    expect((h.store.current as { summary_text?: string }).summary_text).toBe('旧值');
  });

  it('bridge 抛错：store 不吞（上浮给组件层的统一提示出口，不静默变成「已保存」）', async () => {
    const h = makeWriteHarness({ currentId: 7, updateResult: new Error('bridge missing') });
    await expect(h.store.updateSummaryText(7, '内容')).rejects.toThrow('bridge missing');
    expect(h.getCalls).toEqual([]);
  });
});