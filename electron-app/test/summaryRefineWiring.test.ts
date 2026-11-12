/**
 * D9-2 校订的**接线守卫**（readSrc 模式：单测够不到的两端——IPC 五层对表 + 接线层字段映射）。
 *
 * 为什么必须有这一层：`refineSummary` 的两条通路靠字符串/字段名黏合，任一处漂移都**静默失效**
 * （不报错、只是行为退化成「总是拒绝」或「通道不存在」）：
 *  1. `bootstrap.ts` 的纪要 `loadJob` 若不返 `summaryText`（可选字段 ⇒ TS 不报错），
 *     校订对每一行都会回 `无现有纪要`——看似「后端拒绝」，实则接线漏字段；
 *  2. IPC 三层（main.js 注册 / preload 桥 / types.d.ts 声明）通道名与桥名一旦分叉，
 *     渲染层拿到的是 rejection 而不是 {ok:false} 信封。
 * 本文件把这两处钉成断言（与 components.summaryRefine.test.ts 的前端源守卫同族）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..');
const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const MAIN = read('src/main.js');
const PRELOAD = read('src/preload.js');
const TYPES = read('src/types.d.ts');
const BOOTSTRAP = read('src/callAudio/bootstrap.ts');

describe('D9-2 · IPC 三层对表（main.js 注册 ↔ preload 桥 ↔ types.d.ts 声明）', () => {
  it('main.js 注册 summary:refine，且转发给接线层薄封装（信封由服务侧给出，注册点零逻辑）', () => {
    expect(MAIN).toContain("ipcMain.handle('summary:refine'");
    const handler = MAIN.slice(MAIN.indexOf("ipcMain.handle('summary:refine'"));
    const body = handler.slice(0, handler.indexOf('\n\n'));
    expect(body).toContain('callAudioRefineSummary(Number(id), String(instruction ?? \'\'))');
    // 零业务：注册点体内不得出现库调用/事件发送
    expect(body).not.toContain('updateSummary');
    expect(body).not.toContain('onEvent');
  });

  it('preload 桥与 main.js 注册**同一通道串**，参数按 (id, instruction) 原样透传', () => {
    // 用正则而非整行字面量：容忍换行/对齐调整，仍钉死「桥名 ↔ 通道串 ↔ 参数名」三要素
    expect(PRELOAD).toMatch(
      /refineSummary:\s*\(id,\s*instruction\)\s*=>\s*ipcRenderer\.invoke\('summary:refine',\s*id,\s*instruction\)/,
    );
  });

  it('types.d.ts 声明与实现同形（(id, instruction) ⇒ { ok, error?, skipped?, note? }，F-1 信封）', () => {
    expect(TYPES).toMatch(
      /refineSummary:\s*\(id:\s*number,\s*instruction:\s*string\)\s*=>\s*Promise<\{\s*ok:\s*boolean;\s*error\?:\s*string;\s*skipped\?:\s*boolean;\s*note\?:\s*string\s*\}>/,
    );
  });

  it('main.js 从接线层 import 该封装（桥名与实现名单源）', () => {
    // M1（2026-11-12）追加 miui 三桥名后仍逐字钉死尾部（守卫射程随之延伸，勿放宽为前缀匹配）；
    // L-C（2026-11-13）追加 callAudioMiuiSetEnabled，同纪律延伸。
    expect(MAIN).toMatch(/callAudioSaveTranscript,\s*callAudioRetrySummary,\s*callAudioRefineSummary,\s*callAudioMiuiScanNow,\s*callAudioMiuiImportState,\s*callAudioMiuiSetEnabled,\s*callAudioMiuiScheduleScan,\s*\} from '\.\/callAudio\/bootstrap';/);
  });
});

describe('D9-2 · 接线层字段映射（漏字段＝校订恒报「无现有纪要」）', () => {
  it('bootstrap 的纪要 loadJob 返 summaryText: r.summary_text（改写作基底/前置判定的唯一来源）', () => {
    const fn = BOOTSTRAP.slice(BOOTSTRAP.indexOf('function buildSummaryQueue0'));
    expect(fn.slice(0, fn.indexOf('\n  });'))).toMatch(/summaryText:\s*r\.summary_text\s*\?\?\s*null/);
  });

  it('接线层封装存在且把指令原样交给队列（trim 归服务侧单点）', () => {
    expect(BOOTSTRAP).toContain('export async function callAudioRefineSummary(');
    expect(BOOTSTRAP).toContain("summaryQueue.refineSummary(Number(id), String(instruction ?? ''))");
    // 渲染层不改写用户输入：接线层不得 trim 指令（唯一加工点在队列 refineSummary 内）
    const fn = BOOTSTRAP.slice(BOOTSTRAP.indexOf('export async function callAudioRefineSummary('));
    expect(fn.slice(0, fn.indexOf('\n}'))).not.toMatch(/instruction[^\n]*\.trim\(/);
  });

  it('F-1：信封类型归服务侧单源（接线层返回 Promise<SummaryRefineResult>，skipped/note 原样透传）', () => {
    // 接线层不得另造窄类型（如 { ok, error? }）——那会让 skipped/note 在类型面上先被抹掉
    expect(BOOTSTRAP).toMatch(
      /import \{[\s\S]*?type SummaryRefineResult[\s\S]*?\} from '\.\/summaryQueue';/,
    );
    expect(BOOTSTRAP).toMatch(/callAudioRefineSummary\([\s\S]{0,200}?\): Promise<SummaryRefineResult> \{/);
  });
});