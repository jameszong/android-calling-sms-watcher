/**
 * ④b 通信组前端源守卫（readSrc 模式，同 db/domainGrepGuard.test.ts 口径：先剥注释再匹配，
 * 避免把「搬家说明注释」误判成残留）。钉死四条红线：
 *  1. 三屏 + NumberBindDialog 零直调 electronAPI（组件不得绕过 store 取业务数据）；
 *  2. App.vue 通信段删净：无通信 state/装载器/对话框残留、无 `.sms-*`/`.attachment-*` CSS、
 *     无 filePathToUrl/directionTagType/formatSmsTime 复活、不再直调任何通信读面通道；
 *  3. NumberBindDialog 被三屏逐一显式 import，且全仓消费者恰为这三屏；
 *  4. 本地媒体 URL 唯一出处在 rendererUtil/mediaUrl（appmedia:// 协议化，2026-09-22；
 *     src 内零手拼 file://、除 mediaUrl 外零手拼 appmedia://，第二实现即返工）。
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// 注意：本文件在 test/ 根（domainGrepGuard 在 test/db/，其 '../..' 口径不适用）
const SRC_ROOT = path.resolve(__dirname, '../src');

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_ROOT, rel), 'utf8');
}

/** 剥块注释与行注释（行注释前置字符非 : 与引号，躲开 https:// 串内斜杠） */
function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"])\/\/[^\n]*/g, '$1');
}

const COMM_PAGES = [
  path.join('components', 'CallsPage.vue'),
  path.join('components', 'SmsPage.vue'),
  path.join('components', 'MmsPage.vue'),
  path.join('components', 'NumberBindDialog.vue'),
];

/** App.vue 删净断言用的残留指纹（代码形态，非散文——匹配前已剥注释） */
const APP_RESIDUE = [
  // 通信域 state / 分页
  /\bcalls\s*=\s*ref\s*\(/,
  /\bsmsGroups\b/,
  /\bsmsGroupsTotal\b/,
  /\bcurrentSmsGroup\b/,
  /\bmmsList\b/,
  /\bcallsPage\b/,
  /\bmmsPage\b/,
  /\bcourtDocCounts\b/,
  /\bshowCourtDocsDialog\b/,
  /\bshowAttachmentDialog\b/,
  /\bcurrentMmsAttachments\b/,
  // 通信域装载器 / 会话操作 / 展示函数
  /\bloadCalls\b/,
  /\bloadSmsGroups\b/,
  /\bloadSmsMessages\b/,
  /\bloadMms\b/,
  /\bselectSmsGroup\b/,
  /\btogglePinSms\b/,
  /\bdoSmsSearch\b/,
  /\bshowCourtDocsForSms\b/,
  /\bshowMmsAttachments\b/,
  /\bfilePathToUrl\b/,
  /\bdirectionTagType\b/,
  /\bformatSmsTime\b/,
  // 旧事件监听（已迁 store attach）
  /listenIpc\(\s*['"]onCallStateChanged['"]/,
  /listenIpc\(\s*['"]onSmsArrived['"]/,
  /listenIpc\(\s*['"]onMmsArrived['"]/,
];

/** 通信读面通道：App.vue 不得再直调（唯一渲染层触点=各自 store） */
const COMM_CHANNELS_IN_APP = [
  'getCalls(',
  'getCallsCount(',
  'getSmsGroups(',
  'getSmsGroupsCount(',
  'getSmsByNumber(',
  'searchSms(',
  'pinSmsNumber(',
  'unpinSmsNumber(',
  'getMms(',
  'getMmsCount(',
  'getMmsAttachments(',
  'getCourtDocCountsBySms(',
  'getCourtDocumentsBySms(',
];

describe('④b 通信组前端源守卫', () => {
  it('三屏 + NumberBindDialog 零直调 electronAPI', () => {
    const offenders: string[] = [];
    for (const rel of COMM_PAGES) {
      const code = stripComments(readSrc(rel));
      if (/electronAPI/.test(code)) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('App.vue 不含通信段 state/装载器/事件监听残留', () => {
    const code = stripComments(readSrc(path.join('App.vue')));
    const hits = APP_RESIDUE.filter((re) => re.test(code)).map(String);
    expect(hits).toEqual([]);
  });

  it('App.vue 不再直调任何通信读面通道', () => {
    const code = stripComments(readSrc(path.join('App.vue')));
    const hits = COMM_CHANNELS_IN_APP.filter((c) => code.includes(c));
    expect(hits).toEqual([]);
  });

  it('App.vue 不含 .sms-* / .attachment-* 样式（已迁页面 scoped）', () => {
    const code = stripComments(readSrc(path.join('App.vue')));
    expect(/\.sms-[a-z-]+\s*\{/.test(code)).toBe(false);
    expect(/\.attachment-[a-z-]+\s*\{/.test(code)).toBe(false);
    // 反向钉：.menu-badge 属主仍在 App（误删即侧栏角标裸奔）
    expect(/\.menu-badge\s*\{/.test(code)).toBe(true);
  });

  it('NumberBindDialog 恰被三屏 import（全仓枚举，不采信报告）', () => {
    const consumers: string[] = [];
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(p));
        else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
      }
      return out;
    };
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      if (rel === path.join('components', 'NumberBindDialog.vue')) continue;
      if (/from\s+['"][^'"]*NumberBindDialog\.vue['"]/.test(stripComments(fs.readFileSync(file, 'utf8')))) {
        consumers.push(rel);
      }
    }
    expect(consumers.sort()).toEqual([...COMM_PAGES.filter((p) => p !== path.join('components', 'NumberBindDialog.vue'))].sort());
  });

  it('三屏都在 onMounted/onBeforeUnmount 里 attach/detach（T15a 页面属主）', () => {
    for (const rel of COMM_PAGES.slice(0, 3)) {
      const code = stripComments(readSrc(rel));
      expect(code, rel).toMatch(/onMounted\([\s\S]*?\.attach\(/);
      expect(code, rel).toMatch(/onBeforeUnmount\([\s\S]*?\.detach\(\)/);
    }
  });

  it('NumberBindDialog 打开即补取该号身份卡（T-2），且谓词/配色零手抄（T-5）', () => {
    const code = stripComments(readSrc(path.join('components', 'NumberBindDialog.vue')));
    // T-2：modelValue open watcher 内对当前号调 refreshIdentity（通话/彩信屏无组刷新预取）
    expect(code).toMatch(/watch\(\s*\(\)\s*=>\s*props\.modelValue[\s\S]*?refreshIdentity\(\[props\.rawNumber\]\)/);
    // T-5：查找谓词唯一出处=findIdentityRow 导出；徽标配色唯一出处=identityBadgeTag
    expect(code).not.toMatch(/rawNumbers\.includes\(/);
    expect(code).not.toMatch(/badge\s*===\s*'party'\s*\?/);
    expect(code).toMatch(/findIdentityRow\(/);
    expect(code).toMatch(/identityBadgeTag\(/);
  });

  it('src 零手拼 file:// 与 appmedia://（媒体 URL 唯一出处=rendererUtil/mediaUrl，协议化 2026-09-22）', () => {
    const fileOffenders: string[] = [];
    const schemeOffenders: string[] = [];
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walk(p));
        else if (/\.(ts|js|vue)$/.test(ent.name)) out.push(p);
      }
      return out;
    };
    for (const file of walk(SRC_ROOT)) {
      const rel = path.relative(SRC_ROOT, file);
      // T-4（④b 收口）口径不变：引号 + file:斜杠 起手即算第二实现（旧 filePathToUrl 拼接形态）。
      // fileUrl.ts 已删净（appmedia 协议化），故不再有任何豁免文件。
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      if (/['"`]file:\//.test(code)) fileOffenders.push(rel);
      // appmedia:// 形态只允许出现在 mediaUrl.ts（URL 形态单一出处）；
      // 协议名常量 'appmedia'（mediaProtocol.ts，无斜杠）不算拼接。
      if (rel !== path.join('rendererUtil', 'mediaUrl.ts') && /['"`]appmedia:\//.test(code)) {
        schemeOffenders.push(rel);
      }
    }
    expect(fileOffenders).toEqual([]);
    expect(schemeOffenders).toEqual([]);
  });

  it('媒体消费者钉死走 mediaUrl 实际调用（audio 两属主屏 + 彩信附件图；D8-1 列表页零 audio）', () => {
    // D7-1（2026-09-23）：复核弹窗的 audio 属主移交 CallTranscriptTimeline；
    // D8-1（2026-09-24）：列表页行内展开播放器随「试听并入工作区」删净，本钉按属主现状
    // 摘除 CallRecordingsPage（不是放宽——下一屏丢调用照样红；列表私放 audio 由下方反钉拦）。
    for (const rel of [
      path.join('components', 'CallTranscriptTimeline.vue'),
      path.join('components', 'CaseWorkspace.vue'),
    ]) {
      expect(stripComments(readSrc(rel)), rel).toMatch(/recordingMediaUrl\(/);
    }
    const mms = stripComments(readSrc(path.join('components', 'MmsPage.vue')));
    expect(mms).toMatch(/attachmentMediaUrl\(/);
    // 反向钉：渲染层不得再按路径拼媒体 URL（master_path/filepath 进 :src 复活即返工）
    expect(mms).not.toMatch(/:src="[^"]*filepath/);
  });

  it('复核宿主（全页工作区）零 audio 元素，唯一属主 = CallTranscriptTimeline（D7-1 移交钉，D8-1 改钉新载体）', () => {
    // HTML 模板注释也剥（宿主头注释里讲过 audio 契约，不算元素）
    const strip = (s: string): string => stripComments(s).replace(/<!--[\s\S]*?-->/g, ' ');
    const ws = strip(readSrc(path.join('components', 'CallRecordingWorkspace.vue')));
    expect(ws).not.toMatch(/<audio\b/);
    const timeline = strip(readSrc(path.join('components', 'CallTranscriptTimeline.vue')));
    expect(timeline.match(/<audio\b/g) ?? []).toHaveLength(1);
    // 纪要卡原位保留的反向证据：宿主仍渲染时间轴且纪要块没被顺手搬走
    expect(ws).toMatch(/<CallTranscriptTimeline\b/);
    expect(ws).toMatch(/通话纪要/);
    // D8-1 合并钉：列表页零 audio（试听并入工作区后一切播放在工作区；旧行内播放器复活即红）
    const page = strip(readSrc(path.join('components', 'CallRecordingsPage.vue')));
    expect(page).not.toMatch(/<audio\b/);
    expect(page).not.toContain('toggleExpand');
  });
});
