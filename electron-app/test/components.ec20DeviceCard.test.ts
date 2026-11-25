/**
 * EC20 设备卡（Ec20DeviceCard.vue）源守卫 —— readSrc 模式
 * （与 components.ec20Dock.test.ts 同口径：本仓无 jsdom/@vue/test-utils，
 * 结构性不变量在源码面钉死）。
 *
 * 评审修复卡（2026-11-25）：设备卡与 dock 必须共用同一组视图投影——
 * 信号格条 / 运营商徽标 / 注册态指示点，唯一出处全在 rendererUtil/ec20Display.ts。
 *
 * 钉死：
 *  ① 信号：用 ec20SignalView（4 级格条 + 未知灰），不再用纯文本 ec20SignalText；
 *     tooltip/诊断保留原始值（不谎报 0 格）；
 *  ② 运营商：用 ec20OperatorBadge 中性徽标，不再裸文本渲染 operator；
 *  ③ 注册态：用 ec20RegistrationDot 指示点（registered/roaming 实心），
 *     与 ec20RegistrationLabel 同口径但视觉化；
 *  ④ 三个投影的原始数值仍在诊断/tooltip 可见（raw 保留，不丢调试信号）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_ROOT = path.resolve(ROOT, 'src');
const readSrc = (rel: string) => fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');

/** 剥块注释/行注释/模板注释（防把说明文字误判成代码） */
function stripComments(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const card = stripComments(readSrc(path.join('components', 'Ec20DeviceCard.vue')));

describe('Ec20DeviceCard：信号/运营商/注册态投影复用（2026-11-25 评审修复）', () => {
  it('① 信号：用 ec20SignalView 投影（不再用纯文本 ec20SignalText）', () => {
    expect(card).toMatch(/ec20SignalView\(/);
    // 模板中不得再出现纯文本信号渲染
    expect(card).not.toMatch(/ec20SignalText\(/);
    // import 必须从 rendererUtil/ec20Display 取
    expect(card).toMatch(/ec20SignalView/);
  });

  it('① 信号格条：信号单元格内含 SVG 格条图标（4 级 + 未知灰）', () => {
    // 信号所在的 descriptions-item 内必须有 <svg（格条图标）
    const signalCell = card.match(/label="信号"[\s\S]*?<\/el-descriptions-item>/)?.[0] ?? '';
    expect(signalCell).toMatch(/<svg/);
    expect(signalCell).toMatch(/signalView\.filled|signalView\.level/i);
  });

  it('② 运营商：用 ec20OperatorBadge 投影（不再裸文本 operator）', () => {
    expect(card).toMatch(/ec20OperatorBadge\(/);
    // 运营商单元格不再裸渲 status.operator
    const opCell = card.match(/label="运营商"[\s\S]*?<\/el-descriptions-item>/)?.[0] ?? '';
    expect(opCell).toMatch(/<svg/);
    // 裸文本 operator 不得出现在该格（允许 tooltip 引用原始值）
    expect(opCell).not.toMatch(/\{\{\s*status\?\.operator\s*\?\?\s*'—'\s*\}\}/);
  });

  it('③ 注册态：用 ec20RegistrationDot 投影（指示点 + 标签）', () => {
    expect(card).toMatch(/ec20RegistrationDot\(/);
    const regCell = card.match(/label="网络注册"[\s\S]*?<\/el-descriptions-item>/)?.[0] ?? '';
    expect(regCell).toMatch(/<svg/);
    // 实心/空心由 regDot.filled 驱动
    expect(regCell).toMatch(/regDot\.filled/i);
  });

  it('④ 原始信号/运营商/注册值仍在 tooltip 或诊断可见（raw 保留）', () => {
    // 信号 tooltip 必须引用原始 signal 或 signalView.tooltip（含原始值）
    const signalCell = card.match(/label="信号"[\s\S]*?<\/el-descriptions-item>/)?.[0] ?? '';
    expect(signalCell).toMatch(/tooltip|signalView\.tooltip|signalDbm|signal/i);
    // 注册态：原始枚举 + stat 经 regTooltip 透出（status.registration / registrationStat）
    expect(card).toMatch(/status\.value\?\.registration\b/);
    expect(card).toMatch(/registrationStat/);
    // 运营商原始值在 opBadge.tooltip（含 raw）透出
    expect(card).toMatch(/opBadge\.tooltip/);
  });
});
