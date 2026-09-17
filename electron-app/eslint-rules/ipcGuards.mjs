/**
 * T12 命名与出处守卫（防增量）—— ESLint 本地插件 `local`。
 *
 * 组成：
 *  - 规则 `local/legacy-ipc-channel`：src/main.js 中 `ipcMain.handle('<通道>')`
 *    的通道名必须含 `:`（domain:action 命名）；不含 `:` 且不在 LEGACY_WHITELIST → error。
 *  - 规则 `local/no-handler-memory-query`：ipcMain.handle 回调体内禁止
 *    `.filter(` / `.map(` / `new Set(` 内存查询形态（查询/过滤应下沉 SQL）。
 *    存量出现点按通道名 grandfather（MEMORY_QUERY_GRANDFATHER）；
 *    非白名单通道出现 → error；白名单通道出现数**超过**登记值 → error（防增量）。
 *
 * 两条规则只作用于 src/main.js（eslint.config.mjs 内按 files 收窄，防误报风暴）。
 * 边界声明：规则只认 `ipcMain.handle` 字面量 MemberExpression 调用——别名注册
 * （`const h = ipcMain.handle.bind(ipcMain)` / `ipcMain['handle']` 计算属性）
 * 不在拦截面。定位是防**无意**增量（卡片开发顺手写出违规），不防蓄意绕道；
 * main.js 现状全部字面量注册（T12 卡时点 grep 0 处别名）。
 * LEGACY_WHITELIST / MEMORY_QUERY_GRANDFATHER 由 T12 卡时点对 src/main.js 的
 * AST 扫描生成（不是手抄），漂移守卫在 test/ipcGuards.test.ts。
 *
 * 本模块被两侧 import：eslint.config.mjs（flat config `plugins: { local }`）
 * 与 vitest（test/ipcGuards.test.ts 用 Linter API 跑负例与漂移守卫）。
 * 纯声明 + 纯 AST 判断，零运行时行为影响。
 */

/**
 * 旧 IPC 通道白名单（T12 卡时点由 `grep -oE "ipcMain\.handle\(\s*'[^']*'" src/main.js`
 * 生成，取不含 `:` 者，共 73 条）。新代码禁止新增不含 `:` 的通道；
 * 存量按后续卡片逐个换 domain:action 薄转发后从这里摘除
 * （types.d.ts 中同名方法已标 @deprecated，双向漂移由守卫测试拦）。
 */
export const LEGACY_WHITELIST = Object.freeze([
  'addCourtHearing',                  // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'addRule',                          // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'autoArchiveCourtDocument',         // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'batchDownloadCourtPdfs',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'cancelSync',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'connectDevice',                    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'deleteCourtHearing',               // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'deleteLegalDocument',              // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'deleteRule',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'disconnectDevice',                 // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'extractHearingFromPdf',            // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getAllCaseNumbers',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getAllDeviceNames',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCalls',                         // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCallsCount',                    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocCountsBySms',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocumentGroups',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocuments',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocumentsByCaseNumber',    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocumentsBySms',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtDocumentsCount',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtHearings',                 // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtHearingsByMonth',          // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getCourtHearingsCount',            // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getDevicePhoneNumber',             // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getDevices',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getMms',                           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getMmsAttachments',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getMmsCount',                      // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getMonitoredDevices',              // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getMonitoredPhysicalDevices',      // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getNtpTime',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getRules',                         // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSettings',                      // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSms',                           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSmsByNumber',                   // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSmsCount',                      // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSmsGroups',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSmsGroupsCount',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getSubpoenaDocumentsByCaseNumber', // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'getUpcomingHearings',              // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'isMonitoring',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'openCourtDownloadDir',             // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'openFilePath',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'openFilePathInFolder',             // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'openFolderPath',                   // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'openPdfPicker',                    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'pairDevice',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'pickLegalDocFiles',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'pinSmsNumber',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'pushAllHearingsToWecom',           // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'pushCourtHearingToWecom',          // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'refreshLegalDocumentCaseNumber',   // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'repairMissingCourtDocuments',      // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'saveSettings',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'searchCourtDocumentsByCaseNumber', // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'searchSms',                        // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'setDeviceName',                    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'startMonitoring',                  // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'startSync',                        // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'stopMonitoring',                   // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'testCourtDownload',                // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'testLocalNotification',            // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'testPush',                         // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'testTelegram',                     // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'testWecomWebhook',                 // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'unpinSmsNumber',                   // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'updateCourtDocumentCaseNumber',    // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'updateCourtHearing',               // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'updateLegalDocument',              // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'updateRule',                       // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'uploadLegalDocuments',             // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
  'verifyCourtDocumentPaths',         // 白名单来源：T12 卡时点 main.js grep（存量旧通道）
]);

/**
 * ③ handler 体内内存查询形态 grandfather 登记（粒度=通道名）。
 * 由 T12 卡时点对 src/main.js 的 AST 扫描生成；`count` = 登记时点的出现数，
 * 规则允许 ≤count（重构搬运中间态不至于比基线更红），>count 即 error。
 * `removalCard` = 摘除预期卡（审计 T17 点名摘除 main.js 内存过滤的标 'T17'，
 * 审计未点名的标 '待裁决'）。整条摘除后本表条目与对应 handler 一起消失，
 * 漂移守卫（test/ipcGuards.test.ts 全量 lint src/main.js）会拦住忘摘的登记。
 */
export const MEMORY_QUERY_GRANDFATHER = Object.freeze({
  // —— 文书读族：`.map(decorateDocRow)`（审计通道表 #62/#67/#68）——
  // T17（documents 域合并）验收含「decorateDocRow 唯一化（service 出口强制）」，归 T17 摘除。
  getCourtDocuments: { count: 1, removalCard: 'T17' }, // main.js:957（卡时点行号）
  getCourtDocumentsByCaseNumber: { count: 1, removalCard: 'T17' }, // main.js:1101
  searchCourtDocumentsByCaseNumber: { count: 1, removalCard: 'T17' }, // main.js:1105
  // —— 审计未点名的存量出现点：待裁决 ——
  repairMissingCourtDocuments: { count: 1, removalCard: '待裁决' }, // main.js:1054 .map(（结果整形）
  updateCourtHearing: { count: 2, removalCard: '待裁决' }, // main.js:1142 .filter( + 1145 new Set(
  pushAllHearingsToWecom: { count: 2, removalCard: '待裁决' }, // main.js:1201/1202 .filter(
  testCourtDownload: { count: 2, removalCard: '待裁决' }, // main.js:1369/1372 .map(
  batchDownloadCourtPdfs: { count: 3, removalCard: '待裁决' }, // main.js:1408 new Set( + 1446/1455 .map(
  'ios:listBackupRoots': { count: 1, removalCard: '待裁决' }, // main.js:1466 .map(（备份根目录整形）
});

// ---------------------------------------------------------------------------
// AST 辅助
// ---------------------------------------------------------------------------

/** callee 是否为 `ipcMain.handle` / `ipcMain._handle` 形态的 MemberExpression */
function isIpcMainHandle(callee) {
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'ipcMain' &&
    callee.property.type === 'Identifier' &&
    callee.property.name === 'handle'
  );
}

/** 取 handle 第一参的字符串字面量通道名；非字面量返回 null */
function channelNameOf(callNode) {
  const arg = callNode.arguments?.[0];
  if (!arg) return null;
  if (arg.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  // 无插值的模板串也按字面量处理（`getCalls` 与 'getCalls' 等价）
  if (arg.type === 'TemplateLiteral' && arg.expressions.length === 0 && arg.quasis.length === 1) {
    return arg.quasis[0].value.cooked;
  }
  return null;
}

/** 该节点是否位于某个 ipcMain.handle 回调体内；是则返回 { channel, fn } */
function enclosingHandler(context, node) {
  const ancestors = context.sourceCode
    ? context.sourceCode.getAncestors(node)
    : context.getAncestors();
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i];
    if (a.type !== 'CallExpression' || !isIpcMainHandle(a.callee)) continue;
    const fn = a.arguments?.[1];
    // node 必须确在该回调函数体子树内（ancestors 是链，紧邻下一个元素就是回调本体）；
    // 回调非字面量函数（如 args[1] 是标识符）的不在本卡覆盖范围，跳过继续向外找
    if (fn && (fn.type === 'FunctionExpression' || fn.type === 'ArrowFunctionExpression') && ancestors[i + 1] === fn) {
      return { channel: channelNameOf(a), fn };
    }
  }
  return null;
}

const MEMORY_QUERY_METHODS = new Set(['filter', 'map']);

function memoryQueryKind(node) {
  if (node.type === 'NewExpression' && node.callee.type === 'Identifier' && node.callee.name === 'Set') {
    return 'new Set(';
  }
  if (
    node.type === 'CallExpression' &&
    node.callee.type === 'MemberExpression' &&
    !node.callee.computed &&
    node.callee.property.type === 'Identifier' &&
    MEMORY_QUERY_METHODS.has(node.callee.property.name)
  ) {
    return `.${node.callee.property.name}(`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 规则定义
// ---------------------------------------------------------------------------

const legacyIpcChannel = {
  meta: {
    type: 'problem',
    docs: {
      description: 'ipcMain.handle 通道名必须 domain:action 命名；存量旧通道走 LEGACY_WHITELIST',
    },
    schema: [],
    messages: {
      needDomain:
        '新 IPC 通道必须 domain:action 命名（含冒号），收到 "{{channel}}"。旧通道改名请同步 types.d.ts @deprecated 与 LEGACY_WHITELIST。',
    },
  },
  create(context) {
    return {
      CallExpression(node) {
        if (!isIpcMainHandle(node.callee)) return;
        const arg = node.arguments?.[0];
        if (!arg) return;
        const name = channelNameOf(node);
        if (name === null) {
          // 动态通道名一律拦（main.js 现状全部字面量，此处防未来绕道）
          context.report({ node: arg, messageId: 'needDomain', data: { channel: '<非字面量>' } });
          return;
        }
        if (!name.includes(':') && !LEGACY_WHITELIST.includes(name)) {
          context.report({ node: arg, messageId: 'needDomain', data: { channel: name } });
        }
      },
    };
  },
};

const noHandlerMemoryQuery = {
  meta: {
    type: 'problem',
    docs: {
      description: 'ipcMain.handle 回调体内禁止 .filter(/.map(/new Set( 内存查询形态（应下沉 SQL）；存量走 MEMORY_QUERY_GRANDFATHER',
    },
    schema: [
      {
        type: 'object',
        properties: {
          // 守卫测试用：把 grandfathered 出现点也逐条报出来（messageId='tracked'），
          // 用于断言「登记数 == 实际出现数」（防白名单陈旧）。门禁配置不开此选项。
          reportGrandfathered: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      forbidden:
        'handler 体内禁止内存查询形态 "{{kind}}"（通道 "{{channel}}"）：查询/过滤请下沉 SQL/service。',
      exceeds:
        '通道 "{{channel}}" 的内存查询形态已达 {{seen}} 处，超过 grandfather 登记的 {{allowed}} 处——T12 守卫禁止增量，请把过滤下沉 SQL/service。',
      tracked: 'grandfathered 内存查询形态 "{{kind}}"（通道 "{{channel}}"，第 {{seen}} 处）',
    },
  },
  create(context) {
    const opts = context.options?.[0] || {};
    /** channel → 本次文件中计数 */
    const counts = new Map();
    /** 非白名单出现点直接报；白名单出现点先计数，退出时统一裁决 */
    const grandfatheredReports = [];

    return {
      'CallExpression, NewExpression'(node) {
        const kind = memoryQueryKind(node);
        if (!kind) return;
        const handler = enclosingHandler(context, node);
        if (!handler || handler.channel === null) return;
        const { channel } = handler;
        const gf = MEMORY_QUERY_GRANDFATHER[channel];
        if (!gf) {
          context.report({ node, messageId: 'forbidden', data: { kind, channel } });
          return;
        }
        const seen = (counts.get(channel) || 0) + 1;
        counts.set(channel, seen);
        if (opts.reportGrandfathered) {
          context.report({ node, messageId: 'tracked', data: { kind, channel, seen } });
        }
        grandfatheredReports.push({ node, kind, channel, seen });
      },
      'Program:exit'() {
        for (const r of grandfatheredReports) {
          const allowed = MEMORY_QUERY_GRANDFATHER[r.channel].count;
          if (r.seen > allowed) {
            context.report({ node: r.node, messageId: 'exceeds', data: { channel: r.channel, seen: r.seen, allowed } });
          }
        }
      },
    };
  },
};

/** ESLint 本地插件（flat config 用 `plugins: { local: ipcGuards }` 引用） */
const plugin = {
  meta: { name: 'local', version: '1.0.0' },
  rules: {
    'legacy-ipc-channel': legacyIpcChannel,
    'no-handler-memory-query': noHandlerMemoryQuery,
  },
};

export default plugin;
