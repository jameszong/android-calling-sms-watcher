/**
 * 任务 G（渲染层刷新优化）接线守卫 —— readSrc 静态钉，零 IO、不起组件。
 *
 * 为什么用源码守卫而不是组件测试：本仓测试环境是 node（无 jsdom / 无 @vue/test-utils），
 * 起不了组件。而这三项改动的失效形态**全部是静默的**：
 *  1. 惰性挂载退回「11 页常驻」→ 首屏仍白拉 11 页数据（性能问题无声复发）；
 *  2. 惰性挂载漏了某个页面 → 该页切过去是**空白**（`v-show` 外层没有 `v-if` 就白屏）；
 *  3. 惰性挂载把某页的「首挂载取数」弄丢 → 页面能显示但永远是空态
 *     （本卡已在 SmsPage 认领深链与 CourtCalendarPage 两个 watch 上踩到，见下第 3 组）；
 *  4. 时钟分层写错依赖（如把粗粒度喂给秒级时钟文案）→ 时间显示卡住 30s。
 * 故按本仓既定做法（frontend.commGuards / components.documentsGroupedView 先例）在源码面钉死。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readSrc = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** 剥块注释与行注释（避免把解释性注释误判成代码；: 与引号前置守卫躲开 https://） */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

/** App 的 11 个页面 tab（与侧栏菜单 index 同一清单） */
const TABS = [
  'dashboard',
  'devices',
  'calls',
  'sms',
  'mms',
  'court-docs',
  'cases',
  'court-library',
  'call-recordings',
  'court-calendar',
  'settings',
];

describe('任务 G-1 · App.vue 惰性挂载（v-if mountedTabs + v-show 显隐）', () => {
  const app = stripComments(readSrc('src/App.vue'));

  it('挂载账本存在：reactive(new Set) + 首屏只含 dashboard + activeTab 变化即登记', () => {
    expect(app).toMatch(/const mountedTabs = reactive\(new Set<string>\(\['dashboard'\]\)\)/);
    expect(app).toMatch(/watch\(\s*activeTab,\s*\(tab\)\s*=>\s*\{\s*mountedTabs\.add\(tab\)/);
  });

  it('11 个 tab 全部双门控（v-if 挂载 + v-show 显隐）——漏一个即切过去白屏', () => {
    const offenders = TABS.filter(
      (t) => !app.includes(`v-if="mountedTabs.has('${t}')" v-show="activeTab === '${t}'"`),
    );
    expect(offenders).toEqual([]);
  });

  it('反向钉：不再有「只有 v-show」的页面包装（= 该页仍是常驻挂载，惰性失效）', () => {
    // 找到所有 <div v-show="activeTab === 'xxx'"> 形态（前面没有 v-if 的就是漏网
    const onlyShow = [...app.matchAll(/<div\s+v-show="activeTab === '([a-z-]+)'"/g)].map((m) => m[1]);
    expect(onlyShow).toEqual([]);
  });

  it('dashboard 常驻首屏：初始 Set 含 dashboard（首屏不能是空白）', () => {
    expect(app).toContain(`new Set<string>(['dashboard'])`);
  });

  it('visible prop 仍在（惰性挂载不替代取数 watch：切回旧页由 visible 驱动重读）', () => {
    for (const t of ['dashboard', 'court-docs', 'court-calendar']) {
      expect(app).toContain(`:visible="activeTab === '${t}'"`);
    }
  });
});

describe('任务 G-2 · WorkbenchPage 时钟分层（秒级文案 vs 30s 统计时钟）', () => {
  const wb = stripComments(readSrc('src/components/WorkbenchPage.vue'));

  it('粗粒度时钟：coarseNow 30s 一跳，且卸载时清定时器（不留孤儿 timer）', () => {
    expect(wb).toMatch(/const COARSE_TICK_MS = 30_000/);
    expect(wb).toMatch(/setInterval\(\s*\(\)\s*=>\s*\{\s*coarseNow\.value = props\.nowEpochMs;?\s*\},\s*COARSE_TICK_MS\)/);
    expect(wb).toMatch(/onBeforeUnmount\(\s*\(\)\s*=>\s*clearInterval\(coarseTimer\)\s*\)/);
  });

  it('统计派生全部改吃 coarseNow（todayKey / 窗内开庭 / 近期开庭 / 窗内新增文书）', () => {
    expect(wb).toMatch(/const todayKey = computed\(\(\) => cstDateKey\(coarseNow\.value\)\)/);
    expect(wb).toMatch(/hearingsInWindow\(hearingRows\.value, store\.window, coarseNow\.value\)/);
    expect(wb).toMatch(/hearingStore\.upcoming\(6, coarseNow\.value\)/);
    expect(wb).toMatch(/const at = coarseNow\.value/);
  });

  it('反向钉：这几个统计派生不再挂 props.nowEpochMs（回到 1s 重算＝本卡白做）', () => {
    for (const re of [
      /cstDateKey\(props\.nowEpochMs\)/,
      /hearingsInWindow\([^)]*props\.nowEpochMs\)/,
      /upcoming\(6, props\.nowEpochMs\)/,
    ]) {
      expect(wb).not.toMatch(re);
    }
  });

  it('秒级文案仍用 props.nowEpochMs（粗粒度不得下沉到问候/时钟/取数调用）', () => {
    expect(wb).toMatch(/greetingText\(props\.nowEpochMs\)/);
    expect(wb).toMatch(/formatCstDateTime\(props\.nowEpochMs\)/);
    // 取数与窗口起点走秒级（刷新是一次性动作，不是每帧派生）
    expect(wb).toMatch(/store\.refreshAll\(props\.nowEpochMs\)/);
  });

  it('可见性切换即对齐粗粒度时钟（后台 timer 被节流，回窗不能等下一跳）', () => {
    const visibleWatch = wb.slice(wb.indexOf('() => props.visible'), wb.indexOf('⑩-0B：设备列表刷新后'));
    expect(visibleWatch).toContain('coarseNow.value = props.nowEpochMs');
  });
});

describe('任务 G-3 · 惰性挂载的首挂载取数（漏改即页面永远空态）', () => {
  it('SmsPage 认领深链 watch 必须 immediate（App 先置 tab 再投递 claim，挂载时 claim 已非空）', () => {
    const sms = stripComments(readSrc('src/components/SmsPage.vue'));
    const claimWatch = sms.slice(sms.indexOf('() => props.claim?.number'), sms.indexOf('onMounted('));
    expect(claimWatch).toMatch(/\{\s*immediate:\s*true\s*\}/);
  });

  it('CourtCalendarPage 两个首挂载 watch 都 immediate（visible 重读 + 传票缓存）', () => {
    const cal = stripComments(readSrc('src/components/CourtCalendarPage.vue'));
    // ① visible 重读：首次挂载即 true，非 immediate 收不到 false→true
    const vis = cal.slice(cal.indexOf('() => props.visible'), cal.indexOf('传票缓存触发点'));
    expect(vis).toMatch(/immediate:\s*true/);
    // ② 传票缓存：App 首拉早于本页挂载，rows 不会再变
    const subpoena = cal.slice(cal.indexOf('hearingsStore.rows.map'), cal.indexOf('Filtered hearings'));
    expect(subpoena).toMatch(/immediate:\s*true/);
  });

  it('NumberBindDialog 的 modelValue watch 也 immediate（认领深链使它以 open=true 首挂）', () => {
    const dlg = stripComments(readSrc('src/components/NumberBindDialog.vue'));
    const openWatch = dlg.slice(dlg.indexOf('() => props.modelValue'), dlg.indexOf('</script>'));
    expect(openWatch).toMatch(/immediate:\s*true/);
  });

  it('DocumentsPage 按需初始化设置表单（设置页不再随 App 启动挂载，「保存位置」不得恒显默认）', () => {
    const docs = stripComments(readSrc('src/components/DocumentsPage.vue'));
    expect(docs).toContain('settingsForms.ensureInit()');
    // 唯一出处不变：仍读 settingsForms.courtForm（不另开第二读面）
    expect(docs).toContain('settingsForms.courtForm.court_download_dir');
  });
});
